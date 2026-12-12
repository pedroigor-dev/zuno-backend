const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const dir = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "zuno-chat-"));
delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = dir + "/test.sqlite";
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const { CommunityService } = require("../dist/communities/community-service");
const { CommunityManagement } = require("../dist/communities/community-management");
test("guest and member exchange text only with explicit channel permission", async () => {
  const app = await createApp();
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl(),
      api = "/auth/public-chat",
      user = { id: randomUUID(), name: "Ana" };
    let account;
    await app
      .get(AuthService)
      .issue({ headers: {} }, { cookie: (n, v) => (account = n + "=" + v) }, user);
    const call = async (path, cookie, body, status = body ? 201 : 200) => {
      const r = await fetch(base + path, {
        headers: { cookie, origin: "http://localhost:3001", "Content-Type": "application/json" },
        method: body ? "POST" : "GET",
        body: JSON.stringify(body),
      });
      const json = await r.json();
      assert.equal(r.status, status, JSON.stringify(json));
      return { ...json, cookie: r.headers.get("set-cookie")?.split(";")[0] };
    };
    const { cookie: g } = await call(api + "/guest", "", { name: "Léo" });
    await call("/communities", g, { name: "Teste" }, 401);
    const svc = app.get(CommunityService),
      mgr = app.get(CommunityManagement);
    const { id } = await svc.create(user, { name: "Clube" });
    const { id: c } = await svc.createChannel(user, id, { name: "teste" });
    const path = api + "?channel=" + c;
    await call(path, g, undefined, 403);
    await svc.send(user, c, { id: randomUUID(), content: "reservado" });
    const edit = (value) =>
      mgr.channel(user, id, c, { name: "teste", description: "", private: value, guests: true });
    await edit(false);
    assert.equal((await call(path, g)).messages.length, 0);
    await call(path, g, { content: "teste.com" }, 400);
    await call(path, g, { content: "oi", attachmentId: randomUUID() }, 400);
    const [post] = (await call(path, g, { content: "Olá" })).messages;
    assert.ok(post.guest);
    await call(path, g, { content: "Olá" }, 429);
    await call(path, account, { messageId: post.id, emoji: "🔥" });
    await call(path, account, { replyId: post.id, content: "Oi!" });
    const result = await call(path, g);
    assert.equal(result.messages[1].reply, "Olá");
    assert.equal(Number(result.messages[0].reactions[0].total), 1);
    assert.match(JSON.stringify(await svc.history(user, c)), /Léo · Visitante/);
    await svc.send(user, c, { id: randomUUID(), content: "público", reply: "reservado" });
    assert.doesNotMatch(JSON.stringify(await call(path, g)), /reservado/);
    await edit(true);
    await call(path, g, undefined, 403);
    await call(path, g, { content: "fechado" }, 403);
    await call(api + "/claim", account + "; " + g, {});
    await call(api + "?channel=central-geral", g, undefined, 401);
    assert.equal((await call(api + "?channel=central-geral", account)).name, "Léo");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
