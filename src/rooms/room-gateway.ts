import { checkGuestText } from "../communities/public-chat";
import { Inject, type OnModuleDestroy } from "@nestjs/common";
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from "@nestjs/websockets";
import { Server, Socket } from "socket.io";
import { AuthService } from "../security/auth-service";
import type { Request } from "express";
import { RoomService } from "./room-service";
import { ProfileService } from "../media/profile-service";
import { VoiceService } from "./voice-service";
import { CommunityRoomAccess } from "../communities/community-room-access";

const origins = () =>
  (process.env.WEB_ORIGINS || "http://localhost:3001,http://127.0.0.1:3001").split(",");
@WebSocketGateway({
  maxHttpBufferSize: 2500000,
  cors: {
    credentials: true,
    origin: (origin: string | undefined, cb: (error: Error | null, allow?: boolean) => void) =>
      cb(null, !!origin && origins().includes(origin)),
  },
  allowRequest: (
    req: { headers: { origin?: string } },
    cb: (error: string | null, allow: boolean) => void,
  ) => cb(null, !!req.headers.origin && origins().includes(req.headers.origin)),
})
export class RoomGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  private unsubscribeProfile?: () => void;
  private revoked = (roomId: string, userId: string) => {
    for (const socket of this.server.sockets.sockets.values()) {
      if (socket.data.roomId === roomId && socket.data.userId === userId) {
        socket.emit("room.revoked", { message: "Seu acesso à comunidade foi removido." });
        socket.disconnect(true);
      }
    }
  };
  onModuleDestroy() {
    this.unsubscribeProfile?.();
    this.communityAccess.events.off("revoked", this.revoked);
  }
  @WebSocketServer() server!: Server;
  constructor(
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(AuthService) private readonly accounts: AuthService,
    @Inject(VoiceService) private readonly voice: VoiceService,
    @Inject(ProfileService) private readonly profiles: ProfileService,
    @Inject(CommunityRoomAccess) private readonly communityAccess: CommunityRoomAccess,
  ) {}
  afterInit(server: Server) {
    this.communityAccess.events.on("revoked", this.revoked);
    this.unsubscribeProfile = this.profiles.subscribe((userId, avatar) => {
      const rooms = new Set<string>();
      for (const socket of server.sockets.sockets.values()) {
        if (socket.data.userId !== userId) continue;
        socket.data.avatar = avatar;
        rooms.add(socket.data.roomId);
        this.voice.updateAvatar(server, socket, avatar);
      }
      for (const roomId of rooms) this.presence(roomId);
    });
    server.use(async (socket, next) => {
      try {
        this.accounts.bindSocket(socket.request as Request, socket.handshake.auth?.ticket);
        const { roomId, token, name } = socket.handshake.auth;
        if (
          typeof roomId !== "string" ||
          typeof name !== "string" ||
          name.trim().length < 2 ||
          name.length > 32
        )
          throw new Error();
        const user = await this.accounts.identity(socket.request as Request, true);
        await this.communityAccess.check(roomId, user.id);
        await this.accounts.limit("connections:" + user.id, 60, 60000);
        await this.rooms.read(roomId, token);
        socket.data = {
          roomId,
          token,
          userId: user.id,
          avatar: await this.profiles.avatar(user.id),
          name: user.id.startsWith("guest:") ? "Visitante" : name.trim(),
          count: 0,
          until: Date.now() + 1000,
        };
        next();
      } catch {
        next(new Error("Convite inválido ou nome não informado."));
      }
    });
  }
  async handleConnection(socket: Socket) {
    const unwatch = this.accounts.watch(socket.request as Request, () => socket.disconnect(true));
    socket.once("disconnect", unwatch);
    const expiry = setInterval(() => {
      this.voice.expire(this.server, socket);
      void this.accounts
        .identity(socket.request as Request, true)
        .then((user) => this.communityAccess.check(socket.data.roomId, user.id))
        .catch(() => socket.disconnect(true));
    }, 30000);
    socket.once("disconnect", () => clearInterval(expiry));
    try {
      await this.communityAccess.check(socket.data.roomId, socket.data.userId);
      if (!socket.connected) return;
      await socket.join(socket.data.roomId);
      socket.emit("room.snapshot", await this.rooms.read(socket.data.roomId, socket.data.token));
      this.presence(socket.data.roomId);
      socket.emit("voice.channels", this.voice.channels(socket.data.roomId));
    } catch {
      socket.disconnect();
    }
  }
  handleDisconnect(socket: Socket) {
    this.voice.leave(this.server, socket);
    if (socket.data.roomId) this.presence(socket.data.roomId);
  }
  private async voiceAction(socket: Socket, action: (userId: string) => unknown) {
    const now = Date.now();
    if (!socket.data.voiceUntil || socket.data.voiceUntil < now) {
      socket.data.voiceUntil = now + 10000;
      socket.data.voiceCount = 0;
    }
    if (++socket.data.voiceCount > 120)
      return { ok: false, error: "Muitas ações de voz. Aguarde alguns segundos." };
    try {
      const user = await this.accounts.identity(socket.request as Request, true);
      await this.communityAccess.check(socket.data.roomId, user.id);
      if (!socket.connected) throw new Error("Reconecte para continuar.");
      return await action(user.id);
    } catch (e) {
      return {
        ok: false,
        error:
          e instanceof Error && e.name !== "ZodError"
            ? e.message.slice(0, 180)
            : "Solicitação de voz inválida.",
      };
    }
  }
  @SubscribeMessage("voice.join")
  async voiceJoin(@ConnectedSocket() socket: Socket, @MessageBody() channel: unknown) {
    const attempt = (socket.data.voiceAttempt = (socket.data.voiceAttempt || 0) + 1);
    return this.voiceAction(socket, async (userId) => {
      await this.accounts.limit("voice-joins:" + userId, 20, 60000);
      if (socket.data.voiceAttempt !== attempt) throw new Error("Entrada na voz cancelada.");
      if (process.env.TURN_PROVIDER === "socket") {
        if (
          !channel ||
          typeof channel !== "object" ||
          !("socketConsent" in channel) ||
          channel.socketConsent !== true ||
          !("codec" in channel) ||
          channel.codec !== "opus1" ||
          !("channel" in channel)
        )
          throw new Error("Atualize o Zuno e confirme o aviso de voz.");
        channel = channel.channel;
        await this.voice.checkBudget(this.accounts.store);
      } else if (process.env.TURN_PROVIDER === "direct") {
        if (
          !channel ||
          typeof channel !== "object" ||
          !("directConsent" in channel) ||
          channel.directConsent !== true ||
          !("channel" in channel)
        )
          throw new Error("Confirme a conexão direta antes de entrar.");
        channel = channel.channel;
      }
      const config = await this.voice.prepareConfig(userId);
      await this.communityAccess.check(socket.data.roomId, userId);
      if (!socket.connected || socket.data.voiceAttempt !== attempt)
        throw new Error("Entrada na voz cancelada.");
      return this.voice.join(this.server, socket, channel, userId, config);
    });
  }
  @SubscribeMessage("voice.leave")
  voiceLeave(@ConnectedSocket() socket: Socket) {
    socket.data.voiceAttempt = (socket.data.voiceAttempt || 0) + 1;
    return this.voice.leave(this.server, socket);
  }
  @SubscribeMessage("voice.state")
  voiceState(@ConnectedSocket() socket: Socket, @MessageBody() input: unknown) {
    return this.voiceAction(socket, () => this.voice.state(this.server, socket, input));
  }
  @SubscribeMessage("voice.frame")
  audio(@ConnectedSocket() socket: Socket, @MessageBody() data: unknown) {
    this.voice.forward(this.server, socket, data, this.accounts.store);
  }
  @SubscribeMessage("voice.signal")
  voiceSignal(@ConnectedSocket() socket: Socket, @MessageBody() input: unknown) {
    return this.voiceAction(socket, () => this.voice.signal(this.server, socket, input));
  }
  private presence(roomId: string) {
    const clients = [...(this.server.sockets.adapter.rooms.get(roomId) || [])].map((id) => ({
      id,
      name: this.server.sockets.sockets.get(id)?.data.name || "Visitante",
      avatar: this.server.sockets.sockets.get(id)?.data.avatar || null,
    }));
    this.server.to(roomId).emit("room.presence", clients);
  }
  @SubscribeMessage("room.rename")
  async rename(@ConnectedSocket() socket: Socket, @MessageBody() input: unknown) {
    try {
      if (typeof input !== "string" || input.trim().length < 2 || input.length > 32)
        return { ok: false, error: "Use um nome entre 2 e 32 caracteres." };
      const user = await this.accounts.identity(socket.request as Request, true);
      await this.communityAccess.check(socket.data.roomId, user.id);
      if (user.id.startsWith("guest:")) throw new Error();
      await this.accounts.limit("room-rename:" + user.id, 20, 60000);
      if (!socket.connected) throw new Error();
      socket.data.name = input.trim();
      this.voice.rename(this.server, socket, socket.data.name);
      this.presence(socket.data.roomId);
      return { ok: true };
    } catch {
      return { ok: false, error: "Não foi possível atualizar o nome. Aguarde e tente novamente." };
    }
  }
  @SubscribeMessage("room.operation")
  async operation(@ConnectedSocket() socket: Socket, @MessageBody() input: unknown) {
    if (Date.now() > socket.data.until) {
      socket.data.count = 0;
      socket.data.until = Date.now() + 1000;
    }
    if (++socket.data.count > 40)
      return { ok: false, error: "Muitas alterações em sequência. Aguarde um instante." };
    try {
      const user = await this.accounts.identity(socket.request as Request, true);
      await this.communityAccess.check(socket.data.roomId, user.id);
      if (!socket.connected) throw new Error("Acesso encerrado.");
      if (user.id.startsWith("guest:")) {
        const op = input as {
          type?: string;
          text?: string;
          drawing?: { files?: Record<string, unknown> };
        };
        if (op.type === "chat.send") {
          await this.accounts.limit("guest-chat:" + user.id, 15, 60000);
          try {
            checkGuestText(op.text);
          } catch {
            return { ok: false, error: "Use até 500 caracteres, sem links nem menções em massa." };
          }
        }
        if (op.type === "drawing.merge" && Object.keys(op.drawing?.files || {}).length) {
          const current = await this.rooms.read(socket.data.roomId, socket.data.token);
          if (
            Object.entries(op.drawing!.files!).some(
              ([id, file]) =>
                JSON.stringify(current.state.drawing?.files[id]) !== JSON.stringify(file),
            )
          )
            return { ok: false, error: "Entre em uma conta para enviar imagens." };
        }
      }
      const result = await this.rooms.apply(
        socket.data.roomId,
        socket.data.token,
        input,
        socket.data.name,
      );
      if (result.ok) this.server.to(socket.data.roomId).emit("room.snapshot", result.room);
      return result;
    } catch {
      return { ok: false, error: "Não foi possível salvar. Seu rascunho continua nesta sessão." };
    }
  }
}
