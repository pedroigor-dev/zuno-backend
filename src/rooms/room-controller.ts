import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { RoomService } from "./room-service";
@Controller("rooms")
export class RoomController {
  private attempts = new Map<string, { count: number; until: number }>();
  constructor(@Inject(RoomService) private readonly rooms: RoomService) {}
  @Post() async create(@Body() input: unknown, @Req() req: Request) {
    const now = Date.now();
    for (const [key, value] of this.attempts) if (value.until < now) this.attempts.delete(key);
    const key = req.ip || "local";
    const item = this.attempts.get(key) || { count: 0, until: now + 3600000 };
    if (item.count >= 20)
      throw new HttpException("Limite de criação de salas atingido. Tente mais tarde.", 429);
    item.count++;
    this.attempts.set(key, item);
    return this.rooms.create(input);
  }
  @Get(":id") read(@Param("id") id: string, @Headers("authorization") auth?: string) {
    return this.rooms.read(id, auth?.replace(/^Bearer /, ""));
  }
}
