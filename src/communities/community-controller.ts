import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { AuthService, checkOrigin } from "../security/auth-service";
import { CommunityService } from "./community-service";

@Controller("communities")
export class CommunityController {
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(CommunityService) private service: CommunityService,
  ) {}
  private async user(req: Request, write = false, category = "write", max = 60, window = 60000) {
    const user = await this.auth.identity(req);
    if (write) {
      checkOrigin(req);
      await this.auth.limit(`communities:${category}:${user.id}`, max, window);
    }
    return user;
  }
  @Get() async list(@Req() req: Request) {
    return this.service.list(await this.user(req));
  }
  @Post() async create(@Req() req: Request, @Body() input: unknown) {
    return this.service.create(await this.user(req, true, "create", 10, 86400000), input);
  }
  @Post("join") async join(@Req() req: Request, @Body() input: any) {
    return this.service.join(await this.user(req, true, "join", 20), input?.token);
  }
  @Patch("profile") async rename(@Req() req: Request, @Body() input: unknown) {
    return this.service.rename(await this.user(req, true), input);
  }
  @Post(":id/invite") async invite(@Req() req: Request, @Param("id") id: string) {
    return this.service.invite(await this.user(req, true, "invite", 20), id);
  }
  @Post(":id/channels") async channel(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.service.createChannel(await this.user(req, true), id, input);
  }
  @Get(":id/studio") async studio(@Req() req: Request, @Param("id") id: string) {
    return this.service.studio(await this.user(req), id);
  }
  @Get("channels/:id/messages") async history(
    @Req() req: Request,
    @Param("id") id: string,
    @Query("before") before?: string,
  ) {
    return this.service.history(await this.user(req), id, before);
  }
  @Post("channels/:id/messages") async send(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.service.send(await this.user(req, true), id, input);
  }
  @Patch("channels/:id/messages/:message") async edit(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
    @Body() input: unknown,
  ) {
    return this.service.modify(await this.user(req, true), id, message, "edit", input);
  }
  @Delete("channels/:id/messages/:message") async remove(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
  ) {
    return this.service.modify(await this.user(req, true), id, message, "delete", null);
  }
  @Post("channels/:id/messages/:message/reactions") async react(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
    @Body() input: unknown,
  ) {
    return this.service.modify(await this.user(req, true), id, message, "reaction", input);
  }
}
