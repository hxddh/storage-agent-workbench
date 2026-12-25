---
name: cost-and-lifecycle
description: Quantify object storage waste, 128 KiB Standard-IA / Glacier-IR billing traps, 40 KiB Glacier metadata overhead, incomplete multipart uploads, and noncurrent version bloat using DuckDB or Python.
---

# Object Storage Cost & Lifecycle Engineering

Always calculate exact dollar impact with DuckDB or Python before proposing Lifecycle policies.

## Critical AWS S3 Pricing Traps (Verify Every Time!)
1. **128 KiB Minimum Billable Size (`STANDARD_IA`, `ONEZONE_IA`, `GLACIER_IR`)**:
   - Every object < 128 KiB (131,072 bytes) is billed as 128 KiB **plus** transition request fees ($0.01–$0.02 per 1,000 objects) **plus** 30–90 day minimum storage duration.
   - **Fix**: Always add `ObjectSizeGreaterThan: 131072` to IA / Glacier-IR lifecycle filters!
2. **`INTELLIGENT_TIERING`**:
   - Objects `< 128 KiB` are **exempt** from the $0.0025/1,000 monitoring fee and stay at Standard ($0.023/GB-mo) — they do NOT suffer the 128 KiB IA penalty, but never auto-tier either.
3. **`GLACIER` & `DEEP_ARCHIVE` 40 KiB Metadata Overhead**:
   - Every archived object incurs **+8 KiB billed at S3 Standard** + **+32 KiB billed at Glacier/Deep Archive** (additive overhead, devastating on millions of tiny files!).
4. **Incomplete Multipart Uploads (Hidden Spend)**:
   - Always check: `aws s3api list-multipart-uploads --bucket "$BUCKET"`
   - Every bucket should have an `AbortIncompleteMultipartUpload` rule (`DaysAfterInitiation: 7`).
5. **Noncurrent Versions & Delete Markers**:
   - Check versioned buckets with `aws s3api list-object-versions --bucket "$BUCKET" --max-items 1000` or query S3 Inventory Parquet/CSV via DuckDB.

## Fast Size-Cohort Analysis via DuckDB
```bash
duckdb -c "
SELECT
  CASE
    WHEN size < 131072 THEN '<128 KiB (IA TRAP)'
    WHEN size < 1048576 THEN '128 KiB - 1 MiB'
    WHEN size < 16777216 THEN '1 - 16 MiB'
    ELSE '>= 16 MiB'
  END AS cohort,
  count(*) AS objects,
  round(sum(size)/1073741824.0, 3) AS total_gb
FROM read_csv_auto('inventory.csv')
GROUP BY 1 ORDER BY 2 DESC;
"
```
