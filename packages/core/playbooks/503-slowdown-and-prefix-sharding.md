---
name: 503-slowdown-and-prefix-sharding
description: Diagnose HTTP 503 SlowDown throttling, hot prefixes, KMS quota saturation, and high-concurrency throughput tuning.
---

S3 scales automatically per **partitioned prefix**: baseline limits are **3,500 PUT/COPY/POST/DELETE** and **5,500 GET/HEAD** requests per second *per prefix*.

## Investigation Steps
1. **Quantify the hot prefix**: Query S3 Server Access Logs directly over `s3://<log-bucket>/<prefix>/*` with `sql_query` (using `read_csv(..., delim=' ', quote='"', header=false)` or pre-parsed Parquet/CSV), grouping by operation, minute window, and leading path segments (`split_part(key, '/', 1)`), filtering `503` / `SlowDown`.
2. **Distinguish prefix saturation from KMS throttling**:
   - If the bucket uses **SSE-KMS without S3 Bucket Keys**, every `GetObject`/`PutObject` calls KMS (account quota 5,500–30,000 req/s) and surfaces as `503 SlowDown`.
   - Call `storage_read(action="call", service="s3", operation="GetBucketEncryption", params={ Bucket })` — enabling `BucketKeyEnabled: true` cuts KMS calls by ~99%.
3. **Detect LIST storms & small-file amplification**: High `REST.GET.BUCKET` (`ListObjectsV2`) volume or millions of `<128 KiB` objects often indicates uncompacted Parquet/Iceberg tables or runaway pollers.
4. **Remediate**:
   - Propose `BucketKeyEnabled: true` via `propose_change(action="propose_plan")` (`s3:PutBucketEncryption`) if SSE-KMS is enabled without Bucket Keys.
   - Spread hot keys across multiple prefixes (hash prefix or tenant/hour sharding) and enable exponential backoff with jitter.
