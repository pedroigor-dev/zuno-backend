const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { io } = require("socket.io-client");
const sharp = require("sharp");
const temp = mkdtempSync(join(tmpdir(), "zuno-channel-access-"));
process.env.SQLITE_PATH = join(temp, "qa.sqlite");
process.env.AVATAR_STORAGE_DIR = join(temp, "media");
process.env.ZUNO_DEPLOYMENT = "local";
process.env.STUN_URLS = "";
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
delete process.env.AVATAR_S3_BUCKET;
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");

test(
  "private channels and moderation enforce account access across HTTP, media, sockets and voice",
  { timeout: 30000 },
  async () => {
    const app = await createApp();
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl(),
      sockets = [];
    try {
      async function user(name) {
        const u = { id: randomUUID(), name };
        await app
          .get(AuthService)
          .issue({ headers: {} }, { cookie: (k, v) => (u.cookie = `${k}=${v}`) }, u);
        return u;
      }
      const alice = await user("Alice owner"),
        bob = await user("Bob member"),
        eve = await user("Eve outsider");
      async function req(u, path, method = "GET", body, expected = 200) {
        const r = await fetch(base + path, {
          method,
          headers: {
            Cookie: u.cookie,
            Origin: "http://localhost:3001",
            "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",
          },
          body:
            body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
        });
        const v = r.headers.get("content-type")?.includes("json")
          ? await r.json()
          : await r.arrayBuffer();
        assert.equal(r.status, expected, `${method} ${path}: ${JSON.stringify(v)}`);
        return v;
      }
      const c = await req(alice, "/communities", "POST", { name: "Private QA" }, 201);
      const root = `/communities/${c.id}`;
      const invite = await req(alice, root + "/invite", "POST", undefined, 201);
      const joinBob = () => req(bob, "/communities/join", "POST", { token: invite.token }, 201);
      await joinBob();
      const role = await req(
        alice,
        root + "/roles",
        "POST",
        { name: "Equipe", color: "#aa44ff", permissions: [] },
        201,
      );
      const ch = await req(
        alice,
        root + "/channels",
        "POST",
        { name: "segredo", private: true, allowedRoleIds: [role.id] },
        201,
      );
      const path = `/communities/channels/${ch.id}/messages`;
      const listBob = async () => (await req(bob, "/communities")).find((g) => g.id === c.id);
      assert.equal(
        (await listBob()).channels.some((ch2) => ch2.id === ch.id),
        false,
      );
      await req(bob, path, "GET", undefined, 404);
      await req(bob, path, "POST", { id: randomUUID(), content: "forbidden" }, 404);
      await req(
        bob,
        root + `/channels/${ch.id}`,
        "PATCH",
        { name: "leak", description: "", private: false },
        403,
      );
      await req(
        alice,
        root + "/channels",
        "POST",
        { name: "bad-role", private: true, allowedRoleIds: [randomUUID()] },
        400,
      );
      const png = await sharp({
        create: { width: 16, height: 16, channels: 4, background: "#aa44ff" },
      })
        .png()
        .toBuffer();
      const asset = await req(alice, root + "/upload/attachment?name=secret", "POST", png, 201);
      await req(bob, `/communities/media/${asset.id}`, "GET", undefined, 404);
      const msg = await req(
        alice,
        path,
        "POST",
        { id: randomUUID(), content: "Private text", attachmentId: asset.id },
        201,
      );
      await req(bob, `/communities/media/${asset.id}`, "GET", undefined, 404);
      await req(bob, path + `/${msg.id}/reactions`, "POST", { emoji: "💜" }, 404);
      const assign = (roles) => req(alice, root + `/members/${bob.id}/roles`, "PATCH", { roles });
      await assign([role.id]);
      assert.equal(
        (await listBob()).channels.some((ch2) => ch2.id === ch.id),
        true,
      );
      assert.equal((await req(bob, path)).messages[0].content, "Private text");
      await req(bob, `/communities/media/${asset.id}`);
      await assign([]);
      await req(bob, path, "GET", undefined, 404);
      await req(bob, `/communities/media/${asset.id}`, "GET", undefined, 404);
      await req(bob, path + `/${msg.id}`, "PATCH", { content: "forged" }, 404);
      await req(bob, path + `/${msg.id}`, "DELETE", undefined, 404);
      const publicChannel = (await listBob()).channels[0];
      await req(alice, root + `/channels/${publicChannel.id}`, "PATCH", {
        name: publicChannel.name,
        description: "",
        private: true,
        allowedRoleIds: [],
      });
      assert.equal((await listBob()).channels.length, 0);
      await req(alice, root + `/channels/${publicChannel.id}`, "PATCH", {
        name: publicChannel.name,
        description: "",
        private: false,
      });
      // Owner-only private channel remains hidden even after its last role is deleted.
      await req(alice, root + `/roles/${role.id}`, "DELETE");
      assert.equal(
        (await listBob()).channels.some((ch2) => ch2.id === ch.id),
        false,
      );
      const studio = await req(bob, root + "/studio");
      const roomPath = `/rooms/${studio.room.id}`;
      async function roomRead(u, expected) {
        const r = await fetch(base + roomPath, {
          headers: { Cookie: u.cookie, Authorization: `Bearer ${studio.token}` },
        });
        assert.equal(r.status, expected);
      }
      await roomRead(eve, 403);
      async function connect(u, denied = false) {
        const s = io(base, {
          forceNew: true,
          transports: ["websocket"],
          reconnection: false,
          auth: { roomId: studio.room.id, token: studio.token, name: u.name },
          extraHeaders: { Cookie: u.cookie, Origin: "http://localhost:3001" },
        });
        sockets.push(s);
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("socket timeout")), 3000);
          s.once("room.snapshot", () => {
            clearTimeout(t);
            denied ? reject(new Error("unexpected access")) : resolve();
          });
          s.once("connect_error", (e) => {
            clearTimeout(t);
            denied ? resolve() : reject(e);
          });
        });
        return s;
      }
      const a = await connect(alice),
        b = await connect(bob);
      await connect(eve, true);
      const send = (s, e, d) =>
        new Promise((resolve, reject) =>
          s.timeout(3000).emit(e, d, (err, r) => (err ? reject(err) : resolve(r))),
        );
      assert.equal((await send(a, "voice.join", "lounge")).ok, true);
      assert.equal((await send(b, "voice.join", "lounge")).ok, true);
      await req(bob, root + `/members/${alice.id}/moderate`, "POST", { action: "ban" }, 403);
      await req(alice, root + `/members/${alice.id}/moderate`, "POST", { action: "kick" }, 403);
      const disconnected = new Promise((resolve) => b.once("disconnect", resolve));
      await req(
        alice,
        root + `/members/${bob.id}/moderate`,
        "POST",
        { action: "kick", reason: "QA" },
        201,
      );
      await disconnected;
      assert.equal(b.connected, false);
      assert.equal((await req(bob, "/communities")).length, 0);
      await req(bob, root + "/studio", "GET", undefined, 404);
      await roomRead(bob, 403);
      await connect(bob, true);
      await req(bob, roomPath + "/executions", "POST", { language: "javascript", code: "1" }, 403);
      await joinBob();
      assert.equal(
        (await listBob()).assignments.some((a) => a.user_id === bob.id),
        false,
      );
      const b2 = await connect(bob);
      const banned = new Promise((resolve) => b2.once("disconnect", resolve));
      await req(
        alice,
        root + `/members/${bob.id}/moderate`,
        "POST",
        { action: "ban", reason: "Repeated violation" },
        201,
      );
      await banned;
      await req(bob, "/communities/join", "POST", { token: invite.token }, 403);
      await req(bob, root + "/bans", "GET", undefined, 404);
      assert.equal((await req(alice, root + "/bans"))[0].reason, "Repeated violation");
      await req(alice, root + `/bans/${bob.id}`, "DELETE");
      await joinBob();
      await roomRead(bob, 200);
      // Delegated moderators can act on ordinary members, never the owner or peers.
      const mod = await req(
        alice,
        root + "/roles",
        "POST",
        { name: "Moderador", color: "#ff8800", permissions: ["kickMembers", "banMembers"] },
        201,
      );
      await assign([mod.id]);
      await req(bob, root + `/members/${alice.id}/moderate`, "POST", { action: "kick" }, 403);
      await req(eve, "/communities/join", "POST", { token: invite.token }, 201);
      await req(alice, root + `/members/${eve.id}/roles`, "PATCH", { roles: [mod.id] });
      await req(bob, root + `/members/${eve.id}/moderate`, "POST", { action: "ban" }, 403);
      await req(alice, root + `/members/${eve.id}/roles`, "PATCH", { roles: [] });
      await req(bob, root + `/members/${eve.id}/moderate`, "POST", { action: "ban" }, 201);
      assert.ok((await req(bob, root + "/bans")).some((u) => u.user_id === eve.id));
    } finally {
      sockets.forEach((s) => s.disconnect());
      await app.close();
    }
  },
);
