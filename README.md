# Storage Agent v2 (`sagent`)

A headless-first, zero-trust specialist AI agent engineered for **object storage** (AWS S3, MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, and Parquet/Iceberg/Delta lakehouses).

> Legacy `v45.0.0` (Electron monolith) is archived at git tag `archive/v45` and branch `main`.

## Architecture

- **Headless Core (`@storage-agent/core`)**: Runs on laptops, private VPC bastions, Kubernetes pods, CI runners, or behind a thin UI.
  - **Zero-Trust Security Layer**: AES-256-GCM Vault, recursive credential-output blocking, bucket + prefix + environment-tier (`readonly | dev | staging | prod`) Scope Enforcer, full-result secret redaction, randomized 64-bit `<untrusted-data-<nonce>>` boundaries, SHA-256 tamper-evident audit hash chain, and unforgeable `WriteGrant` Capability Broker.
  - **Embedded DuckDB Analytical Engine**: Zero-copy remote `s3://` Parquet/CSV/JSONL/Inventory queries, native S3 Server Access Log regex SQL, and live parallel bucket-listing analytics.
  - **4 Deterministic Truth Engines**:
    1. **Effective Access Graph & 403 Explainer** (SCP + VPCe + Account/Bucket BPA + Bucket Policy + Ownership/ACL + IAM + KMS)
    2. **Storage Cost & Lifecycle ROI Simulator** (models 128 KiB IA trap, 30/90/180-day early deletion penalties, transition fees, MPU & noncurrent waste)
    3. **Lakehouse Table Health Inspector** (Parquet / Apache Iceberg `metadata/*.metadata.json` & Delta Lake `_delta_log/*.json` auto-parsing: small-file ratio, orphan files, snapshot bloat, partition skew)
    4. **DNS-Pinned Unsigned Net Probe & SigV4 Presigned URL Debugger**
  - **Continuous Watch Daemon & Alert Inbox**: Zero-LLM deterministic drift monitors (`public_exposure`, `multipart_leak`, `version_bloat`) running inside `sagent serve` or on demand via `sagent watch`, backed by SQLite alert history.
  - **L2 Control-Plane Change Plans**: Multi-step reversible bucket configuration plans with automatic pre-change snapshots, out-of-band approval, and reverse-order rollback.
  - **L3 High-Throughput Data-Plane Batch Job Engine**: Parallel prefix-split listing, mandatory Dry-Run blast-radius manifest, Canary execution, adaptive HTTP 503 `SlowDown` backoff, SQLite per-item checkpoints, and cross-account/cross-cloud streaming `sync`/`copy` with SHA-256 read-back verification (`copy`, `sync`, `patch_metadata`, `re_tier`, `glacier_restore`, `cleanup_multipart`, `cleanup_delete_markers`, `cleanup_noncurrent`).
  - **Model-Agnostic Agent Kernel**: Own-your-loop runtime supporting Anthropic, OpenAI/Compatible (Ollama/vLLM), and Google Gemini with 9 orthogonal tools and 8 progressive-disclosure domain Playbooks.
  - **Local HTTP + SSE RPC Server (`127.0.0.1`)**: Bearer-authenticated JSON/SSE protocol ready for a thin Web Workbench or future Native Shell (`nsh`) native clients.
- **CLI & Policy-Controlled MCP Server (`@storage-agent/cli`)**: Interactive `sagent chat`, scriptable `sagent ask --json`, direct `sagent sql` / `sagent diagnose`, `sagent watch`, out-of-band `sagent plan` / `sagent job` approvals, and strictly read-only `sagent mcp` over stdio.
- **Thin Web Workbench (`@storage-agent/web`)**: Ultra-light React 19 + Vite SPA connecting exclusively to `/v1/*` HTTP/SSE RPC (Agent Console, Multi-Cloud Accounts, DuckDB SQL Lab, Truth Engines, Out-of-Band L2/L3 Governance Center, Watch & Alerts Inbox, Tamper-Evident Audit Chain). Automatically hosted by `sagent serve`.
- **Multi-Cloud & Native Admin Adapters**: AWS S3 (+ 10 cloud services), MinIO (S3 + Health), Cloudflare R2 (S3 + R2 REST `r2.dev` / Custom Domains), Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS JSON API + IAM public-binding analysis), and Azure Blob Storage (REST container/blob listing).
- **Benchmark Suite (`@storage-agent/bench`)**: 6-pillar automated evaluation (`storage-bench`, also enforced in GitHub Actions CI) with realistic in-process S3 + multi-cloud emulator, red-team security suite, and `--live` real-model E2E mode.

## Quick Start

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench
# Optional real-model end-to-end eval:
SAGENT_PROVIDER=anthropic SAGENT_MODEL=claude-sonnet-4-5 ANTHROPIC_API_KEY=... pnpm bench -- --live
```

## CLI Examples

```bash
# Add a storage account (credentials encrypted via AES-256-GCM Vault)
pnpm sagent account add --name prod-s3 --env prod --profile prod-ro --buckets web-assets,data-lake

# Direct DuckDB SQL over a live bucket listing (parallel prefix-split)
pnpm sagent sql "SELECT prefix1, COUNT(*) AS files, SUM(size) AS bytes FROM objects GROUP BY 1 ORDER BY 3 DESC" --bucket web-assets

# Create & run a zero-LLM continuous drift watch
pnpm sagent watch add --name prod-public-guard --kind public_exposure --interval 30
pnpm sagent watch run prod-public-guard
pnpm sagent watch alerts --unread

# Instant SigV4 Presigned URL diagnostics (no LLM needed)
pnpm sagent diagnose presigned "https://..."

# Interactive agent workbench with out-of-band L2/L3 approvals
ANTHROPIC_API_KEY=... pnpm sagent chat

# Start strictly read-only MCP server for Claude Code / Cursor / Antigravity
pnpm sagent mcp

# Start local HTTP+SSE RPC daemon + Web Workbench + background Watch Daemon
pnpm sagent serve --port 7420
```
