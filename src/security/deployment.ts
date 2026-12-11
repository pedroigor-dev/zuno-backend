export function validateDeployment() {
  const mode = process.env.ZUNO_DEPLOYMENT;
  if (mode && !["local", "public"].includes(mode))
    throw new Error("ZUNO_DEPLOYMENT must be local or public.");
  if (process.env.NODE_ENV === "production" && !mode)
    throw new Error("Set ZUNO_DEPLOYMENT explicitly.");
  if (mode !== "public") return;
  if (process.env.ENABLE_DEV_AUTH === "true")
    throw new Error("Development authentication is forbidden in public mode.");
  for (const name of [
    "DATABASE_URL",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "PUBLIC_WEB_URL",
    "GITHUB_CALLBACK_URL",
    "WEB_ORIGINS",
  ]) {
    if (!process.env[name]) throw new Error(`Missing ${name}.`);
  }
  for (const value of [
    process.env.PUBLIC_WEB_URL!,
    process.env.GITHUB_CALLBACK_URL!,
    ...process.env.WEB_ORIGINS!.split(","),
  ]) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname === "localhost" || url.username || url.password)
      throw new Error("Public authentication requires HTTPS URLs.");
  }
  if (process.env.EXECUTION_ENABLED === "true") {
    if (
      !process.env.RUNNER_URL?.startsWith("https://") ||
      process.env.RUNNER_ISOLATION !== "gvisor" ||
      (process.env.RUNNER_SECRET?.length || 0) < 32
    )
      throw new Error(
        "Public execution requires a dedicated HTTPS gVisor runner and a strong secret.",
      );
  }
}
