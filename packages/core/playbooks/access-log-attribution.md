---
name: access-log-attribution
description: S3 Server Access Log 403/503/cost-spike root-cause attribution using DuckDB SQL + sandbox_run.
---

# Access Log Attribution Playbook

When diagnosing sudden S3 cost spikes, `503 SlowDown`, or `403 AccessDenied` bursts from S3 Server Access Logs:

1. **Query with `sql_query` (`mode="access_logs"`)**:
   - Top callers & prefixes by request count & `http_status`:
     `SELECT requester, operation, http_status, error_code, split_part(key, '/', 1) AS prefix, COUNT(*) AS reqs, SUM(bytes_sent) AS egress_bytes FROM access_logs GROUP BY 1,2,3,4,5 ORDER BY reqs DESC LIMIT 30`
   - Minute-by-minute 503 SlowDown hot prefix bursts:
     `SELECT substr(request_time, 1, 17) AS minute, split_part(key, '/', 1) AS prefix, COUNT(*) AS slowdowns FROM access_logs WHERE http_status = 503 GROUP BY 1,2 ORDER BY slowdowns DESC LIMIT 20`
2. **Diagnose Root Cause**: For top 403 keys/requesters, run `truth_check(kind="access")` to pinpoint exact denying layer (SCP / VPCe / BPA / Policy / KMS). For 503 hot prefixes, recommend prefix sharding or request rate smoothing.
3. **Quantify & Distill**: Use `sandbox_run` to calculate exact egress/API dollar waste and optionally distill a team-specific Skill via `workspace_skills(action="distill_skill")`.
