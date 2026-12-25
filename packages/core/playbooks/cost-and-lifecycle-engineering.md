---
name: cost-and-lifecycle-engineering
description: Model real object storage costs, simulate Lifecycle/Intelligent-Tiering ROI, and avoid 128 KiB and early-deletion billing traps.
---

Naive lifecycle rules frequently **increase** S3 bills. Measure the real object size and age distribution first, then model ROI in `sandbox_run` using `storageCost(...)`.

## Gather Real Numbers
1. **Large buckets**: Check `storage_read(action="call", service="s3", operation="ListBucketInventoryConfigurations", params={ Bucket })` and query the S3 Inventory Parquet/CSV directly via `sql_query` by size cohort (`<128 KiB`, `128 KiB–1 MiB`, `>1 MiB`) and age cohort.
2. **Medium/small buckets**: Run `sql_query(bucket="<bucket>", prefix="<prefix>", sql="SELECT ... FROM objects ...")` (columns: `key`, `size`, `last_modified`, `storage_class`, `etag`) to compute exact size and age cohorts.
3. **Check hidden cost leaks**:
   - **Incomplete Multipart Uploads**: `storage_read(action="call", service="s3", operation="ListMultipartUploads", params={ Bucket })` — invisible in `ListObjectsV2`, yet billed as active storage. Clean with `propose_change(action="propose_job", job_kind="cleanup_multipart")` AND add an `AbortIncompleteMultipartUpload` Lifecycle rule via `propose_change(action="propose_plan")`.
   - **Noncurrent Versions & Delete Markers**: `storage_read(action="call", service="s3", operation="ListObjectVersions", params={ Bucket })` on versioned buckets. Clean via Lifecycle `NoncurrentVersionExpiration` or L3 `cleanup_noncurrent` / `cleanup_delete_markers`.
4. **Simulate ROI in `sandbox_run` (`storageCost`) before proposing Lifecycle**:
   - Objects `< 128 KiB` in Standard-IA / OneZone-IA / Glacier IR are billed at a **128 KiB minimum**. Always require `ObjectSizeGreaterThan: 131072` in Lifecycle filters or compact small files first.
   - Account for transition request fees and 30/90/180-day early-deletion penalties. Render the savings breakdown via `render_view(kind="metrics" | "bar_chart")`.
