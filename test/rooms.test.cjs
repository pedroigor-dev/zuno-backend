const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { io } = require("socket.io-client");
const temp = mkdtempSync(join(tmpdir(), "zuno-api-test-"));
// TEST_DATABASE_URL is opt-in so integration tests never use the application's database by accident.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = join(temp, "test.sqlite");
const { createApp } = require("../dist/main");
let app, base, session;
const nativeFetch = global.fetch;
const fetch = (url, options = {}) =>
  nativeFetch(url, {
    ...options,
    headers: { Origin: "http://localhost:3001", Cookie: session, ...options.headers },
  });
const sockets = [];
before(async () => {
  app = await createApp();
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
  if (!session)
    await app.get(require("../dist/security/auth-service").AuthService).issue(
      { headers: {} },
      {
        cookie: (name, token) => {
          session = name + "=" + token;
        },
      },
      { id: "test:" + randomUUID(), name: "Test" },
    );
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await app.close();
  rmSync(temp, { recursive: true, force: true });
});
async function create() {
  const res = await fetch(base + "/rooms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Teste de colaboração", challengeId: "two-sum" }),
  });
  assert.equal(res.status, 201);
  return res.json();
}
async function connect(roomId, token, name = "Teste") {
  return new Promise((resolve, reject) => {
    const socket = io(base, {
      auth: { roomId, token, name },
      extraHeaders: { Cookie: session, Origin: "http://localhost:3001" },
      transports: ["websocket"],
      reconnection: false,
    });
    sockets.push(socket);
    const timer = setTimeout(() => reject(new Error("Connection timeout")), 5000);
    socket.once("room.snapshot", (snapshot) => {
      clearTimeout(timer);
      resolve({ socket, snapshot });
    });
    socket.once("connect_error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
async function send(socket, operation) {
  return new Promise((resolve, reject) =>
    socket
      .timeout(5000)
      .emit("room.operation", operation, (e, result) => (e ? reject(e) : resolve(result))),
  );
}
test("drawing merges independent edits, preserves deletions and rejects unsafe payloads", async () => {
  const { room, token } = await create();
  const a = await connect(room.id, token, "Ana"),
    b = await connect(room.id, token, "Beto");
  const element = (id) => ({
    id,
    type: "rectangle",
    x: 10,
    y: 10,
    width: 100,
    height: 80,
    version: 1,
    versionNonce: 100,
    isDeleted: false,
  });
  const merge = (socket, e, files = {}) =>
    send(socket, { id: randomUUID(), type: "drawing.merge", drawing: { elements: e, files } });
  const [one, two] = await Promise.all([
    merge(a.socket, [element("one")]),
    merge(b.socket, [element("two")]),
  ]);
  assert.equal(one.ok, true);
  assert.equal(two.ok, true);
  let latest = await merge(a.socket, [{ ...element("one"), version: 2, isDeleted: true }]);
  assert.equal(latest.room.state.drawing.elements.length, 2);
  latest = await merge(b.socket, [element("one")]);
  assert.equal(latest.room.state.drawing.elements.find((e) => e.id === "one").isDeleted, true);
  latest = await merge(a.socket, [{ ...element("two"), version: 3, versionNonce: 20, x: 90 }]);
  latest = await merge(b.socket, [{ ...element("two"), version: 3, versionNonce: 30, x: 60 }]);
  assert.equal(latest.room.state.drawing.elements.find((e) => e.id === "two").x, 90);
  assert.equal(
    (await merge(a.socket, [{ ...element("unsafe"), link: "javascript:alert(1)" }])).ok,
    false,
  );
  assert.equal((await merge(a.socket, [{ ...element("frame"), type: "iframe" }])).ok, false);
  assert.equal(
    (
      await merge(a.socket, [element("image")], {
        bad: {
          id: "bad",
          mimeType: "image/svg+xml",
          created: 1,
          dataURL: "data:image/svg+xml;base64,PHN2Zz4=",
        },
      })
    ).ok,
    false,
  );
  const reconnected = await connect(room.id, token, "Cris");
  assert.equal(reconnected.snapshot.state.drawing.elements.length, 2);
});
test("HTTP creation validates input and protects rooms with their invite token", async () => {
  const invalid = await fetch(base + "/rooms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "x", challengeId: "fake" }),
  });
  assert.equal(invalid.status, 400);
  const { room, token } = await create();
  assert.equal((await fetch(base + "/rooms/" + room.id)).status, 401);
  assert.equal(
    (
      await fetch(base + "/rooms/" + room.id, {
        headers: { Authorization: "Bearer " + "0".repeat(64) },
      })
    ).status,
    401,
  );
  const saved = await (
    await fetch(base + "/rooms/" + room.id, { headers: { Authorization: "Bearer " + token } })
  ).json();
  assert.equal(saved.title, room.title);
  assert.equal(saved.tokenHash, undefined);
  await assert.rejects(connect(room.id, "0".repeat(64)), /Convite inválido/);
});
test("two independent clients receive changes, deduplicate operations and reject stale code", async () => {
  const { room, token } = await create();
  const a = await connect(room.id, token, "Ana");
  const b = await connect(room.id, token, "Beto");
  const op = { id: randomUUID(), type: "chat.send", text: "Uma ideia compartilhada" };
  const received = new Promise((resolve) => b.socket.once("room.snapshot", resolve));
  const first = await send(a.socket, op);
  assert.equal(first.ok, true);
  assert.equal((await received).state.messages[0].author, "Ana");
  const repeated = await send(a.socket, op);
  assert.equal(repeated.room.state.messages.length, 1);
  assert.equal(repeated.room.revision, first.room.revision);
  const updates = await Promise.all([
    send(a.socket, {
      id: randomUUID(),
      type: "code.save",
      code: "const a = 1;",
      language: "typescript",
      baseVersion: 0,
    }),
    send(b.socket, {
      id: randomUUID(),
      type: "code.save",
      code: "const b = 2;",
      language: "typescript",
      baseVersion: 0,
    }),
  ]);
  assert.equal(updates.filter((r) => r.ok).length, 1);
  assert.equal(updates.filter((r) => r.conflict).length, 1);
  const forbidden = await send(a.socket, {
    id: randomUUID(),
    type: "code.save",
    code: "x".repeat(40001),
    language: "typescript",
    baseVersion: 1,
  });
  assert.equal(forbidden.ok, false);
  a.socket.disconnect();
  b.socket.disconnect();
});
test("independent board additions survive concurrent writes; stale deletes do not remove edits", async () => {
  const { room, token } = await create();
  const a = await connect(room.id, token, "Ana");
  const b = await connect(room.id, token, "Beto");
  const element = () => ({
    id: randomUUID(),
    kind: "rectangle",
    x: 10,
    y: 10,
    width: 200,
    height: 100,
    color: "#c4a7ff",
    text: "",
    points: [],
    version: 0,
  });
  const one = element(),
    two = element();
  const added = await Promise.all([
    send(a.socket, { id: randomUUID(), type: "board.put", element: one, baseVersion: -1 }),
    send(b.socket, { id: randomUUID(), type: "board.put", element: two, baseVersion: -1 }),
  ]);
  assert.ok(added.every((r) => r.ok));
  const edited = await send(a.socket, {
    id: randomUUID(),
    type: "board.put",
    element: { ...one, x: 50 },
    baseVersion: 0,
  });
  assert.equal(edited.room.state.board.length, 2);
  const stale = await send(b.socket, {
    id: randomUUID(),
    type: "board.delete",
    elementId: one.id,
    baseVersion: 0,
  });
  assert.equal(stale.conflict, true);
  const reconnect = await connect(room.id, token, "Leitor");
  assert.equal(reconnect.snapshot.state.board.length, 2);
  assert.equal(reconnect.snapshot.state.board.find((e) => e.id === one.id).x, 50);
  a.socket.disconnect();
  b.socket.disconnect();
  reconnect.socket.disconnect();
});
test("notes, checklist and chat stay isolated across rooms", async () => {
  const first = await create(),
    second = await create();
  const a = await connect(first.room.id, first.token);
  const notes = await send(a.socket, {
    id: randomUUID(),
    type: "notes.save",
    notes: "Usar mapa para busca O(1).",
    baseVersion: 0,
  });
  assert.equal(notes.ok, true);
  const checked = await send(a.socket, {
    id: randomUUID(),
    type: "goal.set",
    index: 1,
    checked: true,
  });
  assert.equal(checked.room.state.goals[1], true);
  const stale = await send(a.socket, {
    id: randomUUID(),
    type: "notes.save",
    notes: "sobrescrever",
    baseVersion: 0,
  });
  assert.equal(stale.conflict, true);
  const other = await connect(second.room.id, second.token);
  assert.equal(other.snapshot.state.notes, "");
  assert.deepEqual(other.snapshot.state.goals, [false, false, false, false]);
  a.socket.disconnect();
  other.socket.disconnect();
});

test("saved decisions survive closing and reopening the API", async () => {
  const { room, token } = await create();
  const client = await connect(room.id, token);
  await send(client.socket, {
    id: randomUUID(),
    type: "notes.save",
    notes: "Persistir também após reiniciar.",
    baseVersion: 0,
  });
  client.socket.disconnect();
  await app.close();
  app = await createApp();
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
  const restored = await connect(room.id, token);
  assert.equal(restored.snapshot.state.notes, "Persistir também após reiniciar.");
  assert.equal(restored.snapshot.state.notesVersion, 1);
  restored.socket.disconnect();
});

test("kanban migrates existing goals, persists moves and rejects stale edits", async () => {
  const { room, token } = await create();
  const a = await connect(room.id, token);
  const task = {
    id: "goal-0",
    title: "Definir a entrega",
    description: "Revisar critérios",
    status: "doing",
    version: 0,
  };
  const moved = await send(a.socket, { id: randomUUID(), type: "task.put", task, baseVersion: 0 });
  assert.equal(moved.ok, true);
  assert.equal(moved.room.state.tasks.find((t) => t.id === task.id).status, "doing");
  const stale = await send(a.socket, {
    id: randomUUID(),
    type: "task.put",
    task: { ...task, status: "done" },
    baseVersion: 0,
  });
  assert.equal(stale.conflict, true);
  const done = await send(a.socket, {
    id: randomUUID(),
    type: "task.put",
    task: { ...task, status: "done" },
    baseVersion: 1,
  });
  assert.equal(done.room.state.goals[0], true);
  const own = { ...task, id: randomUUID(), status: "todo" };
  assert.equal(
    (await send(a.socket, { id: randomUUID(), type: "task.put", task: own, baseVersion: -1 })).ok,
    true,
  );
  const restored = await connect(room.id, token);
  assert.equal(restored.snapshot.state.tasks.length, 5);
  assert.equal(
    (
      await send(a.socket, {
        id: randomUUID(),
        type: "task.delete",
        taskId: own.id,
        baseVersion: 0,
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await send(a.socket, {
        id: randomUUID(),
        type: "task.delete",
        taskId: "goal-0",
        baseVersion: 2,
      })
    ).ok,
    false,
  );
  a.socket.disconnect();
  restored.socket.disconnect();
});
