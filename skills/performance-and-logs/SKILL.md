---
name: performance-and-logs
description: Investigate S3 503 SlowDown errors, hot prefixes, and who did what, using access logs and CloudTrail. Runs SQL on CSV, JSONL and Parquet log objects, and gives the user DuckDB commands for raw logs.
---

# Performance and access logs

## Which logs you can query
- **CSV, JSONL or Parquet objects**: use `inspect_storage` operation `sql`. `preview` the object first to learn the column names.
- **Raw S3 server access logs** (space-delimited text): you cannot query these. `preview` can show the first lines; for counts, give the user the command below.
- **CloudTrail files** (`.json.gz`, one JSON document with a `Records` list): also the command below.

One SQL query covers the objects you name, not all logs. State the time range you looked at.

## 503 SlowDown
S3 supports at least 3,500 PUT/COPY/POST/DELETE and 11,000 GET/HEAD requests per second per partitioned prefix, and scales up gradually. 503s during a sudden ramp are normal and stop once S3 has scaled.
1. Count requests per minute by operation, status and key prefix. Find the prefix and caller behind the 503s.
2. Look for retries without backoff, keys that all start with the current date or hour, and jobs that list the same prefix repeatedly.
3. Suggest in this order: exponential backoff with jitter; a slower ramp; caching for repeated reads; then keys spread over a stable set of prefixes, such as a leading hash character. `/` has no special meaning for partitioning.

## Commands for the user (you cannot run these)
Server access logs, already downloaded to `logs/`. Save as `access.sql` and run `duckdb < access.sql`:
```sql
WITH lines AS (
  SELECT unnest(string_split(content, chr(10))) AS line FROM read_text('logs/*')
), parsed AS (
  SELECT regexp_extract(line,
    '^\S+ \S+ \[([^\]]+)\] \S+ (\S+) \S+ (\S+) (\S+) (?:".*?"|-) (\d{3}|-) (\S+) ',
    ['time', 'requester', 'operation', 'key', 'status', 'error']) AS r
  FROM lines WHERE trim(line) <> ''
)
SELECT date_trunc('minute', strptime(r.time, '%d/%b/%Y:%H:%M:%S %z')) AS minute,
       r.operation, r.status, r.error, regexp_extract(r.key, '^[^/]*/?') AS prefix, count(*) AS requests
FROM parsed GROUP BY ALL ORDER BY requests DESC LIMIT 50;
```
Access logs are delivered on a best-effort basis: a missing line does not prove that a request did not happen.

CloudTrail files, already downloaded to `trail/`. Save as `trail.sql` and run `duckdb < trail.sql`:
```sql
SELECT r->>'$.eventTime' AS time, r->>'$.eventName' AS event, r->>'$.userIdentity.arn' AS who,
       r->>'$.sourceIPAddress' AS ip, r->>'$.userAgent' AS agent, r->>'$.errorCode' AS error
FROM (SELECT unnest(Records) AS r
      FROM read_json('trail/*.json.gz', columns = {Records: 'JSON[]'}, maximum_object_size = 268435456))
WHERE regexp_matches(r->>'$.eventName', '^(Put|Delete|Create)(Bucket|Account)')
ORDER BY time DESC;
```
CloudTrail records bucket-level changes by default. Object reads, writes and deletes appear only if data events were turned on beforehand.
