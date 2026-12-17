import { Inject, type OnModuleDestroy } from "@nestjs/common";
import { WebSocketGateway, WebSocketServer, type OnGatewayInit } from "@nestjs/websockets";
import type { Namespace } from "socket.io";
import type { Request } from "express";
import { AuthService } from "../security/auth-service";
import { CommunityService } from "./community-service";
@WebSocketGateway({ namespace: "/communities" })
export class CommunityGateway implements OnGatewayInit, OnModuleDestroy {
  @WebSocketServer() server!: Namespace;
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(CommunityService) private service: CommunityService,
  ) {}
  private changed = (users: string[], event: unknown) => {
    for (const id of users) this.server.to(`account:${id}`).emit("community.changed", event);
  };
  private notice?: ReturnType<typeof setTimeout>;
  private central = () => {
    if (this.notice) return;
    this.notice = setTimeout(() => {
      this.notice = undefined;
      this.server.to("central").emit("central.changed");
    }, 120);
  };

  afterInit(server: Namespace) {
    server.use(async (socket, next) => {
      try {
        this.auth.bindSocket(socket.request as Request, socket.handshake.auth?.ticket);
        const user = await this.auth.identity(socket.request as Request, true);
        await this.auth.limit(`community-connect:${user.id}`, 60, 60000);
        socket.data.userId = user.id;
        await socket.join(`account:${user.id}`);
        const leave = () => {
          if (this.service.online.delete(socket.id)) {
            void socket.leave("central");
            this.central();
          }
        };
        socket.on("central.watch", (active: unknown) => {
          if (active !== true) {
            leave();
            return;
          }
          if (this.service.online.has(socket.id)) return;
          this.service.online.set(socket.id, user);
          void socket.join("central");
          this.central();
        });
        const unwatch = this.auth.watch(socket.request as Request, () => socket.disconnect(true));
        socket.once("disconnect", unwatch);
        const expiry = setInterval(
          () =>
            void this.auth
              .identity(socket.request as Request, true)
              .catch(() => socket.disconnect(true)),
          60000,
        );
        socket.once("disconnect", () => {
          clearInterval(expiry);
          leave();
        });
        next();
      } catch {
        next(new Error("Entre na sua conta para sincronizar comunidades."));
      }
    });
    this.service.events.on("central", this.central);
    this.service.events.on("changed", this.changed);
  }
  onModuleDestroy() {
    clearTimeout(this.notice);
    this.service.events.off("central", this.central);
    this.service.events.off("changed", this.changed);
  }
}
