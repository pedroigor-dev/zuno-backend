const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const sharp = require("sharp");
const temp = mkdtempSync(join(tmpdir(), "zuno-admin-"));
process.env.SQLITE_PATH = join(temp, "qa.sqlite");
process.env.AVATAR_STORAGE_DIR = join(temp, "media");
process.env.ZUNO_DEPLOYMENT = "local";
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
delete process.env.AVATAR_S3_BUCKET;
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
test(
  "two accounts: roles, revocation, protected media, shared attachments and server settings",
  { timeout: 30000 },
  async () => {
    const app = await createApp();
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    try {
      async function user(name) {
        const identity = { id: randomUUID(), name };
        let cookie;
        await app
          .get(AuthService)
          .issue({ headers: {} }, { cookie: (k, v) => (cookie = `${k}=${v}`) }, identity);
        return { ...identity, cookie };
      }
      const a = await user("Owner"),
        b = await user("Member"),
        x = await user("Outsider");
      async function req(u, path = "", method = "GET", body, status = 200) {
        const r = await fetch(base + "/communities" + path, {
          method,
          headers: {
            Cookie: u?.cookie || "",
            Origin: "http://localhost:3001",
            "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",
          },
          body:
            body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
        });
        const v = await r.json();
        assert.equal(r.status, status, JSON.stringify(v));
        return v;
      }
      const { id } = await req(a, "", "POST", { name: "Shared studio" }, 201);
      const invite = await req(a, `/${id}/invite`, "POST", undefined, 201);
      await req(b, "/join", "POST", { token: invite.token }, 201);
      await req(b, `/${id}/settings`, "PATCH", { name: "Hacked", description: "" }, 403);
      const role = await req(
        a,
        `/${id}/roles`,
        "POST",
        {
          name: "Moderação",
          color: "#a855f7",
          permissions: ["manageChannels", "manageMessages", "inviteMembers"],
        },
        201,
      );
      await req(b, `/${id}/members/${b.id}/roles`, "PATCH", { roles: [role.id] }, 403);
      await req(a, `/${id}/members/${b.id}/roles`, "PATCH", { roles: [randomUUID()] }, 400);
      await req(a, `/${id}/members/${b.id}/roles`, "PATCH", { roles: [role.id] });
      assert.ok((await req(b))[0].permissions.includes("manageChannels"));
      const ch = await req(b, `/${id}/channels`, "POST", { name: "projetos" }, 201);
      await req(b, `/${id}/channels/${ch.id}`, "PATCH", {
        name: "codigo",
        description: "Compartilhado",
      });
      await req(a, `/${id}/settings`, "PATCH", {
        name: "Nossa comunidade",
        description: "Dois participantes",
      });
      assert.equal((await req(b))[0].name, "Nossa comunidade");
      assert.equal((await req(b, `/${id}/studio`)).room.title, "Nossa comunidade · Studio");
      const png = await sharp({
        create: { width: 24, height: 16, channels: 4, background: "#aa44ff" },
      })
        .png()
        .toBuffer();
      await req(b, `/${id}/upload/banner?name=capa`, "POST", png, 403);
      await req(a, `/${id}/upload/banner?name=capa`, "POST", Buffer.from("<svg/>"), 400);
      const banner = await req(a, `/${id}/upload/banner?name=capa`, "POST", png, 201);
      assert.equal((await req(b))[0].banner.id, banner.id);
      let response = await fetch(base + `/communities/media/${banner.id}`, {
        headers: { Cookie: b.cookie },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Type"), "image/webp");
      await req(x, `/media/${banner.id}`, "GET", undefined, 404);
      await req(null, `/media/${banner.id}`, "GET", undefined, 401);
      response = await fetch(base + `/media/avatars/${banner.id}-still.webp`);
      assert.equal(
        response.status,
        404,
        "private images must never leak through the public avatar route",
      );
      const header = Buffer.from("47494638396101000100800000ffffff000000", "hex"),
        frame = Buffer.from("21f904000a0000002c0000000001000100000202440100", "hex");
      const gif = Buffer.concat([
        header,
        frame,
        Buffer.from(frame.toString("hex").replace("02440100", "024c0100"), "hex"),
        Buffer.from("3b", "hex"),
      ]);
      const animated = await req(b, `/${id}/upload/attachment?name=animacao`, "POST", gif, 201);
      assert.equal(animated.animated, true);
      await req(a, `/media/${animated.id}?animated=1`, "GET", undefined, 404);
      response = await fetch(base + `/communities/media/${animated.id}?animated=1`, {
        headers: { Cookie: b.cookie },
      });
      assert.equal(response.status, 200);
      assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).pages, 2);
      const excessive = Buffer.concat([header, ...Array(61).fill(frame), Buffer.from("3b", "hex")]);
      await req(a, `/${id}/upload/banner?name=too_long`, "POST", excessive, 400);
      const attachment = await req(b, `/${id}/upload/attachment?name=desenho`, "POST", png, 201);
      await req(
        a,
        `/channels/${ch.id}/messages`,
        "POST",
        { id: randomUUID(), content: "", attachmentId: attachment.id },
        400,
      );
      const message = { id: randomUUID(), content: "", attachmentId: attachment.id };
      await req(b, `/channels/${ch.id}/messages`, "POST", message, 201);
      await req(b, `/channels/${ch.id}/messages`, "POST", message, 201);
      assert.equal(
        (await req(a, `/channels/${ch.id}/messages`)).messages[0].attachment.id,
        attachment.id,
      );
      await req(a, `/${id}/assets/${attachment.id}`, "DELETE", undefined, 409);
      const ownerMsg = { id: randomUUID(), content: "Moderate this" };
      await req(a, `/channels/${ch.id}/messages`, "POST", ownerMsg, 201);
      await req(
        b,
        `/channels/${ch.id}/messages/${ownerMsg.id}`,
        "PATCH",
        { content: "forged" },
        403,
      );
      await req(b, `/channels/${ch.id}/messages/${ownerMsg.id}`, "DELETE");
      await req(a, `/${id}/members/${b.id}/roles`, "PATCH", { roles: [] });
      await req(b, `/${id}/channels`, "POST", { name: "forbidden" }, 403);
      await req(a, `/${id}/roles/${role.id}`, "DELETE");
      const emoji = await req(a, `/${id}/upload/emoji?name=zuno_hi`, "POST", png, 201);
      assert.equal((await req(b))[0].emojis[0].id, emoji.id);
      await req(a, `/${id}/upload/emoji?name=zuno_hi`, "POST", png, 409);
      await req(a, `/${id}/upload/emoji?name=../../bad`, "POST", png, 400);
      await req(a, `/${id}/assets/${emoji.id}`, "DELETE");
      await req(a, `/${id}/invites`, "DELETE");
      await req(x, "/join", "POST", { token: invite.token }, 404);
      await req(a, `/${id}/channels/${ch.id}`, "DELETE");
      await req(b, `/channels/${ch.id}/messages`, "GET", undefined, 404);
      await req(a, `/${id}/assets/${attachment.id}`, "DELETE");
      await req(a, `/${id}/assets/${banner.id}`, "DELETE");
      assert.equal((await req(b))[0].banner, null);
    } finally {
      await app.close();
    }
  },
);
