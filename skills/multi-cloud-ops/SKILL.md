---
name: multi-cloud-ops
description: Operate across AWS S3, Cloudflare R2, Google Cloud Storage (GCS), Azure Blob, MinIO, Alibaba OSS, and S3-compatible stores using aws, gcloud, az, rclone, and mc with safe dry-run and checksum verification.
---

# Multi-Cloud Object Storage Operations

Prefer native CLIs already authenticated on the machine; never ask users to paste raw secrets when ambient profiles/ADC/CLI logins exist.

## Cloud CLI Cheat Sheet (Read-Only First!)
- **AWS S3 / R2 / MinIO / S3-compatible**:
  - `aws s3 ls` / `aws --endpoint-url "$ENDPOINT" s3 ls`
  - Dry-run sync: `aws s3 sync s3://src s3://dst --dryrun`
  - Preserve metadata/storage-class on in-place metadata edits: always `head-object` first, merge existing `Metadata`/`StorageClass`, then copy.
- **Google Cloud Storage (GCS)**:
  - `gcloud storage buckets list --format=json`
  - Security check: `gcloud storage buckets describe gs://$BUCKET --format="json(iamConfiguration)"` (check `uniformBucketLevelAccess.enabled` & `publicAccessPrevention == "enforced"`).
  - Dry-run copy/sync: `gcloud storage rsync --dry-run ...`
- **Azure Blob Storage**:
  - `az storage account list -o table`
  - `az storage container list --account-name "$ACCT" --auth-mode login -o table`
  - Check public access: `az storage container show-permission --name "$CONT" --account-name "$ACCT" --auth-mode login`
- **Cross-Cloud Transfer (`rclone`)**:
  - List remotes: `rclone listremotes`
  - Always preview with `rclone copy src:bkt dst:bkt --dry-run --checksum` BEFORE running live!
  - Prefer `rclone copy` over `rclone sync` unless user explicitly asks to delete extraneous destination files.
- **MinIO (`mc`)**:
  - `mc alias list`, `mc ls alias/`, `mc anonymous get alias/bucket`, `mc ilm ls alias/bucket`.

## Post-Write Verification Rule
After ANY approved control-plane or data-plane mutation, immediately run a read-only verification command (`get-public-access-block`, `rclone check`, `gcloud storage buckets describe`) to prove live convergence.
