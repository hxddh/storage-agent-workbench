---
name: cost-and-lifecycle
description: Find storage cost problems (small objects in cold classes, unfinished multipart uploads, old versions) and design lifecycle rules that do not delete or strand data.
---

# Storage cost and lifecycle

Measure first, then propose. State where each number comes from: the provider's monitoring, an inventory or a folder that was read. Never extrapolate from a part to the whole.

## Measure (`inspect_storage`)
1. `audit` on the bucket: unfinished uploads, old versions, small objects in cold classes. When it is incomplete, say which part was not read.
2. `inventory_discover`, then `inventory_analyze` if an inventory exists. This covers the whole bucket as of the inventory date. Otherwise use `space`: without a prefix it gives whole-bucket totals from monitoring, at any size; with a prefix it reads that folder within a fixed number of requests. If a folder was not read to the end, its numbers are "at least"; pick a smaller folder instead of paging through a large bucket.
3. `bucket_config` for the current lifecycle rules. Read them before you suggest any change.
4. `cost` with the measured object count and average size to compare classes. Prices are list prices for one region; the user's contract may differ.

## Facts to check against
AWS S3:
- `STANDARD_IA`, `ONEZONE_IA` and `GLACIER_IR` bill at least 128 KiB per object. Minimum storage: 30, 30 and 90 days.
- `GLACIER` and `DEEP_ARCHIVE` add 40 KiB per object (32 KiB at the archive rate, 8 KiB at the Standard rate). Minimum storage: 90 and 180 days. Objects need a restore before reading.
- `INTELLIGENT_TIERING` neither monitors nor moves objects under 128 KiB; they stay in the frequent tier.
- Lifecycle skips objects under 128 KiB by default (`all_storage_classes_128K`). A rule without a size filter is therefore not a small-file problem. With `varies_by_storage_class`, small objects do move to `GLACIER` and `DEEP_ARCHIVE`. An `ObjectSizeGreaterThan` or `ObjectSizeLessThan` filter overrides the default.
- Every transition is a billed request per object.

Other clouds:
- Aliyun OSS bills at least 64 KiB per object in IA and the archive classes.
- Tencent COS bills at least 64 KiB in `STANDARD_IA`, `ARCHIVE` and `DEEP_ARCHIVE`, and its lifecycle does not move smaller objects.
- Cloudflare R2 aborts unfinished uploads after 7 days by default. Its Infrequent Access class has a 30-day minimum.

## Propose (`propose_change`)
- When the user wants this to stay true ("always", "all logs", "never more than"), make it a goal with `propose_goal`. Then fix the buckets that do not meet it with steps of type `goal`.
- Put everything the goal needs into one plan, so the user approves once. Name the audit codes each step solves; they are checked again afterwards.
- The notes and risks on the returned change say what a rule would match and what moving the objects costs. Repeat them to the user.
- `add_abort_multipart_rule` for unfinished uploads; `abort_multiparts` for the old ones that exist now. Other tools may still be writing recent uploads, so keep an age limit.
- `add_noncurrent_expiration_rule` permanently removes old versions, which are also the undo for deletes and overwrites. Ask about retention needs first.
- For other lifecycle changes, send the complete rule list based on the version you just read. Keep every rule you were not asked to change.
- Never add a size filter to a rule that also expires objects: small objects would then never expire. Use a separate transition rule.
- A rule without a prefix applies to the whole bucket. Say so when it expires data.
