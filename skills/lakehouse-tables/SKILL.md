---
name: lakehouse-tables
description: Inspect Delta Lake, Apache Iceberg, Lance (multimodal AI datasets), and Apache Hudi tables on object storage for small-file bloat, deletion/tombstone overhead, vector indices, snapshot retention waste, and fail-closed orphan-file cleanup.
---

# Lakehouse & AI Table Health (Delta / Iceberg / Lance / Hudi / Parquet)

**GOLDEN RULE**: NEVER delete "orphan" files unless metadata lineage is 100% complete AND files are older than the active writer / vacuum retention window (default **7 days** for Delta, **>= 24 hours** for Iceberg/Lance in-flight writers).

## Step 1 — Prefer Zero-Download Cloud Inspection First
Use `inspect_storage(operation="lakehouse", target="bucket/prefix", profile=...)` (or MCP `storage_cloud_lakehouse`) to discover and analyze tables directly over object storage using bounded BFS + Range GETs:
- **Delta Lake** (`_delta_log/`): Parses latest `_last_checkpoint` (or JSON commits), tracks active files, snapshots, small files (< 16 MiB), and orphan candidates (fail-closed if listing is truncated).
- **Apache Iceberg** (`metadata/*.metadata.json`): Decodes latest versioned metadata + Avro OCF manifest lists & manifests.
- **Lance** (`_versions/*.manifest`, `data/*.lance`, `_indices/`, `_deletions/`): Parses native Lance v1/v2 protobuf manifests (including multi-pass Range GET for manifests > 64 KiB), identifies **Lance Blob v2** multimodal columns (`ARROW:extension:name=lance.blob.v2` / `lance-encoding:blob`), tracks fragment row/deletion ratios, vector/scalar indices, and checks orphan `.lance` files (fail-closed on Lance v1 unverified layouts or truncated listings).
- **Apache Hudi** (`.hoodie/`): Use local metadata mirror + `sagent inspect-table --format hudi`.

## Step 2 — Local Fail-Closed Table Inspector (Optional CLI)
If you mirrored table layout/metadata locally into `/tmp/tbl`:
```bash
sagent inspect-table --format delta --dir /tmp/tbl --retention-days 7
```
- **Delta Lake**: Protects `remove.path` tombstones inside `delta.deletedFileRetentionDuration` (default 7d).
- **Apache Iceberg**: Decodes `metadata/*.metadata.json` -> Avro OCF `manifest-list` -> Avro OCF `manifest`. Fails closed if any manifest file is missing or truncated.
- **Apache Hudi**: Parses `.hoodie/*.commit` JSON; fails closed on Hudi 1.0 binary Avro commits or Merge-On-Read `.log.*` files.

## Step 3 — Recommended Engine-Native Remediations
- **Delta Lake**: Run `OPTIMIZE delta.` + path + ` ` for small files (< 16 MiB) and `VACUUM ... RETAIN 168 HOURS` for expired snapshots.
- **Apache Iceberg**: Run `CALL system.rewrite_data_files(...)` and `CALL system.expire_snapshots(...)`.
- **Lance**: Run `ds.optimize.compact_files()` (compacts small fragments + materializes deletion files) and `ds.cleanup_old_versions(older_than=timedelta(days=7))` via `lance` Python/Rust SDK. Never manually delete `data/*.lance`, `_deletions/`, or `_indices/` files while older versions are retained.
- **Orphan cleanup**: Always output exact candidate list, byte count, and minimum age filter (`>= 24h` / `>= 7d`) and dry-run before deleting.
