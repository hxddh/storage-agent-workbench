---
name: 503-slowdown-and-prefix-sharding
description: Diagnose HTTP 503 SlowDown throttling, hot prefixes, request storms, and high-concurrency throughput tuning.
---

S3 scales automatically per **partitioned prefix**: baseline limits are **3,500 PUT/COPY/POST/DELETE** and **5,500 GET/HEAD** requests per second *per prefix*.

## Investigation Steps
1. **Quantify the hot prefix**: query S3 Server Access Logs or CloudTrail data events with `sql_query` grouping by `operation`, second/minute bucket, and first 2–3 path segments (`prefix`), filtering `http_status = 503` or `error_code = 'SlowDown'`.
2. **Distinguish true prefix saturation from KMS throttling**:
   - If the bucket uses **SSE-KMS without S3 Bucket Keys**, every `GetObject`/`PutObject` calls KMS (default 5,500–30,000 req/s account quota) and surfaces as `503 SlowDown`!
   - Check `GetBucketEncryption` -> `BucketKeyEnabled: true` cuts KMS calls by ~99%.
3. **Detect LIST storms & small-file amplification**: high `REST.GET.BUCKET` (`ListObjectsV2`) volume or millions of tiny `<128KB` objects often signals uncompacted Iceberg/Parquet tables or runaway pollers.
4. **Remediate**:
   - Enable `BucketKeyEnabled: true` via `plan_change` (L2) if SSE-KMS is used.
   - Spread hot keys across multiple prefixes (e.g. hash prefix or tenant/hour sharding).
   - Configure exponential backoff + jitter and adaptive concurrency on batch writers.
