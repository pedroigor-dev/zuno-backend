import { HttpException } from "@nestjs/common";
import type { Query } from "./community-store";
import type { Identity } from "../security/auth-service";

export const permissions = [
  "manageCommunity",
  "manageChannels",
  "inviteMembers",
  "manageMessages",
  "manageEmojis",
  "kickMembers",
  "banMembers",
] as const;
export type Permission = (typeof permissions)[number];
export async function access(
  q: Query,
  id: string,
  user: Identity,
  permission?: Permission | "owner",
) {
  const c = (
    await q(
      "SELECT c.* FROM communities c JOIN community_members m ON m.community_id=c.id WHERE c.id=$1 AND m.user_id=$2",
      [id, user.id],
    )
  )[0];
  if (!c) throw new HttpException("Comunidade não encontrada.", 404);
  if (permission && c.owner_id !== user.id) {
    const roles = await q(
      "SELECT r.permissions FROM community_roles r JOIN community_member_roles m ON m.role_id=r.id WHERE r.community_id=$1 AND m.user_id=$2",
      [id, user.id],
    );
    if (
      permission === "owner" ||
      !roles.some((r) => JSON.parse(r.permissions).includes(permission))
    )
      throw new HttpException("Seu cargo não permite esta ação.", 403);
  }
  return c;
}

/** Absent policy means public. An empty allow-list means owner/managers only. */
export async function channelAccess(q: Query, channelId: string, user: Identity) {
  const channel = (await q("SELECT * FROM community_channels WHERE id=$1", [channelId]))[0];
  if (!channel) throw new HttpException("Canal não encontrado.", 404);
  const community = await access(q, channel.community_id, user);
  const policy = (
    await q("SELECT roles FROM community_channel_access WHERE channel_id=$1", [channelId])
  )[0];
  if (policy && community.owner_id !== user.id) {
    const roles = await q(
      "SELECT r.id,r.permissions FROM community_roles r JOIN community_member_roles m ON m.role_id=r.id WHERE r.community_id=$1 AND m.user_id=$2",
      [community.id, user.id],
    );
    const allowed: string[] = JSON.parse(policy.roles);
    if (
      !roles.some(
        (r) => allowed.includes(r.id) || JSON.parse(r.permissions).includes("manageChannels"),
      )
    )
      throw new HttpException("Canal não encontrado.", 404);
  }
  return {
    ...channel,
    guests:
      !policy &&
      !!(await q("SELECT since FROM public_channels WHERE channel_id=$1", [channel.id]))[0],
    private: !!policy,
    allowedRoleIds: policy ? JSON.parse(policy.roles) : [],
  };
}

export async function setChannelAccess(
  q: Query,
  communityId: string,
  channelId: string,
  policy: { guests?: boolean; private: boolean; allowedRoleIds: string[] },
) {
  const roles = await q("SELECT id FROM community_roles WHERE community_id=$1", [communityId]);
  if (policy.allowedRoleIds.some((id) => !roles.some((r) => r.id === id)))
    throw new HttpException("Cargo de outra comunidade ou inexistente.", 400);
  if (policy.private || policy.guests === false)
    await q("DELETE FROM public_channels WHERE channel_id=$1", [channelId]);
  else if (policy.guests)
    await q("INSERT INTO public_channels VALUES($1,$2) ON CONFLICT(channel_id) DO NOTHING", [
      channelId,
      new Date().toISOString(),
    ]);
  await q("DELETE FROM community_channel_access WHERE channel_id=$1", [channelId]);
  if (policy.private)
    await q("INSERT INTO community_channel_access VALUES($1,$2)", [
      channelId,
      JSON.stringify([...new Set(policy.allowedRoleIds)]),
    ]);
}
