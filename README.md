<p align="left">
  <img src="assets/brand/logo.svg" width="56" height="56" alt="Storage Agent logo" />
</p>

# Storage Agent (`sagent`)

A workbench and an agent for object storage: AWS S3, Alibaba Cloud OSS (阿里云), Tencent Cloud COS (腾讯云), Cloudflare R2, MinIO / Ceph, other S3-compatible stores and Baidu BOS (百度云, experimental). It runs on your computer and talks to your clouds directly.

**Say once what must stay true about your buckets. The first page shows which ones do not meet it, one approval fixes them, and changes that would break it are stopped.**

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

`sagent` opens the workbench in your browser, in 中文 or English. `⌘K` opens the command palette, `⌘B` hides the sidebar and `⌘L` opens the agent (`Ctrl` on Windows and Linux). In the file list a click chooses and a double click or Enter opens, as in Finder: arrows move, typing jumps to a name, `F2` renames, `⌘Z` takes the last change back, Shift and `⌘` click choose several, and a right click shows what can be done. `sagent --help` lists the commands.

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

## Goals

A goal is a lasting requirement. Say it in one sentence to the agent, or fill in a form. It takes effect when you confirm the exact sentence. There are five kinds:

| Goal | Example |
| --- | --- |
| Not public | No bucket is public, except `site` (our website) |
| How long to keep | Objects under `logs/` are deleted after 30 days. Contracts are kept for at least 365 days |
| Move to colder storage | Moved to infrequent access after 90 days |
| Clean up | Unfinished uploads are removed after 7 days, old versions after 30 |
| Size | One bucket holds at most 5 TiB, or grows by at most 500 GiB in 30 days |

- **The first page** counts for every goal how many buckets meet it, do not, or cannot be judged, and lists all buckets with size, object count, growth and what their storage costs a month at list price. It reads settings and monitoring and never lists objects, so the size of a bucket makes no difference.
- **Fix** puts what is needed in all those buckets into one plan. You approve once, and the buckets are checked again.
- **A change that breaks a goal is refused**, whether you, the agent or an MCP client proposes it. Change the goal first, or add an exception with a reason. Only what goes through this tool can be stopped: "keep for at least" does not replace an object lock. A size goal only warns: it is compared with the last size the provider measured and stops nothing.
- **"Met" is about the settings.** The provider runs lifecycle rules on its own schedule, and old objects can stay for some days.
- **In CI:** `sagent goals export > goals.json`, then `sagent check --goals goals.json` exits 2 when a goal is not met and 3 when something could not be checked.

### What changed since you last looked

The first page starts with what is different from the last time: settings that were changed somewhere else, such as a bucket that is public now or a new rule that deletes everything, buckets that are new or missing, sizes that jumped, and rules made here that did not bring the size down after a week. It covers every bucket, also without a goal. Put a setting back, make it a goal, or say that it is fine.

It compares when the app is open, and the first look only remembers how things are. Who changed something, and exactly when, is not known.

### Data without a rule

On the first page, **Look for it** finds folders that grow by date, such as `logs/dt=2023-12-27/`, and that no lifecycle rule and no goal covers. Set how long to keep them, and one plan writes the rules for all those buckets. It lists names of folders only, with at most 60 requests for a bucket of any size. Folders without dates in their names are only counted, and there is no size for each folder. `sagent unmanaged` prints the same list.

There is no background process. The numbers are read when you open the page, and a provider without a history (OSS) gets one from the days you opened it.

## How changes work

The workbench, the agent, MCP clients and the CLI never write to your storage themselves. They propose a **change**:

1. **Propose.** The current state is read and the exact effect is worked out: which objects, which settings, a diff.
2. **Confirm.** Everything an agent or MCP client proposes waits for you. For your own changes, the workbench asks when one can lose data, make something public, lock you out, overwrite something or change bucket settings. Nothing switches this off.
3. **Apply.** The state is read again. If someone changed it in the meantime, the change stops instead of overwriting it. The result is read back where the provider allows it.
4. **Receipt.** **Changes** (or `sagent changes`) shows what was done, what failed and what can be undone. Undo is itself a change, with the same checks.

A change can be undone only when the old state was kept, such as bucket settings, tags or a versioned delete. The receipt says so when it cannot.

What was done for a goal cannot simply go back while the goal stands. So undo asks once: make this bucket an exception, with a reason, or remove the goal. You can take back one bucket of a plan or all of it. On the command line: `sagent undo <id> --steps 3 --except "public website"` or `sagent undo <id> --remove-goal`.

