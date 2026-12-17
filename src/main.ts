import "reflect-metadata";
import { AccountController } from "./security/account-controller";
import { CommunityRoomAccess } from "./communities/community-room-access";
import { CommunityManagement } from "./communities/community-management";
import { CommunityController } from "./communities/community-controller";
import { CommunityStore } from "./communities/community-store";
import { CommunityService } from "./communities/community-service";
import { CommunityGateway } from "./communities/community-gateway";
import { AuthService } from "./security/auth-service";
import { AuthController } from "./security/auth-controller";
import { SecurityStore } from "./security/security-store";
import { validateDeployment } from "./security/deployment";
import { Controller, Get, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { json, raw, type Request, type Response, type NextFunction } from "express";
import { AvatarController } from "./media/avatar-controller";
import { ProfileService } from "./media/profile-service";
import { AvatarStorage, CommunityMediaStorage } from "./media/avatar-storage";
import { checkOrigin, webOrigin } from "./security/auth-service";
import { RoomStore } from "./rooms/room-store";
import { RoomService } from "./rooms/room-service";
import { RoomController } from "./rooms/room-controller";
import { RoomGateway } from "./rooms/room-gateway";
import { VoiceService } from "./rooms/voice-service";
import { ExecutionController } from "./rooms/execution-controller";
@Controller()
class HealthController {
  @Get("health") health() {
    return { status: "ok", service: "zuno-studio" };
  }
}
@Module({
  controllers: [
    AccountController,
    CommunityController,
    HealthController,
    RoomController,
    ExecutionController,
    AuthController,
    AvatarController,
  ],
  providers: [
    CommunityRoomAccess,
    CommunityStore,
    CommunityManagement,
    CommunityMediaStorage,
    CommunityService,
    RoomStore,
    RoomService,
    RoomGateway,
    CommunityGateway,
    VoiceService,
    AuthService,
    SecurityStore,
    AvatarStorage,
    ProfileService,
  ],
})
class AppModule {}
export async function createApp() {
  validateDeployment();
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn"], bodyParser: false });
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.removeHeader("X-Powered-By");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Cache-Control", "private, no-store");
    if (process.env.ZUNO_DEPLOYMENT === "public")
      res.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (process.env.ZUNO_SPLIT === "true" && req.method === "GET") {
      // Keep registered provider URLs. Only the frontend origin receives the OAuth
      // cookie and completes PKCE; never derive this redirect from request headers.
      const callback = /^\/auth\/(github|google)\/callback$/.exec(req.path);
      if (callback) {
        const target = new URL("/auth/" + callback[1] + "/finish", webOrigin());
        for (const field of ["code", "state"]) {
          const value = req.query[field];
          if (typeof value !== "string" || value.length > 512)
            return res.redirect(webOrigin() + "/login");
          target.searchParams.set(field, value);
        }
        return res.redirect(target.href);
      }
      if (/^\/auth\/(github|google)\/finish$/.test(req.path))
        req.url = req.url.replace("/finish", "/callback");
      if (
        /^\/(?:login|visitante|privacidade|sobre|seguranca|termos|studio(?:\/[^/]+)?)?$/.test(
          req.path,
        )
      )
        return res.redirect(webOrigin() + req.originalUrl);
    }
    next();
  });
  app.enableCors({
    credentials: true,
    origin: (process.env.WEB_ORIGINS || "http://localhost:3001,http://127.0.0.1:3001").split(","),
  });
  // Authenticate and rate-limit before accepting the raw image body.
  app.use(
    "/profile/avatar",
    async (req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "POST") return next();
      try {
        checkOrigin(req);
        const auth = app.get(AuthService);
        const user = await auth.identity(req);
        await auth.limit(`avatar-upload:${user.id}`, 10, 3600000);
        next();
      } catch (e: any) {
        res.status(e.getStatus?.() || 500).json({ message: e.message || "Upload indisponível." });
      }
    },
    raw({ type: "application/octet-stream", limit: "5mb" }),
  );
  app.use(
    /^\/communities\/[^/]+\/upload\/[^/]+$/,
    async (req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "POST") return next();
      try {
        checkOrigin(req);
        const auth = app.get(AuthService);
        const u = await auth.identity(req);
        await auth.limit(`community-body:${u.id}`, 30, 3600000);
        next();
      } catch (e: any) {
        res.status(e.getStatus?.() || 500).json({ message: e.message || "Upload indisponível." });
      }
    },
    raw({ type: "application/octet-stream", limit: "5mb" }),
  );
  app.use(json({ limit: "128kb" }));
  app.enableShutdownHooks();
  return app;
}
if (require.main === module)
  createApp().then(async (app) => {
    const port = Number(process.env.API_PORT || 3002);
    await app.listen(port, process.env.API_HOST || "127.0.0.1");
    console.log(`Zuno Studio API: http://localhost:${port}`);
  });
