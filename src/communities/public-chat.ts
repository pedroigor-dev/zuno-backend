import { HttpException } from "@nestjs/common";
import type { Query } from "./community-store";
export const central = [
  "geral",
  "boas-vindas",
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

const link =
  /(?:https?:|www\.|:\/\/|[\p{L}\d-]+[.。]\s*[\p{L}]{2,}|\d+\.\d+\.\d+\.\d+|@everyone|@here)/iu;

export function checkGuestText(text: unknown) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 500 ||
    link.test(text.normalize("NFKC").replace(/\p{Cf}/gu, ""))
  )
    throw new HttpException("Use até 500 caracteres, sem links nem menções em massa.", 400);
}
export async function publicChannels(q: Query, userId: string) {
  return q(
    "SELECT c.id,c.name,c.community_id,g.name AS community,p.since FROM public_channels p JOIN community_channels c ON c.id=p.channel_id JOIN communities g ON g.id=c.community_id LEFT JOIN community_channel_access a ON a.channel_id=c.id LEFT JOIN community_bans b ON b.community_id=g.id AND b.user_id=$1 WHERE a.channel_id IS NULL AND b.user_id IS NULL ORDER BY g.name,c.name",
    [userId],
  );
}
