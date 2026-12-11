import { z } from "zod";

export const challenges = [
  {
    id: "url-shortener",
    title: "Um link, muitas possibilidades",
    category: "Arquitetura",
    difficulty: "Intermediário",
    duration: "45–60 min",
    description:
      "Desenhem e implementem o núcleo de um encurtador de URLs. Como gerar um identificador único e resolver o endereço original?",
    goals: [
      "Desenhar criação e redirecionamento de links",
      "Definir estratégia para colisões e URLs inválidas",
      "Escrever a função de criação e resolução",
      "Registrar limites e próximos passos",
    ],
    starter:
      "// Desenhe o fluxo no quadro antes de implementar.\n// Use console.log() para mostrar o resultado no console da sala.\n\ntype ShortLink = { code: string; originalUrl: string };\n\nexport function shorten(url: string): ShortLink {\n  // Valide a URL e defina a estratégia de identificadores.\n  throw new Error('Implemente com seu grupo');\n}\n\nexport function resolve(code: string): string | undefined {\n  // Como encontrar o endereço original?\n  return undefined;\n}\n",
  },
  {
    id: "two-sum",
    title: "Dois números, uma solução",
    category: "Algoritmos",
    difficulty: "Iniciante",
    duration: "20–30 min",
    description:
      "Dada uma lista de números e um alvo, retornem os índices de dois elementos distintos cuja soma seja o alvo. Comparem a solução direta com uma usando mapa.",
    goals: [
      "Simular [2, 7, 11, 15] com alvo 9 no quadro",
      "Tratar valores repetidos e ausência de solução",
      "Implementar uma solução",
      "Explicar complexidade de tempo e espaço",
    ],
    starter:
      "// Exemplo: twoSum([2, 7, 11, 15], 9) → [0, 1]\n// Mesmo valor pode aparecer em índices diferentes.\n\nexport function twoSum(values: number[], target: number): [number, number] | null {\n  // Construa sua solução aqui.\n  return null;\n}\n",
  },
  {
    id: "rate-limiter",
    title: "Uma API que sabe dizer não",
    category: "Backend",
    difficulty: "Intermediário",
    duration: "40–60 min",
    description:
      "Planejem um limitador de requisições por usuário. Definam o comportamento quando o limite for atingido e discutam o que muda com várias instâncias.",
    goals: [
      "Desenhar o caminho de uma requisição",
      "Escolher janela fixa ou deslizante e justificar",
      "Escrever a função de decisão",
      "Discutir concorrência e falhas do armazenamento",
    ],
    starter:
      "type Decision = { allowed: boolean; remaining: number };\n\nexport function allowRequest(userId: string, now: number): Decision {\n  // now permite testar o tempo sem depender do relógio real.\n  return { allowed: true, remaining: 0 };\n}\n",
  },
  {
    id: "free",
    title: "Uma ideia em branco",
    category: "Livre",
    difficulty: "Seu ritmo",
    duration: "Sem pressa",
    description:
      "Uma bancada para seu próximo projeto, uma explicação ou aquela ideia que precisa sair do papel.",
    goals: [
      "Definir o problema",
      "Desenhar uma proposta",
      "Explorar com código",
      "Registrar a próxima ação",
    ],
    starter:
      "// Seu próximo projeto começa aqui.\n\nexport function helloZuno() {\n  return 'Vamos construir juntos';\n}\n",
  },
] as const;

export type ChallengeId = (typeof challenges)[number]["id"];
export const roomCreateSchema = z.object({
  title: z.string().trim().min(3).max(70),
  challengeId: z.enum(["url-shortener", "two-sum", "rate-limiter", "free"]),
});
export const pointSchema = z.object({
  x: z.number().min(0).max(1600),
  y: z.number().min(0).max(1000),
});
export const boardElementSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["rectangle", "arrow", "pen", "note"]),
  x: z.number().min(0).max(1600),
  y: z.number().min(0).max(1000),
  width: z.number().min(0).max(1600),
  height: z.number().min(0).max(1000),
  color: z.enum(["#c4a7ff", "#ff91d5", "#7de6d2", "#ffcf91"]),
  text: z.string().max(200),
  points: z.array(pointSchema).max(500),
  version: z.number().int().min(0),
});
export type BoardElement = z.infer<typeof boardElementSchema>;
export const drawingElementSchema = z
  .object({
    id: z.string().min(1).max(100),
    type: z.enum([
      "rectangle",
      "diamond",
      "ellipse",
      "arrow",
      "line",
      "freedraw",
      "text",
      "image",
      "frame",
    ]),
    x: z.number().min(-1000000).max(1000000),
    y: z.number().min(-1000000).max(1000000),
    width: z.number().min(0).max(1000000),
    height: z.number().min(0).max(1000000),
    version: z.number().int().min(1).max(2147483647),
    versionNonce: z.number().int().min(0).max(2147483647),
    isDeleted: z.boolean(),
    text: z.string().max(10000).optional(),
    points: z
      .array(z.tuple([z.number(), z.number()]))
      .max(3000)
      .optional(),
    link: z
      .string()
      .max(2000)
      .refine((v) => /^https?:\/\//i.test(v))
      .nullable()
      .optional(),
  })
  .catchall(z.json());
export const drawingSchema = z
  .object({
    elements: z.array(drawingElementSchema).max(500),
    files: z.record(
      z.string().max(100),
      z.object({
        id: z.string().max(100),
        mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
        dataURL: z
          .string()
          .max(1000000)
          .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/),
        created: z.number(),
        lastRetrieved: z.number().optional(),
      }),
    ),
  })
  .refine((v) => JSON.stringify(v).length <= 2000000, "Quadro acima de 2 MB.");
