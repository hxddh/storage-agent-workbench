<p align="left">
  <img src="assets/brand/logo.svg" width="56" height="56" alt="Storage Agent logo" />
</p>

# Storage Agent (`sagent`)

**Cursor / TablePlus for Object Storage** — A serene, modern Object Storage Desktop App & Workbench + Context-Aware Storage Agent backed by **official multi-cloud SDKs** (AWS S3, 阿里云 OSS, 腾讯云 COS, Cloudflare R2, MinIO / Ceph, and generic S3-compatible stores).

> **Zero setup wall**: Works 100% out of the box with **zero AI API key** — includes a live interactive Sandbox with real Parquet, Delta Lake, Apache Iceberg & Lance tables, plus 1-click Auto-Import of local `~/.aws`, `~/.ossutilconfig`, `~/.cos.yaml`, `rclone.conf`, and `~/.mc/config.json`.

---

## Install & Open in 10 Seconds

### macOS Native Desktop App (Apple Silicon `.dmg`)
Download **`Storage-Agent-darwin-arm64.dmg`** directly from the [Latest GitHub Release](https://github.com/hxddh/storage-agent-workbench/releases/latest), drag **Storage Agent** into Applications, and launch.

If the release only has `Storage-Agent-darwin-arm64-unsigned.dmg` (or `-not-notarized.dmg`), that build was not notarized by Apple: macOS blocks the first launch until you allow it in **System Settings → Privacy & Security**.

### CLI + Instant Local Workbench (macOS / Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
sagent
```
The installer checks the SHA256 checksum and runs the new binary once before it replaces an existing one. No Node.js is needed; running from npm or source needs Node.js 22.13 or newer.

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
sagent
```

Running `sagent` immediately opens the **Spatial Dual-Theme Workbench** in your browser (with HttpOnly cookie auth, `⌘K` Command Palette, `⌘B` collapsible sidebar, `⌘L` floating Agent panel, Dark/Light themes, and full 中文/English UI).

<details>
<summary>China / Proxy Mirror, Docker, and Local Tauri Desktop Build</summary>

**With GitHub Mirror (macOS / Linux)**
```bash
curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | SAGENT_MIRROR="https://gh-proxy.com" sh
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

**Build Native Desktop App Locally (Tauri v2, needs Bun 1.4.5+ and Rust)**
```bash
pnpm install && pnpm build:binary
mkdir -p apps/desktop/src-tauri/binaries
cp dist-bin/sagent apps/desktop/src-tauri/binaries/sagent-aarch64-apple-darwin
(cd apps/desktop && pnpm dlx @tauri-apps/cli@2.13.1 build)
```

</details>

---

## What Makes Storage Agent Different

### 1. Official Multi-Cloud SDK Engine (Zero Hand-Rolled XML Hacks)
- **AWS S3 / Cloudflare R2 / MinIO / Ceph / S3-Compatible**: `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` + `@aws-sdk/s3-request-presigner`
- **阿里云 OSS**: Official `ali-oss` SDK (native regions, STS, Referer 防盗链, ACL, Lifecycle, CORS, Range reads)
- **腾讯云 COS**: Official `cos-nodejs-sdk-v5` SDK (native AppID/Region, ACL, Policy, CORS, Versioning, Range reads)
- **1-Click Local Credential Auto-Import**: Automatically detects `~/.aws/credentials`, `~/.ossutilconfig`, `~/.cos.yaml`, `~/.config/rclone/rclone.conf`, and `~/.mc/config.json`.

### 2. Effortless Object Explorer, Inline Editor & Cloud SQL Studio
- **Spatial Floating-Sheet UI**: Borderless floating pill rows, hover micro-actions, full keyboard navigation (`↑`/`↓`/`↵`/`Backspace`/`/`/`⌘K`), draggable resizable Inspector splitter, and 1-click fullscreen focus mode.
- **Zero-Download Parquet Preview & Cloud SQL (`hyparquet`)**: Inspect Schema, filter rows live, click any cell to copy, and run `SELECT ... WHERE ... GROUP BY ... ORDER BY` SQL directly against cloud Parquet/CSV/JSONL objects — exporting results to CSV/JSON.
- **Live Inline Cloud Object Editor**: Syntax-highlighted JSON & text viewer with 1-click inline editing (`⌘S` to save directly back to S3/OSS/COS with JSON syntax validation).
- **Recursive Folder Drag-Drop Upload** with live floating progress indicator, recursive bucket search, batch StorageClass updates, tag editing, and 1-click Presigned Share URLs.

### 3. Space & Cost Lens (Interactive Treemap + Small-File Trap Detector)
- Click-to-drill-down **Prefix Space Treemap** to pinpoint which directory consumes 80% of storage & spend.
- **Object Size Distribution Histogram** exposing `<128 KiB` (AWS) / `<64 KiB` (OSS/COS) Infrequent Access minimum-size billing traps.
- **Hidden Waste Breakdown**: Noncurrent Versions, Delete Markers, and Incomplete Multipart Uploads with provider-specific pricing.

### 4. Streaming Cross-Cloud Transfers, Cloud Lakehouse & 1-Click Safe Ops
- **Cross-Cloud Streaming Copy & Prefix Sync**: Stream directly between OSS ↔ S3 ↔ R2 ↔ MinIO in the background Transfer Queue with live MB/s speed and cancellation.
- **Direct Cloud Lakehouse Inspector**: Reads `_delta_log/*.json` and Iceberg `metadata/*.metadata.json` directly from cloud buckets — detects orphan Parquet files and generates safe `OPTIMIZE` / `VACUUM` / `expire_snapshots` SQL.
- **1-Click Safe Fixes (Zero AI Key Needed)**: Circular SVG Health Score audit, printable HTML/PDF report, Live Bucket Config Editor (BPA / Policy / CORS), LCS Unified Diff + Terraform HCL preview, pre-flight snapshots, and 1-click Rollback.
- **Time-Travel Undelete**, **Live CORS Preflight Probe**, and **Offline Presigned URL 403 X-Ray**.

### 5. Floating Context-Aware Storage Agent (`⌘L`) & Domain MCP
- Glides open on demand and automatically knows your active Connection, Bucket, Prefix, and Selected Objects (`@prod-oss/events/`).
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
