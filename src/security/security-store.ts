import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

type Tx = {
  sessions(
    id: string,
  ): Promise<{ key: string; expires: number; device: string; created: number | null }[]>;
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown, expires: number): Promise<void>;
  remove(key: string): Promise<void>;
};
// A shared DB transaction serializes quota/session updates across API replicas.
// SQLite is deliberately limited to a single process for local development.
@Injectable()
export class SecurityStore implements OnModuleDestroy, OnModuleInit {
  private pg?: Pool;
  private sqlite?: DatabaseSync;
  private ready: Promise<unknown>;
  private queue: Promise<unknown> = Promise.resolve();
  constructor() {
    const ddl =
      "CREATE TABLE IF NOT EXISTS studio_security (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires BIGINT NOT NULL)";
    if (process.env.DATABASE_URL) {
      this.pg = new Pool({ connectionString: process.env.DATABASE_URL });
      this.ready = (async () => {
        const client = await this.pg!.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(93841572)");
          await client.query(ddl);
          await client.query(
            "CREATE INDEX IF NOT EXISTS studio_security_expires ON studio_security(expires)",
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
      const path = process.env.SQLITE_PATH || resolve("data/studio.sqlite");
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
      this.sqlite = new DatabaseSync(path);
      this.sqlite.exec("PRAGMA busy_timeout=5000;" + ddl);
      this.ready = Promise.resolve();
    }
  }
  transact<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.ready;
      const client = this.pg ? await this.pg.connect() : undefined;
      const query = async (sql: string, values: (string | number)[] = []) => {
        if (client) return (await client.query(sql, values)).rows;
        const statement = this.sqlite!.prepare(sql.replace(/\$\d+/g, "?"));
        if (sql.startsWith("SELECT")) return statement.all(...values);
        statement.run(...values);
        return [];
      };
      try {
        if (client) {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(93841572)");
        } else this.sqlite!.exec("BEGIN IMMEDIATE");
        await query("DELETE FROM studio_security WHERE expires < $1", [Date.now()]);
        const result = await fn({
          sessions: async (id) => {
            const field = client ? "(value::jsonb->>'id')" : "json_extract(value,'$.id')";
            const rows = await query(
              "SELECT key,value,expires FROM studio_security WHERE key LIKE 'session:%' AND " +
                field +
                "=$1 ORDER BY expires DESC",
              [id],
            );
            return rows.map((row) => {
              const data = JSON.parse(String(row.value));
              return {
                key: String(row.key),
                device: data.device || "Navegador",
                created: data.created || null,
                expires: Number(row.expires),
              };
            });
          },
          get: async <V>(key: string) => {
            const rows = await query("SELECT value FROM studio_security WHERE key=$1", [key]);
            return rows[0] ? (JSON.parse(String(rows[0].value)) as V) : undefined;
          },
          put: async (key, value, expires) => {
            await query(
              "INSERT INTO studio_security(key,value,expires) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires=excluded.expires",
              [key, JSON.stringify(value), expires],
            );
          },
          remove: async (key) => {
            await query("DELETE FROM studio_security WHERE key=$1", [key]);
          },
        });
        if (client) await client.query("COMMIT");
        else this.sqlite!.exec("COMMIT");
        return result;
      } catch (error) {
        if (client) await client.query("ROLLBACK");
        else this.sqlite!.exec("ROLLBACK");
        throw error;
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
