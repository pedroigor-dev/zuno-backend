import { Controller, Get, Post, Query, Req, Res, Inject, HttpException } from "@nestjs/common";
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

type OAuthState = { verifier: string; returnTo: string };
const devEnabled = () => !publicMode() && process.env.ENABLE_DEV_AUTH === "true";
@Controller("auth")
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}
  @Get("me") async me(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const options = { github: !!process.env.GITHUB_CLIENT_ID, development: devEnabled() };
    try {
      const user = await this.auth.identity(req);
      return { user, options, quota: await this.auth.usage(user) };
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 401)
        return { user: null, options };
      throw error;
    }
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
    await this.auth.store.transact((tx) =>
      tx.remove("session:" + digest(cookie(req, cookieName()))),
    );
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
    if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET)
      throw new HttpException("Login GitHub ainda não configurado.", 503);
    await this.auth.limit("oauth:" + digest(req.ip || "local"), 20, 3600000);
    const target = new URL(returnTo || "/?studio=open", webOrigin());
    if (target.origin !== new URL(webOrigin()).origin)
      throw new HttpException("Destino inválido.", 400);
    const state = randomBytes(32).toString("hex"),
      verifier = randomBytes(32).toString("base64url");
    await this.auth.store.transact((tx) =>
      tx.put("oauth:" + digest(state), { verifier, returnTo: target.href }, Date.now() + 600000),
    );
    res.cookie("zuno_oauth", state, {
      httpOnly: true,
      secure: publicMode(),
      sameSite: "lax",
      path: "/auth",
      maxAge: 600000,
    });
    const params = new URLSearchParams({
      client_id: process.env.GITHUB_CLIENT_ID,
      redirect_uri: process.env.GITHUB_CALLBACK_URL || "http://localhost:3002/auth/github/callback",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    // No repository or email scope: only public GitHub identity is requested.
    res.redirect("https://github.com/login/oauth/authorize?" + params);
  }
  @Get("github/callback") async callback(
    @Query("code") code: string,
    @Query("state") state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.setHeader("Cache-Control", "no-store");
    if (
      !state ||
      state !== cookie(req, "zuno_oauth") ||
      !/^[a-f0-9]{64}$/.test(state) ||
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
    if (!pending) throw new HttpException("Login já utilizado ou expirado.", 400);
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
    const token = (await tokenResponse.json()) as { access_token?: string };
    if (!tokenResponse.ok || !token.access_token)
      throw new HttpException("GitHub não autorizou o login. Tente novamente.", 401);
    const profile = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "Zuno-Studio",
      },
      signal: AbortSignal.timeout(10000),
    });
    const user = (await profile.json()) as { id?: number; login?: string };
    if (!profile.ok || !Number.isSafeInteger(user.id) || !user.login)
      throw new HttpException("Não foi possível confirmar sua conta GitHub.", 401);
    // Provider token is used once and never stored or sent to the browser.
    await this.auth.issue(req, res, { id: `github:${user.id}`, name: user.login });
    res.redirect(pending.returnTo);
  }
}
