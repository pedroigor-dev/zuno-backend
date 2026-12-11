import sharp from "sharp";
import { HttpException } from "@nestjs/common";
sharp.cache({ memory: 16, files: 0, items: 20 });
sharp.concurrency(1);
export async function encodeAvatar(input: Buffer) {
  if (!input.length || input.length > 5 * 1024 * 1024)
    throw new HttpException("Use um arquivo de até 5 MB.", 413);
  const options = { limitInputPixels: 16000000, failOn: "error" as const };
  const meta = await sharp(input, options).metadata();
  const pages = meta.pages || 1;
  const height = meta.pageHeight || meta.height || 0;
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
      "Use PNG, JPEG, WebP ou GIF de até 4096 px, 60 quadros e 16 milhões de pixels no total.",
      400,
    );
  const still = await sharp(input, { ...options, pages: 1 })
    .rotate()
    .resize(256, 256, { fit: "cover" })
    .webp({ quality: 80 })
    .timeout({ seconds: 5 })
    .toBuffer();
  const animated =
    pages > 1
      ? await sharp(input, { ...options, animated: true })
          .resize(128, 128, { fit: "cover" })
          .webp({ quality: 65, effort: 2, loop: 0 })
          .timeout({ seconds: 8 })
          .toBuffer()
      : null;
  if (still.length > 200000 || (animated && animated.length > 1000000))
    throw new HttpException("A animação ficou muito grande. Use um GIF mais curto.", 400);
  return { still, animated };
}
