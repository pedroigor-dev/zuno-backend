# Profile media

Images never go into PostgreSQL or localStorage as binary/base64. Authenticated accounts upload to `POST /profile/avatar`; the database stores only immutable object keys. `GET /profile/me` returns those keys. `DELETE /profile/avatar` removes the metadata and stored versions.

## Current implementation

- Authentication, trusted Origin and 10 uploads/hour/account are checked before body parsing.
- Maximum input: 5 MiB, 4096 px per dimension, 60 frames, 16 million decoded pixels across all frames. SVG and unsupported formats are rejected after inspecting their contents.
- Sharp strips metadata and generates a 256 px WebP poster (at most 200 kB) and, when animated, a 128 px WebP (at most 1 MB). Originals are not retained.
- Processing has timeouts, one libvips thread per image and at most two concurrent conversions per API process. This is bounded in-process processing, not a distributed job queue.
- Files use random, versioned keys. Replacing a photo removes old objects after committing the new references. Cleanup failures are logged; durable retries/orphan reconciliation remain future work.
- Media URLs are public to anyone who has the link and cacheable for one day. Deletion cannot retract copies already cached or downloaded.
- The default adapter writes to `/app/data/avatars`, backed by named Docker volumes in both compose configurations. Do not use ephemeral container storage or independent local disks across multiple API instances.

## S3-compatible storage

`AvatarStorage` also supports S3-compatible object storage, including R2. Configure these only in ignored environment files or your host's secret manager:

```dotenv
AVATAR_S3_BUCKET=your-bucket
AVATAR_S3_ENDPOINT=https://your-account.r2.cloudflarestorage.com
AWS_REGION=auto
AWS_ACCESS_KEY_ID=your-scoped-access-key
AWS_SECRET_ACCESS_KEY=your-secret
```

Leave the endpoint unset for AWS S3 and set the appropriate AWS region. Grant access only to the required bucket/prefix (`avatars/`). Keep the bucket private: the current API serves the sanitized files. Switching adapters does not migrate existing files; copy the `avatars/` objects first or existing references will break. Remote S3/R2 credentials were not configured or exercised in this change; disk persistence and image processing were tested.

## Before significant traffic

1. Put a CDN in front of sanitized media, using versioned keys; serve bytes directly from object storage instead of through the API. R2's managed cache requires a configured custom domain. Do not expose raw uploads.
2. For higher upload volume, issue short-lived presigned uploads to a quarantine prefix, then validate/re-encode in bounded workers. Publish keys only after successful processing. Configure upload CORS, expiration, quotas and lifecycle cleanup.
3. Move profile metadata from the existing generic SecurityStore to a dedicated indexed profile table before scaling write throughput; its current transaction locking is deliberately simple.
4. Add durable cleanup retries, storage/egress budgets, metrics, moderation/reporting and load tests. A storage adapter alone is not evidence of large-scale capacity.

References: [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [R2 and cache](https://developers.cloudflare.com/cache/interaction-cloudflare-products/r2/), [Sharp input limits](https://sharp.pixelplumbing.com/api-constructor/).

## Live presence

Profile changes notify the connected sockets belonging to the authenticated account. Their Studio presence and voice roster receive the new media keys, including deletion, without recreating audio sessions. New sockets load the account metadata from the store; avatar fields supplied in a socket handshake are ignored. Account IDs, media bytes and credentials are not broadcast.

This notification bus and voice presence are in-process. Before deploying several API replicas, add a shared event transport and compatible room/voice routing; S3 storage alone does not synchronize replicas. Test coverage uses two different accounts, a passive same-room observer and a separate-room participant, including GIF updates while connected and disconnect cleanup.
