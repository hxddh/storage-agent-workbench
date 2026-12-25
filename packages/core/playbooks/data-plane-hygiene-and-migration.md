---
name: data-plane-hygiene-and-migration
description: Plan safe bulk data-plane operations (copy/sync, metadata repair, re-tiering, Glacier restore, delete-marker recovery, multipart cleanup).
---

Every data-plane mutation MUST follow the **Dry-Run → Blast-Radius Review → Out-of-Band Approval → Canary → Full Run → Verification** lifecycle via `plan_change(kind="batch_job")`.

## Common High-Value Operations
- **Recover accidentally deleted objects in a versioned bucket**: propose `cleanup_delete_markers` on the affected prefix. Removing the top delete marker immediately restores the previous object version!
- **Fix broken `Content-Type` / `Cache-Control` across static assets**: propose `patch_metadata` with explicit headers. Always verify with `diagnose(kind="net_probe")` on a canary object before full rollout.
- **Reclaim leaked storage from failed uploads**: propose `cleanup_multipart` (e.g. `olderThanDays: 7`) AND pair with an L2 `PutBucketLifecycleConfiguration` rule (`AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 }`) so it never recurs.
- **Bulk Glacier Restore**: propose `glacier_restore` specifying `restoreTier` (`Bulk` cheapest, `Standard` 3-5h, `Expedited` 1-5m) and `restoreDays`.
- **Inspecting dead-letters**: if a job pauses during Canary or finishes with failed keys, inspect `job(action="dead_letters")` to diagnose per-key errors (e.g. KMS permission or Object Lock retention) before retrying.
