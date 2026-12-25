/**
 * NSH Desktop Runtime Supervisor & Theme Helpers (`v52`).
 * Discovers an active local `sagent serve` daemon via its 0600 `desktop-session.json`
 * or boots the bundled zero-dependency Node 22 + sagent + DuckDB + Canvas runtime
 * cleanly without ever passing Bearer tokens on argv (`ps aux` safe).
 */
import type { RpcConnection } from '@storage-agent/core/client'
// biome-ignore lint/style/useNodejsImportProtocol: NSH QuickJS runtime resolves bare builtin specifier "fs/promises"
import fs from 'fs/promises'
import { colorScheme, openUrl, platform } from 'nsh'
// biome-ignore lint/style/useNodejsImportProtocol: NSH QuickJS runtime resolves bare builtin specifier "process"
import process from 'process'

export interface SpawnedChildHandle {
  kill(): void
}

export interface ThemePalette {
  bg: string
  surf: string
  bar: string
  bdr: string
  fg: string
  mut: string
  acc: string
  ok: string
  warn: string
  err: string
}

export function getPalette(): ThemePalette {
  return colorScheme() === 'dark'
    ? {
        bg: '#090d14',
        surf: '#121826',
        bar: '#171f30',
        bdr: '#253047',
        fg: '#e6edf7',
        mut: '#8b9bb4',
        acc: '#38bdf8',
        ok: '#34d399',
        warn: '#fbbf24',
        err: '#f87171',
      }
    : {
        bg: '#f5f7fb',
        surf: '#ffffff',
        bar: '#e9edf5',
        bdr: '#d6dce8',
        fg: '#181c25',
        mut: '#5c667a',
        acc: '#0284c7',
        ok: '#16a34a',
        warn: '#d97706',
        err: '#dc2626',
      }
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  )
}

function sessionFilePath(): string | null {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const dir = process.env.SAGENT_DATA_DIR || (home ? `${home}/.sagent` : '')
  return dir ? `${dir}/desktop-session.json` : null
}

async function readSessionFile(expectedBaseUrl?: string): Promise<RpcConnection | null> {
  const file = sessionFilePath()
  if (!file) return null
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<RpcConnection>
    if (!parsed.baseUrl || !parsed.token) return null
    if (expectedBaseUrl && parsed.baseUrl !== expectedBaseUrl) return null
    if ((await fetch(`${parsed.baseUrl}/v1/health`).catch(() => null))?.ok) {
      return { baseUrl: parsed.baseUrl, token: parsed.token }
    }
  } catch {
    // not ready yet
  }
  return null
}

export async function discoverExisting(): Promise<RpcConnection | null> {
  if (process.env.SAGENT_RPC_URL && process.env.SAGENT_RPC_TOKEN) {
    return {
      baseUrl: process.env.SAGENT_RPC_URL.trim(),
      token: process.env.SAGENT_RPC_TOKEN.trim(),
    }
  }
  return readSessionFile()
}

export function openBrowser(conn: RpcConnection): void {
  const url = `${conn.baseUrl.replace(/\/$/, '')}/#token=${encodeURIComponent(conn.token)}`
  const fallbackSpawn = () => {
    const proc = process as unknown as {
      spawn?: (cmd: string, args: string[]) => SpawnedChildHandle
    }
    if (typeof proc.spawn !== 'function') return
    try {
      if (platform.os === 'macos') proc.spawn('open', [url])
      else if (platform.os === 'windows') proc.spawn('cmd.exe', ['/c', 'start', '', url])
      else proc.spawn('xdg-open', [url])
    } catch {
      // headless ignore
    }
  }
  if (typeof openUrl === 'function') {
    void openUrl(url)
      .then((res) => {
        if (!res?.opened) fallbackSpawn()
      })
      .catch(() => fallbackSpawn())
    return
  }
  fallbackSpawn()
}

function fileUrlToDir(rawUrl: string, isWin: boolean): string | null {
  if (!rawUrl.startsWith('file:')) return null
  let p = decodeURIComponent(rawUrl.replace(/^file:\/\/(?:localhost)?/i, ''))
  if (isWin && /^\/[A-Za-z]:/.test(p)) p = p.slice(1).replaceAll('/', '\\')
  const sepIdx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return sepIdx > 0 ? p.slice(0, sepIdx) : null
}

