# Storage Agent (`sagent`)

**Cursor / TablePlus for Object Storage** — A modern, zero-dependency Object Storage Workbench + Context-Aware AI Copilot backed by **official multi-cloud SDKs** (AWS S3, 阿里云 OSS, 腾讯云 COS, Cloudflare R2, MinIO / Ceph, and generic S3-compatible stores).

> **Zero setup wall**: Works 100% out of the box with **zero AI API key** (includes a real interactive Sandbox with live Parquet, Delta Lake & Iceberg tables, plus 1-click Auto-Import of local `~/.aws`, `~/.ossutilconfig`, `~/.cos.yaml`, `rclone.conf`, and `~/.mc/config.json`).

---

## Install & Open in 10 Seconds

### macOS (Apple Silicon) & Linux (x64 / arm64)
```bash
curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
sagent
```

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
sagent
```

Running `sagent` immediately opens the **Modern Storage Workbench** in your browser (with HttpOnly cookie auth, `⌘K` Command Palette, Dark/Light themes, and 中文/English toggle).

<details>
<summary>China / Proxy Mirror, Docker, and Tauri v2 Desktop App Build</summary>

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
docker run -it --rm -p 7420:7420 \
  -v "$HOME/.aws:/home/sagent/.aws:ro" \
  ghcr.io/hxddh/storage-agent-workbench:latest
```

**Native Desktop App (Tauri v2)**
```bash
pnpm install && pnpm build:binary
# Place compiled sagent sidecar in apps/desktop/src-tauri/binaries/ and run:
cd apps/desktop/src-tauri && cargo tauri build
```

</details>

---

## What Makes Storage Agent Different

### 1. Official Multi-Cloud SDK Engine (Zero Hand-Rolled XML Hacks)
- **AWS S3 / Cloudflare R2 / MinIO / Ceph / S3-Compatible**: `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` + `@aws-sdk/s3-request-presigner`
- **阿里云 OSS**: Official `ali-oss` SDK (native regions, STS, Referer 防盗链, ACL, Lifecycle, CORS, Range reads)
- **腾讯云 COS**: Official `cos-nodejs-sdk-v5` SDK (native AppID/Region, ACL, Policy, CORS, Versioning, Range reads)
- **1-Click Local Credential Auto-Import**: Automatically detects `~/.aws/credentials`, `~/.ossutilconfig`, `~/.cos.yaml`, `~/.config/rclone/rclone.conf`, and `~/.mc/config.json`.

### 2. High-Density Object Explorer & Zero-Download Parquet Preview
- Virtualized table (`@tanstack/react-virtual`) with drag-and-drop upload, batch StorageClass updates, multi-select copy/delete, tag editing, and 1-click Presigned Share URLs.
- **Zero-Download Parquet Preview (`hyparquet`)**: Inspects Schema, Row Groups, and live data tables via HTTP `Range` requests — preview a 5 GB Parquet file by fetching only kilobytes!
- Built-in previews for **CSV / TSV / JSON / JSONL / Gzip / SVG / Images / Logs / Hex**.

### 3. Space & Cost Lens (Interactive Treemap + Small-File Trap Detector)
- Click-to-drill-down **Prefix Space Treemap** to find which directory consumes 80% of storage & spend.
- **Object Size Distribution Histogram** exposing `<128 KiB` (AWS) / `<64 KiB` (OSS/COS) Infrequent Access minimum-size billing traps.
- **Hidden Waste Breakdown**: Noncurrent Versions, Delete Markers, and Incomplete Multipart Uploads with provider-specific pricing.

### 4. Streaming Cross-Cloud Transfers, Cloud Lakehouse & High-Frequency Ops
- **Cross-Cloud Streaming Copy & Prefix Sync**: Stream directly between OSS ↔ S3 ↔ R2 ↔ MinIO in the background Transfer Queue with live MB/s speed and cancellation.
- **Direct Cloud Lakehouse Inspector**: Reads `_delta_log/*.json` and Iceberg `metadata/*.metadata.json` directly from cloud buckets (zero local download) — detects orphan Parquet files and generates safe `OPTIMIZE` / `VACUUM` / `expire_snapshots` SQL.
- **1-Click Safe Fixes (Zero AI Key Needed)**: Governance Audit with Health Score, printable HTML/PDF report, LCS Unified Diff + Terraform HCL preview, pre-flight snapshots, and 1-click Rollback.
- **Time-Travel Undelete**: Scans Delete Markers on versioned buckets and restores accidentally deleted objects in 1 click.
- **Live CORS Preflight Probe & Offline Presigned URL 403 X-Ray**.

### 5. Context-Aware AI Copilot (`⌘L`) & Domain MCP
- Automatically sees your active Connection, Bucket, Prefix, and Selected Objects (`@prod-oss/events/`).
- **1-Click Model Presets**: DeepSeek, 通义千问 Qwen, 智谱 GLM, 硅基流动 SiliconFlow, Anthropic Claude, OpenAI, Google Gemini, OpenRouter, **Local Ollama (zero key)**, or any OpenAI-compatible gateway.
- **Plug Into Claude Code / Cursor / Codex**: Run `sagent mcp config` for instant 1-line MCP setup.

---

## Enterprise Security Boundary
- **Physical Secret Isolation**: All cloud & model keys live exclusively in `~/.sagent/secrets.json` (`chmod 600`), blocked from agent file/shell tools alongside `~/.aws/credentials`, `~/.ssh/*`, and `rclone.conf`.
- **Literal Secret Redaction**: Every loaded secret is dynamically scrubbed from tool outputs, logs, and session JSONL files.

---

## Development
```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build          # Builds React Workbench (dist-web/) + Node backend (dist/)
pnpm build:binary   # Builds standalone native binary -> dist-bin/sagent
```
