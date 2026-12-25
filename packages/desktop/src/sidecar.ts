/**
 * Desktop Sidecar Daemon Supervisor.
 *
 * Spawns `sagent serve` strictly on 127.0.0.1 with an ephemeral 256-bit Bearer token,
 * waits for `/v1/health` readiness, writes a `0600` owner-only discovery file
 * (`<dataDir>/desktop-session.json`) so the ultra-thin NSH native shell connects
 * automatically without manual token copy-paste, and tears down cleanly on exit.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface SidecarOptions {
  /** Local RPC port (0 = OS-assigned ephemeral port, default 7420). */
  port?: number
  /** Data directory for SQLite + Vault + desktop-session.json (default ~/.sagent). */
  dataDir?: string
  /** Optional explicit CLI entry script path (defaults to packages/cli/dist/index.js). */
  cliEntryPath?: string
  /** Optional pre-generated Bearer token (defaults to 256-bit random hex). */
  token?: string
  /** Startup readiness timeout in ms (default 15000). */
  startupTimeoutMs?: number
}

export interface RunningSidecar {
  url: string
  token: string
  sessionFile: string
  pid: number
  child: ChildProcess
  stop(): Promise<void>
}

export function defaultSidecarSessionPath(dataDir?: string): string {
  const dir = dataDir || process.env.SAGENT_DATA_DIR || join(homedir(), '.sagent')
  return join(dir, 'desktop-session.json')
}

export async function startDesktopSidecar(options: SidecarOptions = {}): Promise<RunningSidecar> {
  const dataDir = options.dataDir || process.env.SAGENT_DATA_DIR || join(homedir(), '.sagent')
  mkdirSync(dataDir, { recursive: true })

  const token = options.token ?? randomBytes(32).toString('hex')
  const port = options.port ?? 7420
  const here = dirname(fileURLToPath(import.meta.url))
  const cliEntry = options.cliEntryPath ?? resolve(here, '..', '..', 'cli', 'dist', 'index.js')

  if (!existsSync(cliEntry)) {
    throw new Error(
      `Compiled CLI entry not found at ${cliEntry}. Run \`pnpm build\` before launching desktop.`,
    )
  }

  const child = spawn(
    process.execPath,
    [cliEntry, 'serve', '--port', String(port), '--token', token],
    {
      env: { ...process.env, SAGENT_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let detectedUrl = port > 0 ? `http://127.0.0.1:${port}` : ''
  let stderrBuf = ''

  child.stdout?.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8')
    const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/i.exec(line)
    if (m?.[1]) detectedUrl = m[1]
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8')
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000)
  })

  const timeoutMs = options.startupTimeoutMs ?? 15_000
  const deadline = Date.now() + timeoutMs
  let ready = false

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `sagent sidecar exited prematurely (code ${child.exitCode}): ${stderrBuf.trim()}`,
      )
    }
    if (detectedUrl) {
      try {
        const res = await fetch(`${detectedUrl}/v1/health`)
        if (res.ok) {
          ready = true
          break
        }
      } catch {
        // Still booting
      }
    }
    await new Promise((r) => setTimeout(r, 120))
  }

  if (!ready || !detectedUrl) {
    child.kill('SIGTERM')
    throw new Error(
      `Timed out waiting for sagent sidecar after ${timeoutMs}ms. ${stderrBuf.trim()}`,
    )
  }

  const sessionFile = defaultSidecarSessionPath(dataDir)
  writeFileSync(
    sessionFile,
    JSON.stringify(
      {
        baseUrl: detectedUrl,
        token,
        pid: child.pid,
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )
  chmodSync(sessionFile, 0o600)

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    try {
      if (existsSync(sessionFile)) rmSync(sessionFile, { force: true })
    } catch {
      // ignore cleanup race
    }
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
          resolveStop()
        }, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolveStop()
        })
      })
    }
  }

  return {
    url: detectedUrl,
    token,
    sessionFile,
    pid: child.pid ?? 0,
    child,
    stop,
  }
}
