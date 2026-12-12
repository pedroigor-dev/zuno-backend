import { Body, Controller, Headers, HttpException, Inject, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { AuthService, checkOrigin, publicMode } from "../security/auth-service";
import { z } from "zod";
import { RoomService } from "./room-service";
import { CommunityRoomAccess } from "../communities/community-room-access";
const schema = z.object({
  language: z.enum(["typescript", "javascript", "python"]),
  code: z.string().min(1).max(40000),
  stdin: z.string().max(8000).default(""),
});
@Controller("rooms")
export class ExecutionController {
  private active = new Set<string>();
  private last = new Map<string, number>();
  constructor(
    @Inject(RoomService) private readonly rooms: RoomService,
    @Inject(AuthService) private readonly accounts: AuthService,
    @Inject(CommunityRoomAccess) private readonly communityAccess: CommunityRoomAccess,
  ) {}
  @Post(":id/executions")
  async run(
    @Param("id") id: string,
    @Headers("authorization") auth: string,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    const user = await this.accounts.identity(req);
    await this.communityAccess.check(id, user.id);
    checkOrigin(req);
    if (publicMode() && process.env.EXECUTION_ENABLED !== "true")
      throw new HttpException("Execu��o temporariamente desativada.", 503);
    await this.rooms.read(id, auth?.replace(/^Bearer /, ""));
    const input = schema.safeParse(body);
    if (!input.success) throw new HttpException("Código ou entrada inválidos.", 400);
    if (!process.env.RUNNER_URL || !process.env.RUNNER_SECRET)
      throw new HttpException("Execução não configurada neste servidor.", 503);
    const now = Date.now();
    for (const [key, time] of this.last) if (now - time > 60000) this.last.delete(key);
    if (this.active.has(id) || now - (this.last.get(id) || 0) < 3000 || this.active.size >= 2)
      throw new HttpException(
        "Aguarde a execução atual ou tente novamente em alguns segundos.",
        429,
      );
    if (publicMode()) {
      try {
        const health = await fetch(`${process.env.RUNNER_URL}/health`, {
          headers: { Authorization: `Bearer ${process.env.RUNNER_SECRET}` },
          signal: AbortSignal.timeout(5000),
        });
        const config = (await health.json()) as { deployment: string; runtime: string };
        if (!health.ok || config.deployment !== "public" || config.runtime !== "runsc")
          throw new Error();
      } catch {
        throw new HttpException("O executor p�blico n�o confirmou o isolamento exigido.", 503);
      }
    }
    const lease = await this.accounts.reserve(user, id);
    this.active.add(id);
    this.last.set(id, now);
    try {
      const response = await fetch(`${process.env.RUNNER_URL}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.RUNNER_SECRET}`,
        },
        body: JSON.stringify(input.data),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok)
        throw new HttpException(
          response.status === 429 ? "Executor ocupado." : "Executor indisponível.",
          response.status === 429 ? 429 : 503,
        );
      return await response.json();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException("Não foi possível executar. Tente novamente.", 503);
    } finally {
      this.active.delete(id);
      await this.accounts.release(lease);
    }
  }
}
