import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type Query = (sql: string, values?: (string | number)[]) => Promise<any[]>;
/** Normalized, indexed history. A transaction protects membership checks and writes together. */
@Injectable()
export class CommunityStore implements OnModuleInit, OnModuleDestroy {
  private pg?: Pool;
  private sqlite?: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();
  private ready: Promise<unknown>;
  constructor() {
    const ddl = `
 CREATE TABLE IF NOT EXISTS media_cleanup (path TEXT PRIMARY KEY,kind TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS central_studio (id TEXT PRIMARY KEY,room_id TEXT UNIQUE NOT NULL,room_token TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS public_guests (hash TEXT PRIMARY KEY,user_id TEXT UNIQUE NOT NULL,name TEXT NOT NULL,expires BIGINT NOT NULL);
 CREATE TABLE IF NOT EXISTS public_channels (channel_id TEXT PRIMARY KEY,since TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS public_names (user_id TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS communities (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, owner_id TEXT NOT NULL, room_id TEXT NOT NULL, room_token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS community_members (community_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(community_id,user_id));
      CREATE INDEX IF NOT EXISTS community_members_user ON community_members(user_id);
      CREATE TABLE IF NOT EXISTS community_channels (id TEXT PRIMARY KEY, community_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, UNIQUE(community_id,name));
      CREATE TABLE IF NOT EXISTS community_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, user_id TEXT NOT NULL, content TEXT NOT NULL, reply TEXT NOT NULL, created_at TEXT NOT NULL, edited INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS public_post_author ON community_messages(user_id,created_at);
      CREATE INDEX IF NOT EXISTS community_history ON community_messages(channel_id,created_at,id);
      CREATE TABLE IF NOT EXISTS community_reactions (message_id TEXT NOT NULL, user_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id,user_id,emoji));
      CREATE TABLE IF NOT EXISTS community_settings (community_id TEXT PRIMARY KEY, icon TEXT NOT NULL DEFAULT '', banner TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS community_roles (id TEXT PRIMARY KEY, community_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL, permissions TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS community_roles_scope ON community_roles(community_id);
      CREATE TABLE IF NOT EXISTS community_member_roles (role_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY(role_id,user_id));
      CREATE TABLE IF NOT EXISTS community_assets (id TEXT PRIMARY KEY, community_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, still TEXT NOT NULL, animated TEXT NOT NULL, bytes INTEGER NOT NULL, created BIGINT NOT NULL);
      CREATE INDEX IF NOT EXISTS community_assets_scope ON community_assets(community_id,kind);
      CREATE TABLE IF NOT EXISTS community_message_assets (message_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS community_invites (hash TEXT PRIMARY KEY, community_id TEXT NOT NULL, expires BIGINT NOT NULL, uses INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS community_channel_access (channel_id TEXT PRIMARY KEY, roles TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS community_bans (community_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, reason TEXT NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(community_id,user_id));
    `;
    if (process.env.DATABASE_URL) {
      this.pg = new Pool({ connectionString: process.env.DATABASE_URL });
      this.ready = (async () => {
        const client = await this.pg!.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(93841573)");
          await client.query(ddl);
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        } finally {
          client.release();
        }
      })();
    } else {
      const path = process.env.SQLITE_PATH || resolve("data/studio.sqlite");
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
      this.sqlite = new DatabaseSync(path);
      this.sqlite.exec("PRAGMA busy_timeout=5000;" + ddl);
      this.ready = Promise.resolve();
    }
  }
  transact<T>(fn: (query: Query) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.ready;
      const client = await this.pg?.connect();
      try {
        if (client) {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(93841573)");
        } else this.sqlite!.exec("BEGIN IMMEDIATE");
        const query: Query = async (sql, values = []) => {
          if (client) return (await client.query(sql, values)).rows;
          const stmt = this.sqlite!.prepare(sql.replace(/\$\d+/g, "?"));
          if (sql.startsWith("SELECT")) return stmt.all(...values);
          stmt.run(...values);
          return [];
        };
        const result = await fn(query);
        if (client) await client.query("COMMIT");
        else this.sqlite!.exec("COMMIT");
        return result;
      } catch (e) {
        if (client) await client.query("ROLLBACK");
        else this.sqlite!.exec("ROLLBACK");
        throw e;
      } finally {
        client?.release();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }
  async onModuleInit() {
    await this.ready;
  }
  async onModuleDestroy() {
    await this.queue;
    this.sqlite?.close();
    await this.pg?.end();
  }
}