export type Drawing = z.infer<typeof drawingSchema>;
export const taskSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(180),
  description: z.string().max(1500).default(""),
  status: z.enum(["todo", "doing", "done"]),
  version: z.number().int().min(0),
});
export type StudioTask = z.infer<typeof taskSchema>;
export function roomTasks(room: Room): StudioTask[] {
  return (
    room.state.tasks ??
    challenges
      .find((c) => c.id === room.challengeId)!
      .goals.map((title, i) => ({
        id: `goal-${i}`,
        title,
        description: "",
        status: room.state.goals[i] ? "done" : "todo",
        version: 0,
      }))
  );
}
export const operationSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().uuid(),
    type: z.literal("task.put"),
    task: taskSchema,
    baseVersion: z.number().int().min(-1),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("task.delete"),
    taskId: z.string().max(100),
    baseVersion: z.number().int().min(0),
  }),
  z.object({ id: z.string().uuid(), type: z.literal("drawing.merge"), drawing: drawingSchema }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("board.put"),
    element: boardElementSchema,
    baseVersion: z.number().int().min(-1),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("board.delete"),
    elementId: z.string().uuid(),
    baseVersion: z.number().int().min(0),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("code.save"),
    code: z.string().max(40000),
    language: z.enum(["typescript", "javascript", "python"]),
    baseVersion: z.number().int().min(0),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("notes.save"),
    notes: z.string().max(6000),
    baseVersion: z.number().int().min(0),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("chat.send"),
    text: z.string().trim().min(1).max(1500),
  }),
  z.object({
    id: z.string().uuid(),
    type: z.literal("goal.set"),
    index: z.number().int().min(0).max(3),
    checked: z.boolean(),
  }),
]);
export type Operation = z.infer<typeof operationSchema>;
export type RoomState = {
  tasks?: StudioTask[];
  drawing?: Drawing;
  board: BoardElement[];
  code: string;
  language: "typescript" | "javascript" | "python";
  codeVersion: number;
  notes: string;
  notesVersion: number;
  goals: boolean[];
  messages: { id: string; author: string; text: string; createdAt: string }[];
  applied: string[];
};
export type Room = {
  id: string;
  title: string;
  challengeId: ChallengeId;
  state: RoomState;
  revision: number;
  updatedAt: string;
};
export type ProfileAvatar = { still: string; animated: string | null };
export type Presence = { id: string; name: string; avatar?: ProfileAvatar | null };
export const voiceChannelSchema = z.enum(["lounge", "focus"]);
export type VoiceChannel = z.infer<typeof voiceChannelSchema>;
export const voiceStateSchema = z.object({ muted: z.boolean(), deafened: z.boolean() }).strict();
export const voiceSignalSchema = z
  .object({
    to: z.string().min(1).max(64),
    session: z.string().uuid(),
    targetSession: z.string().uuid(),
    description: z
      .object({ type: z.enum(["offer", "answer"]), sdp: z.string().min(1).max(16000) })
      .strict()
      .optional(),
    candidate: z
      .object({
        candidate: z.string().max(2048),
        sdpMid: z.string().max(32).nullable().optional(),
        sdpMLineIndex: z.number().int().min(0).max(0).nullable().optional(),
        usernameFragment: z.string().max(256).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((v) => !!v.description !== !!v.candidate);
export type VoiceSignal = z.infer<typeof voiceSignalSchema>;
export type VoiceMember = {
  avatar?: ProfileAvatar | null;
  id: string;
  session: string;
  name: string;
  muted: boolean;
  deafened: boolean;
};
export type VoiceChannels = { revision: number; lounge: VoiceMember[]; focus: VoiceMember[] };
export type VoiceRoster = { revision: number; members: VoiceMember[] };
export type VoiceConfig = {
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  iceTransportPolicy: "all" | "relay";
  expiresAt: number;
};
export type VoiceJoinResult =
  | { ok: true; self: VoiceMember; roster: VoiceRoster; config: VoiceConfig }
  | { ok: false; error: string };
export type OperationResult =
  { ok: true; room: Room } | { ok: false; error: string; conflict?: boolean; room?: Room };
export function initialRoomState(id: ChallengeId): RoomState {
  return {
    board: [],
    code: challenges.find((c) => c.id === id)!.starter,
    language: "typescript",
    codeVersion: 0,
    notes: "",
    notesVersion: 0,
    goals: [false, false, false, false],
    messages: [],
    applied: [],
  };
}
