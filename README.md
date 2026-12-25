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
    5. **S3 Server Access Log Cost Spike & 403/503 Attribution Engine** (`sagent diagnose logs`, `diagnose(kind="log_attribution")`)
  - **Continuous Watch Daemon, Alert Inbox & Signed Webhooks**: Zero-LLM deterministic drift monitors (`public_exposure`, `multipart_leak`, `version_bloat`) running inside `sagent serve` or via `sagent watch`, backed by SQLite alert history and DNS-pinned, SSRF-hardened Slack/Discord/Webhook channels with Vault-sealed HMAC-SHA256 signatures.
  - **Multi-Account Cross-Cloud Fleet Posture Engine**: Concurrent read-only security & cost-hygiene audit (`sagent fleet audit --md`, `POST /v1/fleet/audit`, `diagnose(kind="fleet_audit")`) scoring AWS S3, MinIO, R2, Ceph, OSS, GCS, and Azure Blob accounts on a 0–100 grade with Markdown executive report export.
  - **L2 Control-Plane Change Plans + IaC Patch Export + Dual-Approval**: Multi-step reversible bucket configuration plans with automatic pre-change snapshots, Before/After Diff review, optional production **two-person Dual-Approval** (`--dual-approval`), **Terraform HCL & AWS CloudFormation YAML** patch export (`sagent plan iac`), and reverse-order rollback.
  - **L3 High-Throughput Data-Plane Batch Job Engine**: Parallel prefix-split listing, mandatory Dry-Run blast-radius manifest, Canary execution, adaptive HTTP 503 `SlowDown` backoff, SQLite per-item checkpoints, cross-account/cross-cloud streaming `sync`/`copy` with SHA-256 read-back verification, and **24h in-flight-protected Lakehouse orphan cleanup** (`copy`, `sync`, `patch_metadata`, `re_tier`, `glacier_restore`, `cleanup_multipart`, `cleanup_delete_markers`, `cleanup_noncurrent`, `cleanup_lakehouse_orphans`).
  - **Model-Agnostic Agent Kernel**: Own-your-loop runtime supporting Anthropic, OpenAI/Compatible (Ollama/vLLM), and Google Gemini with 9 orthogonal tools and 9 progressive-disclosure domain Playbooks.
  - **Local HTTP + SSE RPC Server (`127.0.0.1`)**: Bearer-authenticated JSON/SSE protocol ready for Web Workbench, Docker/K8s (`Dockerfile`), or Native Shell (`nsh`) desktop clients.
- **CLI & Policy-Controlled MCP Server (`@storage-agent/cli`)**: Interactive `sagent chat`, scriptable `sagent ask --json`, direct `sagent sql` / `sagent diagnose` (`presigned`/`probe`/`logs`), `sagent fleet audit`, `sagent watch` (with `channel` webhooks), out-of-band `sagent plan` (`approve --approver` / `iac`) & `sagent job` approvals, `sagent doctor`, and strictly read-only `sagent mcp` over stdio.
- **Thin Web Workbench (`@storage-agent/web`)**: Ultra-light React 19 + Vite SPA (~77 kB gzipped) connecting exclusively to `/v1/*` HTTP/SSE RPC (Agent Console + Session Replay, Multi-Cloud Accounts, DuckDB SQL Lab, Truth Engines + Fleet Posture, Out-of-Band L2/L3 Diff + IaC Export + Dual-Approval, Watch & Alerts + Webhook Channels, Tamper-Evident Audit Chain). Automatically hosted by `sagent serve`.
- **Ultra-Thin Native Shell Desktop App (`@storage-agent/desktop`)**: Built on [`longbridge/nsh`](https://github.com/longbridge/nsh) (zero Electron / zero Chromium) rendering natively via AppKit (macOS), Win32/Direct2D (Windows), GTK 4 (Linux), GPUI, or Terminal Cell Grid, with a sidecar `sagent serve` supervisor (`0600` session file), native custom title bar, keyboard menu bar, Add Account form, L2 Diff + IaC export, and live system tray badge (`pnpm desktop`).
- **Multi-Cloud & Native Admin Adapters**: AWS S3 (+ 10 cloud services), MinIO (S3 + Health), Cloudflare R2 (S3 + R2 REST `r2.dev` / Custom Domains), Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS JSON API + IAM public-binding analysis), and Azure Blob Storage (REST container/blob listing).
- **Benchmark Suite (`@storage-agent/bench`)**: 8-pillar automated evaluation (`storage-bench`, 19 deterministic + emulator + red-team cases enforced in GitHub Actions CI), real S3/MinIO E2E harness (`pnpm bench:s3`), and `--live` real-model E2E mode.

## Quick Start

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench
# Live S3 / Docker MinIO end-to-end test:
SAGENT_LIVE_S3_ENDPOINT=http://127.0.0.1:9000 pnpm bench:s3
# Optional real-model end-to-end eval:
SAGENT_PROVIDER=anthropic SAGENT_MODEL=claude-sonnet-4-5 ANTHROPIC_API_KEY=... pnpm bench -- --live
```

## CLI Examples

```bash
# Add a production storage account with two-person Dual-Approval enforced
pnpm sagent account add --name prod-s3 --env prod --profile prod-ro --buckets web-assets,data-lake --allow-l2 --dual-approval

# Direct DuckDB SQL over a live bucket listing (parallel prefix-split)
pnpm sagent sql "SELECT prefix1, COUNT(*) AS files, SUM(size) AS bytes FROM objects GROUP BY 1 ORDER BY 3 DESC" --bucket web-assets

# Run a multi-account cross-cloud executive posture audit (Markdown report)
pnpm sagent fleet audit --md

# Attribute S3 Access Log cost spikes and 403/503 hot prefixes via DuckDB
pnpm sagent diagnose logs ./access.log

# Export an L2 Change Plan as Terraform HCL or CloudFormation YAML
pnpm sagent plan iac <plan-id> --format terraform

# Create a zero-LLM continuous drift watch & HMAC-signed Slack/Webhook channel
pnpm sagent watch add --name prod-public-guard --kind public_exposure --interval 30
pnpm sagent watch channel add --name sre-slack --kind slack --url "https://hooks.slack.com/services/..." --secret "my-hmac-key"
pnpm sagent watch run prod-public-guard
pnpm sagent watch alerts --unread

# Instant SigV4 Presigned URL diagnostics (no LLM needed)
pnpm sagent diagnose presigned "https://..."

# Interactive agent workbench with out-of-band L2/L3 approvals
ANTHROPIC_API_KEY=... pnpm sagent chat

# Check runtime, DuckDB, Vault permissions, audit chain & accounts
pnpm sagent doctor

# Start strictly read-only MCP server for Claude Code / Cursor / Antigravity
pnpm sagent mcp

# Start local HTTP+SSE RPC daemon + Web Workbench + background Watch Daemon
pnpm sagent serve --port 7420

# Launch ultra-thin Native Shell (longbridge/nsh) desktop app + managed sidecar daemon
pnpm desktop
```
