const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const dir = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "zuno-account-"));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = dir + "/account.sqlite";
process.env.AVATAR_STORAGE_DIR = dir + "/images";
const { createApp } = require("../dist/main");
const { AuthService, digest } = require("../dist/security/auth-service");
const { CommunityService } = require("../dist/communities/community-service");
const { AvatarStorage } = require("../dist/media/avatar-storage");
test("account controls isolate sessions, require recent login, transfer shared spaces and erase own data", async () => {
  const app = await createApp();
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl(),
      auth = app.get(AuthService),
      svc = app.get(CommunityService);
    const alice = { id: "test:" + randomUUID(), name: "Alice" },
      bob = { id: "test:" + randomUUID(), name: "Bob" };
    async function issue(user) {
      let cookie;
      await auth.issue(
        { headers: { "user-agent": "Mozilla Chrome/1 Windows" } },
        { cookie: (n, v) => (cookie = n + "=" + v) },
        user,
      );
      return cookie;
    }
    const a = await issue(alice),
      second = await issue(alice),
      b = await issue(bob);
    async function call(
      cookie,
      path = "",
      body,
      expected = body ? 201 : 200,
      origin = "http://localhost:3001",
    ) {
      const r = await fetch(base + "/auth/account" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie, origin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      assert.equal(r.status, expected, JSON.stringify(data));
      return data;
    }
    const state = await call(a);
    assert.equal(state.sessions.length, 2);
    assert.equal(state.sessions.filter((x) => x.current).length, 1);
    assert.ok(!JSON.stringify(state).includes(digest(a.split("=")[1])));
    await call(b, "/revoke", { id: state.sessions.find((x) => !x.current).id }, 404);
    await call(a, "/revoke", { id: "others" }, 403, "https://evil.invalid");
    await call(a, "/revoke", { id: state.sessions.find((x) => !x.current).id });
    await call(second, "", undefined, 401);
    const again = await issue(alice);
    await call(a, "/revoke", { id: "others" });
    await call(again, "", undefined, 401);
    const solo = await svc.create(alice, { name: "Só minha" }),
      group = await svc.create(alice, { name: "Sala de estudo" });
    await svc.join(bob, (await svc.invite(alice, group.id)).token);
    const ch = (await svc.list(bob))[0].channels[0].id;
    await svc.send(bob, ch, { id: randomUUID(), content: "Manter" });
    await svc.send(alice, ch, { id: randomUUID(), content: "Excluir" });
    await svc.rename(alice, { name: "Nome novo" });
    const avatar = randomUUID() + "-still.webp",
      store = app.get(AvatarStorage);
    await store.put(avatar, Buffer.from("dummy"));
    await auth.store.transact((tx) =>
      tx.put("avatar:" + alice.id, { still: avatar }, Number.MAX_SAFE_INTEGER),
    );
    const body = { confirmation: "EXCLUIR", owners: { [solo.id]: "delete", [group.id]: bob.id } };
    await call(a, "/delete", { ...body, confirmation: "" }, 400);
    await call(
      a,
      "/delete",
      { ...body, owners: { [solo.id]: "delete", [group.id]: "delete" } },
      409,
    );
    assert.equal((await call(a)).owned.length, 2);
    const old = await issue(alice);
    await auth.store.transact((tx) =>
      tx.put(
        "session:" + digest(old.split("=")[1]),
        { ...alice, created: Date.now() - 700000 },
        Date.now() + 100000,
      ),
    );
    await call(old, "/delete", body, 403);
    await call(a, "/delete", body);
    await call(a, "", undefined, 401);
    await call(old, "", undefined, 401);
    await assert.rejects(store.get(avatar));
    assert.equal((await call(b)).owned[0].id, group.id);
    assert.deepEqual(
      (await svc.history(bob, ch)).messages.map((m) => m.content),
      ["Manter"],
    );
    assert.equal((await call(await issue(alice))).name, "Alice");
    assert.equal((await svc.list(alice)).length, 0);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
