import { HttpException } from "@nestjs/common";
import type { Query } from "./community-store";
import type { Identity } from "../security/auth-service";

export const permissions = [
  "manageCommunity",
  "manageChannels",
  "inviteMembers",
  "manageMessages",
  "manageEmojis",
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
