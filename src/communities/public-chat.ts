import {
  Controller,
  Get,
  Post,
  Req,
  Res,
  Body,
  Inject,
  HttpException,
  Query,
  Header,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthService, checkOrigin, cookie, digest, publicMode } from "../security/auth-service";
import { CommunityStore, type Query as Sql } from "./community-store";
import { CommunityService } from "./community-service";

const central = [
  "boas-vindas",
  "geral",
  "programação",
  "design",
  "mostre-seu-projeto",
  "bugs-e-sugestões",
].map((name) => ({
  id: "central-" + name,
  name,
  community: "Zuno Central",
  community_id: "",
  since: "",
}));
const guestKey = () => (publicMode() ? "__Host-zuno_guest" : "zuno_guest");
const hash = (req: Request) => digest(cookie(req, guestKey()));
const actions = z.union([
  z
    .object({ content: z.string().trim().min(1).max(500), replyId: z.string().uuid().optional() })
    .strict(),
  z
    .object({ messageId: z.string().uuid(), emoji: z.enum(["👍", "❤️", "😂", "🚀", "✨", "🔥"]) })
    .strict(),
]);
const link =
  /(?:https?:|www\.|:\/\/|[\p{L}\d-]+[.。]\s*[\p{L}]{2,}|\d+\.\d+\.\d+\.\d+|@everyone|@here)/iu;
