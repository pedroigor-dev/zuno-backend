import { BadRequestException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  initialRoomState,
  roomTasks,
  drawingSchema,
  operationSchema,
  roomCreateSchema,
  type Operation,
  type OperationResult,
  type Room,
} from "../contracts/studio";
import { RoomStore } from "./room-store";

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
@Injectable()
export class RoomService {
  constructor(@Inject(RoomStore) private readonly store: RoomStore) {}
  async create(input: unknown) {
    const parsed = roomCreateSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException("Informe título e desafio válidos.");
    const token = randomBytes(32).toString("hex");
    const room: Room = {
      id: randomUUID(),
      ...parsed.data,
      state: initialRoomState(parsed.data.challengeId),
      revision: 0,
      updatedAt: new Date().toISOString(),
    };
    await this.store.create(room, hashToken(token));
    return { room, token };
  }
  async read(id: string, token: unknown): Promise<Room> {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9-]{36}$/.test(id))
      throw new UnauthorizedException("Convite inválido.");
    const found = await this.store.get(id);
    if (
      !found ||
      !timingSafeEqual(Buffer.from(found.tokenHash, "hex"), Buffer.from(hashToken(token), "hex"))
    )
      throw new UnauthorizedException("Convite inválido ou sala indisponível.");
    const { tokenHash: _, ...room } = found;
    return room;
  }
  /** Internal community operation; caller has already checked management permission. */
  async rename(id: string, token: string, title: string) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const room = await this.read(id, token);
      if (room.title === title) return;
      const expected = room.revision;
      room.title = title.slice(0, 70);
      room.revision++;
      room.updatedAt = new Date().toISOString();
      if (await this.store.compareAndSwap(room, expected)) return;
    }
    throw new BadRequestException("A sala está ocupada. Tente salvar o nome novamente.");
  }
  async apply(id: string, token: string, input: unknown, author: string): Promise<OperationResult> {
    const parsed = operationSchema.safeParse(input);
    if (!parsed.success)
      return { ok: false, error: "Alteração inválida ou acima dos limites da sala." };
    const op = parsed.data;
    for (let attempt = 0; attempt < 12; attempt++) {
      const room = await this.read(id, token);
      if (room.state.applied.includes(op.id)) return { ok: true, room };
      const conflict = this.mutate(room, op, author);
      if (conflict)
        return { ok: false, conflict: true, error: conflict, room: await this.read(id, token) };
      const expected = room.revision;
      room.revision++;
      room.updatedAt = new Date().toISOString();
      room.state.applied = [...room.state.applied.slice(-199), op.id];
      if (await this.store.compareAndSwap(room, expected)) return { ok: true, room };
    }
    return { ok: false, error: "A sala está recebendo muitas alterações. Tente novamente." };
  }
  private mutate(room: Room, op: Operation, author: string): string | null {
    const state = room.state;
    if (op.type === "task.put" || op.type === "task.delete") {
      const tasks = roomTasks(room);
      const id = op.type === "task.put" ? op.task.id : op.taskId;
      const old = tasks.find((t) => t.id === id);
      if ((old?.version ?? -1) !== op.baseVersion)
        return "Este cartão foi alterado por outra pessoa. Confira a atualização e tente novamente.";
      if (op.type === "task.put" && !old && tasks.length >= 80)
        return "Limite de 80 cartões por sala.";
      if (op.type === "task.delete" && id.startsWith("goal-"))
        return "As etapas do desafio podem ser movidas, mas não excluídas.";
      state.tasks =
        op.type === "task.delete"
          ? tasks.filter((t) => t.id !== id)
          : [...tasks.filter((t) => t.id !== id), { ...op.task, version: op.baseVersion + 1 }];
      for (let i = 0; i < 4; i++)
        state.goals[i] = state.tasks.find((t) => t.id === `goal-${i}`)?.status === "done";
    } else if (op.type === "drawing.merge") {
      const current = state.drawing || { elements: [], files: {} };
      const elements = new Map(current.elements.map((e) => [e.id, e]));
      for (const incoming of op.drawing.elements) {
        const old = elements.get(incoming.id);
        // Per-element deterministic conflict resolution; tombstones prevent resurrection.
        if (
          !old ||
          incoming.version > old.version ||
          (incoming.version === old.version && incoming.versionNonce < old.versionNonce)
        )
          elements.set(incoming.id, incoming);
      }
      const merged = {
        elements: [...elements.values()].sort((a, b) => {
          if (typeof a.index !== "string" || typeof b.index !== "string") return 0;
          return a.index < b.index ? -1 : a.index > b.index ? 1 : 0;
        }),
        files: { ...current.files, ...op.drawing.files },
      };
      const parsed = drawingSchema.safeParse(merged);
      if (!parsed.success)
        return "O quadro atingiu o limite de 500 elementos ou 2 MB. Exporte uma cópia e crie outra sala.";
      state.drawing = parsed.data;
    } else if (op.type === "code.save") {
      if (state.codeVersion !== op.baseVersion)
        return "Outra pessoa atualizou o código. Seu rascunho foi mantido; compare com a versão compartilhada.";
      state.code = op.code;
      state.language = op.language;
      state.codeVersion++;
    } else if (op.type === "notes.save") {
      if (state.notesVersion !== op.baseVersion)
        return "As decisões mudaram. Seu rascunho foi mantido; confira a versão compartilhada.";
      state.notes = op.notes;
      state.notesVersion++;
    } else if (op.type === "board.put") {
      const existing = state.board.find((e) => e.id === op.element.id);
      if ((existing?.version ?? -1) !== op.baseVersion)
        return "Esse elemento mudou. Confira o quadro e tente novamente.";
      if (!existing && state.board.length >= 200)
        return "Limite de 200 elementos no quadro. Remova um elemento para continuar.";
      state.board = [
        ...state.board.filter((e) => e.id !== op.element.id),
        { ...op.element, version: op.baseVersion + 1 },
      ];
    } else if (op.type === "board.delete") {
      const existing = state.board.find((e) => e.id === op.elementId);
      if (!existing || existing.version !== op.baseVersion)
        return "Esse elemento mudou ou já foi removido.";
      state.board = state.board.filter((e) => e.id !== op.elementId);
    } else if (op.type === "chat.send") {
      state.messages = [
        ...state.messages.slice(-199),
        { id: op.id, author, text: op.text, createdAt: new Date().toISOString() },
      ];
    } else if (op.type === "goal.set") {
      state.goals[op.index] = op.checked;
      if (state.tasks)
        state.tasks = state.tasks.map((t) =>
          t.id === `goal-${op.index}`
            ? { ...t, status: op.checked ? "done" : "todo", version: t.version + 1 }
            : t,
        );
    }
    return null;
  }
}
