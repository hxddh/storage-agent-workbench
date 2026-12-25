---
name: cost-and-lifecycle-engineering
description: Model real object storage costs, simulate Lifecycle/Intelligent-Tiering ROI, and avoid 128 KiB and early-deletion billing traps.
---

Naive lifecycle rules frequently **increase** S3 bills. Always measure the real object size and age distribution first, then run `diagnose(kind="cost_sim")`.

## Gather Real Numbers
1. **Large buckets**: check `ListBucketInventoryConfigurations` and query the Inventory Parquet/CSV directly in DuckDB (`sql_query`) by size cohort (`<128KB`, `128KB-1MB`, `>1MB`) and age cohort.
2. **Medium/small buckets**: use `storage_read(action="list_parallel")` + `sql_query` to compute exact size/age cohorts.
3. **Check hidden cost leaks**:
   - **Incomplete Multipart Uploads**: `s3:ListMultipartUploads` — invisible in `ListObjectsV2` and CloudWatch object count, yet billed as active storage! Clean with `plan_change(kind="batch_job", job_kind="cleanup_multipart")` + add `AbortIncompleteMultipartUpload` Lifecycle rule.
   - **Noncurrent Versions & Delete Markers**: `s3:ListObjectVersions` on versioned buckets. Clean via Lifecycle `NoncurrentVersionExpiration` or L3 `cleanup_noncurrent` / `cleanup_delete_markers`.
4. **Always run `diagnose(kind="cost_sim")`** before proposing a Lifecycle rule:
   - Objects `< 128 KiB` in Standard-IA / OneZone-IA / Glacier IR are billed as **128 KiB** (massive cost explosion!). Always include `ObjectSizeGreaterThan: 131072` in Lifecycle filters or compact small files first.
   - Check transition request fees ($0.01–$0.05 / 1k objects) and 30/90/180-day early deletion penalties.
