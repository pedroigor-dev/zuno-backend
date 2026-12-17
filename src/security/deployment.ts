export function validateDeployment() {
  const mode = process.env.ZUNO_DEPLOYMENT;
  if (mode && !["local", "public"].includes(mode))
    throw new Error("ZUNO_DEPLOYMENT must be local or public.");
  if (process.env.NODE_ENV === "production" && !mode)
    throw new Error("Set ZUNO_DEPLOYMENT explicitly.");
  const google = !!(process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_SECRET);
  if (google && !(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET))
    throw new Error("Incomplete Google OAuth configuration.");
  if (mode !== "public") return;
  if (process.env.ENABLE_DEV_AUTH === "true")
    throw new Error("Development authentication is forbidden in public mode.");
  const github = !!(process.env.GITHUB_CLIENT_ID || process.env.GITHUB_CLIENT_SECRET);
  if (!github && !google && process.env.ZUNO_GUEST_ONLY !== "true")
    throw new Error("Missing OAuth provider.");
  for (const name of [
    ...(google ? ["GOOGLE_CALLBACK_URL"] : []),
    "DATABASE_URL",
    ...(github ? ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_CALLBACK_URL"] : []),
    "PUBLIC_WEB_URL",
    "WEB_ORIGINS",
  ]) {
    if (!process.env[name]) throw new Error(`Missing ${name}.`);
  }
  for (const value of [
    ...(google ? [process.env.GOOGLE_CALLBACK_URL!] : []),
    process.env.PUBLIC_WEB_URL!,
    ...(github ? [process.env.GITHUB_CALLBACK_URL!] : []),
    ...process.env.WEB_ORIGINS!.split(","),
  ]) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname === "localhost" || url.username || url.password)
      throw new Error("Public authentication requires HTTPS URLs.");
  }
  const origin = new URL(process.env.PUBLIC_WEB_URL!);
  if (origin.origin !== process.env.PUBLIC_WEB_URL || process.env.WEB_ORIGINS !== origin.origin)
    throw new Error("Set WEB_ORIGINS to the exact frontend origin.");
  for (const provider of [...(github ? ["github"] : []), ...(google ? ["google"] : [])]) {
    const callback = new URL(process.env[provider.toUpperCase() + "_CALLBACK_URL"]!);
    if (
      callback.pathname !== "/auth/" + provider + "/callback" ||
      callback.search ||
      callback.hash ||
      callback.origin !==
        new URL(process.env.GITHUB_CALLBACK_URL || process.env.GOOGLE_CALLBACK_URL!).origin
    )
      throw new Error("Invalid OAuth callback URL.");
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
