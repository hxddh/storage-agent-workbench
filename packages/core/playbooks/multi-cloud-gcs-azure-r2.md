---
name: multi-cloud-gcs-azure-r2
description: Audit public access, IAM, lifecycle, and health across Google Cloud Storage (GCS), Azure Blob Storage, Cloudflare R2, MinIO, and Ceph RGW.
---

Use `storage_read(action="native_admin", ...)` whenever a storage platform exposes security or operational metadata outside the S3 compatibility API.

## Google Cloud Storage (GCS)
1. **List & inspect buckets**: `gcs_list_buckets` (pass `tenant_id` = GCP project ID), then `gcs_get_bucket` (`projection=full`).
2. **Public access controls**:
   - Check `iamConfiguration.publicAccessPrevention` (`enforced` blocks all public access).
   - Check `iamConfiguration.uniformBucketLevelAccess.enabled` (`true` disables legacy ACLs, analogous to S3 `BucketOwnerEnforced`).
   - Run `gcs_get_iam_policy`: any binding with `allUsers` or `allAuthenticatedUsers` is public unless PAP is `enforced`.
3. **Cost optimization**: check `autoclass.enabled` and `lifecycle.rule` for Nearline (30d min), Coldline (90d min), Archive (365d min) early-deletion traps.

## Cloudflare R2
- S3 API cannot report whether `r2.dev` or a Custom Domain exposes the bucket publicly!
- Call `storage_read(action="native_admin", operation="r2_get_public_domains", bucket=..., tenant_id=<cf_account_id>)` to see live `managedR2Dev` and `customDomains` exposure, then confirm with `diagnose(kind="net_probe")`.

## Azure Blob Storage
- Call `azure_list_containers` and `azure_list_blobs` (supports Bearer OAuth or SAS token in sealed credentials).
- Always check container public access level (`x-ms-blob-public-access`) and account `allowBlobPublicAccess` via `net_probe` / Azure ARM.

## MinIO & Ceph RGW
- Call `minio_health` to check `/minio/health/live`, `/ready`, `/cluster` quorum before attributing 503s to prefix saturation.
- Call `ceph_rgw_info` and `probe_capabilities` to confirm supported S3 extensions.
