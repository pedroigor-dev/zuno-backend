import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";
import type { Room } from "../contracts/studio";

export type StoredRoom = Room & { tokenHash: string };
@Injectable()
export class RoomStore implements OnModuleDestroy, OnModuleInit {
  private sqlite?: DatabaseSync;
  private pg?: Pool;
  private initialized: Promise<unknown>;
  constructor() {
    if (process.env.DATABASE_URL) {
      this.pg = new Pool({ connectionString: process.env.DATABASE_URL });
      this.initialized = (async () => {
        const client = await this.pg!.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(93841571)");
          await client.query(
            "CREATE TABLE IF NOT EXISTS studio_rooms (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, document JSONB NOT NULL, revision INTEGER NOT NULL)",
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      })();
    } else {
      const path = process.env.SQLITE_PATH || resolve(process.cwd(), "data", "studio.sqlite");
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
      this.sqlite = new DatabaseSync(path);
      this.sqlite.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS studio_rooms (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL)",
      );
      this.initialized = Promise.resolve();
    }
  }
  async onModuleInit() {
    await this.initialized;
  }
  async get(id: string): Promise<StoredRoom | undefined> {
    await this.initialized;
    const row = this.pg
      ? (await this.pg.query("SELECT token_hash, document FROM studio_rooms WHERE id=$1", [id]))
          .rows[0]
      : this.sqlite!.prepare("SELECT token_hash, document FROM studio_rooms WHERE id=?").get(id);
    if (!row) return undefined;
    const doc = typeof row.document === "string" ? JSON.parse(row.document) : row.document;
    return { ...doc, tokenHash: row.token_hash };
  }
  async create(room: Room, tokenHash: string) {
    await this.initialized;
    if (this.pg)
      await this.pg.query("INSERT INTO studio_rooms VALUES ($1,$2,$3,$4)", [
        room.id,
        tokenHash,
        JSON.stringify(room),
        room.revision,
      ]);
    else
      this.sqlite!.prepare("INSERT INTO studio_rooms VALUES (?,?,?,?)").run(
        room.id,
        tokenHash,
        JSON.stringify(room),
        room.revision,
      );
  }
  async compareAndSwap(room: Room, expectedRevision: number): Promise<boolean> {
    await this.initialized;
    if (this.pg)
      return (
        (
          await this.pg.query(
            "UPDATE studio_rooms SET document=$1, revision=$2 WHERE id=$3 AND revision=$4",
            [JSON.stringify(room), room.revision, room.id, expectedRevision],
          )
        ).rowCount === 1
      );
    return (
      this.sqlite!.prepare(
        "UPDATE studio_rooms SET document=?, revision=? WHERE id=? AND revision=?",
      ).run(JSON.stringify(room), room.revision, room.id, expectedRevision).changes === 1
    );
  }
  async onModuleDestroy() {
    this.sqlite?.close();
    await this.pg?.end();
  }
}
