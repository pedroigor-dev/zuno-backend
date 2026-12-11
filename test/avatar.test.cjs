const { test } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { mkdtempSync, rmSync, readdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const temp = mkdtempSync(join(tmpdir(), "zuno-avatar-test-"));
delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = join(temp, "security.sqlite");
process.env.AVATAR_STORAGE_DIR = join(temp, "avatars");
process.env.ZUNO_DEPLOYMENT = "local";
process.env.ENABLE_DEV_AUTH = "true";
process.env.WEB_ORIGINS = "http://localhost:3001";
const { createApp } = require("../dist/main");
const { encodeAvatar } = require("../dist/media/encode-avatar");

test("avatar upload requires session/origin, optimizes files outside DB, replaces and removes media", async () => {
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  const png = await sharp({
    create: { width: 512, height: 512, channels: 4, background: "#8b5cf6" },
  })
    .png()
    .toBuffer();
  const headers = { Origin: "http://localhost:3001", "Content-Type": "application/octet-stream" };
  try {
    assert.equal(
      (await fetch(base + "/profile/avatar", { method: "POST", headers, body: png })).status,
      401,
    );
    const login = await fetch(base + "/auth/development", {
      method: "POST",
      headers: { Origin: headers.Origin },
    });
    headers.Cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (
        await fetch(base + "/profile/avatar", {
          method: "POST",
          headers: { ...headers, Origin: "https://evil.example" },
          body: png,
        })
      ).status,
      403,
    );
    let r = await fetch(base + "/profile/avatar", { method: "POST", headers, body: png });
    assert.equal(r.status, 201);
    const first = (await r.json()).avatar;
    assert.equal(first.animated, null);
    const image = await fetch(base + "/media/avatars/" + first.still);
    assert.equal(image.headers.get("content-type"), "image/webp");
    assert.match(image.headers.get("cache-control"), /immutable/);
    assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).width, 256);
    const meta = await (await fetch(base + "/profile/me", { headers })).json();
    assert.deepEqual(meta.avatar, first);
    assert.ok(JSON.stringify(meta).length < 200, "DB stores only keys, never image/base64");
    r = await fetch(base + "/profile/avatar", { method: "POST", headers, body: png });
    assert.equal(r.status, 201);
    const second = (await r.json()).avatar;
    assert.notEqual(second.still, first.still);
    assert.equal((await fetch(base + "/media/avatars/" + first.still)).status, 404);
    assert.equal(readdirSync(process.env.AVATAR_STORAGE_DIR).length, 1);
    r = await fetch(base + "/profile/avatar", {
      method: "POST",
      headers,
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
    });
    assert.equal(r.status, 400);
    r = await fetch(base + "/profile/avatar", {
      method: "POST",
      headers,
      body: Buffer.alloc(5 * 1024 * 1024 + 1),
    });
    assert.equal(r.status, 413);
    assert.equal(
      (await fetch(base + "/profile/avatar", { method: "DELETE", headers })).status,
      200,
    );
    assert.equal((await fetch(base + "/media/avatars/" + second.still)).status, 404);
    assert.equal(readdirSync(process.env.AVATAR_STORAGE_DIR).length, 0);
  } finally {
    await app.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("animated GIF produces a static poster and a bounded animated WebP; excess frames rejected", async () => {
  const header = Buffer.from("47494638396101000100800000ffffff000000", "hex");
  const frame = Buffer.from("21f904000a0000002c0000000001000100000202440100", "hex");
  const gif = Buffer.concat([
    header,
    frame,
    Buffer.from(frame.toString("hex").replace("02440100", "024c0100"), "hex"),
    Buffer.from("3b", "hex"),
  ]);
  const output = await encodeAvatar(gif);
  assert.equal((await sharp(output.still).metadata()).pages || 1, 1);
  assert.equal((await sharp(output.animated).metadata()).pages, 2);
  const excessive = Buffer.concat([header, ...Array(61).fill(frame), Buffer.from("3b", "hex")]);
  await assert.rejects(encodeAvatar(excessive), /60 quadros/);
  await assert.rejects(encodeAvatar(Buffer.from("not an image")));
});
