# Storage Agent (`sagent`) — v49

A **headless-first, zero-trust, frontier AI specialist agent & Shift-Left CI guardian** engineered specifically for **object storage** across **AWS S3, MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), Azure Blob Storage**, and **Apache Iceberg / Delta Lake / Apache Hudi** lakehouses.

---

## Install & Run in 30 Seconds

### 1. Zero-Dependency Native Desktop App (No Node.js Required)
Download the latest self-contained bundle from [GitHub Releases](https://github.com/hxddh/storage-agent-workbench/releases/latest) — built on [`longbridge/nsh`](https://github.com/longbridge/nsh) (zero Electron / zero Chromium) with embedded portable Node 22 + DuckDB + `sagent` + Web Workbench:
- **macOS (Apple Silicon arm64)**: `storage-agent-desktop-macos-arm64.tar.gz`
- **Windows (x86_64)**: `storage-agent-desktop-windows-x86_64.zip`
- **Linux (x86_64)**: `storage-agent-desktop-linux-x86_64.tar.gz`

### 2. One-Line CLI Installer
```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh

# Windows PowerShell
irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
```

### 3. Docker (GHCR)
```bash
docker run -p 7420:7420 -v ~/.sagent:/data ghcr.io/hxddh/storage-agent-workbench:latest
```

### 4. Shift-Left GitHub Action (Pre-Merge Terraform / CloudFormation Gate)
```yaml
- uses: hxddh/storage-agent-workbench/.github/actions/storage-review@v49.0.0
  with:
    path: tfplan.json          # terraform show -json tfplan, .tf dir, or CFN template
    fail-on: high              # critical | high | medium | low | none
    sarif-output: sagent.sarif # Upload to GitHub Code Scanning
```

---

## Core Architecture & Capabilities

### Frontier Agent Harness (`@storage-agent/core`)
- **Plan-Act-Verify & Parallel Specialist Swarm**: Live investigation checklists (`update_investigation_plan`) plus concurrent read-only specialist sub-agents (`security_auditor`, `cost_finops`, `lakehouse_doctor`, `log_forensics`).
- **True Streaming, Real Extended Thinking & Ordered Failover**: Native SSE token streaming for Anthropic (`thinking.budget_tokens` + multi-breakpoint Prompt Caching), OpenAI/Compatible/Ollama (`reasoning_effort`), and Gemini (`thinkingConfig.thinkingBudget`), with `429 Retry-After` backoff and ordered multi-model failover (`fallbackModels`).
- **Interactive Control & Observability**: Mid-turn Cancel (`AbortRegistry`), Mid-Turn Steer injection, Time-Travel Session Forking, Fast-Model Semantic Compaction, Full-Text Session Search, **1-click Markdown Incident Postmortems**, real-time `$USD` cost ledger, and **OpenTelemetry OTLP JSON** trace export.
- **Policy-Scoped MCP Ecosystem & Dynamic Skills**: Built-in read-only MCP Server (`sagent mcp`), Policy-Scoped External MCP Client (Streamable HTTP + stdio, default-deny write tools, IMDS SSRF block, redaction + nonce boundary), and hot-reloaded `<dataDir>/skills/` Markdown runbooks.

### Deterministic Storage Truth Engines (Zero Hallucination)
1. **9-Layer Effective Access Graph & Live 403 Collector**: Evaluates SCP, VPCe, Account/Bucket BPA, S3 Access Point / MRAP Policy, Bucket Policy (Service principals + `aws:SourceArn` + `s3:prefix`), Ownership/ACL, IAM Identity + Permission Boundary + Session Policy, and SSE-KMS.
2. **Shift-Left IaC / PR Review Engine (`sagent ci review`)**: Deterministic zero-LLM audit of Terraform Plan JSON, `.tf` HCL, and CloudFormation YAML/JSON outputting **SARIF 2.1.0** + PR Markdown fix patches.
3. **Storage Cost Simulator & 128 KiB-Safe Lifecycle Synthesizer**: Catches Standard-IA/Glacier 128 KiB traps, early-delete penalties, transition request fees, and auto-synthesizes optimal S3 Lifecycle JSON + Terraform HCL from live prefix distributions.
4. **Lakehouse Table Health Inspector**: Auto-parses **Apache Iceberg** Avro OCF (`deflate`) manifest-lists/manifests, **Delta Lake** `.checkpoint.parquet` + incremental JSON logs, and **Apache Hudi** `.hoodie/` commits with fail-closed safety guards.
5. **CloudTrail "Who-Did-What" Change Forensics**: Attributes security mutations across Console ClickOps, Terraform, CLI, and CI.
6. **Hardened Multi-Cloud Embedded DuckDB**: Zero-copy `s3://`, `gs://`, `az://` Parquet/CSV/JSONL/Inventory/Access Log analytics with memory limits, thread caps, query timeout interruption, and CSV/JSONL export.
7. **Continuous Watch Daemon & Global SSE Hub (`/v1/events`)**: Zero-LLM drift monitors (`public_exposure`, `compliance_drift`, `multipart_leak`, `version_bloat`) with bounded read-only `autoTriage`, Topology Memory exemptions, and HMAC-signed Slack/Discord/Webhook delivery.

### Zero-Trust Governance & Multi-Cloud Operations
- **Security Invariants**: AES-256-GCM Vault with OS Keychain (**macOS Keychain, Linux Secret Service, Windows DPAPI**) + atomic **Master Key Rotation** (`sagent vault rotate`), bucket/prefix/env-tier Scope Enforcer, credential-handout blocking, secret redaction, randomized 64-bit `<untrusted-data-*>` envelopes, and SHA-256 tamper-evident audit hash chain.
- **L2 Control-Plane Change Plans**: Reversible multi-step mutations across AWS S3, GCS, Cloudflare R2, and Azure Blob with pre-change snapshots, **Pre-Apply Access Graph Blast-Radius Simulation**, optional prod **Dual-Approval**, **Read-After-Write verification**, **Terraform 1.5 `import {}` / CloudFormation GitOps PR bundles**, and reverse-order rollback.
- **L3 High-Throughput Data-Plane Batch Jobs**: Mandatory Dry-Run manifest, Canary execution, adaptive `503 SlowDown` backoff, SQLite checkpoints, **true cross-cloud streaming sync** (`S3/MinIO ↔ GCS ↔ Azure Blob` with SHA-256 read-back), and 24h in-flight-protected Lakehouse orphan cleanup.

### Daily-Driver Surfaces (Web Workbench · NSH Desktop · CLI TUI v2)
- **Web Workbench (`@storage-agent/web`)**: Ultra-light React 19 SPA (~85 kB gzipped) with **Day-0 Onboarding Wizard**, **`Cmd+K` Command Palette**, rich **Markdown + SQL-Lab one-click execution**, SVG SQL charts, live `/v1/events` SSE sync, interactive Object Browser (Parquet preview, streaming Download, Upload, Version/Schema Diff, 5m SigV4 Presign), and clickable `#ev-` Evidence Drawer.
- **Native Shell Desktop (`@storage-agent/desktop`)**: Native AppKit / Win32 / GTK 4 thin shell with embedded zero-dependency runtime, live tray badges, and Pre-Apply L2 Simulation.
- **CLI TUI v2 (`@storage-agent/cli`)**: `sagent init`, `sagent chat` (`/fork`, `/cost`, `/traces`, `/plan`, `/gitops`), `sagent ci review`, `sagent sql`, `sagent diagnose`, `sagent fleet audit`, `sagent watch`, `sagent plan`, `sagent job`, `sagent session`, `sagent vault rotate`, `sagent mcp`, `sagent mcp-client`, `sagent skills`, `sagent serve`.

---

## Development & Verification (`storage-bench v5` — 38 Cases)

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench                                  # 38 deterministic + emulator + shift-left + red-team cases
SAGENT_LIVE_S3_ENDPOINT=http://127.0.0.1:9000 pnpm bench:s3
ANTHROPIC_API_KEY=... pnpm --filter @storage-agent/bench bench:llm
```
