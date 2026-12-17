import { central, publicChannels, checkGuestText } from "./public-chat";
import { CommunityManagement, assetView } from "./community-management";
import { access, channelAccess, setChannelAccess } from "./community-permissions";
import { HttpException, Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { CommunityStore, type Query } from "./community-store";
import { digest, type Identity } from "../security/auth-service";
import { RoomService } from "../rooms/room-service";
import { ProfileService } from "../media/profile-service";

const groupSchema = z
  .object({
    name: z.string().trim().min(3).max(40),
    description: z.string().trim().max(140).default(""),
  })
  .strict();
const channelSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(32),
    description: z.string().trim().max(140).default(""),
    guests: z.boolean().default(false),
    private: z.boolean().default(false),
    allowedRoleIds: z.array(z.string().uuid()).max(20).default([]),
  })
  .strict();
const messageSchema = z
  .object({
    id: z.string().uuid(),
    content: z.string().trim().max(4000),
    attachmentId: z.string().uuid().optional(),
    reply: z.string().max(180).default(""),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpException("Dados inválidos ou acima do limite permitido.", 400);
  return r.data;
}
@Injectable()
export class CommunityService implements OnModuleDestroy {
  readonly events = new EventEmitter();
  constructor(
    @Inject(CommunityStore) private store: CommunityStore,
    @Inject(RoomService) private rooms: RoomService,
    @Inject(ProfileService) private profiles: ProfileService,
    @Inject(CommunityManagement) private management: CommunityManagement,
  ) {
    this.unsubscribeProfile = profiles.subscribe((userId) => {
      void this.profileChanged(userId).catch(() => {});
    });
  }
  private unsubscribeProfile: () => void;
  onModuleDestroy() {
    this.unsubscribeProfile();
  }
  private async profileChanged(userId: string) {
    const groups = await this.store.transact((q) =>
      q("SELECT community_id FROM community_members WHERE user_id=$1", [userId]),
    );
    for (const group of groups) await this.notify(group.community_id);
  }
  private async member(q: Query, id: string, user: Identity, owner = false) {
    const row = (
      await q(
        "SELECT c.* FROM communities c JOIN community_members m ON m.community_id=c.id WHERE c.id=$1 AND m.user_id=$2",
        [id, user.id],
      )
    )[0];
    if (!row) throw new HttpException("Comunidade não encontrada ou acesso não autorizado.", 404);
    if (owner && row.owner_id !== user.id)
      throw new HttpException(
        "Somente quem criou a comunidade pode gerenciar canais e convites.",
        403,
      );
    return row;
  }
  private async channel(q: Query, id: string, user: Identity) {
    if (central.some((c) => c.id === id))
      return { community_id: "central", since: "", publicView: true };
    if (user.id.startsWith("guest:") || id.startsWith("open-")) {
      const row = (await publicChannels(q, user.id)).find((c) => "open-" + c.id === id);
      if (!row) throw new HttpException("Canal indisponível.", 404);
      return { ...row, publicView: true };
    }
    return channelAccess(q, id, user);
  }
  private async visibleChannels(q: Query, id: string, user: Identity) {
    const channels = await q(
      "SELECT id FROM community_channels WHERE community_id=$1 ORDER BY name,id",
      [id],
    );
    const visible = [];
    for (const ch of channels) {
      try {
        visible.push(await channelAccess(q, ch.id, user));
      } catch (e) {
        if (!(e instanceof HttpException) || e.getStatus() !== 404) throw e;
      }
    }
    return visible;
  }
  async notify(id: string, channelId?: string) {
    if (id === "central") {
      this.events.emit("central");
      return;
    }
    const users = await this.store.transact(async (q) => {
      const members = await q("SELECT user_id FROM community_members WHERE community_id=$1", [id]);
      if (
        channelId &&
        (await q("SELECT since FROM public_channels WHERE channel_id=$1", [channelId])).length
      )
        this.events.emit("central");
      if (!channelId) return members;
      const visible = [];
      for (const m of members) {
        try {
          await channelAccess(q, channelId, { id: m.user_id, name: "" });
          visible.push(m);
        } catch (e) {
          if (!(e instanceof HttpException) || e.getStatus() !== 404) throw e;
        }
      }
      return visible;
    });
    this.events.emit(
      "changed",
      users.map((u) => u.user_id),
      { communityId: id, channelId },
    );
  }
  async claim(old: string, user: Identity) {
    await this.store.transact(async (q) => {
      await q("UPDATE community_messages SET user_id=$1 WHERE user_id=$2", [user.id, old]);
      await q(
        "INSERT INTO community_reactions SELECT message_id,$1,emoji FROM community_reactions WHERE user_id=$2 ON CONFLICT DO NOTHING",
        [user.id, old],
      );
      await q("DELETE FROM community_reactions WHERE user_id=$1", [old]);
      await q("DELETE FROM public_names WHERE user_id=$1", [old]);
      await q(
        "INSERT INTO public_names VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name",
        [user.id, user.name],
      );
    });
    this.events.emit("central");
  }
  readonly online = new Map<string, Identity>();
  async centralGroup(user: Identity) {
    const extra = await this.store.transact((q) => publicChannels(q, user.id));
    const participants = [
      ...new Map([...this.online.values(), user].map((u) => [u.id, u])).values(),
    ]
      .slice(0, 100)
      .map((u) => ({ id: u.id === user.id ? user.id : digest(u.id), name: u.name, avatar: null }));
    return {
      id: "central",
      name: "Zuno Central",
      initials: "ZC",
      category: "Pública",
      description: "Converse, desenhe e programe com a comunidade.",
      color: "ocean",
      shared: true,
      members: "",
      permissions: [],
      participants,
      channels: [
        ...central.map((c) => ({
          id: c.id,
          name: c.name,
          description: "Canal público da Zuno Central",
          guests: true,
        })),
        ...extra.map((c) => ({
          id: "open-" + c.id,
          name: c.community + " · " + c.name,
          description: "Conversa pública · voz e Studio da Zuno Central",
          guests: true,
        })),
      ],
    };
  }
  async list(user: Identity) {
    const groups = await this.store.transact(async (q) => {
      const rows = await q(
        "SELECT c.id,c.name,c.description,c.owner_id FROM communities c JOIN community_members m ON m.community_id=c.id WHERE m.user_id=$1 ORDER BY c.name,c.id",
        [user.id],
      );
      return Promise.all(
        rows.map(async (c) => ({
          ...(await this.management.describe(q, c.id, user, c.owner_id)),
          id: c.id,
          name: c.name,
          description: c.description,
          ownerId: c.owner_id,
          shared: true,
          initials: c.name.slice(0, 2),
          category: "Comunidade",
          color: "violet",
          members: "",
          participants: await q(
            "SELECT user_id AS id,name FROM community_members WHERE community_id=$1 ORDER BY name,user_id",
            [c.id],
          ),
          channels: await this.visibleChannels(q, c.id, user),
        })),
      );
    });
    const avatars = new Map<string, Awaited<ReturnType<ProfileService["avatar"]>>>();
    for (const group of groups)
      for (const member of group.participants) {
        if (!avatars.has(member.id)) avatars.set(member.id, await this.profiles.avatar(member.id));
      }
    return groups.map((group) => ({
      ...group,
      participants: group.participants.map((member) => ({
        ...member,
        avatar: avatars.get(member.id),
      })),
    }));
  }
  async create(user: Identity, input: unknown) {
    const value = parse(groupSchema, input);
    const id = randomUUID();
    // Room creation happens outside the community transaction to keep the stores independent.
    const counts = await this.store.transact((q) =>
      q("SELECT id FROM communities WHERE owner_id=$1", [user.id]),
    );
    if (counts.length >= 20)
      throw new HttpException("Limite de 20 comunidades criadas por conta.", 409);
    const room = await this.rooms.create({ title: `${value.name} · Studio`, challengeId: "free" });
    await this.store.transact(async (q) => {
      await q("INSERT INTO communities VALUES($1,$2,$3,$4,$5,$6)", [
        id,
        value.name,
        value.description,
        user.id,
        room.room.id,
        room.token,
      ]);
      await q("INSERT INTO community_members VALUES($1,$2,$3)", [id, user.id, user.name]);
      await q("INSERT INTO community_channels VALUES($1,$2,$3,$4)", [
        randomUUID(),
        id,
        "geral",
        "Converse com sua comunidade.",
      ]);
    });
    await this.notify(id);
    return { id };
  }
  async invite(user: Identity, id: string) {
    const token = randomBytes(24).toString("hex");
    const expiresAt = Date.now() + 7 * 86400000;
    await this.store.transact(async (q) => {
      await access(q, id, user, "inviteMembers");
      await q("DELETE FROM community_invites WHERE expires < $1", [Date.now()]);
      await q("INSERT INTO community_invites VALUES($1,$2,$3,$4)", [
        digest(token),
        id,
        expiresAt,
        0,
      ]);
    });
    return { token, expiresAt };
  }
  async join(user: Identity, token: unknown) {
    if (typeof token !== "string" || !/^[a-f0-9]{48}$/.test(token))
      throw new HttpException("Convite inválido.", 400);
    const id = await this.store.transact(async (q) => {
      const invite = (await q("SELECT * FROM community_invites WHERE hash=$1", [digest(token)]))[0];
      if (!invite || Number(invite.expires) < Date.now() || invite.uses >= 100)
        throw new HttpException("Convite expirado ou indisponível.", 404);
      if (
        (
          await q("SELECT user_id FROM community_bans WHERE community_id=$1 AND user_id=$2", [
            invite.community_id,
            user.id,
          ])
        ).length
      )
        throw new HttpException("Você está banido desta comunidade.", 403);
      const members = await q("SELECT user_id FROM community_members WHERE community_id=$1", [
        invite.community_id,
      ]);
      if (!members.some((m) => m.user_id === user.id)) {
        if (members.length >= 100)
          throw new HttpException("Esta comunidade atingiu 100 participantes.", 409);
        const own = await q("SELECT community_id FROM community_members WHERE user_id=$1", [
          user.id,
        ]);
        if (own.length >= 50) throw new HttpException("Limite de 50 comunidades por conta.", 409);
        await q("INSERT INTO community_members VALUES($1,$2,$3)", [
          invite.community_id,
          user.id,
          user.name,
        ]);
        await q("UPDATE community_invites SET uses=uses+1 WHERE hash=$1", [digest(token)]);
      }
      return invite.community_id as string;
    });
    await this.notify(id);
    return { id };
  }
  async createChannel(user: Identity, id: string, input: unknown) {
    const value = parse(channelSchema, input),
      channelId = randomUUID();
    await this.store.transact(async (q) => {
      await access(q, id, user, "manageChannels");
      const channels = await q("SELECT name FROM community_channels WHERE community_id=$1", [id]);
      if (channels.length >= 50 || channels.some((c) => c.name === value.name))
        throw new HttpException("Nome repetido ou limite de 50 canais atingido.", 409);
      await q("INSERT INTO community_channels VALUES($1,$2,$3,$4)", [
        channelId,
        id,
        value.name,
        value.description,
      ]);
      await setChannelAccess(q, id, channelId, value);
    });
    await this.notify(id);
    return { id: channelId };
  }
  async history(user: Identity, channelId: string, before?: string) {
    const rows = await this.store.transact(async (q) => {
      const channel = await this.channel(q, channelId, user);
      const since = channel.since || "";
      if (channel.publicView && channel.id) channelId = channel.id;
      // Fixed-width timestamp + UUID gives stable ordering, including simultaneous sends.
      let cursor: any;
      if (before)
        cursor = (
          await q("SELECT * FROM community_messages WHERE id=$1 AND channel_id=$2", [
            before,
            channelId,
          ])
        )[0];
      if (before && (!cursor || cursor.created_at <= since))
        throw new HttpException("Cursor inválido.", 400);
      const rows = cursor
        ? await q(
            "SELECT * FROM community_messages WHERE channel_id=$1 AND (created_at < $2 OR (created_at=$3 AND id < $4)) AND created_at>$5 ORDER BY created_at DESC,id DESC LIMIT 51",
            [channelId, cursor.created_at, cursor.created_at, cursor.id, since],
          )
        : await q(
            "SELECT * FROM community_messages WHERE channel_id=$1 AND created_at>$2 ORDER BY created_at DESC,id DESC LIMIT 51",
            [channelId, since],
          );
      const names = await q(
        "SELECT user_id,name FROM community_members WHERE community_id=(SELECT community_id FROM community_channels WHERE id=$1)",
        [channelId],
      );
      const page = rows.slice(0, 50);
      const ids = page.map((m) => m.id);
      const placeholders = ids.map((_, index) => "$" + (index + 1)).join(",");
      const reactions = ids.length
        ? await q(
            "SELECT message_id,user_id,emoji FROM community_reactions WHERE message_id IN (" +
              placeholders +
              ")",
            ids,
          )
        : [];
      const assets =
        ids.length && !channel.publicView
          ? await q(
              "SELECT m.message_id,a.id,a.name,a.kind,a.animated FROM community_assets a JOIN community_message_assets m ON m.asset_id=a.id WHERE m.message_id IN (" +
                placeholders +
                ")",
              ids,
            )
          : [];
      const authors = ids.length
        ? await q(
            "SELECT user_id,name FROM public_names WHERE user_id IN (" + placeholders + ")",
            page.map((m) => m.user_id),
          )
        : [];
      return {
        publicView: !!channel.publicView,
        more: rows.length > 50,
        rows: page.map((m) => ({
          ...m,
          reply:
            since &&
            !rows.some(
              (r) => r.id !== m.id && r.content.startsWith(m.reply.replace(/^[^:]{1,32}: /, "")),
            )
              ? ""
              : m.reply,
          content: m.content || (channel.publicView ? "Anexo restrito" : ""),
          attachment: assets.find((asset) => asset.message_id === m.id),
          author: m.user_id.startsWith("guest:")
            ? "Visitante"
            : names.find((n) => n.user_id === m.user_id)?.name ||
              authors.find((n) => n.user_id === m.user_id)?.name ||
              "Participante",
          reactions: reactions.filter((r) => r.message_id === m.id),
        })),
      };
    });
    const avatars = new Map<string, unknown>();
    for (const id of new Set(rows.rows.map((m) => m.user_id)))
      if (!id.startsWith("guest:")) avatars.set(id, await this.profiles.avatar(id));
    return {
      hasMore: rows.more,
      messages: rows.rows.reverse().map((m) => ({
        id: m.id,
        author: m.author,
        userId: rows.publicView && m.user_id !== user.id ? digest(m.user_id) : m.user_id,
        avatar: 0,
        profileAvatar: avatars.get(m.user_id),
        own: m.user_id === user.id,
        content: m.content,
        attachment: m.attachment ? assetView(m.attachment) : undefined,
        reply: m.reply || undefined,
        createdAt: m.created_at,
        time: new Date(m.created_at).toISOString(),
        edited: !!m.edited,
        reactions: Object.fromEntries(
          [...new Set<string>(m.reactions.map((r: any) => r.emoji))].map((emoji) => [
            emoji,
            {
              count: m.reactions.filter((r: any) => r.emoji === emoji).length,
              selected: m.reactions.some((r: any) => r.emoji === emoji && r.user_id === user.id),
            },
          ]),
        ),
      })),
    };
  }
  async send(user: Identity, channelId: string, input: unknown) {
    const value = parse(messageSchema, input);
    if (user.id.startsWith("guest:")) {
      if (value.attachmentId) throw new HttpException("Entre para enviar anexos.", 403);
      checkGuestText(value.content);
      if (value.reply) checkGuestText(value.reply);
    }
    if (!value.content && !value.attachmentId)
      throw new HttpException("Escreva uma mensagem ou envie uma imagem.", 400);
    const id = await this.store.transact(async (q) => {
      const channel = await this.channel(q, channelId, user);
      if (channel.publicView) {
        if (value.attachmentId) throw new HttpException("Este canal aceita apenas texto.", 400);
        if (channel.id) channelId = channel.id;
        if (
          user.id.startsWith("guest:") &&
          (
            await q(
              "SELECT id FROM community_messages WHERE user_id=$1 AND content=$2 AND created_at>$3 AND id<>$4 LIMIT 1",
              [user.id, value.content, new Date(Date.now() - 30000).toISOString(), value.id],
            )
          ).length
        )
          throw new HttpException("Aguarde antes de repetir essa mensagem.", 429);
        await q(
          "INSERT INTO public_names VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name",
          [user.id, user.name],
        );
      }
      const existing = (await q("SELECT * FROM community_messages WHERE id=$1", [value.id]))[0];
      if (existing) {
        if (existing.user_id !== user.id || existing.channel_id !== channelId)
          throw new HttpException("Identificador já utilizado.", 409);
        return channel.community_id;
      }
      if (value.attachmentId) {
        const asset = (
          await q(
            "SELECT id FROM community_assets WHERE id=$1 AND community_id=$2 AND user_id=$3 AND kind='attachment'",
            [value.attachmentId, channel.community_id, user.id],
          )
        )[0];
        if (!asset) throw new HttpException("Anexo inválido ou de outro participante.", 400);
        if (
          (
            await q("SELECT message_id FROM community_message_assets WHERE asset_id=$1", [
              value.attachmentId,
            ])
          ).length
        )
          throw new HttpException("Este anexo já foi enviado.", 409);
        await q("INSERT INTO community_message_assets VALUES($1,$2)", [
          value.id,
          value.attachmentId,
        ]);
      }
      await q(
        "INSERT INTO community_messages(id,channel_id,user_id,content,reply,created_at) VALUES($1,$2,$3,$4,$5,$6)",
        [value.id, channelId, user.id, value.content, value.reply, new Date().toISOString()],
      );
      return channel.community_id;
    });
    await this.notify(id, channelId);
    return { id: value.id };
  }
  async modify(user: Identity, channelId: string, messageId: string, action: string, input: any) {
    const id = await this.store.transact(async (q) => {
      const channel = await this.channel(q, channelId, user);
      if (channel.publicView && channel.id) channelId = channel.id;
      if (action === "edit" && user.id.startsWith("guest:")) checkGuestText(input?.content);
      const m = (
        await q("SELECT * FROM community_messages WHERE id=$1 AND channel_id=$2", [
          messageId,
          channelId,
        ])
      )[0];
      if (!m || m.created_at <= (channel.since || ""))
        throw new HttpException("Mensagem não encontrada.", 404);
      if (action === "reaction") {
        const emoji = parse(z.enum(["💜", "✨", "🔥", "🪐", "👏", "🌱"]), input?.emoji);
        const old = await q(
          "SELECT emoji FROM community_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3",
          [messageId, user.id, emoji],
        );
        if (old.length)
          await q(
            "DELETE FROM community_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3",
            [messageId, user.id, emoji],
          );
        else
          await q("INSERT INTO community_reactions VALUES($1,$2,$3)", [messageId, user.id, emoji]);
      } else {
        if (m.user_id !== user.id) {
          if (action === "delete") await access(q, channel.community_id, user, "manageMessages");
          else throw new HttpException("Você só pode editar suas próprias mensagens.", 403);
        }
        if (action === "edit")
          await q("UPDATE community_messages SET content=$1,edited=1 WHERE id=$2", [
            parse(z.string().trim().min(1).max(4000), input?.content),
            messageId,
          ]);
        else {
          await q("DELETE FROM community_message_assets WHERE message_id=$1", [messageId]);
          await q("DELETE FROM community_reactions WHERE message_id=$1", [messageId]);
          await q("DELETE FROM community_messages WHERE id=$1", [messageId]);
        }
      }
      return channel.community_id;
    });
    await this.notify(id, channelId);
    return { ok: true };
  }
  private starting?: Promise<{ room_id: string; room_token: string }>;
  private async centralRoom() {
    const read = () =>
      this.store.transact(
        async (q) =>
          (await q("SELECT room_id,room_token FROM central_studio WHERE id='central'"))[0],
      );
    const found = await read();
    if (found) return found;
    const { room, token } = await this.rooms.create({
      title: "Zuno Central · Studio público",
      challengeId: "free",
    });
    await this.store.transact((q) =>
      q("INSERT INTO central_studio VALUES('central',$1,$2) ON CONFLICT(id) DO NOTHING", [
        room.id,
        token,
      ]),
    );
    return read();
  }
  async studio(user: Identity, id: string) {
    if (id === "central") {
      const c = await (this.starting ??= this.centralRoom().finally(() => {
        this.starting = undefined;
      }));
      return { room: await this.rooms.read(c.room_id, c.room_token), token: c.room_token };
    }
    if (user.id.startsWith("guest:"))
      throw new HttpException("Entre para acessar esta comunidade.", 403);
    const c = await this.store.transact((q) => this.member(q, id, user));
    return { room: await this.rooms.read(c.room_id, c.room_token), token: c.room_token };
  }
  async rename(user: Identity, input: any) {
    const name = parse(z.string().trim().min(2).max(32), input?.name);
    await this.profiles.rename(user.id, name);
    const ids = await this.store.transact(async (q) => {
      await q("UPDATE community_members SET name=$1 WHERE user_id=$2", [name, user.id]);
      return q("SELECT community_id FROM community_members WHERE user_id=$1", [user.id]);
    });
    for (const c of ids) await this.notify(c.community_id);
    return { ok: true };
  }
}
