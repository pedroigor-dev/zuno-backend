import { Inject, Injectable } from "@nestjs/common";
import { EventEmitter } from "node:events";
import { AuthService } from "../security/auth-service";
import type { ProfileAvatar } from "../contracts/studio";

/** Account-owned metadata only. Clients cannot nominate another account's avatar. */
@Injectable()
export class ProfileService {
  private events = new EventEmitter();
  constructor(@Inject(AuthService) private auth: AuthService) {}
  async rename(userId: string, name: string) {
    await this.auth.store.transact((tx) =>
      tx.put(`profile-name:${userId}`, name, Number.MAX_SAFE_INTEGER),
    );
  }
  async avatar(userId: string): Promise<ProfileAvatar | null> {
    return (
      (await this.auth.store.transact((tx) => tx.get<ProfileAvatar>(`avatar:${userId}`))) || null
    );
  }
  changed(userId: string, avatar: ProfileAvatar | null) {
    this.events.emit("changed", userId, avatar);
  }
  subscribe(listener: (userId: string, avatar: ProfileAvatar | null) => void) {
    this.events.on("changed", listener);
    return () => {
      this.events.off("changed", listener);
    };
  }
}
