// Manual browser QA only. This entry point is never imported by the API server.
// Two disposable accounts, isolated SQLite/media, loopback binding, no OAuth or TURN keys.
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
for (const key of Object.keys(process.env)) {
  if (/^(DATABASE_URL$|GITHUB_|TURN_|METERED_|AVATAR_S3_|AWS_)/.test(key)) delete process.env[key];
}
const temp = mkdtempSync(join(tmpdir(), "zuno-browser-qa-"));
Object.assign(process.env, {
  ZUNO_DEPLOYMENT: "local",
  SQLITE_PATH: join(temp, "qa.sqlite"),
  AVATAR_STORAGE_DIR: join(temp, "avatars"),
  WEB_ORIGINS: "http://127.0.0.2:3091",
  PUBLIC_WEB_URL: "http://127.0.0.2:3091",
  STUN_URLS: "",
  EXECUTION_ENABLED: "false",
});
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const { RoomService } = require("../dist/rooms/room-service");
(async () => {
  const app = await createApp();
  const users = {
    alice: { id: randomUUID(), name: "Alice QA" },
    bob: { id: randomUUID(), name: "Bob QA" },
  };
  let room;
  const server = app.getHttpAdapter().getInstance();
  server.get("/qa/login/:account", async (req, res) => {
    if (!users[req.params.account]) return res.sendStatus(404);
    await app.get(AuthService).issue(req, res, users[req.params.account]);
    res.redirect("http://127.0.0.2:3091/dev/profile-check");
  });
  server.get("/qa/room", async (req, res) => {
    try {
      await app.get(AuthService).identity(req);
      res.json({ id: room.room.id, token: room.token });
    } catch {
      res.sendStatus(401);
    }
  });
  await app.listen(3092, "127.0.0.2");
  room = await app
    .get(RoomService)
    .create({ title: "Sala de diagnóstico isolada", challengeId: "free" });
  console.log("QA ready: http://127.0.0.2:3092/qa/login/alice and /qa/login/bob");
})();
