# Storage Agent (`sagent`) — v50

A **true Agent-Native, zero-trust, frontier AI specialist** engineered for **object storage** across **AWS S3, MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), Azure Blob Storage**, and **Apache Iceberg / Delta Lake / Apache Hudi** lakehouses.

**v50 Radical Reconstruction**: Replaced the traditional 9-tab admin workbench and rigid hardcoded workflows with an **Agent-Native Canvas**, **Ultra-Thin NSH Native Shell**, **Zero-Credential `sandbox_run` VM**, **Autonomous `/learn` Living Skills**, and **6 Agent-First CLI Verbs**.

---

## Install & Run in 30 Seconds

### 1. Zero-Dependency Native Desktop Shell (No Node.js Required)
Download the latest self-contained bundle from [GitHub Releases](https://github.com/hxddh/storage-agent-workbench/releases/latest) — built on [`longbridge/nsh`](https://github.com/longbridge/nsh) (zero Electron / zero Chromium) with embedded portable Node 22 + DuckDB + `sagent` + Web Agent-Native Canvas:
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
- uses: hxddh/storage-agent-workbench/.github/actions/storage-review@v50.0.0
  with:
    path: tfplan.json          # terraform show -json tfplan, .tf dir, or CFN template
    fail-on: high              # critical | high | medium | low | none
    sarif-output: sagent.sarif # Upload to GitHub Code Scanning
```

---

## Agent-Native Architecture (`v50`)

### 1. Composable Frontier Agent Harness (`@storage-agent/core`)
- **Zero-Credential VM Sandbox (`sandbox_run`)**: Runs arbitrary pure JavaScript analysis inside a zero-credential, zero-network `node:vm` sandbox (`codeGeneration: { strings: false, wasm: false }`, 3s CPU timeout, blocks `process`/`require`/`fetch`/`Function`) over session `#ev-*` evidence and workspace files — eliminating rigid workflow ossification without sacrificing Zero-Trust.
- **Autonomous Living Skills (`/learn` & `distill_skill`)**: Distill any solved investigation into a hot-reloaded `<dataDir>/skills/<slug>/SKILL.md` playbook (`POST /v1/sessions/:id/learn`, CLI `/learn`, or Agent tool `workspace(action="distill_skill")`), alongside declarative built-in playbooks.
- **Plan-Act-Verify & Parallel Specialist Swarm**: Live investigation checklists (`update_investigation_plan`) plus concurrent read-only specialist sub-agents (`security_auditor`, `cost_finops`, `lakehouse_doctor`, `log_forensics`).
- **True Streaming, Real Extended Thinking & Ordered Failover**: Native SSE token streaming for Anthropic (`thinking.budget_tokens` + multi-breakpoint Prompt Caching), OpenAI/Compatible/Ollama (`reasoning_effort`), and Gemini (`thinkingConfig.thinkingBudget`), with `429 Retry-After` backoff and ordered multi-model failover (`fallbackModels`).
- **Modular HTTP + SSE RPC Server**: Clean route modules (`routes/helpers.ts`, `routes/agent.ts`, `routes/storage.ts`, `routes/governance.ts`) behind a thin `rpc.ts` dispatcher with global `/v1/events` SSE hub and OpenTelemetry OTLP JSON trace export.

### 2. Deterministic Storage Truth Engines (Zero Hallucination)
1. **9-Layer Effective Access Graph & Live 403 Collector**: Evaluates SCP, VPCe, Account/Bucket BPA, S3 Access Point / MRAP Policy, Bucket Policy (Service principals + `aws:SourceArn` + `s3:prefix`), Ownership/ACL, IAM Identity + Permission Boundary + Session Policy, and SSE-KMS.
2. **Shift-Left IaC / PR Review Engine (`sagent ci review`)**: Deterministic zero-LLM audit of Terraform Plan JSON, `.tf` HCL, and CloudFormation YAML/JSON outputting **SARIF 2.1.0** + PR Markdown fix patches.
3. **Storage Cost Simulator & 128 KiB-Safe Lifecycle Synthesizer**: Catches Standard-IA/Glacier 128 KiB traps, early-delete penalties, transition request fees, and auto-synthesizes optimal S3 Lifecycle JSON + Terraform HCL.
4. **Lakehouse Table Health Inspector**: Auto-parses **Apache Iceberg** Avro OCF (`deflate`), **Delta Lake** `.checkpoint.parquet` + JSON logs, and **Apache Hudi** `.hoodie/` commits with fail-closed safety guards.
5. **Hardened Multi-Cloud Embedded DuckDB**: Zero-copy `s3://`, `gs://`, `az://` Parquet/CSV/JSONL/Inventory/Access Log analytics with memory limits, thread caps, query timeout interruption, and CSV/JSONL export.
6. **Zero-Trust L2/L3 Governance**: AES-256-GCM Vault with OS Keychain (macOS/Linux/Windows DPAPI) + atomic Key Rotation, SHA-256 tamper-evident audit hash chain, L2 reversible plans with **Pre-Apply Access Graph Simulation** & Terraform 1.5 `import {}` GitOps bundles, and L3 Dry-Run + Canary batch jobs with cross-cloud streaming sync.

### 3. Slimmed, Purpose-Built Surfaces
- **3-Column Agent-Native Web Canvas (`@storage-agent/web`)**: Thread & Action Inbox rail + live investigation stream with inline Generative Approval/Decision Cards + on-demand Contextual Right Drawer (`Evidence`, `Browse`, `SQL`, `Settings`) + `⌘K` Command Palette + Day-0 Auto-Discovery Wizard.
- **Ultra-Thin NSH Desktop Shell (`@storage-agent/desktop`)**: Native AppKit / Win32 / GTK 4 shell focused strictly on zero-dependency embedded runtime supervision, live System Tray badges, Native Quick-Ask & 1-Click Approval HUD, and 1-click **`Open Full Canvas`**.
- **6 Agent-First CLI Verbs (`@storage-agent/cli`)**:
  - `sagent` / `sagent "<question>"` — Interactive Agent TUI (`/learn`, `/fork`, `Ctrl+C` turn cancel) or direct one-shot ask
  - `sagent serve` — Local 127.0.0.1 HTTP+SSE daemon & 3-Column Agent Canvas
  - `sagent mcp` — Policy-scoped read-only MCP server (`storage_read`, `sql_query`, `sandbox_run`, `diagnose`, `inspect`, `job`, read-only `workspace`)
  - `sagent ci review <path>` — Shift-left IaC / PR security gate
  - `sagent approve [list|plan|job|simulate|reject|rollback]` — Unified out-of-band L2/L3 approval
  - `sagent config` / `sagent doctor` — Day-0 auto-discovery, clouds, LLM/failover, skills, Vault & health check

---

## Verification (`storage-bench v6` — 40 Cases)

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench                                  # 40 deterministic + emulator + shift-left + agent-native + red-team cases
SAGENT_LIVE_S3_ENDPOINT=http://127.0.0.1:9000 pnpm bench:s3
ANTHROPIC_API_KEY=... pnpm --filter @storage-agent/bench bench:llm
```
