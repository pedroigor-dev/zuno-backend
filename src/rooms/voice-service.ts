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
