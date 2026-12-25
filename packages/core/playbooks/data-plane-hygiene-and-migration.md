---
name: data-plane-hygiene-and-migration
description: Plan safe bulk data-plane operations (copy/sync, metadata repair, re-tiering, Glacier restore, delete-marker recovery, multipart cleanup).
---

Every bulk data-plane mutation MUST follow **Dry-Run -> Blast-Radius Review -> Out-of-Band Approval -> Canary -> Full Run -> Verification** via `propose_change(action="propose_job")`.

## Common High-Value Operations
- **Recover accidentally deleted objects in a versioned bucket**: Propose `job_kind="cleanup_delete_markers"` on the affected prefix. Removing the latest delete marker immediately restores the prior object version.
- **Fix broken `Content-Type` / `Cache-Control` across static assets**: Propose `job_kind="patch_metadata"` with explicit `content_type`, `cache_control`, `content_encoding`, or `metadata`. Verify a canary object with `verify_truth(engine="net_probe", url=...)` before full rollout.
- **Reclaim leaked storage from failed uploads**: Propose `job_kind="cleanup_multipart"` (e.g. `older_than_days: 7`) AND pair with an L2 `propose_change(action="propose_plan")` `s3:PutBucketLifecycleConfiguration` rule (`AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 }`).
- **Bulk Glacier Restore**: Propose `job_kind="glacier_restore"` specifying `restore_tier` (`Bulk`, `Standard`, or `Expedited`) and `restore_days`.
- **Cross-Cloud Streaming Sync**: Propose `job_kind="sync"` (or `"copy"`) with `dest_account_id`, `dest_bucket`, and `dest_prefix` (streams S3 <-> GCS <-> Azure <-> MinIO/R2 with SHA-256 verification). For >100M AWS S3 objects, advise AWS S3 Batch Operations (`s3control:CreateJob`) driven by an S3 Inventory manifest.
- **Inspecting failures**: Check `propose_change(action="list_jobs")` and `propose_change(action="job_dlq", job_id=...)` to diagnose per-key errors (e.g. KMS permission or Object Lock retention) before retrying.
