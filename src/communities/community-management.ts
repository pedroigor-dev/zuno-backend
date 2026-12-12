import { RoomService } from "../rooms/room-service";
import { HttpException, Inject, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CommunityStore, type Query } from "./community-store";
import { access, channelAccess, setChannelAccess, permissions } from "./community-permissions";
import { CommunityRoomAccess } from "./community-room-access";
import type { Identity } from "../security/auth-service";
import { CommunityMediaStorage } from "../media/avatar-storage";
import { encodeCommunityMedia } from "./encode-community-media";

function valid<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpException("Confira os campos e limites informados.", 400);
  return result.data;
}
export function assetView(a: any) {
  return { id: a.id, name: a.name, kind: a.kind, animated: !!a.animated };
}
@Injectable()
export class CommunityManagement {
  private processing = 0;
  constructor(
    @Inject(CommunityStore) private store: CommunityStore,
    @Inject(RoomService) private rooms: RoomService,
    @Inject(CommunityMediaStorage) private storage: CommunityMediaStorage,
    @Inject(CommunityRoomAccess) private roomAccess: CommunityRoomAccess,
  ) {}

  async describe(q: Query, id: string, user: Identity, owner: string) {
    const roles = (
      await q("SELECT * FROM community_roles WHERE community_id=$1 ORDER BY name,id", [id])
    ).map((r) => ({ ...r, permissions: JSON.parse(r.permissions) }));
    const assignments = await q(
      "SELECT m.role_id,m.user_id FROM community_member_roles m JOIN community_roles r ON r.id=m.role_id WHERE r.community_id=$1",
      [id],
    );
    const settings = (await q("SELECT * FROM community_settings WHERE community_id=$1", [id]))[0];
    const assets = await q(
      "SELECT id,name,kind,animated FROM community_assets WHERE community_id=$1 AND kind <> 'attachment'",
      [id],
    );
    return {
      roles,
      assignments,
      permissions:
        owner === user.id
          ? [...permissions]
          : [
              ...new Set(
                roles
                  .filter((r) =>
                    assignments.some((a) => a.role_id === r.id && a.user_id === user.id),
                  )
                  .flatMap((r) => r.permissions),
              ),
            ],
      icon: assets.find((a) => a.id === settings?.icon)
        ? assetView(assets.find((a) => a.id === settings.icon))
        : null,
      banner: assets.find((a) => a.id === settings?.banner)
        ? assetView(assets.find((a) => a.id === settings.banner))
        : null,
      emojis: assets.filter((a) => a.kind === "emoji").map(assetView),
    };
  }
  async settings(user: Identity, id: string, input: unknown) {
    const v = valid(
      z
        .object({ name: z.string().trim().min(3).max(40), description: z.string().trim().max(140) })
        .strict(),
      input,
    );
    const community = await this.store.transact(async (q) => {
      const c = await access(q, id, user, "manageCommunity");
      await q("UPDATE communities SET name=$1,description=$2 WHERE id=$3", [
        v.name,
        v.description,
        id,
      ]);
      return c;
    });
    await this.rooms.rename(community.room_id, community.room_token, `${v.name} · Studio`);
    return { ok: true };
  }
  async role(user: Identity, id: string, roleId: string | undefined, input: unknown) {
    const v = valid(
      z
        .object({
          name: z.string().trim().min(2).max(32),
          color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
          permissions: z.array(z.enum(permissions)).max(permissions.length),
        })
        .strict(),
      input,
    );
    const key = roleId || randomUUID();
    await this.store.transact(async (q) => {
      await access(q, id, user, "owner");
      const roles = await q("SELECT id FROM community_roles WHERE community_id=$1", [id]);
      if (roleId && !roles.some((r) => r.id === roleId))
        throw new HttpException("Cargo não encontrado.", 404);
      if (!roleId && roles.length >= 20) throw new HttpException("Limite de 20 cargos.", 409);
      if (roleId)
        await q("UPDATE community_roles SET name=$1,color=$2,permissions=$3 WHERE id=$4", [
          v.name,
          v.color,
          JSON.stringify(v.permissions),
          key,
        ]);
      else
        await q("INSERT INTO community_roles VALUES($1,$2,$3,$4,$5)", [
          key,
          id,
          v.name,
          v.color,
          JSON.stringify(v.permissions),
        ]);
    });
    return { id: key };
  }
  async removeRole(user: Identity, id: string, roleId: string) {
    await this.store.transact(async (q) => {
      await access(q, id, user, "owner");
      if (
        !(await q("SELECT id FROM community_roles WHERE id=$1 AND community_id=$2", [roleId, id]))
          .length
      )
        throw new HttpException("Cargo não encontrado.", 404);
      await q("DELETE FROM community_member_roles WHERE role_id=$1", [roleId]);
      await q("DELETE FROM community_roles WHERE id=$1", [roleId]);
    });
    return { ok: true };
  }
  async assign(user: Identity, id: string, target: string, input: unknown) {
    const v = valid(z.object({ roles: z.array(z.string().uuid()).max(20) }).strict(), input);
    await this.store.transact(async (q) => {
      const c = await access(q, id, user, "owner");
      if (target === c.owner_id) throw new HttpException("O dono já tem todas as permissões.", 400);
      if (
        !(
          await q("SELECT user_id FROM community_members WHERE community_id=$1 AND user_id=$2", [
            id,
            target,
          ])
        ).length
      )
        throw new HttpException("Participante não encontrado.", 404);
      const roles = await q("SELECT id FROM community_roles WHERE community_id=$1", [id]);
      if (v.roles.some((r) => !roles.some((a) => a.id === r)))
        throw new HttpException("Cargo de outra comunidade ou inexistente.", 400);
      for (const r of roles)
        await q("DELETE FROM community_member_roles WHERE role_id=$1 AND user_id=$2", [
          r.id,
          target,
        ]);
      for (const r of new Set(v.roles))
        await q("INSERT INTO community_member_roles VALUES($1,$2)", [r, target]);
    });
    return { ok: true };
  }
  async channel(user: Identity, id: string, channelId: string, input: unknown, remove = false) {
    const v = remove
      ? null
      : valid(
          z
            .object({
              name: z
                .string()
                .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
                .max(32),
              description: z.string().trim().max(140),
              guests: z.boolean().optional(),
              private: z.boolean().optional(),
              allowedRoleIds: z.array(z.string().uuid()).max(20).optional(),
            })
            .strict(),
          input,
        );
    await this.store.transact(async (q) => {
      await access(q, id, user, "manageChannels");
      const channels = await q("SELECT id,name FROM community_channels WHERE community_id=$1", [
        id,
      ]);
      if (!channels.some((c) => c.id === channelId))
        throw new HttpException("Canal não encontrado.", 404);
      if (remove) {
        if (channels.length === 1)
          throw new HttpException("Mantenha pelo menos um canal de texto.", 409);
        await q(
          "DELETE FROM community_message_assets WHERE message_id IN (SELECT id FROM community_messages WHERE channel_id=$1)",
          [channelId],
        );
        await q(
          "DELETE FROM community_reactions WHERE message_id IN (SELECT id FROM community_messages WHERE channel_id=$1)",
          [channelId],
        );
        await q("DELETE FROM community_messages WHERE channel_id=$1", [channelId]);
        await q("DELETE FROM public_channels WHERE channel_id=$1", [channelId]);
        await q("DELETE FROM community_channels WHERE id=$1", [channelId]);
        await q("DELETE FROM community_channel_access WHERE channel_id=$1", [channelId]);
      } else {
        if (channels.some((c) => c.name === v!.name && c.id !== channelId))
          throw new HttpException("Este nome já está em uso.", 409);
        await q("UPDATE community_channels SET name=$1,description=$2 WHERE id=$3", [
          v!.name,
          v!.description,
          channelId,
        ]);
        if (v!.private !== undefined)
          await setChannelAccess(q, id, channelId, {
            private: v!.private,
            guests: v!.guests,
            allowedRoleIds: v!.allowedRoleIds || [],
          });
      }
    });
    return { ok: true };
  }
  async invites(user: Identity, id: string, revoke = false) {
    return this.store.transact(async (q) => {
      await access(q, id, user, "inviteMembers");
      if (revoke) {
        await q("DELETE FROM community_invites WHERE community_id=$1", [id]);
        return { ok: true };
      }
      return q(
        "SELECT expires,uses FROM community_invites WHERE community_id=$1 AND expires>$2 ORDER BY expires DESC",
        [id, Date.now()],
      );
    });
  }
  async moderate(user: Identity, id: string, target: string, input: unknown) {
    const v = valid(
      z
        .object({ action: z.enum(["kick", "ban"]), reason: z.string().trim().max(300).default("") })
        .strict(),
      input,
    );
    const roomId = await this.store.transact(async (q) => {
      const c = await access(q, id, user, v.action === "ban" ? "banMembers" : "kickMembers");
      if (target === c.owner_id || target === user.id)
        throw new HttpException("Não é possível moderar o dono ou a própria conta.", 403);
      const m = (
        await q("SELECT name FROM community_members WHERE community_id=$1 AND user_id=$2", [
          id,
          target,
        ])
      )[0];
      if (!m) throw new HttpException("Participante não encontrado.", 404);
      // Only the owner can moderate another moderator; no implicit role hierarchy.
      const roles = await q(
        "SELECT r.permissions FROM community_roles r JOIN community_member_roles m ON m.role_id=r.id WHERE r.community_id=$1 AND m.user_id=$2",
        [id, target],
      );
      if (
        c.owner_id !== user.id &&
        roles.some((r) =>
          JSON.parse(r.permissions).some((p: string) => ["kickMembers", "banMembers"].includes(p)),
        )
      )
        throw new HttpException("Somente o dono pode moderar outro moderador.", 403);
      if (v.action === "ban")
        await q("INSERT INTO community_bans VALUES($1,$2,$3,$4,$5,$6)", [
          id,
          target,
          m.name,
          v.reason,
          user.id,
          new Date().toISOString(),
        ]);
      await q(
        "DELETE FROM community_member_roles WHERE user_id=$1 AND role_id IN (SELECT id FROM community_roles WHERE community_id=$2)",
        [target, id],
      );
      await q("DELETE FROM community_members WHERE community_id=$1 AND user_id=$2", [id, target]);
      return c.room_id as string;
    });
    this.roomAccess.revoke(roomId, target);
    return { ok: true };
  }
  async bans(user: Identity, id: string) {
    return this.store.transact(async (q) => {
      await access(q, id, user, "banMembers");
      return q(
        "SELECT user_id,name,reason,created_at FROM community_bans WHERE community_id=$1 ORDER BY created_at DESC",
        [id],
      );
    });
  }
  async unban(user: Identity, id: string, target: string) {
    await this.store.transact(async (q) => {
      await access(q, id, user, "banMembers");
      await q("DELETE FROM community_bans WHERE community_id=$1 AND user_id=$2", [id, target]);
    });
    return { ok: true };
  }
  async upload(user: Identity, id: string, kind: string, name: string, body: Buffer) {
    valid(z.enum(["icon", "banner", "attachment", "emoji"]), kind);
    const label =
      kind === "emoji" ? valid(z.string().regex(/^[a-z0-9_]{2,24}$/), name) : name.slice(0, 80);
    const check = async (q: Query) => {
      await access(
        q,
        id,
        user,
        kind === "attachment" ? undefined : kind === "emoji" ? "manageEmojis" : "manageCommunity",
      );
      const assets = await q(
        "SELECT id,name,kind,bytes FROM community_assets WHERE community_id=$1",
        [id],
      );
      if (
        assets.length >= 500 ||
        assets.reduce((n, a) => n + Number(a.bytes), 0) >= 100 * 1024 * 1024
      )
        throw new HttpException(
          "Limite de mídia da comunidade atingido (100 MB / 500 arquivos).",
          409,
        );
      if (
        kind === "emoji" &&
        (assets.filter((a) => a.kind === "emoji").length >= 50 ||
          assets.some((a) => a.kind === "emoji" && a.name === label))
      )
        throw new HttpException("Nome repetido ou limite de 50 emojis atingido.", 409);
    };
    await this.store.transact(check);
    if (this.processing >= 2) throw new HttpException("Upload ocupado. Tente novamente.", 429);
    this.processing++;
    const assetId = randomUUID(),
      still = `${assetId}-still.webp`,
      animated = `${assetId}-animated.webp`;
    try {
      const image = await encodeCommunityMedia(body, kind);
      await this.storage.put(still, image.still);
      if (image.animated) await this.storage.put(animated, image.animated);
      const row = { id: assetId, name: label, kind, animated: image.animated ? animated : "" };
      await this.store.transact(async (q) => {
        await check(q);
        await q("INSERT INTO community_assets VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
          assetId,
          id,
          user.id,
          kind,
          label,
          still,
          row.animated,
          image.still.length + (image.animated?.length || 0),
          Date.now(),
        ]);
        if (kind === "icon" || kind === "banner") {
          await q(
            "INSERT INTO community_settings(community_id) VALUES($1) ON CONFLICT(community_id) DO NOTHING",
            [id],
          );
          // kind is an allowlisted identifier, never a caller-supplied SQL fragment.
          await q(`UPDATE community_settings SET ${kind}=$1 WHERE community_id=$2`, [assetId, id]);
        }
      });
      return assetView(row);
    } catch (e) {
      await Promise.all([still, animated].map((k) => this.storage.remove(k).catch(() => {})));
      if (e instanceof HttpException) throw e;
      throw new HttpException("Não foi possível processar a imagem.", 400);
    } finally {
      this.processing--;
    }
  }
  async media(user: Identity, assetId: string, animated: boolean) {
    const row = await this.store.transact(async (q) => {
      const a = (await q("SELECT * FROM community_assets WHERE id=$1", [assetId]))[0];
      if (!a) throw new HttpException("Imagem não encontrada.", 404);
      await access(q, a.community_id, user);
      if (a.kind === "attachment") {
        const message = (
          await q(
            "SELECT m.channel_id FROM community_messages m JOIN community_message_assets a ON a.message_id=m.id WHERE a.asset_id=$1",
            [assetId],
          )
        )[0];
        if (message) await channelAccess(q, message.channel_id, user);
        else if (a.user_id !== user.id) throw new HttpException("Imagem não encontrada.", 404);
      }
      return a;
    });
    try {
      return await this.storage.get(animated && row.animated ? row.animated : row.still);
    } catch {
      throw new HttpException("Imagem indisponível.", 404);
    }
  }
  async removeMedia(user: Identity, id: string, assetId: string) {
    const a = await this.store.transact(async (q) => {
      await access(q, id, user, "manageCommunity");
      const row = (
        await q("SELECT * FROM community_assets WHERE id=$1 AND community_id=$2", [assetId, id])
      )[0];
      if (!row) throw new HttpException("Imagem não encontrada.", 404);
      if (
        (await q("SELECT message_id FROM community_message_assets WHERE asset_id=$1", [assetId]))
          .length
      )
        throw new HttpException("Exclua a mensagem antes de remover seu anexo.", 409);
      await q("DELETE FROM community_assets WHERE id=$1", [assetId]);
      await q("UPDATE community_settings SET icon='' WHERE community_id=$1 AND icon=$2", [
        id,
        assetId,
      ]);
      await q("UPDATE community_settings SET banner='' WHERE community_id=$1 AND banner=$2", [
        id,
        assetId,
      ]);
      return row;
    });
    await Promise.all(
      [a.still, a.animated].filter(Boolean).map((k) => this.storage.remove(k).catch(() => {})),
    );
    return { ok: true };
  }
  async assets(user: Identity, id: string) {
    return this.store.transact(async (q) => {
      await access(q, id, user, "manageCommunity");
      return q(
        "SELECT a.id,a.name,a.kind,a.bytes,a.created FROM community_assets a WHERE a.community_id=$1 AND NOT EXISTS (SELECT 1 FROM community_message_assets m WHERE m.asset_id=a.id) ORDER BY a.created DESC",
        [id],
      );
    });
  }
}
