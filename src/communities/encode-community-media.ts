import sharp from "sharp";
import { HttpException } from "@nestjs/common";

export async function encodeCommunityMedia(input: Buffer, kind: string) {
  if (!Buffer.isBuffer(input) || !input.length || input.length > 5 * 1024 * 1024)
    throw new HttpException("Envie PNG, JPG, WebP ou GIF de até 5 MB.", 413);
  const options = { limitInputPixels: 16000000, failOn: "error" as const };
  const meta = await sharp(input, options).metadata();
  const pages = meta.pages || 1,
    height = meta.pageHeight || meta.height || 0;
  if (
    !meta.format ||
    !["jpeg", "png", "webp", "gif"].includes(meta.format) ||
    !meta.width ||
    !height ||
    meta.width > 4096 ||
    height > 4096 ||
    pages > 60 ||
    meta.width * height * pages > 16000000
  )
    throw new HttpException(
      "Imagem inválida: limite de 4096 px, 60 quadros e 16 milhões de pixels somados.",
      400,
    );
  const size = kind === "emoji" ? 128 : kind === "icon" ? 256 : kind === "banner" ? 960 : 1280;
  const fit = kind === "icon" ? ("cover" as const) : ("inside" as const);
  const still = await sharp(input, { ...options, pages: 1 })
    .rotate()
    .resize(size, size, { fit, withoutEnlargement: true })
    .webp({ quality: 82 })
    .timeout({ seconds: 5 })
    .toBuffer();
  const animated =
    pages > 1
      ? await sharp(input, { ...options, animated: true })
          .resize(Math.min(size, 640), Math.min(size, 640), { fit, withoutEnlargement: true })
          .webp({ quality: 65, effort: 2, loop: 0 })
          .timeout({ seconds: 8 })
          .toBuffer()
      : null;
  if (still.length + (animated?.length || 0) > 3 * 1024 * 1024)
    throw new HttpException("Animação muito grande. Use um GIF mais curto.", 400);
  return { still, animated };
}
