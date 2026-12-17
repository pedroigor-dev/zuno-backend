import type { SecurityStore } from "../security/security-store";
import { Injectable } from "@nestjs/common";
import { createHmac, randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import { MeteredTurn } from "./metered-turn";
import { publicMode } from "../security/auth-service";
import {
  voiceChannelSchema,
  voiceSignalSchema,
  voiceStateSchema,
  type ProfileAvatar,
  type VoiceChannel,
  type VoiceConfig,
  type VoiceMember,
} from "../contracts/studio";

// 60 ms at 32 kbps. Include both binary UUIDs plus 240 bytes for Socket.IO, WebSocket and transport overhead.
const OPUS_BYTES = 240;
const FRAME_COST = OPUS_BYTES + 32 + 240;
const MAX_FANOUT = 5 * FRAME_COST;
type Entry = VoiceMember & { roomId: string; channel: VoiceChannel; expiresAt: number };
@Injectable()
export class VoiceService {
  private members = new Map<string, Entry>();
  private revision = 0;
  private metered = new MeteredTurn();

  async prepareConfig(userId: string): Promise<VoiceConfig> {
    if (process.env.VOICE_ENABLED === "false")
      throw new Error("As salas de voz estão desativadas.");
    return process.env.TURN_PROVIDER === "metered" ? this.metered.config() : this.config(userId);
  }

  config(userId: string): VoiceConfig {
    if (process.env.VOICE_ENABLED === "false")
      throw new Error("As salas de voz estão desativadas.");
    if (process.env.TURN_PROVIDER === "socket")
      return { iceServers: [], iceTransportPolicy: "relay", expiresAt: Date.now() + 3600000 };
    if (process.env.TURN_PROVIDER === "direct") {
      if (process.env.VOICE_RELAY_ONLY === "true") throw new Error("Modo de voz incompatível.");
      return {
        iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
        iceTransportPolicy: "all",
        expiresAt: Date.now() + 3600000,
      };
    }
    if ((process.env.TURN_PROVIDER || "coturn") !== "coturn")
      throw new Error("Provedor TURN requer preparação assíncrona.");
    const urls = (process.env.TURN_URLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const secret = process.env.TURN_SECRET || "";
    const hasCredential = secret.length >= 32;
    if (publicMode() && (!urls.length || !hasCredential))
      throw new Error("O servidor de voz ainda precisa ser configurado para acesso público.");
    if (
      urls.some((url) => !/^turns?:[a-zA-Z0-9.\-]+(?::\d+)?(?:\?transport=(?:udp|tcp))?$/.test(url))
    )
      throw new Error("Configuração TURN inválida.");
    const expiresAt = Date.now() + 3600000;
    const iceServers: VoiceConfig["iceServers"] = [];
    if (urls.length && hasCredential) {
      const username = `${Math.floor(expiresAt / 1000)}:${createHmac("sha256", secret).update(userId).digest("hex").slice(0, 16)}`;
      iceServers.push({
        urls,
        username,
        credential: createHmac("sha1", secret).update(username).digest("base64"),
      });
    }
    const stun = (process.env.STUN_URLS ?? "stun:stun.l.google.com:19302")
      .split(",")
      .filter(Boolean);
    if (stun.some((url) => !/^stuns?:[a-zA-Z0-9.\-]+(?::\d+)?$/.test(url)))
      throw new Error("Configuração STUN inválida.");
    if (stun.length) iceServers.push({ urls: stun });
    return {
      iceServers,
      iceTransportPolicy: publicMode() || process.env.VOICE_RELAY_ONLY === "true" ? "relay" : "all",
      expiresAt,
    };
  }

  // Reserve in blocks, never persist frames or query Postgres for every packet.
  private period = "";
  private retryAt = 0;
  private credit = 0;
  private reserving?: Promise<void>;
  private exhausted = false;
  private month() {
    return new Date().toISOString().slice(0, 7);
  }
  async checkBudget(store: SecurityStore, prefetch = false) {
    const period = this.month();
    if (period !== this.period) {
      this.period = period;
      this.credit = 0;
      this.exhausted = false;
    }
    if (!prefetch && this.credit >= MAX_FANOUT) return;
    if (!this.reserving && !this.exhausted) {
      this.reserving = store
        .transact(async (tx) => {
          const key = "audio-budget:" + period;
          const spent = (await tx.get<number>(key)) ?? 0;
          const amount = Math.min(512000, 1_000_000_000 - spent);
          if (amount > 0) await tx.put(key, spent + amount, Date.now() + 35 * 86400000);
          return amount;
        })
        .then((amount) => {
          if (period !== this.period) return;
          if (amount > 0) this.credit += amount;
          else this.exhausted = true;
        })
        .finally(() => {
          this.reserving = undefined;
        });
    }
    await this.reserving;
    if (this.credit < MAX_FANOUT) throw Error("A franquia mensal de voz do Zuno acabou.");
  }
  forward(server: Server, socket: Socket, data: unknown, store: SecurityStore) {
    if (process.env.TURN_PROVIDER !== "socket" || !socket.connected) return;
    const sender = this.members.get(socket.id),
      now = Date.now();
    if (
      !sender ||
      sender.muted ||
      sender.deafened ||
      sender.expiresAt <= now ||
      !data ||
      typeof data !== "object" ||
      !("session" in data) ||
      data.session !== sender.session ||
      !("opus" in data) ||
      !Buffer.isBuffer(data.opus) ||
      data.opus.length !== OPUS_BYTES
    )
      return;
    if (!socket.data.audioUntil || now >= socket.data.audioUntil) {
      socket.data.audioUntil = now + 1000;
      socket.data.audioCount = 0;
    }
    if (++socket.data.audioCount > 21) return;
    if (this.period !== this.month() || this.credit < MAX_FANOUT) {
      if (!this.reserving)
        void this.checkBudget(store).catch(() => {
          for (const id of [...this.members.keys()]) {
            const peer = server.sockets.sockets.get(id);
            if (!peer) continue;
            this.leave(server, peer);
            peer.emit("voice.ended", {
              error: this.exhausted
                ? "A franquia mensal de voz do Zuno acabou."
                : "Voz pausada. Não foi possível verificar a franquia.",
            });
          }
        });
      return;
    }
    for (const target of this.members.values()) {
      if (
        target.id === sender.id ||
        target.roomId !== sender.roomId ||
        target.channel !== sender.channel ||
        target.deafened ||
        target.expiresAt <= now
      )
        continue;
      const dest = server.sockets.sockets.get(target.id);
      if (!dest?.conn.transport.writable) continue;
      this.credit -= FRAME_COST;
      const frame = Buffer.concat([
        Buffer.from(sender.session.replaceAll("-", ""), "hex"),
        Buffer.from(target.session.replaceAll("-", ""), "hex"),
        data.opus,
      ]);
      dest.emit("voice.frame", frame);
    }
    // Refill while there is still credit to avoid a pause on every database round trip.
    if (this.credit < 65536 && !this.reserving && !this.exhausted && now >= this.retryAt)
      void this.checkBudget(store, true).catch(() => {
        this.retryAt = Date.now() + 1000;
      });
  }

  private roster(roomId: string, channel: VoiceChannel) {
    return {
      revision: this.revision,
      members: [...this.members.values()]
        .filter((m) => m.roomId === roomId && m.channel === channel)
        .map(({ id, session, name, muted, deafened, avatar }) => ({
          id,
          session,
          name,
          muted,
          deafened,
          avatar,
        })),
    };
  }
  channels(roomId: string) {
    return {
      revision: this.revision,
      lounge: this.roster(roomId, "lounge").members,
      focus: this.roster(roomId, "focus").members,
    };
  }
  updateAvatar(server: Server, socket: Socket, avatar: ProfileAvatar | null) {
    const member = this.members.get(socket.id);
    if (!member) return;
    member.avatar = avatar;
    this.revision++;
    this.broadcast(server, member.roomId, member.channel);
  }
  rename(server: Server, socket: Socket, name: string) {
    const member = this.members.get(socket.id);
    if (!member) return;
    member.name = name;
    this.revision++;
    this.broadcast(server, member.roomId, member.channel);
  }
  private broadcast(server: Server, roomId: string, channel: VoiceChannel) {
    server.to(roomId).emit("voice.channels", this.channels(roomId));
    const roster = this.roster(roomId, channel);
    for (const member of roster.members) server.to(member.id).emit("voice.members", roster);
  }
  join(server: Server, socket: Socket, channel: unknown, userId: string, prepared?: VoiceConfig) {
    const parsed = voiceChannelSchema.parse(channel);
    const config = prepared ?? this.config(userId);
    const existing = this.members.get(socket.id);
    if (existing) throw new Error("Saia do canal atual antes de entrar em outro.");
    const roster = this.roster(socket.data.roomId, parsed);
    if (roster.members.length >= 6)
      throw new Error("Este canal já tem seis pessoas. Tente o outro canal.");
    if (!socket.connected) throw new Error("Reconecte antes de entrar na voz.");
    const self: VoiceMember = {
      id: socket.id,
      session: randomUUID(),
      name: socket.data.name,
      avatar: socket.data.avatar || null,
      muted: false,
      deafened: false,
    };
    this.members.set(socket.id, {
      ...self,
      roomId: socket.data.roomId,
      channel: parsed,
      expiresAt: config.expiresAt,
    });
    this.revision++;
    this.broadcast(server, socket.data.roomId, parsed);
    return { ok: true as const, self, roster: this.roster(socket.data.roomId, parsed), config };
  }
  leave(server: Server, socket: Socket) {
    const member = this.members.get(socket.id);
    if (!member) return { ok: true };
    this.members.delete(socket.id);
    this.revision++;
    this.broadcast(server, member.roomId, member.channel);
    return { ok: true };
  }
  expire(server: Server, socket: Socket) {
    const member = this.members.get(socket.id);
    if (member && member.expiresAt <= Date.now()) {
      this.leave(server, socket);
      socket.emit("voice.ended", {
        error: "Sua sessão de voz terminou. Entre novamente para continuar.",
      });
    }
  }
  state(server: Server, socket: Socket, input: unknown) {
    const state = voiceStateSchema.parse(input),
      member = this.members.get(socket.id);
    if (!member) throw new Error("Entre no canal de voz primeiro.");
    Object.assign(member, state);
    this.revision++;
    this.broadcast(server, member.roomId, member.channel);
    return { ok: true };
  }
  signal(server: Server, socket: Socket, input: unknown) {
    if (process.env.TURN_PROVIDER === "socket") throw new Error("Conexões diretas desativadas.");
    const signal = voiceSignalSchema.parse(input),
      sender = this.members.get(socket.id),
      target = this.members.get(signal.to);
    if (
      !sender ||
      !target ||
      sender.id === target.id ||
      sender.roomId !== target.roomId ||
      sender.channel !== target.channel ||
      sender.session !== signal.session ||
      target.session !== signal.targetSession ||
      sender.expiresAt <= Date.now() ||
      target.expiresAt <= Date.now()
    )
      throw new Error("Participante indisponível neste canal.");
    if (signal.description) {
      const media = signal.description.sdp.split(/\r?\n/).filter((line) => line.startsWith("m="));
      if (media.length !== 1 || !media[0].startsWith("m=audio "))
        throw new Error("A sala aceita somente áudio.");
    }
    server.to(target.id).emit("voice.signal", { ...signal, from: sender.id });
    return { ok: true };
  }
}
