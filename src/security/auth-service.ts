import { Injectable, Inject, HttpException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { EventEmitter } from "node:events";
import { SecurityStore } from "./security-store";

export type Identity = { id: string; name: string };
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const publicMode = () => process.env.ZUNO_DEPLOYMENT === "public";
export const webOrigin = () => process.env.PUBLIC_WEB_URL || "http://localhost:3001";
export const cookieName = () => (publicMode() ? "__Host-zuno_session" : "zuno_session");
export function cookie(req: Request, name: string) {
  return (
    (req.headers.cookie || "")
      .split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(name + "="))
      ?.slice(name.length + 1) || ""
  );
}
export function checkOrigin(req: Request) {
  const allowed = (process.env.WEB_ORIGINS || "http://localhost:3001,http://127.0.0.1:3001").split(
    ",",
  );
  if (!req.headers.origin || !allowed.includes(req.headers.origin))
    throw new HttpException("Origem não autorizada.", 403);
}
@Injectable()
export class AuthService {
  constructor(@Inject(SecurityStore) readonly store: SecurityStore) {}
  // This Render service runs a single instance. Tickets expire in memory, including on restart.
  private tickets = new Map<string, { key: string; expires: number }>();
  private sockets = new WeakMap<Request, string>();
  async issueTicket(req: Request) {
    checkOrigin(req);
    const user = await this.identity(req, true);
    await this.limit("socket-ticket:" + user.id, 120, 60000);
    const ticket = randomBytes(32).toString("hex");
    this.tickets.set(ticket, {
      key: digest(cookie(req, cookieName())),
      expires: Date.now() + 30000,
    });
    setTimeout(() => this.tickets.delete(ticket), 30000).unref();
    return { ticket };
  }
  bindSocket(req: Request, ticket: unknown) {
    checkOrigin(req);
    if (ticket === undefined && process.env.ZUNO_SPLIT !== "true") return;
    const entry = typeof ticket === "string" ? this.tickets.get(ticket) : undefined;
    if (!entry || entry.expires <= Date.now() || this.sockets.has(req))
      throw new HttpException("Conexão expirada.", 401);
    this.tickets.delete(ticket as string);
    this.sockets.set(req, entry.key);
  }
  async identity(req: Request, allowGuest = false): Promise<Identity> {
    const token = cookie(req, cookieName());
    const bound = this.sockets.get(req);
    if (!bound && !/^[a-f0-9]{64}$/.test(token))
      throw new HttpException("Entre na sua conta para continuar.", 401);
    const user = await this.store.transact(async (tx) => {
      const identity = await tx.get<Identity>("session:" + (bound ?? digest(token)));
      if (!identity) return undefined;
      const name = await tx.get<string>(`profile-name:${identity.id}`);
      return name ? { ...identity, name } : identity;
    });
    if (!user) throw new HttpException("Sua sessão expirou. Entre novamente.", 401);
    if (user.id.startsWith("guest:")) {
      if (!allowGuest) throw new HttpException("Entre em uma conta para continuar.", 403);
      return { id: user.id, name: "Visitante" };
    }
    return { id: user.id, name: user.name };
  }
  async issue(req: Request, res: Response, user: Identity) {
    const ttl = user.id.startsWith("guest:") ? 86400000 : 7 * 86400000;
    const token = randomBytes(32).toString("hex"),
      expires = Date.now() + ttl;
    await this.store.transact(async (tx) => {
      const old = cookie(req, cookieName());
      if (old) {
        const prior = await tx.get<Identity>("session:" + digest(old));
        if (prior?.id.startsWith("guest:") && !user.id.startsWith("guest:"))
          await tx.put("claim:" + digest(token), prior.id, Date.now() + 1800000);
        await tx.remove("session:" + digest(old));
      }
      const ua = req.headers["user-agent"] || "";
      const browser = /Edg\//.test(ua)
        ? "Edge"
        : /Firefox/.test(ua)
          ? "Firefox"
          : /Chrome/.test(ua)
            ? "Chrome"
            : /Safari/.test(ua)
              ? "Safari"
              : "Navegador";
      const device = /Android/.test(ua)
        ? "Android"
        : /iPhone|iPad/.test(ua)
          ? "iOS"
          : /Windows/.test(ua)
            ? "Windows"
            : /Macintosh/.test(ua)
              ? "macOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
      await tx.put(
        "session:" + digest(token),
        { ...user, created: Date.now(), device: [browser, device].filter(Boolean).join(" · ") },
        expires,
      );
    });
    if (cookie(req, cookieName())) this.revoked.emit(digest(cookie(req, cookieName())));
    res.cookie(cookieName(), token, {
      httpOnly: true,
      secure: publicMode(),
      sameSite: "lax",
      path: "/",
      maxAge: ttl,
    });
  }
  readonly revoked = new EventEmitter();
  watch(req: Request, disconnect: () => void) {
    const key = this.sockets.get(req) ?? digest(cookie(req, cookieName()));
    this.revoked.once(key, disconnect);
    return () => this.revoked.off(key, disconnect);
  }
  async revokeCurrent(req: Request) {
    const key = digest(cookie(req, cookieName()));
    await this.store.transact(async (tx) => {
      await tx.remove("session:" + key);
      await tx.remove("claim:" + key);
    });
    this.revoked.emit(key);
  }
  async limit(key: string, max: number, window: number) {
    const until = (Math.floor(Date.now() / window) + 1) * window;
    await this.store.transact(async (tx) => {
      const k = `limit:${key}:${until}`,
        count = (await tx.get<number>(k)) || 0;
      if (count >= max)
        throw new HttpException(
          {
            message: "Limite atingido. Tente novamente mais tarde.",
            retryAfterSeconds: Math.ceil((until - Date.now()) / 1000),
          },
          429,
        );
      await tx.put(k, count + 1, until);
    });
  }
  async usage(user: Identity) {
    const reset = (Math.floor(Date.now() / 86400000) + 1) * 86400000;
    const used =
      (await this.store.transact((tx) => tx.get<number>(`exec:day:${user.id}:${reset}`))) || 0;
    return {
      used,
      limit: 50,
      remaining: Math.max(0, 50 - used),
      resetsAt: new Date(reset).toISOString(),
    };
  }
  async reserve(user: Identity, room: string) {
    const now = Date.now(),
      minute = (Math.floor(now / 60000) + 1) * 60000,
      day = (Math.floor(now / 86400000) + 1) * 86400000;
    const id = randomUUID();
    await this.store.transact(async (tx) => {
      const leases = (
        (await tx.get<{ id: string; user: string; room: string; until: number }[]>(
          "exec:leases",
        )) || []
      ).filter((x) => x.until > now);
      if (leases.length >= 2 || leases.some((x) => x.user === user.id || x.room === room))
        throw new HttpException("Há uma execução em andamento. Aguarde alguns segundos.", 429);
      const globalKey = `exec:global:${day}`;
      const globalUsed = (await tx.get<number>(globalKey)) || 0;
      if (globalUsed >= 1000)
        throw new HttpException("O limite diário do executor foi atingido. Volte amanhã.", 429);
      const minuteKey = `exec:minute:${user.id}:${minute}`,
        dayKey = `exec:day:${user.id}:${day}`;
      const m = (await tx.get<number>(minuteKey)) || 0,
        d = (await tx.get<number>(dayKey)) || 0;
      if (m >= 10 || d >= 50)
        throw new HttpException(
          {
            message:
              d >= 50
                ? "Você usou suas 50 execuções de hoje."
                : "Limite de 10 execuções por minuto atingido.",
            retryAfterSeconds: Math.ceil(((d >= 50 ? day : minute) - now) / 1000),
          },
          429,
        );
      await tx.put(globalKey, globalUsed + 1, day);
      await tx.put(minuteKey, m + 1, minute);
      await tx.put(dayKey, d + 1, day);
      await tx.put(
        "exec:leases",
        [...leases, { id, user: user.id, room, until: now + 30000 }],
        now + 30000,
      );
    });
    return id;
  }
  async release(id: string) {
    await this.store.transact(async (tx) => {
      const leases = (await tx.get<{ id: string; until: number }[]>("exec:leases")) || [];
      await tx.put(
        "exec:leases",
        leases.filter((x) => x.id !== id && x.until > Date.now()),
        Date.now() + 30000,
      );
    });
  }
}
