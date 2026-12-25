---
name: access-log-attribution
description: S3 Server Access Log 403/503/cost-spike root-cause attribution using DuckDB SQL, access-graph verification, and sandbox_run.
---

When diagnosing sudden S3 cost spikes, `503 SlowDown`, or `403 AccessDenied` bursts from S3 Server Access Logs:

1. **Query directly with `sql_query`**:
   - Query raw log objects in `s3://<log-bucket>/<prefix>/*` via DuckDB `read_csv` (or Parquet/JSONL if pre-converted) to group by requester, operation, HTTP status, error code, and leading prefix (`split_part(key, '/', 1)`), ranking by request count and egress bytes.
   - Inspect minute-by-minute `503 SlowDown` hot-prefix bursts to isolate runaway pollers or single-partition hotspots.
2. **Diagnose Root Cause**:
   - For top 403 keys/requesters, call `verify_truth(engine="access_graph", live=true, bucket=..., key=...)` to pinpoint the exact denying layer (SCP / VPCe / BPA / Policy / KMS).
   - For 503 hot prefixes, check `GetBucketEncryption` (`BucketKeyEnabled`) and recommend prefix sharding or request rate smoothing.
3. **Quantify & Visualize**: Use `sandbox_run` (with `storageCost`) to compute exact egress/API dollar waste, render charts via `render_view(kind="bar_chart" | "table")`, and optionally save a repeatable team skill via `workspace(action="distill_skill")`.
