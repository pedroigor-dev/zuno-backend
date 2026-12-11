import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);
const secret = process.env.RUNNER_SECRET;
if (!secret || secret.length < 32) throw new Error("Configure RUNNER_SECRET (32+ characters).");
const deployment = process.env.ZUNO_DEPLOYMENT || "local";
const runtime = process.env.SANDBOX_RUNTIME || "runc";
if (!["local", "public"].includes(deployment)) throw new Error("Invalid deployment mode.");
if (!["runc", "runsc"].includes(runtime)) throw new Error("Unsupported sandbox runtime.");
if (deployment === "public" && runtime !== "runsc")
  throw new Error("Public execution requires gVisor/runsc; no fallback.");
const active = new Set();
const LIMIT = 64 * 1024;
const images = {
  javascript: process.env.NODE_SANDBOX_IMAGE || "node:24-alpine",
  typescript: process.env.NODE_SANDBOX_IMAGE || "node:24-alpine",
  python: process.env.PYTHON_SANDBOX_IMAGE || "python:3.13-alpine",
};
if (
  deployment === "public" &&
  !Object.values(images).every((image) => /^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image))
)
  throw new Error("Public sandbox images must be pinned by SHA-256 digest.");
const nodeBootstrap = `const fs=require('node:fs'),cp=require('node:child_process');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const p=JSON.parse(s),f='/tmp/main.'+(p.language==='typescript'?'mts':'mjs');fs.writeFileSync(f,p.code);const c=cp.spawn(process.execPath,['--max-old-space-size=96',f],{stdio:['pipe','inherit','inherit'],env:{PATH:process.env.PATH,HOME:'/tmp'}});c.stdin.on('error',()=>{});c.stdin.end(p.stdin);c.on('exit',n=>process.exit(n??1));});`;
const pythonBootstrap = `import sys,json,subprocess,os\np=json.load(sys.stdin)\nf='/tmp/main.py'\nopen(f,'w').write(p['code'])\nr=subprocess.run([sys.executable,'-I','-B','-u',f],input=p['stdin'].encode(),env={'PATH':os.environ['PATH'],'HOME':'/tmp'})\nsys.exit(r.returncode if r.returncode>=0 else 1)`;

function authorized(header) {
  const expected = Buffer.from(`Bearer ${secret}`),
    actual = Buffer.from(header || "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function valid(p) {
  return (
    p &&
    Object.hasOwn(images, p.language) &&
    typeof p.code === "string" &&
    p.code.length > 0 &&
    p.code.length <= 40000 &&
    typeof p.stdin === "string" &&
    p.stdin.length <= 8000
  );
}
export async function execute(input) {
  const name = `zuno-job-${randomUUID()}`;
  active.add(name);
  const started = Date.now();
  let stdout = "",
    stderr = "",
    bytes = 0,
    reason = null;
  const command =
    input.language === "python"
      ? ["python", "-I", "-B", "-u", "-c", pythonBootstrap]
      : ["node", "-e", nodeBootstrap];
  const args = [
    "run",
    "--rm",
    "-i",
    "--pull=never",
    "--runtime",
    runtime,
    "--name",
    name,
    "--label",
    "zuno.sandbox=true",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "32",
    "--memory",
    "192m",
    "--memory-swap",
    "192m",
    "--cpus",
    "0.5",
    "--user",
    "65534:65534",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
    "--ulimit",
    "nofile=64:64",
    "--log-driver",
    "none",
    "--init",
    images[input.language],
    ...command,
  ];
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  const remove = () => exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {});
  const stop = (why) => {
    if (!reason) {
      reason = why;
      void remove();
    }
  };
  const timer = setTimeout(() => stop("timeout"), 7000);
  const deadline = setTimeout(() => child.kill("SIGKILL"), 13000);
  const capture = (kind, chunk) => {
    const available = Math.max(0, LIMIT - bytes);
    const text = chunk.subarray(0, available).toString("utf8");
    if (kind === "stdout") stdout += text;
    else stderr += text;
    bytes += chunk.length;
    if (bytes > LIMIT) stop("output_limit");
  };
  child.stdout.on("data", (d) => capture("stdout", d));
  child.stderr.on("data", (d) => capture("stderr", d));
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return {
      stdout,
      stderr,
      exitCode,
      durationMs: Date.now() - started,
      status: reason || (exitCode === 0 ? "success" : "error"),
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    await remove();
    active.delete(name);
  }
}
const server = http.createServer(async (req, res) => {
  const reply = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (!authorized(req.headers.authorization)) return reply(401, { error: "Unauthorized" });
  if (req.method === "GET" && req.url === "/health") return reply(200, { deployment, runtime });
  if (req.method !== "POST" || req.url !== "/execute") return reply(404, { error: "Not found" });
  if (active.size >= 2)
    return reply(429, { error: "Bancadas ocupadas. Tente novamente em alguns segundos." });
  try {
    let body = "",
      size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 200000) {
        reply(413, { error: "Request too large" });
        return;
      }
      body += chunk;
    }
    const input = JSON.parse(body);
    if (!valid(input)) return reply(400, { error: "Invalid execution" });
    // Recheck after receiving the body: slow clients must not bypass concurrency limits.
    if (active.size >= 2) return reply(429, { error: "Bancadas ocupadas." });
    reply(200, await execute(input));
  } catch {
    reply(503, { error: "Executor indisponível. Confira o Docker e as imagens locais." });
  }
});
server.requestTimeout = 10000;
server.headersTimeout = 5000;
// Reap expired jobs after a worker restart as well as normal request cleanup.
async function reapExpired() {
  try {
    const { stdout } = await exec("docker", ["ps", "-aq", "--filter", "label=zuno.sandbox=true"], {
      timeout: 5000,
    });
    for (const id of stdout
      .trim()
      .split(/\s+/)
      .filter((id) => /^[a-f0-9]{12,64}$/.test(id))) {
      const { stdout: created } = await exec(
        "docker",
        ["inspect", "--format", "{{.Created}}", id],
        { timeout: 5000 },
      );
      if (Date.now() - Date.parse(created.trim()) > 20000)
        await exec("docker", ["rm", "-f", id], { timeout: 5000 });
    }
  } catch {
    console.warn("Sandbox cleanup unavailable; check Docker daemon.");
  }
}
await reapExpired();
const reaper = setInterval(() => void reapExpired(), 15000);
reaper.unref();
server.listen(3010, "0.0.0.0");
async function shutdown() {
  server.close();
  clearInterval(reaper);
  await Promise.all(
    [...active].map((name) =>
      exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {}),
    ),
  );
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
