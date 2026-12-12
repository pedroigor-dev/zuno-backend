import { Injectable } from "@nestjs/common";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";

@Injectable()
export class AvatarStorage {
  private bucket = process.env.AVATAR_S3_BUCKET;
  private client = this.bucket
    ? new S3Client({
        region: process.env.AWS_REGION || "auto",
        endpoint: process.env.AVATAR_S3_ENDPOINT || undefined,
        forcePathStyle: process.env.AVATAR_S3_PATH_STYLE === "true",
      })
    : null;
  protected dir = resolve(process.env.AVATAR_STORAGE_DIR || "data/avatars");
  protected key(id: string) {
    if (!/^[a-f0-9-]{36}-(still|animated)\.webp$/.test(id)) throw new Error("Invalid media key");
    return `avatars/${id}`;
  }
  async put(id: string, data: Buffer) {
    const key = this.key(id);
    if (this.client)
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: data,
          ContentType: "image/webp",
          CacheControl: "public,max-age=86400,immutable",
        }),
      );
    else {
      await mkdir(this.dir, { recursive: true });
      await writeFile(resolve(this.dir, id), data);
    }
  }
  async get(id: string) {
    const key = this.key(id);
    if (this.client) {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return Buffer.from((await response.Body?.transformToByteArray()) || []);
    }
    return readFile(resolve(this.dir, id));
  }
  async remove(id: string) {
    const key = this.key(id);
    if (this.client)
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    else
      await unlink(resolve(this.dir, id)).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
  }
}

@Injectable()
export class CommunityMediaStorage extends AvatarStorage {
  protected dir = resolve(process.env.AVATAR_STORAGE_DIR || "data/avatars", "communities");
  protected key(id: string) {
    return super.key(id).replace("avatars/", "communities/");
  }
}
