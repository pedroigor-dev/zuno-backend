const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MeteredTurn } = require("../dist/rooms/metered-turn");
test("Metered validates config, bounds responses, redacts failures and caches scoped credentials", async () => {
  const keys = ["METERED_DOMAIN", "METERED_CREDENTIAL_API_KEY", "METERED_CREDENTIAL_EXPIRES_AT"];
  const old = keys.map((k) => process.env[k]);
  const originalFetch = global.fetch;
  try {
    process.env.METERED_DOMAIN = "demo.metered.live";
    process.env.METERED_CREDENTIAL_API_KEY = "private-scoped-key";
    process.env.METERED_CREDENTIAL_EXPIRES_AT = new Date(Date.now() + 7200000).toISOString();
    let calls = 0;
    global.fetch = async (url, options) => {
      calls++;
      assert.equal(options.redirect, "error");
      assert.ok(options.signal);
      assert.ok(url.startsWith("https://demo.metered.live/api/v1/turn/credentials?apiKey="));
      return Response.json([
        {
          urls: "turns:relay.metered.ca:443?transport=tcp",
          username: "temporary",
          credential: "password",
        },
      ]);
    };
    const service = new MeteredTurn();
    const configs = await Promise.all([service.config(), service.config()]);
    await service.config();
    assert.equal(calls, 1);
    assert.equal(configs[0].iceTransportPolicy, "relay");
    assert.ok(configs[0].expiresAt <= Date.now() + 3600000);
    assert.ok(!JSON.stringify(configs).includes("private-scoped-key"));
    process.env.METERED_DOMAIN = "127.0.0.1";
    await assert.rejects(service.config());
    assert.equal(calls, 1);
    process.env.METERED_DOMAIN = "demo.metered.live";
    process.env.METERED_CREDENTIAL_EXPIRES_AT = new Date(Date.now() - 1000).toISOString();
    await assert.rejects(service.config());
    process.env.METERED_CREDENTIAL_EXPIRES_AT = new Date(Date.now() + 7200000).toISOString();
    for (const response of [
      Response.json([{ urls: "turn:host" }]),
      Response.json([{ urls: "https://localhost" }]),
      new Response("x".repeat(17000)),
      new Response("denied", { status: 401 }),
    ]) {
      global.fetch = async () => response;
      await assert.rejects(new MeteredTurn().config(), /provedor de voz está indisponível/);
    }
    global.fetch = async () => {
      throw new Error("private-scoped-key");
    };
    await assert.rejects(
      new MeteredTurn().config(),
      (e) => !e.message.includes("private-scoped-key"),
    );
  } finally {
    global.fetch = originalFetch;
    keys.forEach((k, i) =>
      old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i]),
    );
  }
});
