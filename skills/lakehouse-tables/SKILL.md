---
name: lakehouse-tables
description: Inspect Apache Iceberg, Delta Lake, and Apache Hudi tables on object storage for small-file bloat, snapshot retention waste, and safe orphan-file cleanup (fail-closed) using DuckDB and bundled inspect-table.mjs.
---

# Lakehouse Table Health (Iceberg / Delta / Hudi / Parquet)

**GOLDEN RULE**: NEVER delete "orphan" files unless metadata lineage is 100% complete AND files are older than the active writer / vacuum retention window (default **7 days** for Delta, **>= 24 hours** for Iceberg in-flight writers).

## Step 1 — Detect Table Format & Pull Metadata Only
```bash
aws s3 ls "s3://$BUCKET/$PREFIX" --summarize
# Check for metadata/ (Iceberg), _delta_log/ (Delta), .hoodie/ (Hudi)
```
Download ONLY metadata prefixes (never full data) to a temp dir, or inspect Parquet/checkpoints directly with DuckDB:
```bash
duckdb -c "SELECT count(*) AS files, round(avg(size)/1048576.0, 2) AS avg_mb, sum(CASE WHEN size < 16777216 THEN 1 ELSE 0 END) AS small_files FROM read_parquet('...')"
```

## Step 2 — Run Bundled Fail-Closed Table Inspector
If you mirrored table layout/metadata locally into `/tmp/tbl`:
```bash
node <path-to-this-skill>/scripts/inspect-table.mjs --format delta --dir /tmp/tbl --retention-days 7
```
- **Delta Lake**: Protects `remove.path` tombstones whose `deletionTimestamp` is inside `delta.deletedFileRetentionDuration` (default 7d). Fails closed if `.checkpoint.parquet` or Delta 3.0 `_sidecars/` exist (query `.checkpoint.parquet` with DuckDB `read_parquet` for `add.path` + `remove.path`!).
- **Apache Iceberg**: Decodes `metadata/*.metadata.json` -> Avro OCF `manifest-list` -> Avro OCF `manifest` (supports `deflate`). Fails closed if any manifest file is missing or truncated.
- **Apache Hudi**: Parses `.hoodie/*.commit` JSON; fails closed on Hudi 1.0 binary Avro commits or Merge-On-Read `.log.*` files.

## Step 3 — Recommended Remediations
- **Small files (< 16 MiB)**: Recommend engine-native compaction (`OPTIMIZE` for Delta, `rewrite_data_files` for Iceberg) instead of raw S3 manipulation.
- **Snapshot bloat**: Expire old snapshots (`VACUUM` / `expire_snapshots`) via the table engine first.
- **Orphan cleanup**: Always output exact candidate list, byte count, and minimum age filter (`>= 24h` / `>= 7d`) and dry-run before deleting.
