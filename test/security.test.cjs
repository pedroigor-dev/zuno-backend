const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
const temp = mkdtempSync(join(tmpdir(), "zuno-security-"));
process.env.SQLITE_PATH = join(temp, "security.sqlite");
const { createApp } = require("../dist/main");
const { AuthService, digest } = require("../dist/security/auth-service");
const { validateDeployment } = require("../dist/security/deployment");

test("sessions, CSRF, expiry, logout and durable atomic quotas", async () => {
  let app = await createApp();
  await app.listen(0, "127.0.0.1");
  let base = await app.getUrl();
  let auth = app.get(AuthService);
  const user = { id: "test:" + randomUUID(), name: "Security test" };
  let session, raw;
  await auth.issue(
    { headers: {} },
    {
      cookie: (n, v, opts) => {
        session = n + "=" + v;
        raw = v;
        assert.equal(opts.httpOnly, true);
        assert.equal(opts.sameSite, "lax");
      },
    },
    user,
  );
  const headers = {
    Origin: "http://localhost:3001",
    Cookie: session,
    "Content-Type": "application/json",
  };
  try {
    assert.equal(
      (await fetch(base + "/rooms", { method: "POST", headers: { Origin: headers.Origin } }))
        .status,
      401,
    );
    assert.equal(
      (
        await fetch(base + "/rooms", {
          method: "POST",
          headers: { ...headers, Origin: "https://evil.test" },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(base + "/auth/github/callback?code=x&state=bad")).status, 400);
    assert.equal(
      (await fetch(base + "/auth/development", { method: "POST", headers })).status,
      404,
    );
    const me = await (await fetch(base + "/auth/me", { headers })).json();
    assert.equal(me.user.id, user.id);
    const room = "room:" + randomUUID();
    const parallel = await Promise.allSettled(
      Array.from({ length: 8 }, () => auth.reserve(user, room)),
    );
    assert.equal(parallel.filter((x) => x.status === "fulfilled").length, 1);
    const lease = parallel.find((x) => x.status === "fulfilled").value;
    await auth.release(lease);
    assert.equal((await auth.usage(user)).used, 1);
    await app.close();
    app = await createApp();
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
    auth = app.get(AuthService);
    assert.equal((await auth.usage(user)).used, 1);
    assert.equal((await (await fetch(base + "/auth/me", { headers })).json()).user.id, user.id);
    for (let i = 1; i < 10; i++) await auth.release(await auth.reserve(user, room));
    await assert.rejects(auth.reserve(user, room), (e) => e.getStatus() === 429);
    const reset = (Math.floor(Date.now() / 86400000) + 1) * 86400000;
    await auth.store.transact((tx) => tx.put(`exec:day:${user.id}:${reset}`, 50, reset));
    assert.equal((await auth.usage(user)).remaining, 0);
    await assert.rejects(auth.reserve(user, "new-room"), (e) => e.getStatus() === 429);
    assert.equal((await fetch(base + "/auth/logout", { method: "POST", headers })).status, 201);
    assert.equal((await (await fetch(base + "/auth/me", { headers })).json()).user, null);
    await auth.store.transact((tx) => tx.put("session:" + digest(raw), user, Date.now() - 100));
    assert.equal((await (await fetch(base + "/auth/me", { headers })).json()).user, null);
  } finally {
    await app.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("public mode refuses local login and incomplete deployment", () => {
  process.env.ZUNO_DEPLOYMENT = "public";
  process.env.ENABLE_DEV_AUTH = "true";
  assert.throws(validateDeployment, /forbidden/);
  delete process.env.ENABLE_DEV_AUTH;
  assert.throws(validateDeployment, /Missing/);
  delete process.env.ZUNO_DEPLOYMENT;
});

test("GitHub OAuth binds state to browser, uses PKCE and rejects replay/open redirects", async () => {
  process.env.GITHUB_CLIENT_ID = "test-client";
  process.env.GITHUB_CLIENT_SECRET = "test-secret-not-real";
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl(),
    originalFetch = global.fetch;
  let verifier,
    grant = "",
    reported = "";
  global.fetch = async (url, options) => {
    if (url === "https://github.com/login/oauth/access_token") {
      verifier = JSON.parse(options.body).code_verifier;
      return new Response(JSON.stringify({ scope: grant, access_token: "mock-provider-token" }), {
        status: 200,
      });
    }
    if (url === "https://api.github.com/user")
      return new Response(JSON.stringify({ id: 12345, login: "tester" }), {
        status: 200,
        headers: { "x-oauth-scopes": reported },
      });
    return originalFetch(url, options);
  };
  try {
    assert.equal(
      (
        await originalFetch(base + "/auth/github?returnTo=https://evil.test", {
          redirect: "manual",
        })
      ).status,
      400,
    );
    const start = await originalFetch(base + "/auth/github?returnTo=/?studio=open", {
      redirect: "manual",
    });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location")),
      state = location.searchParams.get("state");
    const cookie = start.headers.get("set-cookie").split(";")[0];
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    const callback = base + "/auth/github/callback?code=test&state=" + state;
    assert.equal((await originalFetch(callback, { redirect: "manual" })).status, 400);
    const done = await originalFetch(callback, { redirect: "manual", headers: { Cookie: cookie } });
    assert.equal(done.status, 302);
    assert.equal(done.headers.get("location"), "http://localhost:3001/?studio=open");
    assert.equal(
      require("node:crypto").createHash("sha256").update(verifier).digest("base64url"),
      location.searchParams.get("code_challenge"),
    );
    assert.equal(
      (await originalFetch(callback, { redirect: "manual", headers: { Cookie: cookie } })).status,
      400,
    );
    const session = done.headers
      .getSetCookie()
      .find((c) => c.startsWith("zuno_session="))
      .split(";")[0];
    const me = await (
      await originalFetch(base + "/auth/me", { headers: { Cookie: session } })
    ).json();
    assert.equal(me.user.id, "github:12345");
    for (const [scope, header] of [
      ["repo", ""],
      ["", "user:email"],
      [undefined, ""],
    ]) {
      grant = scope;
      reported = header;
      const r = await originalFetch(base + "/auth/github", { redirect: "manual" });
      const nonce = new URL(r.headers.get("location")).searchParams.get("state");
      const result = await originalFetch(base + "/auth/github/callback?code=x&state=" + nonce, {
        redirect: "manual",
        headers: { cookie: r.headers.get("set-cookie").split(";")[0] },
      });
      assert.equal(result.status, 403);
      assert.ok(!result.headers.getSetCookie().some((c) => c.startsWith("zuno_session=")));
    }
  } finally {
    global.fetch = originalFetch;
    delete process.env.GITHUB_CLIENT_ID;
    delete process.env.GITHUB_CLIENT_SECRET;
    await app.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("public worker fails closed without runsc and pinned images", () => {
  const { spawnSync } = require("node:child_process");
  for (const runtime of ["runc", "runsc"]) {
    const result = spawnSync(process.execPath, ["runner/server.mjs"], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        ZUNO_DEPLOYMENT: "public",
        SANDBOX_RUNTIME: runtime,
        RUNNER_SECRET: "x".repeat(32),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, runtime === "runc" ? /requires gVisor/ : /pinned/);
  }
});
