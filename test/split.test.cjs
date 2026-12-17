const { test } = require("node:test");
const assert = require("node:assert/strict");
const { io } = require("socket.io-client");
const { once } = require("node:events");
delete process.env.DATABASE_URL;
const origin = "https://web.example.org";
Object.assign(process.env, {
  SQLITE_PATH: ":memory:",
  ZUNO_SPLIT: "true",
  PUBLIC_WEB_URL: origin,
  WEB_ORIGINS: origin,
});
const { createApp } = require("../dist/main");

test(
  "split origins keep OAuth on the web host and invalidate socket passes",
  { timeout: 12000 },
  async (t) => {
    const app = await createApp();
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl(),
      sockets = [];
    t.after(async () => {
      for (const s of sockets) s.disconnect();
      await app.close();
    });
    for (const provider of ["google", "github"]) {
      const r = await fetch(
        url + "/auth/" + provider + "/callback?code=a%2Bb&state=ok&returnTo=https://other.example",
        { redirect: "manual" },
      );
      assert.equal(
        r.headers.get("location"),
        origin + "/auth/" + provider + "/finish?code=a%2Bb&state=ok",
      );
      const finish = await fetch(url + "/auth/" + provider + "/finish?code=x&state=invalid", {
        redirect: "manual",
      });
      assert.ok([400, 503].includes(finish.status));
    }
    const post = (path, cookie = "", site = origin) =>
      fetch(url + "/auth/" + path, { method: "POST", headers: { origin: site, cookie } });
    const guest = await post("guest");
    const cookie = guest.headers.get("set-cookie").split(";")[0];
    assert.equal((await post("socket-ticket", cookie, "https://other.example")).status, 403);
    assert.equal((await post("socket-ticket")).status, 401);
    const issue = async () => (await (await post("socket-ticket", cookie)).json()).ticket;
    const connect = (ticket) => {
      const socket = io(url + "/communities", {
        auth: { ticket },
        extraHeaders: { origin },
        transports: ["websocket"],
        forceNew: true,
        reconnection: false,
      });
      sockets.push(socket);
      return socket;
    };
    const ticket = await issue(),
      good = connect(ticket);
    await once(good, "connect");
    await once(connect(ticket), "connect_error");
    const unused = await issue();
    const closed = once(good, "disconnect");
    await post("logout", cookie);
    await closed;
    await once(connect(unused), "connect_error");
  },
);
