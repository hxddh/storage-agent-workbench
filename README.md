<p align="left">
  <img src="assets/brand/logo.svg" width="56" height="56" alt="Storage Agent logo" />
</p>

# Storage Agent (`sagent`)

A workbench and an agent for object storage: AWS S3, Alibaba Cloud OSS (阿里云), Tencent Cloud COS (腾讯云), Cloudflare R2, MinIO / Ceph and other S3-compatible stores, through the official SDKs. Baidu BOS (百度云) is experimental. It runs on your computer and talks to your clouds directly.

**Anyone, person or agent, can read without worry. Every write takes the same path: you see it first, it does not overwrite newer data unasked, and it leaves a receipt.**

It works without an AI key. A built-in sandbox has sample Parquet, Delta Lake, Iceberg and Lance tables, and the setup can import connections from `~/.aws`, `~/.ossutilconfig`, `~/.cos.yaml`, `rclone.conf` and `~/.mc/config.json`.

> **Upgrading from v60 or earlier?** v61 starts with an empty configuration in `~/.storage-agent`, so connect your storage again. Your old `~/.sagent` is not read or changed. See [CHANGELOG.md](CHANGELOG.md).

---

## Install

### macOS Native Desktop App (Apple Silicon `.dmg`)
Download **`Storage-Agent-darwin-arm64.dmg`** directly from the [Latest GitHub Release](https://github.com/hxddh/storage-agent-workbench/releases/latest), drag **Storage Agent** into Applications, and launch.

If the release only has `Storage-Agent-darwin-arm64-unsigned.dmg` (or `-not-notarized.dmg`), that build was not notarized by Apple: macOS blocks the first launch until you allow it in **System Settings → Privacy & Security**.

### CLI + Instant Local Workbench (macOS on Apple Silicon / Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
sagent
```
The installer checks the SHA256 checksum and runs the new binary once before it replaces an existing one. No Node.js is needed; running from npm or source needs Node.js 22.16 or newer.

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
sagent
```

`sagent` opens the workbench in your browser, in 中文 or English. `⌘K` opens the command palette, `⌘B` hides the sidebar and `⌘L` opens the agent. `sagent --help` lists the commands.

<details>
<summary>China / Proxy Mirror and Local Tauri Desktop Build</summary>

**With GitHub Mirror (macOS / Linux)**
```bash
curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | SAGENT_MIRROR="https://gh-proxy.com" sh
```

**With GitHub Mirror (Windows PowerShell)**
```powershell
$env:SAGENT_MIRROR="https://gh-proxy.com"; irm https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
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

## How changes work

The workbench, the agent, MCP clients and the CLI never write to your storage themselves. They propose a **change**:

1. **Propose.** The current state is read and the exact effect is worked out: which objects, which settings, a diff.
2. **Confirm.** Everything an agent or MCP client proposes waits for you. For your own changes, the workbench asks when one can lose data, make something public, lock you out, overwrite something or change bucket settings. Nothing switches this off.
3. **Apply.** The state is read again. If someone changed it in the meantime, the change stops instead of overwriting it. The result is read back where the provider allows it.
4. **Receipt.** **Governance → Change history** (or `sagent changes`) shows what was done, what failed and what can be undone. Undo is itself a change, with the same checks.

A change can be undone only when the old state was kept, such as bucket settings, tags or a versioned delete. The receipt says so when it cannot.

One goal can need several steps, such as fixing every finding of a bucket. They are shown as **one plan** that you approve once, and you can take steps out first. The steps run in order and stop at the first failure. Afterwards the audit findings the plan was meant to clear are checked again.

## What it does

- **Files:** browse, search, upload folders, copy and sync within and across clouds, edit text in place, share links, tags, storage classes, restore deleted objects in versioned buckets.
- **Look inside data:** Parquet, CSV, TSV and JSON Lines previews, and SQL (SQLite) on them without downloading the whole file.
- **Insights:** size, cost and trend of a bucket from the provider's own monitoring (AWS, OSS, COS, BOS), whatever its size. For a folder you choose: what takes the space, object sizes, storage classes and the largest objects, read within a fixed number of requests. It also reads Delta Lake, Iceberg and Lance table metadata.
- **Governance:** an audit of access, encryption and lifecycle rules, an editor for bucket settings, Terraform for the result, a CORS check and an offline explanation of failing presigned URLs.
- **Agent:** knows the bucket, folder and selection you are looking at. It reads freely and proposes changes. Works with Anthropic, OpenAI, Google Gemini, DeepSeek, Qwen, GLM, SiliconFlow, OpenRouter, local Ollama and OpenAI-compatible endpoints.
- **MCP:** `sagent mcp config` prints the setup for Claude Code, Cursor or Codex. They get the same read tools and the same proposals. Only a person can apply one.
- **CI:** `sagent audit <bucket> --fail-on high` exits 2 on findings and 3 when something could not be checked.

When something could not be read or was read only in part, it says so instead of showing zero, "none" or a score. Costs are estimates from dated list prices.

## Your credentials

Connections, their keys and your settings are in `~/.storage-agent/state.db`, readable only by your user (`SAGENT_HOME` moves it). They are **not encrypted**. The agent has no shell and cannot write local files. The local files it can read exclude this folder and known credential files such as `~/.aws/credentials` and `~/.ssh`, and known secrets are removed from what it sees and from saved sessions.

MCP servers you add in `~/.storage-agent/mcp.json` run with your permissions. A project's own MCP configuration is ignored. Tools of other servers count as writes unless you mark them as reads, and ask you first.

---

## Development
```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build          # the workbench (dist-web/) and the server (dist/)
pnpm test:e2e       # browser tests against the build
pnpm build:binary   # one self-contained binary: dist-bin/sagent
```
