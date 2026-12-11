import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Req,
  Res,
  Inject,
  HttpException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { AuthService, checkOrigin } from "../security/auth-service";
import { AvatarStorage } from "./avatar-storage";
import { ProfileService } from "./profile-service";
import { encodeAvatar } from "./encode-avatar";
export type AvatarMetadata = { still: string; animated: string | null };
@Controller()
export class AvatarController {
  private processing = 0;
  constructor(
    @Inject(AuthService) private auth: AuthService,
    @Inject(AvatarStorage) private storage: AvatarStorage,
    @Inject(ProfileService) private profiles: ProfileService,
  ) {}
  @Get("profile/me") async profile(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const user = await this.auth.identity(req);
    return {
      avatar:
        (await this.auth.store.transact((tx) => tx.get<AvatarMetadata>(`avatar:${user.id}`))) ||
        null,
    };
  }
  @Post("profile/avatar") async upload(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader("Cache-Control", "no-store");
    const user = await this.auth.identity(req);
    if (this.processing >= 2)
      throw new HttpException("Há imagens sendo processadas. Tente novamente em instantes.", 429);
    if (!Buffer.isBuffer(req.body)) throw new HttpException("Arquivo inválido.", 400);
    this.processing++;
    const id = randomUUID();
    const stored: string[] = [];
    try {
      const image = await encodeAvatar(req.body);
      const avatar = {
        still: `${id}-still.webp`,
        animated: image.animated ? `${id}-animated.webp` : null,
      };
      await this.storage.put(avatar.still, image.still);
      stored.push(avatar.still);
      if (avatar.animated && image.animated) {
        await this.storage.put(avatar.animated, image.animated);
        stored.push(avatar.animated);
      }
      const old = await this.auth.store.transact(async (tx) => {
        const previous = await tx.get<AvatarMetadata>(`avatar:${user.id}`);
        await tx.put(`avatar:${user.id}`, avatar, Number.MAX_SAFE_INTEGER);
        return previous;
      });
      this.profiles.changed(user.id, avatar);
      if (old) await this.clean(old);
      return { avatar };
    } catch (e) {
      await Promise.all(stored.map((key) => this.storage.remove(key).catch(() => {})));
      if (e instanceof HttpException) throw e;
      throw new HttpException(
        "Não foi possível processar a imagem. Confira o arquivo e tente novamente.",
        400,
      );
    } finally {
      this.processing--;
    }
  }
  @Delete("profile/avatar") async remove(@Req() req: Request) {
    checkOrigin(req);
    const user = await this.auth.identity(req);
    const old = await this.auth.store.transact(async (tx) => {
      const previous = await tx.get<AvatarMetadata>(`avatar:${user.id}`);
      await tx.remove(`avatar:${user.id}`);
      return previous;
    });
    this.profiles.changed(user.id, null);
    if (old) await this.clean(old);
    return { avatar: null };
  }
  private async clean(avatar: AvatarMetadata) {
    await Promise.all(
      [avatar.still, avatar.animated]
        .filter((x): x is string => !!x)
        .map((key) =>
          this.storage.remove(key).catch(() => {
            console.warn("Avatar cleanup pending; inspect object storage retention.");
          }),
        ),
    );
  }
  @Get("media/avatars/:id") async image(@Param("id") id: string, @Res() res: Response) {
    if (!/^[a-f0-9-]{36}-(still|animated)\.webp$/.test(id))
      throw new HttpException("Imagem não encontrada.", 404);
    let data: Buffer;
    try {
      data = await this.storage.get(id);
    } catch {
      throw new HttpException("Imagem não encontrada.", 404);
    }
    res.setHeader("Cache-Control", "public,max-age=86400,immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("image/webp").send(data);
  }
}
