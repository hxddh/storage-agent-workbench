#!/usr/bin/env node
/**
 * Cross-platform dev launcher for the Storage Agent v52 NSH Desktop Shell.
 * Starts `sagent serve` directly (which writes a 0600 `desktop-session.json` file),
 * waits for readiness, launches `nsh run`, and cleans up cleanly on exit.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(here, '..')
const cliEntry = resolve(desktopDir, '..', 'cli', 'dist', 'index.js')
const extraArgs = process.argv.slice(2)

const nshCheck = spawnSync('nsh', ['--version'], { stdio: 'pipe' })
if (nshCheck.error) {
  console.error(`Native Shell (\`nsh\`) CLI was not found on PATH.
Install \`nsh\` first: curl -fsSL https://nsh.dev/install.sh | sh`)
  process.exit(1)
}

const dataDir = process.env.SAGENT_DATA_DIR || join(homedir(), '.sagent')
const sessionFile = join(dataDir, 'desktop-session.json')
const port = String(process.env.SAGENT_PORT ?? 7420)

let daemon = null
let conn = null

// Reuse an already-healthy daemon if one is running in the same dataDir
if (existsSync(sessionFile)) {
  try {
    const parsed = JSON.parse(readFileSync(sessionFile, 'utf8'))
    if (parsed.baseUrl && parsed.token && (await fetch(`${parsed.baseUrl}/v1/health`)).ok) {
      conn = parsed
    }
  } catch {
    // stale session file; spawn a fresh daemon below
  }
}

if (!conn) {
  let daemonExitReason = null
  daemon = spawn(process.execPath, [cliEntry, 'serve', '--port', port], {
    stdio: 'inherit',
    env: { ...process.env, SAGENT_DATA_DIR: dataDir },
  })
  daemon.once('error', (err) => {
    daemonExitReason = err.message
  })
  daemon.once('exit', (code, signal) => {
    daemonExitReason = `exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
  })

  const deadline = Date.now() + 8000
  while (Date.now() < deadline && !daemonExitReason) {
    if (existsSync(sessionFile)) {
      try {
        const parsed = JSON.parse(readFileSync(sessionFile, 'utf8'))
        if (
          parsed.pid === daemon.pid &&
          parsed.baseUrl &&
          parsed.token &&
          (await fetch(`${parsed.baseUrl}/v1/health`)).ok
        ) {
          conn = parsed
          break
        }
      } catch {
        // wait
      }
    }
    await new Promise((r) => setTimeout(r, 150))
  }

  if (!conn) {
    daemon?.kill('SIGTERM')
    console.error(
      `Failed to start local sagent serve daemon${daemonExitReason ? `: ${daemonExitReason}` : ' (timed out after 8s)'}.`,
    )
    process.exit(1)
  }
}

const stop = (code = 0) => {
  daemon?.kill('SIGTERM')
  process.exit(code)
}
process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))

const child = spawn('nsh', ['run', ...extraArgs], {
  cwd: desktopDir,
  stdio: 'inherit',
  env: { ...process.env, SAGENT_RPC_URL: conn.baseUrl, SAGENT_RPC_TOKEN: conn.token },
})
child.on('exit', (code) => stop(code ?? 0))
