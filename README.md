# Storage Agent (`sagent`)

**The Frontier AI Agent for Object Storage** — AWS S3, Cloudflare R2, Alibaba Cloud OSS, Tencent Cloud COS, Google Cloud Storage, Azure Blob, MinIO, and Lakehouse tables (Iceberg, Delta Lake, Hudi).

Single standalone binary. **Zero runtime dependencies** (no Node.js, Python, Docker, or `aws` CLI required). Starts delivering verified security & cost findings in **5 seconds with zero AI API key**.

---

## Install (10 seconds, zero dependencies)

### macOS (Apple Silicon) & Linux (x64 / arm64)
```bash
curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
```

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
```

<details>
<summary>Mirror / Proxy (China or Corporate Networks) & Docker</summary>

**With GitHub Mirror (macOS / Linux)**
```bash
SAGENT_MIRROR="https://gh-proxy.com" curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
```

**With GitHub Mirror (Windows PowerShell)**
```powershell
$env:SAGENT_MIRROR="https://gh-proxy.com"; irm https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
```

**Docker (GHCR)**
```bash
docker run -it --rm \
  -e ANTHROPIC_API_KEY \
  -v "$HOME/.aws:/root/.aws:ro" \
  ghcr.io/hxddh/storage-agent-workbench:latest
```

</details>

---

## 3 Instant Ways to Use Storage Agent

### 1. 5-Second Zero-Key Audit & Offline Presigned URL X-Ray (No LLM API Key Required)
```bash
# Try right now with ZERO cloud credentials or AI key (offline demo scorecard + printable HTML/PDF report)
sagent audit --demo --report demo-audit.html

# Instant deterministic security & cost scorecard on your real buckets
sagent audit --report audit.html

# CI/CD gate (fails with exit code 2 if critical exposure is found)
sagent audit --fail-on critical --json

# Offline Presigned URL 403 X-Ray (or paste directly into TUI / Web UI)
sagent explain-url "https://my-bucket.s3.us-east-1.amazonaws.com/file.parquet?X-Amz-Algorithm=..."

# Deterministic 128 KiB IA / Glacier transition math (human-readable scorecard, or --json)
sagent cost --objects 1000000 --avg-kb 20 --to STANDARD_IA
```

```text
Storage Agent Audit Scorecard  v54.0.0   Health: 44/100 (F) → 100/100 after Critical/High fixes
  Profile: demo-sandbox (aws / us-east-1) · Buckets scanned: 2
  Summary: 2 critical · 2 high · 0 medium · 1 info · Est. waste: $471.1/mo

s3://demo-prod-datalake  (2000+ [sampled] objs, 184.0 MiB sampled, enc:AES256, ver:Enabled, mpu:37)
  [CRITICAL] Public Access Block disabled (BlockPublicPolicy, RestrictPublicBuckets)
  [CRITICAL] Public Allow statement (LegacyPartnerRead)
  [HIGH]     Lifecycle rule "archive-events" transitions to STANDARD_IA without 128 KiB size filter
  [HIGH]     37 incomplete multipart upload(s) accumulating cost
  [INFO]     Lakehouse metadata detected (Delta Lake, Apache Iceberg)

s3://demo-encrypted-backups  (412 objs, 860.0 MiB sampled, enc:aws:kms, ver:Enabled, mpu:0)
  ✓ No security or cost issues detected.
