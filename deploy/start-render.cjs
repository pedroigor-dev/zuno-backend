const origin = process.env.RENDER_EXTERNAL_URL;
if (!origin || !origin.startsWith("https://") || new URL(origin).origin !== origin)
  throw Error("Invalid Render URL");
const web = process.env.ZUNO_WEB_ORIGIN || "https://zuno-pedroigor.vercel.app";
Object.assign(process.env, {
  API_HOST: "0.0.0.0",
  API_PORT: process.env.PORT || "10000",
  ZUNO_SPLIT: "true",
  ZUNO_DEPLOYMENT: "public",
  ENABLE_DEV_AUTH: "false",
  EXECUTION_ENABLED: "false",
  VOICE_ENABLED: process.env.VOICE_ENABLED ?? "true",
  TURN_PROVIDER: "socket",
  ZUNO_GUEST_ONLY: "true",
  PUBLIC_WEB_URL: web,
  WEB_ORIGINS: web,
  GITHUB_CALLBACK_URL: origin + "/auth/github/callback",
  GOOGLE_CALLBACK_URL: origin + "/auth/google/callback",
  AVATAR_STORAGE_DIR: "/tmp/zuno-media",
});
require("./dist/main")
  .createApp()
  .then((app) => app.listen(Number(process.env.API_PORT), process.env.API_HOST));
