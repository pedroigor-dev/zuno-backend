const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { OAuth2Client } = require("google-auth-library");
const { createHash } = require("node:crypto");
test("Google binds browser, provider, nonce, PKCE and session to the verified subject", async (t) => {
  const temp = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "zuno-google-"));
  process.env.SQLITE_PATH = temp + "/state.sqlite";
  delete process.env.DATABASE_URL;
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-only";
  const { createApp } = require("../dist/main");
  const app = await createApp();
  t.after(async () => {
    await app.close();
    rmSync(temp, { recursive: true, force: true });
  });
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl(),
    request = global.fetch;
  let query,
    nonce,
    verifier,
    scope = "openid https://www.googleapis.com/auth/userinfo.profile";
  t.mock.method(global, "fetch", async (url, opts) => {
    if (url !== "https://oauth2.googleapis.com/token") return request(url, opts);
    verifier = opts.body.get("code_verifier");
    return Response.json({ id_token: "fake", scope });
  });
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ audience }) => {
    assert.equal(audience, "test-client");
    return { getPayload: () => ({ aud: audience, sub: "12345", name: "Teste", nonce }) };
  });
  const get = (path, cookie = "") =>
    request(base + path, { redirect: "manual", headers: { cookie } });
  const begin = async () => {
    const start = await get("/auth/google?returnTo=/");
    assert.equal(start.status, 302);
    query = new URL(start.headers.get("location")).searchParams;
    nonce = query.get("nonce");
    assert.ok(nonce);
    assert.equal(query.get("scope"), "openid profile");
    return [
      "/auth/google/callback?code=ok&state=" + query.get("state"),
      start.headers.get("set-cookie").split(";")[0],
    ];
  };
  assert.equal((await get("/auth/google?returnTo=https://example.org")).status, 400);
  const [wrong, cookie] = await begin();
  assert.equal((await get(wrong.replace("google", "github"), cookie)).status, 400);
  const mismatch = await begin();
  nonce = "bad";
  assert.equal((await get(...mismatch)).status, 401);
  scope = "openid profile https://www.googleapis.com/auth/drive";
  assert.equal((await get(...(await begin()))).status, 401);
  scope = "openid profile";
  const args = await begin();
  assert.equal((await get(args[0])).status, 400);
  const result = await get(...args);
  assert.equal(result.status, 302);
  assert.equal(
    createHash("sha256").update(verifier).digest("base64url"),
    query.get("code_challenge"),
  );
  const session = result.headers
    .getSetCookie()
    .find((c) => c.startsWith("zuno_session="))
    .split(";")[0];
  assert.equal((await (await get("/auth/me", session)).json()).user.id, "google:12345");
  assert.equal((await get(...args)).status, 400);
});