```

### 2. Interactive Terminal Agent (`sagent`) & Local Web UI (`sagent web`)
```bash
sagent       # Flagship Ink TUI (/audit, /explain-url, /storage, /connect, /snapshots)
sagent web   # Local Web UI (Live Bucket Explorer, Health Scorecards, Diff Approvals, 1-Click PDF)
```
- **Zero-CLI Object Storage**: Connect AWS S3, Cloudflare R2, Alibaba Cloud OSS, Tencent Cloud COS, or MinIO with a live SigV4 test (`/storage` or `sagent connect-storage`) — AND automatically reuses existing `~/.aws`, AWS SSO, `gcloud`, `az`, `rclone`, `mc`, and `duckdb`.
- **Verified AI Setup**: Connect Anthropic Claude, OpenAI, Google Gemini, DeepSeek / OpenRouter, or **Local Ollama** (auto-discovers installed models) with live verification (`/connect` or `sagent setup`).

### 3. Safe Mutation Protocol (Auto-Snapshot · Structural Diff · Terraform Export · 1-Command Rollback)
Unlike generic coding agents that blindly overwrite live bucket configurations:
- Every `Bucket Policy`, `Lifecycle`, `PublicAccessBlock`, or `Encryption` change automatically fetches live state and saves an immutable snapshot in `~/.sagent/snapshots/`.
- Lifecycle rules **merge by Rule ID** (never wiping existing rules) and run **deterministic guardrails** (catching 128 KiB IA cost traps, public `Principal: "*"` leaks, and self-lockout `Deny` policies before anything touches production).
- Review a colorized structural Diff + ready-to-PR **Terraform HCL** before approving, verify live convergence, and revert anytime in one command:
  ```bash
  sagent snapshots
  sagent rollback <snapshot-id>
  ```

### 4. Plug Into Claude Code, Cursor, or Codex via MCP (10 Seconds)
```bash
sagent mcp config   # Prints ready-to-paste JSON & CLI commands for Claude Code / Cursor / Codex
```

---

## Enterprise Trust & Security Boundary

- **Physical Credential Isolation**: Secrets live exclusively in `~/.sagent/secrets.json` (`chmod 600`), physically blocked from `read_file`, `write_file`, `edit_file`, and `bash` (alongside `~/.aws/credentials`, `~/.ssh/*`, `~/.netrc`, `rclone.conf`) — immune to Prompt Injection even in `--yolo` mode.
- **Dynamic Literal Secret Scrubber**: Every loaded API key and storage secret is literally scrubbed from all tool outputs, logs, and session files.
- **Semantic Permission Gate**: Parses compound shell chains across AWS, GCS, Azure, R2, `rclone`, `mc`, DuckDB, Terraform, and MCP — read-only auto-runs; mutations pause for approval; destructive actions are never auto-approved by session grants.

---

## Commands

| Command | What it does |
| :--- | :--- |
| `sagent` | Interactive Ink TUI (`/audit`, `/explain-url`, `/storage`, `/connect`, `/snapshots`, `/learn`, `/compact`) |
| `sagent web` | Local Web UI (Live Bucket Explorer, 5s zero-key audit, HTML/PDF report, URL X-Ray, Diff approvals) |
| `sagent audit` | Zero-key deterministic bucket security & cost audit (`--demo`, `--report out.html`, `--fail-on critical`) |
| `sagent explain-url <url>` | Offline Presigned URL 403 X-Ray |
| `sagent cost` | Deterministic storage tier & 128 KiB trap calculator |
| `sagent s3 <action>` | Zero-CLI paginated S3-compatible reader (`profiles`, `test`, `ls`, `stat`, `head`, `inspect-bucket`) |
| `sagent snapshots` / `rollback` | View pre-flight snapshots and revert bucket mutations in 1 command |
| `sagent setup` / `connect-storage` | Interactive AI & Object Storage setup with live verification |
| `sagent doctor [--live]` | Check AI model, storage profiles, cloud CLIs & run live connectivity probes (`--live`) |
| `sagent update` / `uninstall` | Self-update (SHA256 verified, supports `SAGENT_MIRROR`) or cleanly remove binary |
| `sagent mcp [config]` | Domain Object Storage MCP server (`mcp config` prints Claude Code / Cursor / Codex setup) |

---

## Development (Build from Source)

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build          # Node.js dist/
pnpm build:binary   # Standalone native binary -> dist-bin/sagent
```
