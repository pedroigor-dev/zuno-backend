import "reflect-metadata";
import { Controller, Get, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { json } from "express";
import { RoomStore } from "./rooms/room-store";
import { RoomService } from "./rooms/room-service";
import { RoomController } from "./rooms/room-controller";
import { RoomGateway } from "./rooms/room-gateway";
import { ExecutionController } from "./rooms/execution-controller";
@Controller()
class HealthController {
  @Get("health") health() {
    return { status: "ok", service: "zuno-studio" };
  }
}
@Module({
  controllers: [HealthController, RoomController, ExecutionController],
  providers: [RoomStore, RoomService, RoomGateway],
})
class AppModule {}
export async function createApp() {
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn"], bodyParser: false });
  app.use(json({ limit: "128kb" }));
  app.enableCors({
    origin: (process.env.WEB_ORIGINS || "http://localhost:3001,http://127.0.0.1:3001").split(","),
  });
  app.enableShutdownHooks();
  return app;
}
if (require.main === module)
  createApp().then(async (app) => {
    const port = Number(process.env.API_PORT || 3002);
    await app.listen(port, process.env.API_HOST || "127.0.0.1");
    console.log(`Zuno Studio API: http://localhost:${port}`);
  });
