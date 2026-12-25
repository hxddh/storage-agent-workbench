---
name: performance-and-logs
description: Analyze S3 Server Access Logs, CloudTrail object-storage audit events, and HTTP 503 SlowDown prefix hotspots using DuckDB SQL and parallel prefix diagnostics.
---

# S3 Performance, 503 SlowDown & Access-Log Forensics

## 503 SlowDown Root-Cause Playbook
S3 partitions sustain **3,500 PUT/COPY/POST/DELETE** and **5,500 GET/HEAD** requests/sec per partitioned prefix:
1. Identify hot prefixes & top callers by querying S3 Server Access Logs directly in DuckDB (supports unquoted `-` and modern 26-field TLS/HostId/AccessPoint formats):
```bash
duckdb -c "
WITH raw AS (SELECT content FROM read_text('logs/*.log')),
lines AS (SELECT unnest(string_split(content, chr(10))) AS line FROM raw)
SELECT
  regexp_extract(line, '^\\S+ (\\S+) \\[([^\\]]+)\\] (\\S+) (\\S+) \\S+ (\\S+) (\\S+) \"[^\"]*\" (\\d{3})', 5) AS op,
  regexp_extract(line, '^\\S+ (\\S+) \\[([^\\]]+)\\] (\\S+) (\\S+) \\S+ (\\S+) (\\S+) \"[^\"]*\" (\\d{3})', 7) AS status,
  count(*) AS reqs
FROM lines WHERE length(trim(line)) > 0
GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20;
"
```
2. Look for sequential timestamp prefixes (`2026/12/25/00/...`), un-spread list loops, or retry storms without exponential backoff + jitter.
3. Recommend prefix sharding (leading 2–4 char hex hash), S3 Express One Zone for ultra-low-latency hot workloads, or CloudFront caching for read-heavy hotspots.

## CloudTrail ClickOps Forensics
Use `aws cloudtrail lookup-events` or DuckDB `read_json_auto` on CloudTrail `.json.gz` logs to attribute `DeleteBucketPublicAccessBlock`, `PutBucketPolicy`, `PutKeyPolicy`, or `DeleteBucket` by `userIdentity.arn`, `userAgent` (Console vs Terraform vs SDK), `sourceIPAddress`, and `errorCode`.
