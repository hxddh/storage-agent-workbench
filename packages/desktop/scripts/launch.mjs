#!/usr/bin/env node
/**
 * Cross-platform launcher for the Storage Agent v2 NSH Desktop Shell.
 *
 * 1. Starts the headless `sagent serve` sidecar daemon strictly on 127.0.0.1
 *    with an ephemeral 256-bit Bearer token and writes a 0600 discovery file.
 * 2. Launches `nsh run` (forwarding any extra flags like `--target gpui|tui|web`)
 *    with SAGENT_RPC_URL and SAGENT_RPC_TOKEN injected.
 * 3. Tears down the sidecar and removes the discovery file cleanly on exit.
 */
import { spawn, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startDesktopSidecar } from '../dist/sidecar.js'

const here = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(here, '..')
const extraArgs = process.argv.slice(2)

const nshCheck = spawnSync('nsh', ['--version'], { stdio: 'pipe' })
if (nshCheck.error) {
  console.error(`Native Shell (\`nsh\`) CLI was not found on PATH.

Install \`nsh\` first (macOS / Linux):
  curl -fsSL https://nsh.dev/install.sh | sh
  # or: brew install longbridge/tap/nsh

Windows (PowerShell):
  irm https://nsh.dev/install.ps1 | iex

Then re-run:
  pnpm desktop              # Native AppKit / Win32 / GTK 4 window
  pnpm desktop:gpui         # GPUI desktop renderer
  pnpm desktop:tui          # Terminal cell-grid renderer`)
  process.exit(1)
}

const sidecar = await startDesktopSidecar({ port: Number(process.env.SAGENT_PORT ?? 7420) })
console.log(`Sidecar sagent daemon ready at ${sidecar.url} (pid ${sidecar.pid})`)

const cleanupAndExit = async (code = 0) => {
  await sidecar.stop()
  process.exit(code)
}

process.on('SIGINT', () => void cleanupAndExit(0))
process.on('SIGTERM', () => void cleanupAndExit(0))

const child = spawn('nsh', ['run', ...extraArgs], {
  cwd: desktopDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    SAGENT_RPC_URL: sidecar.url,
    SAGENT_RPC_TOKEN: sidecar.token,
  },
})

child.on('exit', (code) => {
  void cleanupAndExit(code ?? 0)
})
