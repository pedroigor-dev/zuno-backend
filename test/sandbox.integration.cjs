// Explicit opt-in: runs disposable containers against the local compose API.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
test(
  "sandbox: languages, stdin, isolation, errors, deadlines, output budget and cleanup",
  { skip: !process.env.TEST_SANDBOX, timeout: 120000 },
  async () => {
    const base = "http://127.0.0.1:3002";
    const login = await fetch(base + "/auth/development", {
      method: "POST",
      headers: { Origin: "http://localhost:3001" },
    });
    assert.equal(login.status, 201);
    const session = login.headers.get("set-cookie").split(";")[0];
    const authHeaders = { Cookie: session, Origin: "http://localhost:3001" };
    const create = await fetch(base + "/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ title: "Sandbox integration checks", challengeId: "free" }),
    });
    assert.equal(create.status, 201);
    const { room, token } = await create.json();
    const endpoint = base + "/rooms/" + room.id + "/executions";
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      ...authHeaders,
    };
    const rejected = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language: "javascript", code: "console.log(1)" }),
    });
    assert.equal(rejected.status, 401);
    async function run(language, code, stdin = "") {
      await new Promise((r) => setTimeout(r, 3100));
      const r = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ language, code, stdin }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      return r.json();
    }
    assert.equal(
      (await run("typescript", "const n: number = 21; console.log(n*2)")).stdout.trim(),
      "42",
    );
    assert.equal((await run("python", "print(input().upper())", "zuno")).stdout.trim(), "ZUNO");
    const blocked = await run(
      "javascript",
      `import fs from 'node:fs';
    console.log(process.getuid());
    for(const p of ['/root/probe','/app/probe','/etc/probe']) {try{fs.writeFileSync(p,'x'); console.log('UNSAFE')}catch{console.log('blocked')}}
    console.log(fs.existsSync('/var/run/docker.sock'),process.env.RUNNER_SECRET===undefined);
    try{await fetch('https://example.com',{signal:AbortSignal.timeout(1200)});console.log('UNSAFE')}catch{console.log('network blocked')}`,
    );
    assert.equal(blocked.status, "success");
    assert.match(blocked.stdout, /65534/);
    assert.match(blocked.stdout, /false true/);
    assert.match(blocked.stdout, /network blocked/);
    assert.doesNotMatch(blocked.stdout, /UNSAFE/);
    const failure = await run("python", 'raise ValueError("expected failure")');
    assert.equal(failure.status, "error");
    assert.match(failure.stderr, /expected failure/);
    const timeout = await run("javascript", "while(true){}");
    assert.equal(timeout.status, "timeout");
    const flood = await run("python", 'while True: print("x"*4096)');
    assert.equal(flood.status, "output_limit");
    assert.ok(Buffer.byteLength(flood.stdout + flood.stderr) <= 65536);
    const recovery = await run("javascript", 'console.log("still healthy")');
    assert.equal(recovery.status, "success");
    const jobs = execFileSync("docker", ["ps", "-aq", "--filter", "label=zuno.sandbox=true"], {
      encoding: "utf8",
    }).trim();
    assert.equal(jobs, "");
  },
);
