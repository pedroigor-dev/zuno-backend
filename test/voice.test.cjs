const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { io } = require("socket.io-client");
const temp = mkdtempSync(join(tmpdir(), "zuno-voice-test-"));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = join(temp, "test.sqlite");
process.env.STUN_URLS = "";
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const { VoiceService } = require("../dist/rooms/voice-service");
const { RoomGateway } = require("../dist/rooms/room-gateway");
let app, base, cookie;
const sockets = [];
before(async () => {
  app = await createApp();
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
  await app.get(AuthService).issue(
    { headers: {} },
    {
      cookie: (k, v) => {
        cookie = `${k}=${v}`;
      },
    },
    { id: randomUUID(), name: "Voice QA" },
  );
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await app.close();
  assert.ok(resolve(temp).startsWith(resolve(tmpdir()) + require("node:path").sep));
  rmSync(temp, { recursive: true, force: true });
});
async function room() {
  const r = await fetch(base + "/rooms", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: "http://localhost:3001",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title: "Voice integration", challengeId: "free" }),
  });
  assert.equal(r.status, 201);
  return r.json();
}
async function connect(r) {
  const s = io(base, {
    auth: { roomId: r.room.id, token: r.token, name: "Voice QA" },
    extraHeaders: { Cookie: cookie, Origin: "http://localhost:3001" },
    transports: ["websocket"],
    reconnection: false,
  });
  sockets.push(s);
  await new Promise((ok, fail) => {
    s.once("room.snapshot", ok);
    s.once("connect_error", fail);
  });
  return s;
}
const send = (s, event, data) =>
  new Promise((ok, fail) => s.timeout(3000).emit(event, data, (e, r) => (e ? fail(e) : ok(r))));

test(
  "voice isolates rooms/channels, binds epochs, caps participants and cleans disconnects",
  { timeout: 20000 },
  async () => {
    const r = await room(),
      other = await room();
    const a = await connect(r),
      b = await connect(r),
      c = await connect(r),
      outsider = await connect(other);
    const aj = await send(a, "voice.join", "lounge"),
      bj = await send(b, "voice.join", "lounge");
    assert.equal(aj.ok, true);
    assert.equal(bj.roster.members.length, 2);
    assert.equal((await send(a, "voice.join", "lounge")).ok, false);
    const cj = await send(c, "voice.join", "focus"),
      oj = await send(outsider, "voice.join", "lounge");
    const packet = (to, targetSession) => ({
      to,
      session: aj.self.session,
      targetSession,
      description: { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
    });
    assert.equal((await send(a, "voice.signal", packet(c.id, cj.self.session))).ok, false);
    assert.equal((await send(a, "voice.signal", packet(outsider.id, oj.self.session))).ok, false);
    assert.equal(
      (await send(a, "voice.signal", { ...packet(b.id, bj.self.session), session: randomUUID() }))
        .ok,
      false,
    );
    assert.equal(
      (
        await send(a, "voice.signal", {
          ...packet(b.id, bj.self.session),
          description: { type: "offer", sdp: "m=video 9 UDP/TLS/RTP/SAVPF 96" },
        })
      ).ok,
      false,
    );
    const delivered = new Promise((ok) => b.once("voice.signal", ok));
    assert.equal((await send(a, "voice.signal", packet(b.id, bj.self.session))).ok, true);
    assert.equal((await delivered).from, a.id);
    const roster = new Promise((ok) => b.once("voice.members", ok));
    assert.equal((await send(a, "voice.state", { muted: true, deafened: true })).ok, true);
    assert.equal((await roster).members.find((m) => m.id === a.id).deafened, true);
    assert.equal((await send(a, "voice.state", { muted: "yes", deafened: false })).ok, false);
    for (let i = 0; i < 4; i++)
      assert.equal((await send(await connect(r), "voice.join", "lounge")).ok, true);
    const excess = await connect(r);
    assert.equal((await send(excess, "voice.join", "lounge")).ok, false);
    await send(b, "voice.leave");
    assert.equal((await send(a, "voice.signal", packet(b.id, bj.self.session))).ok, false);
    const rejoin = await send(b, "voice.join", "lounge");
    assert.notEqual(rejoin.self.session, bj.self.session);
    assert.equal((await send(a, "voice.signal", packet(b.id, bj.self.session))).ok, false);
    const removed = new Promise((ok) => a.once("voice.members", ok));
    b.disconnect();
    assert.equal((await removed).members.length, 5);
    assert.equal((await send(excess, "voice.join", "lounge")).ok, true);
  },
);

test("public voice requires TURN and emits short-lived HMAC credentials, never the secret", () => {
  const old = {
    mode: process.env.ZUNO_DEPLOYMENT,
    urls: process.env.TURN_URLS,
    secret: process.env.TURN_SECRET,
  };
  try {
    process.env.ZUNO_DEPLOYMENT = "public";
    delete process.env.TURN_URLS;
    delete process.env.TURN_SECRET;
    const voice = new VoiceService();
    assert.throws(() => voice.config("user"));
    process.env.TURN_URLS = "turns:turn.example.com:5349?transport=tcp";
    process.env.TURN_SECRET = "a".repeat(40);
    const config = voice.config("user"),
      server = config.iceServers[0];
    assert.equal(config.iceTransportPolicy, "relay");
    assert.equal(
      server.credential,
      createHmac("sha1", process.env.TURN_SECRET).update(server.username).digest("base64"),
    );
    assert.ok(config.expiresAt > Date.now() && config.expiresAt < Date.now() + 3601000);
    assert.ok(!JSON.stringify(config).includes(process.env.TURN_SECRET));
  } finally {
    for (const [key, value] of [
      ["ZUNO_DEPLOYMENT", old.mode],
      ["TURN_URLS", old.urls],
      ["TURN_SECRET", old.secret],
    ])
      value === undefined ? delete process.env[key] : (process.env[key] = value);
  }
});

test("leaving while authentication is pending cancels the join instead of creating ghost presence", async () => {
  let release;
  const identity = new Promise((resolve) => {
    release = resolve;
  });
  let joined = false;
  const gateway = new RoomGateway(
    {},
    {
      identity: () => identity,
      limit: async () => {},
    },
    {
      join: () => {
        joined = true;
        return { ok: true };
      },
      leave: () => ({ ok: true }),
    },
    {},
    { check: async () => {} },
  );
  const socket = { data: {}, connected: true, request: {} };
  const pending = gateway.voiceJoin(socket, "lounge");
  gateway.voiceLeave(socket);
  release({ id: "test-user" });
  assert.equal((await pending).ok, false);
  assert.equal(joined, false);
});

test("leaving during TURN credential fetch prevents ghost presence", async () => {
  let release;
  const config = new Promise((resolve) => {
    release = resolve;
  });
  let joined = false,
    preparing;
  const started = new Promise((resolve) => {
    preparing = resolve;
  });
  const gateway = new RoomGateway(
    {},
    { identity: async () => ({ id: "test" }), limit: async () => {} },
    {
      prepareConfig: () => {
        preparing();
        return config;
      },
      join: () => {
        joined = true;
        return { ok: true };
      },
      leave: () => ({ ok: true }),
    },
    {},
    { check: async () => {} },
  );
  const socket = { data: {}, connected: true, request: {} };
  const pending = gateway.voiceJoin(socket, "lounge");
  await started;
  gateway.voiceLeave(socket);
  release({});
  assert.equal((await pending).ok, false);
  assert.equal(joined, false);
});
