import { Body, Controller, Headers, HttpException, Inject, Param, Post } from "@nestjs/common";
import { z } from "zod";
import { RoomService } from "./room-service";
const schema = z.object({
  language: z.enum(["typescript", "javascript", "python"]),
  code: z.string().min(1).max(40000),
  stdin: z.string().max(8000).default(""),
});
@Controller("rooms")
export class ExecutionController {
  private active = new Set<string>();
  private last = new Map<string, number>();
  constructor(@Inject(RoomService) private readonly rooms: RoomService) {}
  @Post(":id/executions")
  async run(
    @Param("id") id: string,
    @Headers("authorization") auth: string,
    @Body() body: unknown,
  ) {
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
    }
  }
}
