---
name: lakehouse-tables
description: Inspect Delta Lake, Apache Iceberg, Lance (multimodal AI datasets), and Apache Hudi tables on object storage for small-file bloat, deletion overhead, vector index coverage, snapshot retention waste, and safe engine-native maintenance.
---

# Lakehouse & AI Table Health (Delta / Iceberg / Lance / Hudi)

**GOLDEN RULE**: Never delete table files directly, and never tell the user a file is safe to delete because it looks unreferenced. Old versions, running writes and catalogs can still need it. Cleanup goes through the table engine, with its retention (**7 days** or longer) and a dry run first.

You have no shell. Every command below is something **the user can run themselves**; say so when you show one, and never claim to have run it.

## Step 1 — Inspect in the cloud
Use `inspect_storage(operation="lakehouse", connection=..., bucket=..., prefix="path/to/table/")`. It reads only table metadata:
- **Delta Lake** (`_delta_log/`): newest checkpoint plus every later JSON commit.
- **Apache Iceberg** (`metadata/`): the current `*.metadata.json` and the totals in its current snapshot. It does **not** read Avro manifests, so it has no per-file details.
- **Lance** (`_versions/`): the latest manifest, with fragments, deleted rows, vector and blob columns, and index coverage.
- **Apache Hudi** is not inspected in the cloud.

How to read the result:
- `metadataComplete: false` means the table exists but could not be read completely. `incompleteReasons` says why. File counts, sizes and health are then **unknown**: say that, do not say "healthy", "empty" or "0 files". Schema and history may be out of date.
- A missing `activeBytes`, `smallFilesUnder32MiB` or `unindexedFragments` is also unknown, not zero.
- `scanTruncated: true` means some folders were not searched, so other tables may exist. Offer to inspect a narrower prefix.
- Snapshot IDs are exact strings. Copy them unchanged.
- It does not report orphan files. For those, use the engine's own dry run (Step 3).

## Step 2 — Optional check of a local copy
If the user has a complete local copy of the table (data and metadata, with original file times), you can inspect it directly with `inspect_storage(operation="inspect_local_table", tableFormat="<delta|iceberg|hudi>", localDir="<local-table-dir>", retentionDays=7)`, or they can run:
```bash
sagent inspect-table --format <delta|iceberg|hudi> --dir <local-table-dir> --retention-days 7
```
It lists unreferenced files only when it could read every reference. With `lineageComplete: false` the orphan fields are `null`, which means unknown; `warnings` says why. That happens for Delta checkpoints, missing Iceberg manifests or an ambiguous current metadata file, and for Hudi archived timelines, Merge-On-Read logs, pending writes and 1.x Avro commits. Retention shorter than 7 days is raised to 7. Even a complete list is only a hint for Step 3, not a list to delete.

## Step 3 — Maintenance the user can run in their engine
- **Delta Lake**: `OPTIMIZE` for small files; `VACUUM ... RETAIN 168 HOURS DRY RUN`, and the same without `DRY RUN` only after reviewing the output.
- **Apache Iceberg**: `CALL system.rewrite_data_files(...)`, `CALL system.expire_snapshots(...)`, and `CALL system.remove_orphan_files(..., dry_run => true)` before a real run.
- **Lance** (Python SDK): `ds.optimize.compact_files()`, `ds.optimize.optimize_indices()`, then `ds.cleanup_old_versions(older_than=timedelta(days=7))`. Expiring versions or snapshots ends time travel to them; tell the user.
