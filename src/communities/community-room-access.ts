import { HttpException, Inject, Injectable } from "@nestjs/common";
import { EventEmitter } from "node:events";
import { CommunityStore } from "./community-store";

/** Community room capabilities always require current account membership as well. */
@Injectable()
export class CommunityRoomAccess {
  readonly events = new EventEmitter();
  constructor(@Inject(CommunityStore) private store: CommunityStore) {}
  async check(roomId: string, userId: string) {
    await this.store.transact(async (q) => {
      if (userId.startsWith("guest:")) {
        if (!(await q("SELECT id FROM central_studio WHERE room_id=$1", [roomId])).length)
          throw new HttpException("Entre em uma conta para acessar esta sala.", 403);
        return;
      }
      const c = (await q("SELECT id FROM communities WHERE room_id=$1", [roomId]))[0];
      if (
        c &&
        !(
          await q("SELECT user_id FROM community_members WHERE community_id=$1 AND user_id=$2", [
            c.id,
            userId,
          ])
        ).length
      )
        throw new HttpException("Você não tem mais acesso a esta comunidade.", 403);
    });
  }
  revoke(roomId: string, userId: string) {
    this.events.emit("revoked", roomId, userId);
  }
}
