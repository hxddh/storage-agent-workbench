# Storage Agent (`sagent`)

A modern, frontier **Code-as-Action Object Storage Agent** built from first principles.

Zero enterprise workbench bloat. Zero hand-rolled cloud account vaults. Zero SQLite daemon mud.
Just a **< 2,500-line** Agent harness on top of official Vercel AI SDK + official MCP SDK + real local shell/CLIs + a semantic cloud safety gate + progressive-disclosure Object Storage Skills.

## Core Design

- **6 Truly Orthogonal Primitives** (`src/tools/index.ts`):
  `bash` · `read_file` · `write_file` · `edit_file` · `load_skill` · `spawn_agent` (+ standard MCP client bridge from `~/.sagent/mcp.json` / `.sagent/mcp.json`)
- **Zero-Config Ambient Cloud Awareness**: Automatically detects installed `aws`, `gcloud`, `az`, `rclone`, `mc`, `duckdb`, `python3`, `terraform`, and existing local cloud profiles/ADC/CLI logins — no duplicate credential forms or custom vaults.
- **Semantic Object-Storage Permission Gate** (`src/safety/policy.ts`): Parses compound shell chains (`&&`, `||`, `;`, `|`, `$()`, redirects) and classifies AWS S3/IAM/KMS, GCS, Azure Blob, Cloudflare R2, `rclone`, MinIO `mc`, DuckDB, and Terraform into `read` (auto-run), `write` (interactive approval), and `destructive` (highlighted danger approval, never auto-approved by session grants). Honors `.sagent/policy.json`.
- **Files-as-State** (`src/state/files.ts`):
  - Sessions: `~/.sagent/sessions/<id>.jsonl`
  - Memory: `~/.sagent/MEMORY.md` + project `./STORAGE.md`
  - Skills: built-in `skills/*/SKILL.md` + `~/.sagent/skills/` (including `/learn`) + `./.sagent/skills/`
  - Deterministic Skill Scripts: standalone zero-dep `eval-access.mjs` (9-layer AWS S3 403 evaluator) & `inspect-table.mjs` (Iceberg Avro OCF / Delta 7d tombstone / Hudi fail-closed inspector)
- **Surfaces**:
  - `sagent` — Modern **Ink 8** Rich Terminal UI (streaming thinking & text, live tool cards, inline Permission Gate hotkeys, mid-turn steering, Ctrl+C cancel, `/compact`, `/learn`, `/resume`)
  - `sagent "<question>"` — One-shot streaming / `--json` mode for scripts & CI
  - `sagent web` — Ultra-thin zero-build single-page Web Chat UI (`127.0.0.1` + Bearer token + live SSE approvals)
  - `sagent mcp` — Strict read-only stdio MCP server for Claude Code / Cursor / Codex

## Quick Start

```bash
pnpm install && pnpm build

# Set any LLM key (Anthropic, OpenAI, Gemini, or local Ollama via SAGENT_BASE_URL)
export ANTHROPIC_API_KEY="sk-ant-..."

# 1. Interactive Ink TUI
node dist/index.js

# 2. One-shot investigation
node dist/index.js "Audit my S3 buckets for public exposure and 128 KiB IA traps"

# 3. Ultra-thin single-page Web Chat UI
node dist/index.js web --port 7420

# 4. Read-only MCP Server
node dist/index.js mcp
```

## Safety Modes

| Mode | Behavior |
| :--- | :--- |
| `--mode default` | Read-only commands auto-run; writes & deletes pause for human approval |
| `--plan` (`--mode plan`) | Strict read-only; all writes & deletes are hard-blocked |
| `--mode auto-edit` | Auto-allows local file edits; cloud mutations still prompt |
| `--yolo` (`--mode yolo`) | Auto-approves non-denied commands (`.sagent/policy.json` `deny` still enforced) |
