const { spawn } = require("node:child_process");
const origin = process.env.RENDER_EXTERNAL_URL;
if (!origin || !origin.startsWith("https://") || new URL(origin).origin !== origin)
  throw Error("Invalid Render URL");
const children = new Set();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 6000).unref();
}
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));
function launch(cmd, args, cwd, env) {
  const child = spawn(cmd, args, { cwd, env, stdio: "inherit" });
  children.add(child);
  child.on("error", () => stop(1));
  child.on("close", () => {
    children.delete(child);
    stop(1);
  });
}
const base = { PATH: process.env.PATH, NODE_ENV: "production" };
launch("node", ["dist/main.js"], "api", {
  ...process.env,
  API_HOST: "127.0.0.1",
  API_PORT: "3002",
  ZUNO_DEPLOYMENT: "public",
  ENABLE_DEV_AUTH: "false",
  EXECUTION_ENABLED: "false",
  VOICE_ENABLED: process.env.VOICE_ENABLED ?? "true",
  TURN_PROVIDER: process.env.TURN_PROVIDER ?? "direct",
  ZUNO_GUEST_ONLY: "true",
  PUBLIC_WEB_URL: origin,
  WEB_ORIGINS: origin,
  GITHUB_CALLBACK_URL: origin + "/auth/github/callback",
  GOOGLE_CALLBACK_URL: origin + "/auth/google/callback",
  AVATAR_STORAGE_DIR: "/tmp/zuno-media",
});
launch("node", ["server.js"], "web", {
  ...base,
  HOSTNAME: "127.0.0.1",
  PORT: "3001",
  NEXT_TELEMETRY_DISABLED: "1",
});
async function ready(url) {
  for (let i = 0; i < 90 && !stopping; i++) {
    try {
      if ((await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(1500) })).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  stop(1);
}
Promise.all([ready("http://127.0.0.1:3002/health"), ready("http://127.0.0.1:3001/")]).then(() => {
  if (!stopping)
    launch("caddy", ["run", "--config", "render.Caddyfile", "--adapter", "caddyfile"], ".", {
      ...base,
      PORT: process.env.PORT,
      GOMEMLIMIT: "45MiB",
      XDG_CONFIG_HOME: "/tmp",
      XDG_DATA_HOME: "/tmp",
    });
});
