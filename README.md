# Storage Agent (`sagent`) — v51

A **pure, zero-bloat, Agent-Native frontier specialist** engineered for **object storage** across **AWS S3, MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), Azure Blob Storage**, and **Apache Iceberg / Delta Lake / Apache Hudi** lakehouses.

**v51 Radical Purification**: Zero traditional workbench debt. 7 orthogonal Agent primitives + unrestricted dynamic sub-agent swarm + live `render_view` Generative UI Canvas + LLM-evolving `/learn` Living Skills + ~430-line NSH Native Shell + 6-verb CLI.

---

## Install & Run in 30 Seconds

### 1. Zero-Dependency Native Desktop Shell (No Node.js Required)
Download the latest self-contained bundle from [GitHub Releases](https://github.com/hxddh/storage-agent-workbench/releases/latest) — built on [`longbridge/nsh`](https://github.com/longbridge/nsh) (zero Electron / zero Chromium) with embedded portable Node 22 + DuckDB + `sagent` + Generative Web Canvas:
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
- uses: hxddh/storage-agent-workbench/.github/actions/storage-review@v51.0.0
  with:
    path: tfplan.json          # terraform show -json tfplan, .tf dir, or CFN template
    fail-on: high              # critical | high | medium | low | none
    sarif-output: sagent.sarif # Upload to GitHub Code Scanning
```

---

## Pure Agent-Native Architecture (`v51`)

### 1. 7 Orthogonal Primitives + Generative UI (Zero Rigid Workflows)
- **`storage_read`**: Universal read-only multi-cloud API & parallel prefix listing across S3, MinIO, R2, Ceph, OSS, GCS, Azure Blob (strictly enforced by `CapabilityBroker` + bucket/prefix scope + credential-handout structural block).
- **`sql_query`**: Hardened zero-copy multi-cloud DuckDB SQL over `s3://`, `gs://`, `az://` Parquet, CSV, JSONL, Access Logs, and S3 Inventory.
- **`sandbox_run`**: Zero-credential, zero-network `node:vm` JS runtime (3s CPU cap, blocks `process`/`require`/`fetch`/`Function`) over session `#ev-*` evidence & workspace files — compose arbitrary billing math, correlations, or CloudTrail attribution without hardcoded tools.
- **`verify_truth`**: Strictly the 4 deterministic kernels LLMs must never hallucinate:
  1. `access_graph` (9-Layer AWS S3/KMS/BPA/SCP/OAC/AccessPoint evaluator + live collector)
  2. `iac_review` (Terraform Plan JSON / HCL / CloudFormation -> SARIF 2.1.0 + PR Markdown)
  3. `table_health` (binary Apache Iceberg Avro OCF, Delta Lake `.checkpoint.parquet`, Apache Hudi `.hoodie/` lineage with fail-closed orphan guards)
  4. `net_probe` (DNS-pinned SSRF-safe HTTP/CORS/TLS probe & SigV4 presigned URL decoder)
- **`propose_change`**: Unified L2 reversible Control-Plane Change Plans (with Pre-Apply Access Graph Simulation, Terraform 1.5 `import {}` GitOps bundles & reverse-order rollback) + L3 Data-Plane Dry-Run/Canary Batch Jobs (with cross-cloud streaming sync). Human out-of-band approval mandatory.
- **`delegate`**: Unrestricted dynamic parallel read-only sub-agent swarm — no hardcoded role enums; the Agent freely invents any custom `role`, `objective`, and preloaded Living `skills[]`.
- **`workspace`**: Unified `#ev-*` evidence slicing, workspace files, and autonomous Living Skills (`skill_list`/`skill_read`/`distill_skill`).
- **`render_view`** + **`ask`** + **`update_plan`**: True Agent-Native **Generative UI** emitting live interactive `metrics`, `bar_chart`, `table`, `diff`, `access_graph`, and `timeline` views directly inside the conversation Canvas.

### 2. Autonomous `/learn` Living Skill Evolution
- `POST /v1/sessions/:id/learn` and CLI `/learn [name]` use the configured LLM (with deterministic offline fallback) to distill solved investigations into `<dataDir>/skills/<slug>/SKILL.md` — and **evolve/revise** existing skills when new root causes or verification steps emerge.

### 3. Ultra-Thin, Purpose-Built Surfaces
- **Generative Web Canvas (`@storage-agent/web`, ~82 kB gzipped)**: Pure 2-column Agent Canvas (Thread & Approval Inbox rail | Infinite Stream with inline `GenerativeView` cards, L2/L3 Approval cards, `⌘K` palette, and compact Runtime Settings modal).
- **Ultra-Thin NSH Desktop Shell (`@storage-agent/desktop`, ~430 lines)**: Zero-dependency embedded runtime supervisor, live `/v1/events` System Tray badge, Native Quick-Ask & 1-Click Approval HUD, and 1-click **`Open Full Canvas`**.
- **6 Agent-First CLI Verbs (`@storage-agent/cli`, ~490 lines)**:
  - `sagent` / `sagent "<question>"` — Interactive Agent TUI (`/learn`, `/fork`, `/cost`, `Ctrl+C` turn cancel) or direct one-shot ask
  - `sagent serve` — Local 127.0.0.1 HTTP+SSE Agent Runtime (~24 pure routes) & Generative Canvas
  - `sagent mcp` — Policy-scoped read-only MCP server (`storage_read`, `sql_query`, `sandbox_run`, `verify_truth`, `workspace`)
  - `sagent ci review <path>` — Shift-left IaC PR security gate
  - `sagent approve [list|plan|job|simulate|reject|rollback|iac]` — Out-of-band human governance
  - `sagent config` / `sagent doctor` — Day-0 auto-discovery, clouds, LLM/failover, skills, Vault key rotation & health check

---

## Verification (`storage-bench v7` — 40 Cases)

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench                                  # 40 deterministic + emulator + generative UI + dynamic swarm + red-team cases
```
