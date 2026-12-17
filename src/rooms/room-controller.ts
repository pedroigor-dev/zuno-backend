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
import { AuthService, checkOrigin } from "../security/auth-service";
import type { Request } from "express";
import { RoomService } from "./room-service";
import { CommunityRoomAccess } from "../communities/community-room-access";
@Controller("rooms")
export class RoomController {
  private attempts = new Map<string, { count: number; until: number }>();
  constructor(
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(AuthService) private readonly accounts: AuthService,
    @Inject(CommunityRoomAccess) private readonly communityAccess: CommunityRoomAccess,
  ) {}
  @Post() async create(@Body() input: unknown, @Req() req: Request) {
    const user = await this.accounts.identity(req);
    checkOrigin(req);
    await this.accounts.limit("rooms:" + user.id, 10, 86400000);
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
  @Get(":id") async read(
    @Param("id") id: string,
    @Req() req: Request,
    @Headers("authorization") auth?: string,
  ) {
    const user = await this.accounts.identity(req, true);
    await this.communityAccess.check(id, user.id);
    return this.rooms.read(id, auth?.replace(/^Bearer /, ""));
  }
}
