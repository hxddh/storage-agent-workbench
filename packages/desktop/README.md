# `@storage-agent/desktop` — Ultra-Thin Native Shell (`nsh`) Desktop Client

Built on [longbridge/nsh](https://github.com/longbridge/nsh) — zero Electron, zero bundled Chromium.

## How It Works

1. `src/launcher.ts` discovers an existing local `sagent serve` daemon via its `0600` owner-only session file (`~/.sagent/desktop-session.json`) or spawns the bundled zero-dependency Node 22 + `sagent` + DuckDB + Generative Web Canvas runtime on `127.0.0.1` without passing tokens on argv.
2. `src/App.tsx` renders natively using each OS's own UI stack (**AppKit** on macOS, **Win32/Direct2D** on Windows, **GTK 4** on Linux, **GPUI**, or **ratatui Terminal**), attaching:
   - Custom native title bar (`desktop={{ windowDrag: true }}` + `titleBar()`)
   - Native application menu (`CmdOrCtrl+O` Open Full Canvas, `CmdOrCtrl+R` Refresh)
   - Native system tray (`Tray.set`) showing live pending L2/L3 approval count via `/v1/events`, with minimize-to-tray (`closeOnPress: false`) and optional `Launch at Login`
   - Compact Quick-Ask HUD + 1-click L2/L3 Approval & Simulation + **Open Full Canvas**
3. All storage logic, zero-trust Vault, DuckDB analytics, Truth Engines, and L2/L3 execution live strictly inside `@storage-agent/core`, accessed via the shared typed `@storage-agent/core/client`.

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
