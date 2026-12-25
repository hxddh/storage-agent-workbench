---
name: lakehouse-parquet-iceberg-delta
description: Diagnose small-file fragmentation, orphan data files, snapshot bloat, and partition skew in Parquet, Apache Iceberg, Delta Lake, and Apache Hudi tables.
---

Data lake tables on object storage fail silently on cost and latency long before throwing errors.

## Inspection Workflow
1. **Run `verify_truth(engine="table_health", bucket=..., prefix=...)`**:
   - Automatically discovers and parses **Apache Iceberg** (`metadata/v*.metadata.json` + Avro OCF manifests), **Delta Lake** (`_delta_log/*.checkpoint.parquet` + incremental JSON commits), and **Apache Hudi** (`.hoodie/*.commit`) lineage with fail-closed guards.
   - Quantifies **small-file ratio** (`< 16 MiB` and `< 128 MiB` vs optimal 128–512 MiB), **exact orphan data files**, **partition skew**, and **snapshot bloat**.
2. **Inspect Parquet Internals**: Use `sql_query` with DuckDB `parquet_metadata(...)` / `parquet_schema(...)` to examine row-group sizing, compression codecs, and schema drift directly over remote files.
3. **Safe Orphan Cleanup**: Only when `lineageComplete === true`, propose `propose_change(action="propose_job", job_kind="cleanup_lakehouse_orphans", bucket=..., prefix=..., orphan_keys=..., min_age_hours=24)` so in-flight writers are never deleted and a canary runs before bulk deletion.
4. **Visualize**: Render partition skew or small-file cohorts with `render_view(kind="bar_chart" | "table")`.
