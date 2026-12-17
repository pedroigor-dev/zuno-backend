const { test } = require("node:test");
const assert = require("node:assert/strict");
const { VoiceService } = require("../dist/rooms/voice-service");
test("socket audio reserves only remaining monthly bytes and fails closed across restarts", async () => {
  let spent = 999_990_000;
  const db = {
    transact: async (f) =>
      f({
        get: async () => spent,
        put: async (k, v) => {
          spent = v;
        },
      }),
  };
  const svc = new VoiceService();
  await Promise.all([svc.checkBudget(db), svc.checkBudget(db)]);
  assert.equal(spent, 1_000_000_000);
  await assert.rejects(new VoiceService().checkBudget(db), /franquia/);
});
test("audio stays within a room and channel and excludes deafened listeners", () => {
  process.env.TURN_PROVIDER = "socket";
  const svc = new VoiceService(),
    seen = [];
  const members = new Map();
  const server = { sockets: { sockets: members }, to: () => ({ emit() {} }) };
  function join(id, roomId, channel) {
    const socket = {
      id,
      connected: true,
      data: { name: id, roomId },
      conn: { transport: { writable: true } },
      emit: (event) => {
        if (event === "voice.frame") seen.push(id);
      },
    };
    members.set(id, socket);
    return { socket, session: svc.join(server, socket, channel, id).self.session };
  }
  const host = join("host", "a", "lounge");
  join("listener", "a", "lounge");
  join("another", "b", "lounge");
  join("focus", "a", "focus");
  const deaf = join("deaf", "a", "lounge");
  svc.state(server, deaf.socket, { deafened: true, muted: true });
  svc.period = new Date().toISOString().slice(0, 7);
  svc.credit = 100000;
  for (let i = 0; i < 40; i++)
    svc.forward(server, host.socket, { session: host.session, pcm: Buffer.alloc(640) }, {});
  assert.equal(seen.length, 30);
  assert.ok(seen.every((id) => id === "listener"));
  assert.equal(svc.credit, 100000 - 30 * 1024);
});
