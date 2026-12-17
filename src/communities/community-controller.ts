import { CommunityManagement } from "./community-management";
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  HttpException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Response, Request } from "express";
import { AuthService, checkOrigin, cookie, cookieName, digest } from "../security/auth-service";
import { CommunityService } from "./community-service";

@Controller("communities")
export class CommunityController {
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(CommunityService) private service: CommunityService,
    @Inject(CommunityManagement) private management: CommunityManagement,
  ) {}
  private async user(
    req: Request,
    write = false,
    category = "write",
    max = 60,
    window = 60000,
    social = false,
  ) {
    const user = await this.auth.identity(req, social);
    if (write) {
      checkOrigin(req);
      if (user.id.startsWith("guest:")) {
        await this.auth.limit("guest-chat:" + user.id, 15, 60000);
        await this.auth.limit("guest-ip:" + req.ip, 90, 60000);
      }
      await this.auth.limit(`communities:${category}:${user.id}`, max, window);
    }
    return user;
  }
  private async changed(id: string, work: Promise<unknown>) {
    const result = await work;
    await this.service.notify(id);
    return result;
  }
  @Patch(":id/settings") async settings(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.changed(id, this.management.settings(await this.user(req, true), id, body));
  }
  @Post(":id/members/:member/moderate") async moderate(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("member") member: string,
    @Body() body: unknown,
  ) {
    const result = await this.management.moderate(await this.user(req, true), id, member, body);
    this.service.events.emit("changed", [member], { communityId: id, revoked: true });
    await this.service.notify(id);
    return result;
  }
  @Get(":id/bans") async bans(@Req() req: Request, @Param("id") id: string) {
    return this.management.bans(await this.user(req), id);
  }
  @Delete(":id/bans/:member") async unban(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("member") member: string,
  ) {
    return this.changed(id, this.management.unban(await this.user(req, true), id, member));
  }
  @Post(":id/roles") async role(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.changed(id, this.management.role(await this.user(req, true), id, undefined, body));
  }
  @Patch(":id/roles/:role") async editRole(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("role") role: string,
    @Body() body: unknown,
  ) {
    return this.changed(id, this.management.role(await this.user(req, true), id, role, body));
  }
  @Delete(":id/roles/:role") async removeRole(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("role") role: string,
  ) {
    return this.changed(id, this.management.removeRole(await this.user(req, true), id, role));
  }
  @Patch(":id/members/:member/roles") async assign(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("member") member: string,
    @Body() body: unknown,
  ) {
    return this.changed(id, this.management.assign(await this.user(req, true), id, member, body));
  }
  @Patch(":id/channels/:channel") async editChannel(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("channel") channel: string,
    @Body() body: unknown,
  ) {
    return this.changed(id, this.management.channel(await this.user(req, true), id, channel, body));
  }
  @Delete(":id/channels/:channel") async removeChannel(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("channel") channel: string,
  ) {
    return this.changed(
      id,
      this.management.channel(await this.user(req, true), id, channel, null, true),
    );
  }
  @Get(":id/invites") async invites(@Req() req: Request, @Param("id") id: string) {
    return this.management.invites(await this.user(req), id);
  }
  @Delete(":id/invites") async revoke(@Req() req: Request, @Param("id") id: string) {
    return this.management.invites(await this.user(req, true), id, true);
  }
  @Post(":id/upload/:kind") async upload(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("kind") kind: string,
    @Query("name") name: string,
  ) {
    return this.changed(
      id,
      this.management.upload(
        await this.user(req, true, "upload", 30, 3600000),
        id,
        kind,
        name || "imagem",
        req.body,
      ),
    );
  }
  @Get("media/:asset") async media(
    @Req() req: Request,
    @Param("asset") asset: string,
    @Query("animated") animated: string,
    @Res() res: Response,
  ) {
    const data = await this.management.media(await this.user(req), asset, animated === "1");
    res.setHeader("Cache-Control", "private,no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("image/webp").send(data);
  }
  @Get(":id/assets") async assets(@Req() req: Request, @Param("id") id: string) {
    return this.management.assets(await this.user(req), id);
  }
  @Delete(":id/assets/:asset") async removeAsset(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("asset") asset: string,
  ) {
    return this.changed(id, this.management.removeMedia(await this.user(req, true), id, asset));
  }
  @Get() async list(@Req() req: Request, @Query("central") include?: string) {
    const user = await this.auth.identity(req, true);
    const guest = user.id.startsWith("guest:");
    const groups = guest ? [] : await this.service.list(user);
    return guest || include === "1" ? [...groups, await this.service.centralGroup(user)] : groups;
  }
  @Post("claim") async claim(@Req() req: Request) {
    const user = await this.user(req, true);
    const key = "claim:" + digest(cookie(req, cookieName()));
    const old = await this.auth.store.transact((tx) => tx.get<string>(key));
    if (!old?.startsWith("guest:"))
      throw new HttpException("Sessão de visitante indisponível.", 403);
    await this.service.claim(old, user);
    await this.auth.store.transact((tx) => tx.remove(key));
    return { ok: true };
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
    return this.service.studio(await this.auth.identity(req, true), id);
  }
  @Get("channels/:id/messages") async history(
    @Req() req: Request,
    @Param("id") id: string,
    @Query("before") before?: string,
  ) {
    return this.service.history(await this.auth.identity(req, true), id, before);
  }
  @Post("channels/:id/messages") async send(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.service.send(await this.user(req, true, "write", 60, 60000, true), id, input);
  }
  @Patch("channels/:id/messages/:message") async edit(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
    @Body() input: unknown,
  ) {
    return this.service.modify(
      await this.user(req, true, "write", 60, 60000, true),
      id,
      message,
      "edit",
      input,
    );
  }
  @Delete("channels/:id/messages/:message") async remove(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
  ) {
    return this.service.modify(
      await this.user(req, true, "write", 60, 60000, true),
      id,
      message,
      "delete",
      null,
    );
  }
  @Post("channels/:id/messages/:message/reactions") async react(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("message") message: string,
    @Body() input: unknown,
  ) {
    return this.service.modify(
      await this.user(req, true, "write", 60, 60000, true),
      id,
      message,
      "reaction",
      input,
    );
  }
}
