const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const dir = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "zuno-chat-"));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = dir + "/test.sqlite";
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const { CommunityService } = require("../dist/communities/community-service");
const { CommunityManagement } = require("../dist/communities/community-management");
test("guest shares central chat, voice and drawing without member privileges", async () => {
  const sockets = [];
  const app = await createApp();
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl(),
      api = "/communities",
      user = { id: randomUUID(), name: "Ana" };
    let account;
    await app
      .get(AuthService)
      .issue({ headers: {} }, { cookie: (n, v) => (account = n + "=" + v) }, user);
    const call = async (
      path,
      cookie,
      body,
      status = body ? 201 : 200,
      method = body ? "POST" : "GET",
    ) => {
      const r = await fetch(base + path, {
        headers: { cookie, origin: "http://localhost:3001", "Content-Type": "application/json" },
        method,
        body: JSON.stringify(body),
      });
      const json = await r.json();
      assert.equal(r.status, status, JSON.stringify(json));
      return { ...json, cookie: r.headers.get("set-cookie")?.split(";")[0] };
    };

    const { cookie: g, user: visitor } = await call("/auth/guest", "", { name: "Admin" });
    assert.equal(visitor.name, "Visitante");
    assert.equal((await call("/auth/me", g)).user.name, "Visitante");
    assert.equal((await call(api, g))[0].id, "central");
    await call(api, g, { name: "Teste" }, 403);
    await call(api + "/profile", g, { name: "Outro" }, 403, "PATCH");
    await call("/profile/avatar", g, undefined, 403, "DELETE");
    await call("/rooms", g, { title: "Teste" }, 403);
    const svc = app.get(CommunityService),
      mgr = app.get(CommunityManagement);
    const { id } = await svc.create(user, { name: "Clube" });
    await call(api + "/" + id + "/studio", g, undefined, 403);
    await call(api + "/" + id + "/channels", g, { name: "teste" }, 403);
    const { id: c } = await svc.createChannel(user, id, { name: "teste" });
    const path = api + "/channels/open-" + c + "/messages";
    await call(path, g, undefined, 404);
    await call(api + "/channels/" + c + "/messages", g, undefined, 404);
    await svc.send(user, c, { id: randomUUID(), content: "reservado" });
    const edit = (value) =>
      mgr.channel(user, id, c, { name: "teste", description: "", private: value, guests: true });
    await edit(false);
    assert.equal((await call(path, g)).messages.length, 0);
    const msg = (content) => ({ id: randomUUID(), content });
    await call(path, g, msg("teste.com"), 400);
    await call(path, g, { ...msg("oi"), attachmentId: randomUUID() }, 403);
    const post = await call(path, g, msg("Olá"));
    await call(path, g, msg("Olá"), 429);
    await call(path + "/" + post.id + "/reactions", account, { emoji: "🔥" });
    await call(path, account, { ...msg("Oi!"), reply: "Olá" });
    const result = await call(path, g);
    assert.equal(result.messages[1].reply, "Olá");
    assert.equal(result.messages[0].reactions["🔥"].count, 1);
    assert.equal((await svc.history(user, c)).messages[1].author, "Visitante");
    await svc.send(user, c, { id: randomUUID(), content: "público", reply: "reservado" });
    assert.doesNotMatch(JSON.stringify(await call(path, g)), /reservado/);
    await edit(true);
    await call(path, g, undefined, 404);
    await call(path, g, msg("fechado"), 404);
    const chat = api + "/channels/central-geral/messages";
    await call(chat, g, msg("Mensagem pública " + randomUUID()));
    assert.equal((await call(chat, account)).messages.at(-1).author, "Visitante");
    const room = await call(api + "/central/studio", g);
    assert.equal((await call(api + "/central/studio", account)).room.id, room.room.id);
    await call("/rooms/" + room.room.id + "/executions", g, {}, 403);
    const other = await svc.studio(user, id);
    await call("/rooms/" + other.room.id, g, undefined, 403);
    async function connect(cookie) {
      const { ticket } = await call("/auth/socket-ticket", cookie, {});
      const s = require("socket.io-client").io(base, {
        auth: { ticket, roomId: room.room.id, token: room.token, name: "Ana" },
        extraHeaders: { Origin: "http://localhost:3001" },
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
    const send = (s, event, data) => s.timeout(3000).emitWithAck(event, data);
    const a = await connect(account),
      v = await connect(g);
    assert.equal((await send(v, "room.rename", "Ana")).ok, false);
    process.env.TURN_PROVIDER = "direct";
    assert.equal((await send(a, "voice.join", "lounge")).ok, false);
    const consent = { channel: "lounge", directConsent: true };
    assert.equal((await send(a, "voice.join", consent)).ok, true);
    const joined = await send(v, "voice.join", consent);
    assert.equal(joined.config.iceTransportPolicy, "all");
    assert.ok(joined.config.iceServers.every((s) => s.urls.every((u) => u.startsWith("stun:"))));
    assert.deepEqual(joined.roster.members.map((m) => m.name).sort(), ["Ana", "Visitante"]);
    await send(a, "voice.leave", null);
    await send(v, "voice.leave", null);
    process.env.TURN_PROVIDER = "socket";
    assert.equal((await send(a, "voice.join", consent)).ok, false);
    const oldClient = { channel: "lounge", socketConsent: true };
    assert.equal((await send(v, "voice.join", oldClient)).ok, false);
    const socketJoin = { ...oldClient, codec: "opus1" };
    const host = await send(a, "voice.join", socketJoin),
      guest = await send(v, "voice.join", socketJoin);
    assert.equal(host.ok, true);
    assert.equal(guest.ok, true);
    assert.deepEqual(host.config.iceServers, []);
    assert.equal((await send(a, "voice.signal", {})).ok, false);
    const received = [];
    v.on("voice.frame", (data) => received.push(data));
    const frame = { session: host.self.session, opus: Buffer.alloc(240, 128) };
    a.emit("voice.frame", { ...frame, session: "stale" });
    a.emit("voice.frame", { ...frame, opus: Buffer.alloc(241) });
    await send(a, "voice.state", { muted: true, deafened: false });
    a.emit("voice.frame", frame);
    await send(a, "voice.state", { muted: false, deafened: false });
    const delivered = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("No audio")), 2000);
      v.once("voice.frame", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    a.emit("voice.frame", frame);
    await delivered;
    assert.equal(received.length, 1);
    assert.equal(
      received[0].subarray(0, 16).toString("hex"),
      host.self.session.replaceAll("-", ""),
    );
    assert.equal(
      received[0].subarray(16, 32).toString("hex"),
      guest.self.session.replaceAll("-", ""),
    );
    assert.deepEqual(received[0].subarray(32), frame.opus);
    const drawing = {
      elements: [
        {
          id: "rect",
          type: "rectangle",
          x: 1,
          y: 2,
          width: 50,
          height: 50,
          version: 1,
          versionNonce: 1,
          isDeleted: false,
        },
      ],
      files: {},
    };
    assert.equal(
      (await send(v, "room.operation", { id: randomUUID(), type: "drawing.merge", drawing })).ok,
      true,
    );
    assert.equal(
      (await call(api + "/central/studio", account)).room.state.drawing.elements[0].id,
      "rect",
    );
    assert.equal(
      (
        await send(v, "room.operation", {
          id: randomUUID(),
          type: "drawing.merge",
          drawing: { ...drawing, files: { file: {} } },
        })
      ).ok,
      false,
    );
    assert.equal(
      (
        await send(v, "room.operation", {
          id: randomUUID(),
          type: "code.save",
          language: "javascript",
          code: "console.log(1)",
          baseVersion: room.room.state.codeVersion,
        })
      ).ok,
      true,
    );
    await call(api + "/claim", account, {}, 403);
    const second = (await call("/auth/guest", "", {})).cookie;
    const secondMessage = await call(chat, second, msg("Vincular"));
    let upgraded;
    await app
      .get(AuthService)
      .issue({ headers: { cookie: second } }, { cookie: (n, v) => (upgraded = n + "=" + v) }, user);
    assert.equal((await call("/auth/me", upgraded)).canClaim, true);
    await call(api + "/claim", upgraded, {});
    await call(api + "/claim", upgraded, {}, 403);
    assert.equal(
      (await call(chat, upgraded)).messages.find((m) => m.id === secondMessage.id).author,
      "Ana",
    );
    const disconnected = new Promise((ok) => v.once("disconnect", ok));
    await call("/auth/logout", g, {});
    await call(api, g, undefined, 401);
    await disconnected;
    assert.equal(v.connected, false);
  } finally {
    sockets.forEach((s) => s.disconnect());
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