async function guest(q: Sql, req: Request) {
  return (
    await q("SELECT user_id AS id,name FROM public_guests WHERE hash=$1 AND expires>$2", [
      hash(req),
      Date.now(),
    ])
  )[0];
}
@Controller("auth/public-chat")
export class PublicChat {
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(CommunityStore) private store: CommunityStore,
    @Inject(CommunityService) private service: CommunityService,
  ) {}
  private async account(req: Request) {
    try {
      return await this.auth.identity(req);
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === 401) return null;
      throw e;
    }
  }
  @Post("guest")
  async start(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    checkOrigin(req);
    const result = z
      .object({
        name: z
          .string()
          .trim()
          .min(2)
          .max(24)
          .regex(/^[\p{L}\d_ -]+$/u),
      })
      .strict()
      .safeParse(body);
    if (!result.success || /admin|moderador|zuno|suporte/i.test(result.data.name.normalize("NFKC")))
      throw new HttpException("Escolha outro apelido com 2 a 24 letras, espaços ou números.", 400);
    if (await this.account(req)) throw new HttpException("Você já está conectado.", 409);
    await this.auth.limit("guest-create:" + digest(req.ip || "local"), 12, 3600000);
    const token = randomBytes(32).toString("hex"),
      ttl = 86400000;
    await this.store.transact(async (q) => {
      await q("DELETE FROM public_guests WHERE expires<=$1", [Date.now()]);
      if (await guest(q, req))
        throw new HttpException("Já existe uma sessão neste navegador.", 409);
      await q("INSERT INTO public_guests VALUES($1,$2,$3,$4)", [
        digest(token),
        "guest:" + randomUUID(),
        result.data.name,
        Date.now() + ttl,
      ]);
    });
    res.cookie(guestKey(), token, {
      httpOnly: true,
      sameSite: "lax",
      secure: publicMode(),
      path: "/",
      maxAge: ttl,
    });
    return { ok: true };
  }
  @Post("claim")
  async claim(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    checkOrigin(req);
    const user = await this.auth.identity(req);
    const name = await this.store.transact(async (q) => {
      const old = await guest(q, req);
      if (!old) throw new HttpException("Sessão expirada.", 401);
      await q("DELETE FROM public_guests WHERE hash=$1", [hash(req)]);
      await q("UPDATE community_messages SET user_id=$1 WHERE user_id=$2", [user.id, old.id]);
      await q(
        "INSERT INTO community_reactions SELECT message_id,$1,emoji FROM community_reactions WHERE user_id=$2 ON CONFLICT DO NOTHING",
        [user.id, old.id],
      );
      await q("DELETE FROM community_reactions WHERE user_id=$1", [old.id]);
      await q("DELETE FROM public_names WHERE user_id=$1", [old.id]);
      await q(
        "INSERT INTO public_names VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name",
        [user.id, old.name],
      );
      return old.name;
    });
    res.clearCookie(guestKey(), { path: "/", secure: publicMode() });
    return this.service.rename(user, { name });
  }
  @Get()
  @Header("Cache-Control", "private, no-store")
  read(@Req() req: Request, @Query("channel") channel: string) {
    return this.run(req, channel);
  }
  @Post()
  async write(@Req() req: Request, @Query("channel") channel: string, @Body() body: unknown) {
    checkOrigin(req);
    const result = actions.safeParse(body);
    if (!result.success)
      throw new HttpException("Envie apenas texto de até 500 caracteres ou uma reação.", 400);
    if (
      "content" in result.data &&
      link.test(result.data.content.normalize("NFKC").replace(/\p{Cf}/gu, ""))
    )
      throw new HttpException("Links e menções em massa não são permitidos na Central.", 400);
    await this.auth.limit("public-ip:" + digest(req.ip || "local"), 90, 60000);
    return this.run(req, channel, result.data);
  }
  private async run(req: Request, id: string, action?: z.infer<typeof actions>) {
    const account = await this.account(req);
    if (action) await this.auth.limit("public-post:" + (account?.id || hash(req)), 15, 60000);
    let notify = "";
    const view = await this.store.transact(async (q) => {
      const visitor = await guest(q, req),
        user = account || visitor;
      if (!user) throw new HttpException("Escolha seu apelido para entrar.", 401);
      const channels = central.concat(
        await q(
          "SELECT c.id,c.name,c.community_id,g.name AS community,p.since FROM public_channels p JOIN community_channels c ON c.id=p.channel_id JOIN communities g ON g.id=c.community_id LEFT JOIN community_channel_access a ON a.channel_id=c.id LEFT JOIN community_bans b ON b.community_id=g.id AND b.user_id=$1 WHERE a.channel_id IS NULL AND b.user_id IS NULL ORDER BY g.name,c.name",
          [user.id],
        ),
      );
      const channel = channels.find((c) => c.id === id);
      if (!channel) throw new HttpException("Canal indisponível.", 403);
      if (action) {
        notify = channel.community_id;
        const targetId = "content" in action ? action.replyId : action.messageId;
        const target =
          targetId &&
          (
            await q(
              "SELECT content FROM community_messages WHERE id=$1 AND channel_id=$2 AND created_at>$3",
              [targetId, id, channel.since],
            )
          )[0];
        if (targetId && !target) throw new HttpException("Mensagem indisponível.", 404);
        if ("content" in action) {
          if (
            (
              await q(
                "SELECT id FROM community_messages WHERE user_id=$1 AND content=$2 AND created_at>$3 LIMIT 1",
                [user.id, action.content, new Date(Date.now() - 30000).toISOString()],
              )
            ).length
          )
            throw new HttpException("Aguarde antes de repetir essa mensagem.", 429);
          await q(
            "INSERT INTO public_names VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name",
            [user.id, user.name],
          );
          await q(
            "INSERT INTO community_messages(id,channel_id,user_id,content,reply,created_at) VALUES($1,$2,$3,$4,$5,$6)",
            [
              randomUUID(),
              id,
              user.id,
              action.content,
              target ? target.content.slice(0, 160) : "",
              new Date().toISOString(),
            ],
          );
        } else {
          const args = [action.messageId, user.id, action.emoji],
            where = " FROM community_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3";
          if ((await q("SELECT emoji" + where, args)).length) await q("DELETE" + where, args);
          else await q("INSERT INTO community_reactions VALUES($1,$2,$3)", args);
        }
      }
      const rows = await q(
        "SELECT m.id,m.content,m.created_at,m.user_id,m.reply,n.name AS nickname,b.name FROM community_messages m LEFT JOIN public_names n ON n.user_id=m.user_id LEFT JOIN community_members b ON b.user_id=m.user_id AND b.community_id=$1 WHERE m.channel_id=$2 AND m.created_at>$3 ORDER BY m.created_at DESC,m.id DESC LIMIT 50",
        [channel.community_id, id, channel.since],
      );
      const reactions = await q(
        "SELECT message_id,emoji,count(*) AS total,max(CASE WHEN user_id=$1 THEN 1 ELSE 0 END) AS mine FROM community_reactions WHERE message_id IN (SELECT id FROM community_messages WHERE channel_id=$2 AND created_at>$3 ORDER BY created_at DESC,id DESC LIMIT 50) GROUP BY message_id,emoji",
        [user.id, id, channel.since],
      );
      return {
        name: user.name,
        guest: !account,
        claim: account ? visitor?.name : undefined,
        channels: channels.map(({ id, name, community }) => ({ id, name, community })),
        messages: rows.reverse().map((m) => ({
          id: m.id,
          name: m.name || m.nickname || "Participante",
          guest: m.user_id.startsWith("guest:"),
          mine: m.user_id === user.id,
          content: m.content || "Anexo restrito",
          time: m.created_at,
          // A member may have quoted text from before the channel was opened.
          reply:
            m.reply && rows.some((other) => other.id !== m.id && other.content.startsWith(m.reply))
              ? m.reply
              : "",
          reactions: reactions.filter((r) => r.message_id === m.id),
        })),
      };
    });
    if (notify) await this.service.notify(notify, id);
    return view;
  }
}
