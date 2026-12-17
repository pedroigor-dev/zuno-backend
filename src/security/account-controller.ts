import {
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Post,
  Req,
  Res,
  type OnModuleDestroy,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { AuthService, checkOrigin, cookie, cookieName, digest, publicMode } from "./auth-service";
import { CommunityStore, type Query } from "../communities/community-store";
import { CommunityService } from "../communities/community-service";
import { AvatarStorage, CommunityMediaStorage } from "../media/avatar-storage";

const current = (req: Request) => "session:" + digest(cookie(req, cookieName()));
const sessionId = (key: string) => digest("display:" + key);
const requestSchema = z
  .object({
    confirmation: z.literal("EXCLUIR"),
    owners: z.record(z.string().uuid(), z.string().max(160)),
  })
  .strict();
const ownerList = async (q: Query, id: string) => {
  const owned = await q("SELECT id,name,room_id FROM communities WHERE owner_id=$1", [id]);
  const result = [];
  for (const group of owned) {
    const members = await q(
      "SELECT user_id AS id,name FROM community_members WHERE community_id=$1 AND user_id<>$2 ORDER BY name,user_id",
      [group.id, id],
    );
    result.push({ ...group, members });
  }
  return result;
};
async function removeEmptyGroup(q: Query, id: string, room: string) {
  const channels = "SELECT id FROM community_channels WHERE community_id=$1";
  const messages = "SELECT id FROM community_messages WHERE channel_id IN (" + channels + ")";
  for (const table of ["community_reactions", "community_message_assets"])
    await q("DELETE FROM " + table + " WHERE message_id IN (" + messages + ")", [id]);
  for (const table of ["community_messages", "public_channels", "community_channel_access"])
    await q("DELETE FROM " + table + " WHERE channel_id IN (" + channels + ")", [id]);
  await q(
    "DELETE FROM community_member_roles WHERE role_id IN (SELECT id FROM community_roles WHERE community_id=$1)",
    [id],
  );
  for (const table of [
    "community_roles",
    "community_invites",
    "community_settings",
    "community_members",
    "community_bans",
    "community_channels",
  ])
    await q("DELETE FROM " + table + " WHERE community_id=$1", [id]);
  await q("DELETE FROM communities WHERE id=$1", [id]);
  await q("DELETE FROM studio_rooms WHERE id=$1", [room]);
}
@Controller("auth/account")
export class AccountController implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(CommunityStore) private db: CommunityStore,
    @Inject(CommunityService) private communities: CommunityService,
    @Inject(AvatarStorage) private avatars: AvatarStorage,
    @Inject(CommunityMediaStorage) private media: CommunityMediaStorage,
  ) {}
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  onApplicationBootstrap() {
    this.schedule(0);
  }
  private schedule(delay = 60000) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.cleanup().catch(() => this.schedule());
    }, delay);
    this.timer.unref();
  }
  onModuleDestroy() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  private async cleanup() {
    const jobs = await this.db.transact((q) => q("SELECT kind,path FROM media_cleanup LIMIT 100"));
    if (jobs.length === 100) this.schedule();
    for (const job of jobs) {
      try {
        await (job.kind === "avatar" ? this.avatars : this.media).remove(job.path);
        await this.db.transact((q) => q("DELETE FROM media_cleanup WHERE path=$1", [job.path]));
      } catch {
        this.schedule();
        console.warn("Media removal pending retry");
      }
    }
  }
  @Get() async account(@Req() req: Request) {
    const user = await this.auth.identity(req);
    const sessions = await this.auth.store.transact((tx) => tx.sessions(user.id));
    const owned = await this.db.transact((q) => ownerList(q, user.id));
    return {
      name: user.name,
      sessions: sessions.map(({ key, ...info }) => ({
        ...info,
        id: sessionId(key),
        current: key === current(req),
      })),
      owned: owned.map(({ id, name, members }) => ({ id, name, members })),
    };
  }
  @Post("revoke") async revoke(@Req() req: Request, @Body() body: unknown) {
    checkOrigin(req);
    const user = await this.auth.identity(req);
    const data = z
      .object({ id: z.union([z.literal("others"), z.string().regex(/^[a-f0-9]{64}$/)]) })
      .strict()
      .safeParse(body);
    if (!data.success) throw new HttpException("Sessão inválida.", 400);
    const keys = await this.auth.store.transact(async (tx) => {
      const sessions = await tx.sessions(user.id);
      if (!sessions.some((s) => s.key === current(req)))
        throw new HttpException("Entre novamente.", 401);
      const targets = sessions.filter(
        (s) =>
          s.key !== current(req) &&
          (data.data.id === "others" || sessionId(s.key) === data.data.id),
      );
      if (!targets.length && data.data.id !== "others")
        throw new HttpException("Sessão não encontrada.", 404);
      for (const t of targets) {
        await tx.remove(t.key);
        await tx.remove("claim:" + t.key.slice(8));
      }
      return targets.map((t) => t.key.slice(8));
    });
    keys.forEach((key) => this.auth.revoked.emit(key));
    return { count: keys.length };
  }
  @Post("delete") async erase(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    checkOrigin(req);
    const user = await this.auth.identity(req);
    const input = requestSchema.safeParse(body);
    if (!input.success) throw new HttpException("Confirme a exclusão digitando EXCLUIR.", 400);
    const id = user.id;
    const result = await this.db.transact(async (q) => {
      // All stores use the same database. Serialize session revocation with login and profile writes.
      const pg = !!process.env.DATABASE_URL;
      if (pg) await q("SELECT pg_advisory_xact_lock(93841572)");
      const keys = await q(
        "SELECT key,value FROM studio_security WHERE key LIKE 'session:%' AND " +
          (pg ? "(value::jsonb->>'id')" : "json_extract(value,'$.id')") +
          "=$1 AND expires>$2",
        [id, Date.now()],
      );
      const active = keys.find((s) => s.key === current(req));
      if (!active || !(JSON.parse(active.value).created > Date.now() - 600000))
        throw new HttpException(
          "Por segurança, entre novamente e confirme a exclusão em até 10 minutos.",
          403,
        );
      const groups = await ownerList(q, id);
      const memberships = await q("SELECT community_id FROM community_members WHERE user_id=$1", [
        id,
      ]);
      for (const g of groups) {
        const next = input.data.owners[g.id];
        if (
          g.members.length
            ? !g.members.some((m: { id: string }) => m.id === next)
            : next !== "delete"
        )
          throw new HttpException(
            "Confira a lista de comunidades e escolha os novos responsáveis.",
            409,
          );
        if (g.members.length) {
          await q("UPDATE communities SET owner_id=$1 WHERE id=$2", [next, g.id]);
          await q("DELETE FROM community_invites WHERE community_id=$1", [g.id]);
        } else {
          await q("UPDATE community_assets SET user_id=$1 WHERE community_id=$2", [id, g.id]);
          await removeEmptyGroup(q, g.id, g.room_id);
        }
      }
      const enqueue = async (kind: string, path?: string) => {
        if (path)
          await q("INSERT INTO media_cleanup VALUES($1,$2) ON CONFLICT(path) DO NOTHING", [
            path,
            kind,
          ]);
      };
      const avatar = (
        await q("SELECT value FROM studio_security WHERE key=$1", ["avatar:" + id])
      )[0];
      if (avatar) {
        const a = JSON.parse(avatar.value);
        await enqueue("avatar", a.still);
        await enqueue("avatar", a.animated);
      }
      const assets = await q("SELECT id,still,animated FROM community_assets WHERE user_id=$1", [
        id,
      ]);
      for (const a of assets) {
        await enqueue("community", a.still);
        await enqueue("community", a.animated);
        await q("UPDATE community_settings SET icon='' WHERE icon=$1", [a.id]);
        await q("UPDATE community_settings SET banner='' WHERE banner=$1", [a.id]);
        await q("DELETE FROM community_message_assets WHERE asset_id=$1", [a.id]);
      }
      await q("DELETE FROM community_assets WHERE user_id=$1", [id]);
      for (const t of ["community_message_assets", "community_reactions"])
        await q(
          "DELETE FROM " +
            t +
            " WHERE message_id IN (SELECT id FROM community_messages WHERE user_id=$1)",
          [id],
        );
      for (const t of [
        "community_messages",
        "community_members",
        "community_member_roles",
        "community_reactions",
        "public_names",
        "public_guests",
      ])
        await q("DELETE FROM " + t + " WHERE user_id=$1", [id]);
      await q("UPDATE community_bans SET name='Conta excluída',reason='' WHERE user_id=$1", [id]);
      await q("UPDATE community_bans SET actor_id='deleted' WHERE actor_id=$1", [id]);
      for (const k of keys) {
        await q("DELETE FROM studio_security WHERE key=$1", [k.key]);
        await q("DELETE FROM studio_security WHERE key=$1", ["claim:" + k.key.slice(8)]);
      }
      for (const prefix of ["profile-name:", "avatar:"])
        await q("DELETE FROM studio_security WHERE key=$1", [prefix + id]);
      return { keys, memberships };
    });
    res.clearCookie(cookieName(), {
      httpOnly: true,
      path: "/",
      secure: publicMode(),
      sameSite: "lax",
    });
    result.keys.forEach((k) => this.auth.revoked.emit(k.key.slice(8)));
    for (const g of result.memberships)
      void this.communities.notify(g.community_id).catch(() => {});
    this.communities.events.emit("central");
    await this.cleanup().catch(() => this.schedule());
    return { ok: true };
  }
}
