import { z } from "zod";
import type { VoiceConfig } from "../contracts/studio";

const url = z
  .string()
  .max(256)
  .regex(/^(?:stun|turn)s?:[a-zA-Z0-9.-]+(?::\d+)?(?:\?transport=(?:udp|tcp))?$/);
const servers = z
  .array(
    z.object({
      urls: z
        .union([url, z.array(url).min(1).max(8)])
        .transform((v) => (typeof v === "string" ? [v] : v)),
      username: z.string().min(1).max(1024).optional(),
      credential: z.string().min(1).max(2048).optional(),
    }),
  )
  .min(1)
  .max(16)
  .refine((items) => items.some((s) => s.urls.some((u) => /^turns?:/.test(u))))
  .refine((items) =>
    items.every((s) => !s.urls.some((u) => /^turns?:/.test(u)) || (s.username && s.credential)),
  );

/** Credential-scoped API key only. Never accept the account/master secret here. */
export class MeteredTurn {
  private cached?: { key: string; until: number; servers: VoiceConfig["iceServers"] };
  private pending?: { key: string; promise: Promise<VoiceConfig["iceServers"]> };

  async config(): Promise<VoiceConfig> {
    const domain = process.env.METERED_DOMAIN || "";
    const key = process.env.METERED_CREDENTIAL_API_KEY || "";
    const expiry = Date.parse(process.env.METERED_CREDENTIAL_EXPIRES_AT || "");
    const now = Date.now();
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}\.metered\.live$/.test(domain) ||
      !key ||
      key.length > 2048 ||
      !Number.isFinite(expiry) ||
      expiry < now + 60000 ||
      expiry > now + 48 * 3600000
    )
      throw new Error("Configure uma credencial TURN temporária válida (até 48 horas).");
    const cacheKey = domain + ":" + key + ":" + expiry;
    let iceServers: VoiceConfig["iceServers"];
    if (this.cached?.key === cacheKey && this.cached.until > now) iceServers = this.cached.servers;
    else {
      if (this.pending?.key !== cacheKey) {
        const promise = this.fetchServers(domain, key);
        this.pending = { key: cacheKey, promise };
        void promise
          .finally(() => {
            if (this.pending?.promise === promise) this.pending = undefined;
          })
          .catch(() => {});
      }
      iceServers = await this.pending!.promise;
      this.cached = { key: cacheKey, until: Date.now() + 60000, servers: iceServers };
    }
    if (expiry <= Date.now() + 10000)
      throw new Error("Credencial TURN expirada. Contate o administrador.");
    return {
      iceServers,
      iceTransportPolicy: "relay",
      expiresAt: Math.min(Date.now() + 3600000, expiry - 10000),
    };
  }

  private async fetchServers(domain: string, key: string): Promise<VoiceConfig["iceServers"]> {
    try {
      const response = await fetch(
        `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`,
        {
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!response.ok || !response.body) throw new Error("provider");
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 16384) throw new Error("oversize");
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return servers.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      // Do not expose fetch URLs, credentials or provider responses through socket errors/logs.
      throw new Error("O provedor de voz está indisponível. Tente novamente em instantes.");
    }
  }
}
