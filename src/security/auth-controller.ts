import { Controller, Get, Post, Query, Req, Res, Inject, HttpException } from "@nestjs/common";
import { OAuth2Client } from "google-auth-library";
import type { Request, Response } from "express";
import { randomBytes, createHash } from "node:crypto";
import {
  AuthService,
  checkOrigin,
  cookie,
  cookieName,
  digest,
  publicMode,
  webOrigin,
} from "./auth-service";

type Provider = "github" | "google";
const googleCallback = () =>
  process.env.GOOGLE_CALLBACK_URL || "http://localhost:3002/auth/google/callback";
const enabled = (provider: Provider) =>
  provider === "google"
    ? !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
    : !!(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
type OAuthState = { provider: Provider; nonce: string; verifier: string; returnTo: string };
const googleClient = new OAuth2Client();
const devEnabled = () => !publicMode() && process.env.ENABLE_DEV_AUTH === "true";
@Controller("auth")
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}
  @Get("me") async me(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const options = {
      google: enabled("google"),
      github: enabled("github"),
      development: devEnabled(),
      execution: !publicMode() || process.env.EXECUTION_ENABLED === "true",
      socketVoice: process.env.TURN_PROVIDER === "socket",
      directVoice: process.env.TURN_PROVIDER === "direct",
      voice:
        process.env.VOICE_ENABLED !== "false" &&
        (process.env.TURN_PROVIDER !== "metered" ||
          Date.parse(process.env.METERED_CREDENTIAL_EXPIRES_AT || "") > Date.now() + 60000),
    };
    try {
      const user = await this.auth.identity(req, true);
      if (user.id.startsWith("guest:")) return { user, options };
      const canClaim = !!(await this.auth.store.transact((tx) =>
        tx.get("claim:" + digest(cookie(req, cookieName()))),
      ));
      return {
        user,
        options,
        ...(canClaim ? { canClaim } : {}),
        quota: await this.auth.usage(user),
      };
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 401)
        return { user: null, options };
      throw error;
    }
  }
  @Post("socket-ticket") ticket(@Req() req: Request) {
    return this.auth.issueTicket(req);
  }
  @Post("guest")
  async guest(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    checkOrigin(req);
    const current = await this.auth.identity(req, true).catch((e) => {
      if (e instanceof HttpException && e.getStatus() === 401) return null;
      throw e;
    });
    if (current) return { user: current };
    await this.auth.limit("guest-create:" + digest(req.ip || "local"), 12, 3600000);
    const user = { id: "guest:" + randomBytes(16).toString("hex"), name: "Visitante" };
    await this.auth.issue(req, res, user);
    return { user };
  }
  @Post("development") async development(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    checkOrigin(req);
    if (!devEnabled()) throw new HttpException("Indisponível.", 404);
    // One fixed identity: this endpoint cannot mint arbitrary accounts to evade quotas.
    await this.auth.limit("dev:" + digest(req.ip || "local"), 30, 3600000);
    const user = { id: "development-local", name: "Desenvolvedor local" };
    await this.auth.issue(req, res, user);
    return { user };
  }
  @Post("logout") async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    checkOrigin(req);
    await this.auth.revokeCurrent(req);
    res.clearCookie(cookieName(), {
      httpOnly: true,
      secure: publicMode(),
      sameSite: "lax",
      path: "/",
    });
    return { ok: true };
  }
  @Get("github") async github(
    @Query("returnTo") returnTo: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.begin("github", returnTo, req, res);
  }
  @Get("google") google(
    @Query("returnTo") returnTo: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.begin("google", returnTo, req, res);
  }
  private async begin(provider: Provider, returnTo: string, req: Request, res: Response) {
    res.setHeader("Cache-Control", "no-store");
    if (!enabled(provider)) throw new HttpException("Login ainda não configurado.", 503);
    await this.auth.limit("oauth:" + digest(req.ip || "local"), 20, 3600000);
    let target: URL;
    try {
      target = new URL(returnTo || "/", webOrigin());
    } catch {
      throw new HttpException("Destino inválido.", 400);
    }
    if (target.origin !== new URL(webOrigin()).origin)
      throw new HttpException("Destino inválido.", 400);
    const nonce = randomBytes(32).toString("hex"),
      state = randomBytes(32).toString("hex"),
      verifier = randomBytes(32).toString("base64url");
    await this.auth.store.transact((tx) =>
      tx.put(
        "oauth:" + digest(state),
        { provider, nonce, verifier, returnTo: target.href },
        Date.now() + 600000,
      ),
    );
    res.cookie("zuno_oauth", state, {
      httpOnly: true,
      secure: publicMode(),
      sameSite: "lax",
      path: "/auth",
      maxAge: 600000,
    });
    const params = new URLSearchParams({
      client_id:
        provider === "google" ? process.env.GOOGLE_CLIENT_ID! : process.env.GITHUB_CLIENT_ID!,
      redirect_uri:
        provider === "google"
          ? googleCallback()
          : process.env.GITHUB_CALLBACK_URL || "http://localhost:3002/auth/github/callback",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    if (provider === "google") {
      params.set("response_type", "code");
      params.set("scope", "openid profile");
      params.set("nonce", nonce);
      return res.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + params);
    }
    // No repository or email scope: only public GitHub identity is requested.
    res.redirect("https://github.com/login/oauth/authorize?" + params);
  }
  @Get("github/callback") async callback(
    @Query("code") code: string,
    @Query("state") state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const pending = await this.consume("github", code, state, req, res);
    return this.githubSession(code, pending, res, req);
  }
  private async consume(
    provider: Provider,
    code: string,
    state: string,
    req: Request,
    res: Response,
  ) {
    res.setHeader("Cache-Control", "no-store");
    if (
      !state ||
      state !== cookie(req, "zuno_oauth") ||
      !/^[a-f0-9]{64}$/.test(state) ||
      typeof code !== "string" ||
      !code ||
      code.length > 512
    )
      throw new HttpException("Login expirado ou inválido. Tente novamente.", 400);
    const pending = await this.auth.store.transact(async (tx) => {
      const value = await tx.get<OAuthState>("oauth:" + digest(state));
      await tx.remove("oauth:" + digest(state));
      return value;
    });
    res.clearCookie("zuno_oauth", {
      path: "/auth",
      secure: publicMode(),
      sameSite: "lax",
      httpOnly: true,
    });
    if (!pending || pending.provider !== provider)
      throw new HttpException("Login já utilizado ou expirado.", 400);
    return pending;
  }
  @Get("google/callback") async googleSession(
    @Query("code") code: string,
    @Query("state") state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!enabled("google")) throw new HttpException("Google indisponível.", 503);
    const pending = await this.consume("google", code, state, req, res);
    const clientId = process.env.GOOGLE_CLIENT_ID!;
    let identity;
    try {
      const result = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({
          code,
          code_verifier: pending.verifier,
          client_id: clientId,
          client_secret: process.env.GOOGLE_CLIENT_SECRET!,
          redirect_uri: googleCallback(),
          grant_type: "authorization_code",
        }),
      });
      if (!result.ok) throw new Error();
      const { id_token, scope } = (await result.json()) as { id_token?: string; scope?: string };
      if (
        scope !== undefined &&
        (typeof scope !== "string" ||
          scope
            .split(/\s+/)
            .some(
              (s) =>
                !["openid", "profile", "https://www.googleapis.com/auth/userinfo.profile"].includes(
                  s,
                ),
            ))
      )
        throw new Error();
      if (!id_token) throw new Error();
      const ticket = await googleClient.verifyIdToken({ idToken: id_token, audience: clientId });
      const profile = ticket.getPayload();
      if (
        !profile?.sub ||
        profile.nonce !== pending.nonce ||
        profile.aud !== clientId ||
        (profile.azp && profile.azp !== clientId)
      )
        throw new Error();
      identity = {
        id: "google:" + profile.sub,
        name: profile.name?.trim().slice(0, 32) || "Usuário Google",
      };
    } catch {
      throw new HttpException("Não foi possível confirmar sua conta Google. Tente novamente.", 401);
    }
    await this.auth.issue(req, res, identity);
    res.redirect(pending.returnTo);
  }
  private async githubSession(code: string, pending: OAuthState, res: Response, req: Request) {
    if (!enabled("github")) throw new HttpException("GitHub indisponível.", 503);
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        code_verifier: pending.verifier,
        redirect_uri:
          process.env.GITHUB_CALLBACK_URL || "http://localhost:3002/auth/github/callback",
      }),
      signal: AbortSignal.timeout(10000),
    });
    const token = (await tokenResponse.json()) as { access_token?: string; scope?: string };
    if (!tokenResponse.ok || !token.access_token)
      throw new HttpException("GitHub não autorizou o login. Tente novamente.", 401);
    // An OAuth App can inherit grants from an earlier authorization.
    if (typeof token.scope !== "string" || token.scope.trim() !== "")
      throw new HttpException(
        "Permissões inesperadas. Revogue o acesso do Zuno no GitHub e tente de novo.",
        403,
      );
    const profile = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "Zuno-Studio",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (profile.headers.get("x-oauth-scopes")?.trim())
      throw new HttpException(
        "O GitHub concedeu permissões adicionais. Revogue o acesso e tente novamente.",
        403,
      );
    const user = (await profile.json()) as { id?: number; login?: string };
    if (!profile.ok || !Number.isSafeInteger(user.id) || !user.login)
      throw new HttpException("Não foi possível confirmar sua conta GitHub.", 401);
    // Provider token is used once and never stored or sent to the browser.
    await this.auth.issue(req, res, { id: `github:${user.id}`, name: user.login });
    res.redirect(pending.returnTo);
  }
}