function collectRuntimeRoots(isWin: boolean): string[] {
  const sep = isWin ? '\\' : '/'
  const roots = new Set<string>()
  const push = (p: string) => {
    if (p) roots.add(p)
  }
  if (process.env.SAGENT_BUNDLED_RUNTIME_DIR) push(process.env.SAGENT_BUNDLED_RUNTIME_DIR)
  // Derive bundle directory reliably via import.meta.url (NSH QuickJS does not expose process.cwd/execPath)
  try {
    if (typeof import.meta.url === 'string') {
      const moduleDir = fileUrlToDir(import.meta.url, isWin)
      if (moduleDir) {
        push(`${moduleDir}${sep}runtime`)
        push(`${moduleDir}${sep}..${sep}runtime`)
        push(`${moduleDir}${sep}..${sep}..${sep}runtime`)
        push(`${moduleDir}${sep}..${sep}Resources${sep}runtime`)
        push(`${moduleDir}${sep}..${sep}..${sep}Resources${sep}runtime`)
      }
    }
  } catch {
    // ignore if import.meta.url is virtual
  }
  const proc = process as unknown as { cwd?: () => string; execPath?: string }
  const cwd = typeof proc.cwd === 'function' ? proc.cwd() : ''
  if (cwd) {
    push(`${cwd}${sep}runtime`)
    push(`${cwd}${sep}..${sep}Resources${sep}runtime`)
    push(`${cwd}${sep}Contents${sep}Resources${sep}runtime`)
  }
  if (typeof proc.execPath === 'string') {
    const idx = Math.max(proc.execPath.lastIndexOf('/'), proc.execPath.lastIndexOf('\\'))
    if (idx > 0) {
      const dir = proc.execPath.slice(0, idx)
      push(`${dir}${sep}runtime`)
      push(`${dir}${sep}..${sep}Resources${sep}runtime`)
    }
  }
  return [...roots]
}

export async function launchEmbeddedDaemon(): Promise<{
  conn: RpcConnection
  child: SpawnedChildHandle
} | null> {
  const proc = process as unknown as {
    spawn?: (cmd: string, args: string[]) => SpawnedChildHandle
  }
  if (typeof proc.spawn !== 'function') return null

  let port = 7420
  for (let p = 7420; p <= 7435; p++) {
    if (!(await fetch(`http://127.0.0.1:${p}/v1/health`).catch(() => null))) {
      port = p
      break
    }
  }
  const baseUrl = `http://127.0.0.1:${port}`
  const isWin = platform.os === 'windows'
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const roots = collectRuntimeRoots(isWin)

  // Spawn `sagent serve` without `--token` on argv; daemon generates a 256-bit crypto token
  // and publishes it via 0600 `desktop-session.json`.
  const candidates: Array<[string, string[]]> = []
  for (const r of roots) {
    const nodeBin = isWin ? `${r}\\node.exe` : `${r}/bin/node`
    const entry = isWin ? `${r}\\sagent\\dist\\index.js` : `${r}/sagent/dist/index.js`
    const web = isWin ? `${r}\\web` : `${r}/web`
    if ((await exists(nodeBin)) && (await exists(entry))) {
      const args = [entry, 'serve', '--port', String(port)]
      if (await exists(web)) args.push('--web-dir', web)
      candidates.push([nodeBin, args])
    }
  }
  if (home) {
    if (isWin) {
      const localBin = `${home}\\.sagent\\cli\\node_modules\\.bin\\sagent.cmd`
      if (await exists(localBin)) {
        candidates.push(['cmd.exe', ['/c', localBin, 'serve', '--port', String(port)]])
      }
    } else {
      const localBin = `${home}/.sagent/bin/sagent`
      if (await exists(localBin)) {
        candidates.push([localBin, ['serve', '--port', String(port)]])
      }
    }
  }
  if (isWin) {
    candidates.push(['cmd.exe', ['/c', 'sagent', 'serve', '--port', String(port)]])
  } else {
    candidates.push(['sagent', ['serve', '--port', String(port)]])
  }

  for (const [cmd, args] of candidates) {
    let child: SpawnedChildHandle | null = null
    try {
      child = proc.spawn(cmd, args)
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const discovered = await readSessionFile(baseUrl)
        if (discovered) return { conn: discovered, child }
        await new Promise((r) => setTimeout(r, 200))
      }
      child.kill()
    } catch {
      try {
        child?.kill()
      } catch {
        /* ignore */
      }
    }
  }
  return null
}
