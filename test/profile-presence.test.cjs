const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const sharp = require("sharp");
const { io } = require("socket.io-client");
const temp = mkdtempSync(join(tmpdir(), "zuno-presence-"));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
else delete process.env.DATABASE_URL;
process.env.SQLITE_PATH = join(temp, "security.sqlite");
process.env.AVATAR_STORAGE_DIR = join(temp, "avatars");
process.env.ZUNO_DEPLOYMENT = "local";
process.env.STUN_URLS = "";
const { createApp } = require("../dist/main");
const { AuthService } = require("../dist/security/auth-service");
const origin = "http://localhost:3001";
const event = (socket, name, predicate = () => true) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(name, receive);
      reject(new Error(`Timed out: ${name}`));
    }, 3000);
    function receive(data) {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(name, receive);
        resolve(data);
      }
    }
    socket.on(name, receive);
  });
const send = (s, name, data) =>
  new Promise((resolve, reject) =>
    s.timeout(3000).emit(name, data, (e, r) => (e ? reject(e) : resolve(r))),
  );

test(
  "two accounts see live profile media in room/voice presence without spoofing or leaking across rooms",
  { timeout: 15000 },
  async () => {
    const app = await createApp();
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl(),
      sockets = [];
    try {
      async function account(name) {
        let cookie;
        await app.get(AuthService).issue(
          { headers: {} },
          {
            cookie: (k, v) => {
              cookie = `${k}=${v}`;
            },
          },
          { id: randomUUID(), name },
        );
        return cookie;
      }
      const alice = await account("Alice"),
        bob = await account("Bob");
      async function createRoom() {
        const r = await fetch(base + "/rooms", {
          method: "POST",
          headers: { Cookie: alice, Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Profile QA", challengeId: "free" }),
        });
        assert.equal(r.status, 201);
        return r.json();
      }
      const room = await createRoom(),
        other = await createRoom();
      async function connect(cookie, name, target = room) {
        const socket = io(base, {
          autoConnect: false,
          transports: ["websocket"],
          reconnection: false,
          extraHeaders: { Cookie: cookie, Origin: origin },
          auth: {
            roomId: target.room.id,
            token: target.token,
            name,
            avatar: { still: "spoofed.webp" },
          },
        });
        sockets.push(socket);
        const ready = event(socket, "room.presence");
        socket.connect();
        await ready;
        return socket;
      }
      const a = await connect(alice, "Alice nick"),
        b = await connect(bob, "Bob nick"),
        outsider = await connect(bob, "Other room", other);
      let foreignLeaks = 0;
      outsider.on("room.presence", (p) => {
        if (p.some((m) => m.id === a.id)) foreignLeaks++;
      });
      outsider.on("voice.channels", (p) => {
        if ([...p.lounge, ...p.focus].some((m) => m.id === a.id)) foreignLeaks++;
      });
      const presence = event(b, "room.presence", (p) => p.some((m) => m.id === a.id && m.avatar));
      const png = await sharp({
        create: { width: 40, height: 40, channels: 4, background: "#7030dd" },
      })
        .png()
        .toBuffer();
      const upload = async (body, cookie = alice) => {
        const r = await fetch(base + "/profile/avatar", {
          method: "POST",
          headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/octet-stream" },
          body,
        });
        assert.equal(r.status, 201);
        return (await r.json()).avatar;
      };
      const first = await upload(png);
      const shared = (await presence).find((m) => m.id === a.id);
      assert.equal(shared.name, "Alice nick");
      assert.deepEqual(shared.avatar, first);
      assert.ok(!("userId" in shared), "account IDs are not broadcast");
      const observer = await connect(bob, "Observer");
      const visible = event(observer, "voice.channels", (p) => p.lounge.some((m) => m.id === a.id));
      const aj = await send(a, "voice.join", "lounge");
      assert.equal(aj.ok, true);
      assert.deepEqual(aj.self.avatar, first);
      assert.deepEqual((await visible).lounge[0].avatar, first);
      const bj = await send(b, "voice.join", "lounge");
      assert.equal(bj.self.avatar, null, "handshake avatar cannot override authenticated profile");
      const reverse = event(a, "voice.members", (p) =>
        p.members.some((m) => m.id === b.id && m.avatar),
      );
      const bobPhoto = await upload(png, bob);
      assert.deepEqual((await reverse).members.find((m) => m.id === b.id).avatar, bobPhoto);
      const renamedVoice = event(b, "voice.members", (p) =>
        p.members.some((m) => m.id === a.id && m.name === "Alice novo nick"),
      );
      const renamedRoom = event(b, "room.presence", (p) =>
        p.some((m) => m.id === a.id && m.name === "Alice novo nick"),
      );
      assert.equal((await send(a, "room.rename", "Alice novo nick")).ok, true);
      const renamed = (await renamedVoice).members.find((m) => m.id === a.id);
      assert.equal(renamed.session, aj.self.session, "renaming never restarts the call");
      assert.deepEqual(renamed.avatar, first);
      await renamedRoom;
      for (const invalid of ["x", " ", "x".repeat(33), { name: "spoofed", userId: "other" }])
        assert.equal((await send(a, "room.rename", invalid)).ok, false);
      const animated = event(b, "voice.members", (p) =>
        p.members.some((m) => m.id === a.id && m.avatar?.animated),
      );
      const gif = Buffer.from(
        "47494638396101000100800000ffffff00000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b",
        "hex",
      );
      const next = await upload(gif);
      assert.ok(next.animated);
      const updated = (await animated).members.find((m) => m.id === a.id);
      assert.deepEqual(updated.avatar, next);
      assert.equal(updated.session, aj.self.session, "profile update preserves call session");
      const media = await fetch(base + "/media/avatars/" + next.animated);
      assert.equal(media.status, 200);
      assert.equal((await sharp(Buffer.from(await media.arrayBuffer())).metadata()).pages, 2);
      const reverseGif = event(a, "voice.members", (p) =>
        p.members.some((m) => m.id === b.id && m.avatar?.animated),
      );
      const bobGif = await upload(gif, bob);
      assert.deepEqual((await reverseGif).members.find((m) => m.id === b.id).avatar, bobGif);
      const removed = event(b, "voice.members", (p) =>
        p.members.some((m) => m.id === a.id && m.avatar === null),
      );
      await fetch(base + "/profile/avatar", {
        method: "DELETE",
        headers: { Cookie: alice, Origin: origin },
      });
      await removed;
      const empty = event(observer, "voice.channels", (p) => !p.lounge.some((m) => m.id === a.id));
      a.disconnect();
      await empty;
      assert.equal(foreignLeaks, 0);
    } finally {
      sockets.forEach((s) => s.disconnect());
      await app.close();
      rmSync(temp, { recursive: true, force: true });
    }
  },
);
