# Storage Agent (`sagent`) — v52

A **pure, zero-bloat, Agent-Native frontier specialist** engineered for **object storage** across **AWS S3, MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), Azure Blob Storage**, and **Apache Iceberg / Delta Lake / Apache Hudi** lakehouses.

**v52 Complete Purification & Hardening**: Radically purged >3,400 lines of legacy workbench, daemon, and rigid workflow bloat; isolated `sandbox_run` into a dedicated zero-credential OS child process with a pure Object Storage Specialist Stdlib (`storageCost`, `parsePresignedUrl`, `summarizeCloudTrail`); hardened multi-cloud DuckDB with per-query ephemeral `:memory:` instances and `LocalFileSystem` lock-out; persisted `render_view` Generative UI in SQLite with full Web Canvas replay & fork cloning; unified Web + NSH Desktop onto `@storage-agent/core/client`; and delivered fail-closed binary Iceberg/Delta/Hudi verification.

---

## Install & Run in 30 Seconds

### 1. Zero-Dependency Native Desktop Shell (No Node.js Required)
Download the latest self-contained bundle from [GitHub Releases](https://github.com/hxddh/storage-agent-workbench/releases/latest) — built on [`longbridge/nsh`](https://github.com/longbridge/nsh) (zero Electron / zero Chromium) with embedded portable Node 22 + DuckDB + `sagent` + Generative Web Canvas:
- **macOS (Apple Silicon arm64)**: `storage-agent-desktop-macos-arm64.tar.gz`
- **Windows (x86_64)**: `storage-agent-desktop-windows-x86_64.zip`
- **Linux (x86_64)**: `storage-agent-desktop-linux-x86_64.tar.gz`

### 2. One-Line CLI Installer
```bash
# macOS / Linux (POSIX sh)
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
- uses: hxddh/storage-agent-workbench/.github/actions/storage-review@v52.0.0
  with:
    path: tfplan.json          # terraform show -json tfplan, .tf dir, or CFN template
    fail-on: high              # critical | high | medium | low | none
    sarif-output: sagent.sarif # Upload to GitHub Code Scanning
```

---

## Pure Agent-Native Architecture (`v52`)

### 1. 7 Orthogonal Primitives + 3 Canvas/Harness Signals (Zero Rigid Workflows)
- **`storage_read`**: Universal read-only multi-cloud API & parallel prefix listing across S3, MinIO, R2, Ceph, OSS, GCS, Azure Blob (strictly enforced by `CapabilityBroker` + bucket/prefix scope + credential-handout structural block).
- **`sql_query`**: Hardened zero-copy multi-cloud DuckDB SQL over `s3://`, `gs://`, `az://` Parquet, CSV, JSONL, Access Logs, and S3 Inventory using per-query ephemeral `:memory:` isolation, scoped secrets, and locked-out local filesystem.
- **`sandbox_run`**: OS-isolated child-process + VM realm-bridged JS runtime (3s CPU cap, 128 MiB heap cap, zero credentials, zero network) over session `#ev-*` evidence & workspace files, equipped with a pure **Object Storage Specialist Stdlib** (`storageCost` with 128 KiB trap & early-delete math, `parsePresignedUrl`, `summarizeCloudTrail`).
- **`verify_truth`**: Strictly the 4 deterministic kernels LLMs must never hallucinate:
  1. `access_graph` (9-Layer AWS S3/KMS/BPA/SCP/OAC/AccessPoint evaluator + live collector)
  2. `iac_review` (Terraform Plan JSON / HCL / CloudFormation -> SARIF 2.1.0 + PR Markdown)
  3. `table_health` (binary Apache Iceberg Avro OCF, Delta Lake `.checkpoint.parquet`, Apache Hudi `.hoodie/` lineage with fail-closed orphan guards)
  4. `net_probe` (DNS-pinned SSRF-safe HTTP/CORS/TLS probe & SigV4 presigned URL decoder)
- **`propose_change`**: Unified L2 reversible Control-Plane Change Plans (with Pre-Apply Access Graph Simulation, Terraform 1.5 `import {}` GitOps bundles, live read-after-write verification & reverse-order rollback) + L3 Data-Plane Dry-Run/Canary Batch Jobs (with cross-cloud streaming sync). Human out-of-band approval mandatory.
- **`delegate`**: Unrestricted dynamic parallel read-only sub-agent swarm — no hardcoded role enums; the Agent freely invents any custom `role`, `objective`, and preloaded Living `skills[]`.
- **`workspace`**: Unified `#ev-*` evidence slicing, workspace files, persistent **Topology Memory** (`memory_list`/`memory_set`/`memory_delete`, auto-injected into dynamic turn context; writes blocked over MCP and inside sub-agents), and autonomous Living Skills (`skill_list`/`skill_read`/`distill_skill`).
- **`render_view`** + **`ask`** + **`update_plan`**: True Agent-Native **Generative UI** emitting live interactive `metrics`, `bar_chart`, `table`, `diff`, `access_graph`, and `timeline` views persisted in SQLite (`session_views`) and faithfully replayed on thread switch, reload, and session fork.

### 2. Autonomous `/learn` Living Skill Evolution
- `POST /v1/sessions/:id/learn` and CLI `/learn [name]` use the configured LLM (with deterministic offline fallback) to distill solved investigations into `<dataDir>/skills/<slug>/SKILL.md` — and **evolve/revise** existing skills when new root causes or verification steps emerge.

### 3. Ultra-Thin, Purpose-Built Surfaces (Single `@storage-agent/core/client`)
- **Generative Web Canvas (`@storage-agent/web`)**: Pure 2-column Agent Canvas (Thread & Approval Inbox rail | Infinite Stream with inline persisted `GenerativeView` cards, L2/L3 Approval + Verify/Rollback cards, mid-turn steering, and compact Runtime Settings modal).
- **Ultra-Thin NSH Desktop Shell (`@storage-agent/desktop`)**: Zero-dependency embedded runtime supervisor, live `/v1/events` System Tray badge, Native Quick-Ask & 1-Click Approval HUD, and 1-click **`Open Full Canvas`**.
- **Agent-First CLI (`@storage-agent/cli`)**:
  - `sagent` / `sagent "<question>"` — Interactive Agent TUI (`/learn`, `/fork`, `/cost`, `/plan`, `/doctor`, `Ctrl+C` turn cancel) or direct one-shot ask
  - `sagent serve [--host 127.0.0.1] [--port 7420]` — Local HTTP+SSE Agent Runtime & Generative Canvas
  - `sagent mcp` — Policy-scoped read-only MCP server (`storage_read`, `sql_query`, `sandbox_run`, `verify_truth`, `workspace`)
  - `sagent ci review <path>` — Shift-left IaC PR security gate
  - `sagent approve [list|plan|job|simulate|reject|rollback|iac]` — Out-of-band human governance
  - `sagent init [--auto]` / `sagent config` / `sagent doctor` — Day-0 auto-discovery, clouds, LLM/failover, skills, Vault key rotation & health check

---

## Verification (`storage-bench v8`)

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench
```
