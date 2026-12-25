---
name: lakehouse-parquet-iceberg-delta
description: Diagnose small-file fragmentation, orphan data files, snapshot bloat, and partition skew in Parquet, Apache Iceberg, and Delta Lake tables.
---

Data lake tables on object storage fail silently on cost and latency long before throwing errors.

## Inspection Workflow
1. List the table prefix with `storage_read(action="list_parallel")` to capture all `data/*.parquet`, `metadata/*.metadata.json`, or `_delta_log/*.json` objects.
2. For **Apache Iceberg**: inspect the latest `metadata/v*.metadata.json` (`GetObject`) to count snapshots and identify active manifest lists.
3. For **Delta Lake**: inspect `_delta_log/*.json` / checkpoints to identify active `add` vs `remove` paths.
4. Run `diagnose(kind="table_health")` with the listing (and active referenced keys if extracted) to quantify:
   - **Small-file ratio** (`< 16 MiB` and `< 128 MiB` vs optimal 128–512 MiB)
   - **Orphan data files** (files sitting in `data/` unreferenced by any live snapshot)
   - **Partition skew** (hot partitions with thousands of files)
   - **Snapshot retention bloat**
5. Use `sql_query` with DuckDB `parquet_metadata(...)` / `parquet_schema(...)` to inspect row-group sizing, codec efficiency, or schema drift directly over remote Parquet files.
