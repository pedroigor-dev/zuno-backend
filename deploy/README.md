# Public deployment preparation

The local Compose environment is **not** a public hosting recipe. Do not forward its ports to the internet. These two templates separate the application from the privileged sandbox worker; they do not provision servers, TLS, DNS, a firewall, or gVisor.

## Vercel and Render

Deploy the web repository on Vercel first. Verify its production hostname belongs to your project before switching Render to the API-only Dockerfile.render. Set ZUNO_WEB_ORIGIN to that exact HTTPS origin if it differs from the default in deploy/start-render.cjs. Use /health for readiness. Keep the provider callbacks registered on Render. The callback redirects only code and state to the fixed frontend /auth/{provider}/finish route. The frontend proxy forwards the browser cookie to the API for state validation and PKCE.

Vercel rewrites HTTP API paths to Render so the browser keeps first-party cookies. Socket.IO goes directly to Render over TLS with a new 30-second single-use ticket on each connection. Keep one API instance. The old Render homepage redirects to the frontend once awake. Publish the Vercel URL to avoid the Render startup screen. Sessions and browser-only settings from the old domain do not transfer automatically.

## Identity and sessions

Register a GitHub OAuth App with the real frontend homepage and the exact callback `https://api.YOUR-DOMAIN/auth/github/callback`. Configure its client ID/secret in the API environment, never in Next.js public variables. The authorization request asks for public profile identity only, without repository or email scopes. It uses a random browser-bound, single-use state and PKCE S256. GitHub tokens are discarded after fetching the profile.

For deployments using the API directly from the browser, the frontend and API must share a registrable domain (for example `zuno.example.com` and `api.example.com`), both using HTTPS. Cross-site provider hosting domains will not work with the intentionally restrictive SameSite cookie. Set `NEXT_PUBLIC_STUDIO_API_URL` before the frontend build; set `PUBLIC_WEB_URL`, `WEB_ORIGINS` and `GITHUB_CALLBACK_URL` on the API. Do not use wildcard CORS origins. Session cookies are HttpOnly, SameSite=Lax, Secure with the `__Host-` prefix in public mode; session hashes and expiry are stored in PostgreSQL. Sessions expire after seven days. Logout revokes the current session; sockets revalidate each edit and disconnect passive revoked sessions within 30 seconds. Standalone room invitations grant shared editing and have no expiry/rotation. Communities separately support roles, private channels, kick/ban and revocable invitations expiring after seven days or 100 uses.

Use a trusted TLS reverse proxy for the API and WebSocket upgrade. Preserve Origin; do not log Cookie, Authorization, OAuth callback queries, or invite fragments. The API intentionally does not trust forwarded IP headers: IP login throttling groups requests behind a proxy. Apply a separate, correctly configured per-client rate limit at the trusted edge before wider rollout. Add response security headers (HSTS, nosniff, Referrer-Policy) at the edge and configure backups, retention and alerting. The API host has no Docker socket.

## Persistent media and first release

`api.compose.yaml` mounts the named `media` volume at `/app/data/avatars`, including community media. Back up this volume together with PostgreSQL; never use `down -v` on the deployment. The API remains read-only outside that mount and `/tmp`. The image initializes the directory for its non-root user.

For object storage, configure `AVATAR_S3_BUCKET`, `AVATAR_S3_ENDPOINT`, `AWS_REGION` and credentials limited to that bucket. `AVATAR_S3_PATH_STYLE=true` supports compatible providers that require path-style URLs. Keep the bucket private: media is served through the API. Changing storage does not migrate existing objects; copy and verify them before switching providers. S3 production access has not been exercised by the local filesystem tests.

Start with one API instance: real-time broadcasts and presence still live in-process. Keep execution disabled until the dedicated worker passes the checks below. A temporary Cloudflare preview is not permanent hosting. Validate GitHub login, TURN from different networks, uploads after restart and backup restoration on the final domain.

## Quotas

- Ten room creations per account per UTC day.
- Ten execution attempts per minute and 50 per UTC day per account.
- A global ceiling of 1,000 execution attempts per UTC day.
- One running job per account and room; two across the application.
- Atomic reservations under a shared PostgreSQL transaction/advisory lock; replica restarts cannot reset usage. Thirty-second leases recover abandoned reservations.
- Valid attempts consume quota even if the runner later fails; invalid input/authentication is rejected before reserving an execution. This avoids using failures to bypass limits.

The database stores account ID, session, quota and lease metadata, not execution source/stdout. The room's explicitly shared code remains in its room document. SQLite remains a single-process development alternative. Limits are conservative beta defaults, not a billing system or full anti-abuse service; multiple accounts still require operational monitoring.

## Dedicated execution worker

