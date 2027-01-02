---
name: multi-cloud-ops
description: Work across AWS S3, Aliyun OSS, Tencent COS, Baidu BOS, Cloudflare R2, MinIO and S3-compatible stores - find data, compare configuration, and plan copies or moves between clouds. Includes commands the user can run for GCS and Azure.
---

# Working across clouds

You reach AWS S3, OSS, COS, Baidu BOS, R2, MinIO and S3-compatible stores through the user's saved connections. Google Cloud Storage and Azure Blob have no connection type here: you cannot read them, so give the user commands instead. Never ask for keys in the chat; the user adds connections in the app.

## Look (`inspect_storage`)
- `list_buckets`, `list`, `search`, `stat`, `preview` to find data. A truncated listing is not the whole bucket.
- `bucket_config` for settings. A section marked unreadable is unknown, not empty.
- `transfers` and `changes` for running jobs and past changes.

## What differs
- **Block Public Access**: AWS has it per bucket and per account; `bucket_config` reads both when the connection can call `s3:GetAccountPublicAccessBlock`. OSS has its own version, which you do not see. R2 public access (r2.dev, custom domains) is visible only in the Cloudflare dashboard.
- **Policies**: OSS names principals as `["<uid>"]`, and `["*"]` or an empty list means everyone. COS uses `{"qcs": ["qcs::cam::anyone:anyone"]}` for everyone. Do not copy an AWS policy to another cloud. R2 has no bucket policy API.
- **Storage classes** have different names and minimums. Name the class of the destination cloud.
- **ETags** are not comparable between clouds, or after multipart uploads and KMS encryption. Compare sizes, and content where it matters.

## Copy and move (`propose_change`)
- `copy` for listed keys, `sync` for a prefix. Neither deletes extra files in the destination.
- `move` moves listed keys or prefixes (copy, verify destination, then delete source); if a copy fails, the source is not deleted.
- Before proposing, `stat` a few objects on both sides and tell the user the object count, the total size and what already exists in the destination.
- Read the notes on the returned change. If the source listing stopped early, the copy is partial.
- After it is applied, check the receipt in `changes`, then `stat` a few copied objects. Report conflicts and failures by key.

## Commands for the user (you cannot run these)
Large moves between clouds, with a trial run first:
```bash
rclone copy src:bucket dst:bucket --checksum --metadata --dry-run
rclone check src:bucket dst:bucket
```
`rclone sync` deletes files from the destination that are missing in the source; suggest it only if the user wants that.

GCS and Azure, read-only:
```bash
gcloud storage buckets describe gs://BUCKET --format="default(public_access_prevention)"
gcloud storage buckets describe gs://BUCKET --format="default(uniform_bucket_level_access)"
az storage container show-permission --name CONTAINER --account-name ACCOUNT --auth-mode login
```