One goal can need several steps, such as fixing every finding of a bucket. They are shown as **one plan** that you approve once, and you can take steps out first. The steps run in order and stop at the first failure. When one goal is met in many buckets, each bucket stands for itself: one that fails does not stop the others. Afterwards the audit findings the plan was meant to clear are checked again.

## What it does

- **Files:** browse, search, upload and download files and whole folders, rename, move and delete them, copy and sync within and across clouds, edit text in place, share links, tags, storage classes, restore deleted objects in versioned buckets. One change holds at most 20,000 objects; a bigger folder is work for a lifecycle rule.
- **Look inside data:** Parquet, CSV, TSV and JSON Lines previews, and SQL (SQLite) on them without downloading the whole file.
- **Connections:** the first one is the default until you choose another: right-click it in the sidebar, or `sagent s3 default <name>`. OSS, COS, BOS and R2 are recognised by their address, so one bucket is one bucket however you reach it.
- **Connection check:** tries each read of a connection and shows what the provider answers, without keys or names, so you can send the result to someone.
- **Insights:** size, cost and trend of a bucket from the provider's own monitoring (AWS, OSS, COS, BOS), whatever its size. For a folder you choose: what takes the space, object sizes, storage classes and the largest objects, read within a fixed number of requests. It also reads Delta Lake, Iceberg and Lance table metadata.
- **Governance:** suggestions about access, encryption and lifecycle rules (each can be put away), an editor for bucket settings, Terraform for the result, a CORS check and an offline explanation of failing presigned URLs.
- **Agent:** knows the connection, bucket, folder and selection you are looking at. In a terminal it uses your default connection, or the one you name with `--connection`. It reads freely: what is known about your buckets, rules, sizes, goals and past changes is a set of tables it can ask in SQL, so a question about 500 buckets is one question. An answer with many rows is a table you can sort and choose from. It tries a plan for itself before it shows it to you, finds objects by age, size, type or name, and proposes changes for exactly what it found or for every bucket a query returns. Longer work has a list of steps that stays with the conversation: it waits for a long change, checks the result, and goes on where it was when you come back. Works with Anthropic, OpenAI, Google Gemini, DeepSeek, Qwen, GLM, SiliconFlow, OpenRouter, local Ollama and OpenAI-compatible endpoints.
- **MCP:** `sagent mcp config` prints the setup for Claude Code, Cursor or Codex. They get the same read tools and the same proposals. Only a person can apply one.
- **Model check:** `sagent doctor --live` tries your AI model with four small tasks on demo data. `SAGENT_EXAM_MODEL=anthropic/<model> pnpm exam` in a checkout gives it thirty harder ones in a simulated account and judges them by what is true afterwards. It uses your model key and costs money.
- **CI:** `sagent audit <bucket> --fail-on high` exits 2 on findings and 3 when something could not be checked.

When something could not be read or was read only in part, it says so instead of showing zero or "none". Costs are estimates from dated list prices.

## Your credentials

Connections, their keys and your settings are in `~/.storage-agent/state.db`, readable only by your user (`SAGENT_HOME` moves it). They are **not encrypted**. The agent has no shell and cannot write local files. The local files it can read exclude this folder and known credential files such as `~/.aws/credentials` and `~/.ssh`. It asks before it reads anything outside the folder you started it in. Also, known secrets are removed from what it sees and from saved sessions.

Behind a proxy, set `HTTPS_PROXY` (and `NO_PROXY`). When you run from npm or source, also set `NODE_USE_ENV_PROXY=1` for the AI model.

MCP servers you add in `~/.storage-agent/mcp.json` run with your permissions. A project's own MCP configuration is ignored. They do not get the cloud and model keys of your environment: put a key that a server needs under `env` in its entry. External MCP tools default to requiring approval unless marked read-only (via `readOnlyTools` in `mcp.json`, or by server `readOnlyHint` unless `trustReadOnlyHints: false` is set).

---

## Development
```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build          # the workbench (dist-web/) and the server (dist/)
pnpm test:e2e       # browser tests against the build
S3_SERVERS=~/go/bin pnpm test:servers   # against real minio and versitygw programs in that folder (after pnpm build)
node scripts/check-cloud.mjs --connection <name> --bucket <test bucket> --write   # against a real cloud account
pnpm build:binary   # one self-contained binary: dist-bin/sagent
```

`check-cloud.mjs` uses a connection saved on your computer. It works in a new folder of its own, puts the bucket's rules back as they were, removes the folder, and writes a result without keys, accounts or names. Without `--write` it only reads. Use a bucket that is meant for tests.