1. Provision a dedicated, replaceable Linux VM. Do not put application/database credentials, user data, CI credentials or other workloads on it.
2. Install Docker and [gVisor/runsc](https://gvisor.dev/docs/user_guide/quick_start/docker/) from official sources and verify resource-limit behavior on that host. No automatic fallback to runc is allowed in public mode.
3. Pull reviewed Node 24 and Python 3.13 images, record their `repo@sha256:...` digests and set `NODE_SANDBOX_IMAGE`/`PYTHON_SANDBOX_IMAGE`. Images must already exist locally; execution uses `--pull=never`. Schedule updates and re-run isolation tests after updating.
4. Generate a new shared `RUNNER_SECRET` using a cryptographic generator; configure the API and worker via a secret manager or ignored environment file. Run `docker compose -f deploy/worker.compose.yaml --env-file <private-file> up --build -d` on the worker.
5. Configure a TLS reverse proxy forwarding to loopback port 3010, enforce a small request body and 25-second deadline, and restrict inbound access to the API host/private network. Keep the host patched and block cloud metadata access at the host firewall. The worker's Docker socket is privileged; do not expose its service publicly without the firewall and TLS boundary.
6. Initially run the API template with `EXECUTION_ENABLED=false`. When the worker passes smoke/isolation tests on the actual host, configure its HTTPS URL, then enable execution. The API checks the authenticated worker's runtime/mode before submitting public jobs. Missing credentials, local auth, incorrect worker mode or absent runsc fail closed.

Containers run without network, root privileges, capabilities, host mounts or inherited secrets; they have a read-only filesystem, a bounded tmpfs, CPU/memory/process limits, a seven-second deadline, 64 KiB combined output and orphan cleanup. gVisor reduces exposure to the host kernel; **it is not an absolute security guarantee**. A compromised trusted worker has control of its dedicated Docker host, which is why host separation is required.

## Verification before enabling public execution

Local tests cover sessions/expiry/revocation, CSRF, OAuth state/PKCE, durable concurrent quotas, room isolation, task conflicts and Docker execution (timeout, output flood, no network/socket/secrets and cleanup). GitHub OAuth credentials and a remote gVisor host are not part of the local automated test environment. Complete the real GitHub login on the deployed domain, check Secure cookie behavior, execute the isolation test suite against the dedicated worker, test a restart, confirm firewall restrictions and set usage/host alerts before opening the beta.

References: [GitHub OAuth authorization](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [gVisor documentation](https://gvisor.dev/docs/).

## Google and GitHub sign-in

For local development, set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in the API's ignored .env. Register http://localhost:3002/auth/google/callback and http://localhost:3002/auth/github/callback with their respective web clients. Open http://localhost:3001/login. Never commit provider credentials.

For a public deployment, use separate production credentials and register the API's HTTPS callback URLs. Set GOOGLE_CALLBACK_URL to the full /auth/google/callback URL alongside the Google client ID and secret. GitHub remains required in public mode. The preview compose file derives both callbacks from PUBLIC_WEB_URL.

Google requests openid and profile. Accounts are keyed by provider and subject. Switching identity providers creates distinct accounts even for the same person. The /visitante entry creates a 24-hour, server-issued Visitante session. It can edit the persistent shared Zuno Central Studio, use its voice channels and participate in public text channels. Only text published after a community opts in is visible there. Private studios, profile updates, uploads, membership changes and code execution require a regular account. After sign-in, the same browser has 30 minutes to explicitly attach its guest messages and reactions to that account.

Before opening Central to the public, configure a valid TURN relay, monitor bandwidth, plan moderation and backups for the shared board, and test WebRTC across networks. Local direct audio is only for development. The Central presence list and WebSocket broadcasts are process-local. Run one API instance until a shared adapter and presence store are available.

## Production OAuth handoff

Use a dedicated GitHub OAuth App and a separate Google web client in a production project. The API compose template reads ZUNO_PROD_GITHUB_CLIENT_ID, ZUNO_PROD_GITHUB_CLIENT_SECRET, ZUNO_PROD_GOOGLE_CLIENT_ID and ZUNO_PROD_GOOGLE_CLIENT_SECRET. The app also needs the full GITHUB_CALLBACK_URL and GOOGLE_CALLBACK_URL on the same HTTPS API origin. Never load the preview environment for this stack. Register only exact production callback URLs. Disable wildcards, device flow and development authentication.

Use the verified web domain with /sobre as the public homepage, /privacidade and /termos as public policy URLs and /seguranca for permission details. The prepared logo is /zuno-oauth.png. Verify domain ownership and the support mailbox with Google, publish the brand and confirm the consent screen from an unrelated account. Check for stale grants on GitHub. Revoke exposed secrets in the originating console after registering and validating replacements. Never paste them into issues or screenshots.

Confirm the actual hosting, log retention, backup retention, relay providers and jurisdiction match the privacy notice before publishing. Run account deletion tests in a disposable database. Monitor the media_cleanup queue, including provider versioning and retention. Shared Studio work is room-owned. Chat in a Studio only records the display name and cannot be reliably erased by identity. Support requests for legacy copies require review. Do not delete unrelated content by display name.
