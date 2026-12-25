# `@storage-agent/desktop` — Ultra-Thin Native Shell (`nsh`) Desktop Client

Built on [longbridge/nsh](https://github.com/longbridge/nsh) — zero Electron, zero bundled Chromium.

## How It Works

1. `scripts/launch.mjs` spawns the headless `sagent serve` daemon strictly on `127.0.0.1` with an ephemeral 256-bit Bearer token and writes a `0600` owner-only session file (`~/.sagent/desktop-session.json`).
2. `App.tsx` renders natively using each OS's own UI stack (**AppKit** on macOS, **Win32/Direct2D** on Windows, **GTK 4** on Linux, **GPUI**, or **ratatui Terminal**), attaching:
   - Custom native title bar (`desktop={{ windowDrag: true }}` + `titleBar()`)
   - Native application menu with keyboard shortcuts (`mod+1..6`, `mod+r`, `mod+n`, `mod+shift+f`)
   - Native system tray (`Tray.set`) showing live unread Watch Daemon alerts and pending L2/L3 approval count, with minimize-to-tray (`closeOnPress: false`) and optional `Open at Login`
3. All storage logic, zero-trust Vault, DuckDB analytics, Truth Engines, L2/L3 execution, and Watch Daemon live strictly inside `@storage-agent/core` behind `/v1/*` HTTP + SSE RPC.

## Running & Packaging

Install the `nsh` CLI once:

```bash
curl -fsSL https://nsh.dev/install.sh | sh
# or: brew install longbridge/tap/nsh
```

Then launch from the repo root:

```bash
pnpm build
pnpm desktop          # Native AppKit / Win32 / GTK 4
pnpm desktop:gpui     # GPUI backend
pnpm desktop:tui      # Terminal cell-grid backend
pnpm --filter @storage-agent/desktop package:macos
```
