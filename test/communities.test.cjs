const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { io } = require("socket.io-client");
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = join(mkdtempSync(join(tmpdir(), "zuno-community-")), "qa.sqlite");
process.env.ZUNO_DEPLOYMENT = "local";
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const origin = "http://localhost:3001";
test(
  "private communities persist and synchronize across accounts without cross-member writes",
  { timeout: 30000 },
  async () => {
    let app = await createApp();
    await app.listen(0, "127.0.0.1");
    let base = await app.getUrl();
    const sockets = [];
    try {
      async function account(name) {
        let cookie;
        await app
          .get(AuthService)
          .issue(
            { headers: {} },
            { cookie: (k, v) => (cookie = `${k}=${v}`) },
            { id: randomUUID(), name },
          );
        return cookie;
      }
      const a = await account("Alice"),
        b = await account("Bob"),
        x = await account("Outsider");
      async function req(cookie, path = "", method = "GET", body, status = 200) {
        const r = await fetch(base + "/communities" + path, {
          method,
          headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await r.json();
        assert.equal(r.status, status, JSON.stringify(data));
        return data;
      }
      const created = await req(a, "", "POST", { name: "Comunidade QA" }, 201),
        id = created.id;
      assert.deepEqual(await req(b), []);
      await req(b, `/${id}/studio`, "GET", null, 404);
      const invite = await req(a, `/${id}/invite`, "POST", null, 201);
      await req(b, "/join", "POST", { token: invite.token }, 201);
      await req(b, "/join", "POST", { token: invite.token }, 201);
      const groups = await req(b);
      assert.equal(groups.length, 1);
      assert.equal(groups[0].id, id);
      assert.deepEqual(groups[0].participants.map((p) => p.name).sort(), ["Alice", "Bob"]);
      const ch = groups[0].channels[0].id;
      assert.deepEqual(await req(a, `/${id}/studio`), await req(b, `/${id}/studio`));
      await req(b, `/${id}/channels`, "POST", { name: "forbidden" }, 403);
      await req(b, `/${id}/invite`, "POST", null, 403);
      const createdCh = await req(a, `/${id}/channels`, "POST", { name: "codigo" }, 201);
      await req(a, `/${id}/channels`, "POST", { name: "codigo" }, 409);
      assert.ok((await req(b))[0].channels.some((c) => c.id === createdCh.id));
      async function connect(cookie) {
        const s = io(base + "/communities", {
          autoConnect: false,
          transports: ["websocket"],
          extraHeaders: { Cookie: cookie, Origin: origin },
        });
        sockets.push(s);
        await new Promise((resolve, reject) => {
          s.once("connect", resolve);
          s.once("connect_error", reject);
          s.connect();
        });
        return s;
      }
      const bob = await connect(b),
        outsider = await connect(x);
      let leaked = false;
      outsider.on("community.changed", () => (leaked = true));
      const event = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no live message event")), 3000);
        bob.once("community.changed", (e) => {
          clearTimeout(timer);
          resolve(e);
        });
      });
      const message = { id: randomUUID(), content: "Olá Bob", reply: "" };
      await req(a, `/channels/${ch}/messages`, "POST", message, 201);
      assert.equal((await event).channelId, ch);
      await req(a, `/channels/${ch}/messages`, "POST", message, 201);
      let history = await req(b, `/channels/${ch}/messages`);
      assert.equal(history.messages.length, 1);
      assert.equal(history.messages[0].own, false);
      await req(b, `/channels/${ch}/messages/${message.id}`, "PATCH", { content: "forged" }, 403);
      await req(b, `/channels/${ch}/messages/${message.id}`, "DELETE", null, 403);
      await req(x, `/channels/${ch}/messages`, "GET", null, 404);
      await req(
        x,
        `/channels/${ch}/messages`,
        "POST",
        { id: randomUUID(), content: "forged" },
        404,
      );
      await req(a, `/channels/${ch}/messages/${message.id}`, "PATCH", { content: "Editada" });
      await req(
        b,
        `/channels/${ch}/messages/${message.id}/reactions`,
        "POST",
        { emoji: "💜" },
        201,
      );
      history = await req(a, `/channels/${ch}/messages`);
      assert.equal(history.messages[0].content, "Editada");
      assert.equal(history.messages[0].reactions["💜"].count, 1);
      assert.equal(history.messages[0].reactions["💜"].selected, false);
      await req(b, "/profile", "PATCH", { name: "Bob novo" });
      const own = { id: randomUUID(), content: "Resposta", reply: "Alice: Editada" };
      await req(b, `/channels/${ch}/messages`, "POST", own, 201);
      assert.ok(
        (await req(a, `/channels/${ch}/messages`)).messages.some((m) => m.author === "Bob novo"),
      );
      await req(
        a,
        `/channels/${ch}/messages`,
        "POST",
        { id: randomUUID(), content: "x".repeat(4001) },
        400,
      );
      // Populate across the two accounts without exceeding either account's minute quota.
      for (let i = 0; i < 52; i++)
        await req(
          i % 2 ? a : b,
          `/channels/${ch}/messages`,
          "POST",
          { id: randomUUID(), content: `histórico ${i}` },
          201,
        );
      history = await req(b, `/channels/${ch}/messages`);
      assert.equal(history.messages.length, 50);
      assert.equal(history.hasMore, true);
      const older = await req(b, `/channels/${ch}/messages?before=${history.messages[0].id}`);
      assert.equal(older.messages.length, 4);
      assert.equal(leaked, false);
      sockets.forEach((s) => s.disconnect());
      await app.close();
      app = await createApp();
      await app.listen(0, "127.0.0.1");
      base = await app.getUrl();
      assert.equal((await req(b))[0].id, id);
      assert.equal((await req(b, `/channels/${ch}/messages`)).messages.length, 50);
      await req(b, `/channels/${ch}/messages/${own.id}`, "DELETE");
      // A renamed account must retain its name in new memberships and new sessions.
      const identity = await app.get(AuthService).identity({ headers: { cookie: b } });
      assert.equal(identity.name, "Bob novo");
      let freshCookie;
      await app
        .get(AuthService)
        .issue(
          { headers: {} },
          { cookie: (k, v) => (freshCookie = `${k}=${v}`) },
          { ...identity, name: "Bob do GitHub" },
        );
      assert.equal(
        (await app.get(AuthService).identity({ headers: { cookie: freshCookie } })).name,
        "Bob novo",
      );
      const newGroup = await req(
        freshCookie,
        "",
        "POST",
        { name: "Nova comunidade após renomear" },
        201,
      );
      const newMembership = (await req(freshCookie)).find((c) => c.id === newGroup.id);
      assert.equal(newMembership.participants[0].name, "Bob novo");
    } finally {
      sockets.forEach((s) => s.disconnect());
      await app.close();
    }
  },
);
