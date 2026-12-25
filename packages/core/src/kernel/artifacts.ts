/**
 * Evidence-first Artifact Store & Path-Jailed Agent Workspace.
 *
 * - Every tool result is redacted whole and saved under `<dataDir>/sessions/<sid>/evidence/<id>.txt`.
 * - Models receive a window-sized slice wrapped in `<untrusted-data-<nonce>>` and can inspect
 *   any offset via `inspect` even after context compaction.
 * - Workspace files (`notes/`, `playbooks/`, `queries/`, `exports/`) are strictly jailed inside
 *   `<dataDir>/workspace/` with symlink escape protection and secret redaction on write.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { redactText } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'

export interface WorkspaceEntry {
  path: string
  kind: 'file' | 'dir'
  bytes: number
  modifiedAt: string
}

export class ArtifactWorkspace {
  readonly workspaceDir: string
  readonly sessionsDir: string

  constructor(readonly dataDir: string) {
    this.workspaceDir = join(dataDir, 'workspace')
    this.sessionsDir = join(dataDir, 'sessions')
    mkdirSync(this.workspaceDir, { recursive: true })
    mkdirSync(this.sessionsDir, { recursive: true })
  }

  sessionDir(sessionId: string): string {
    const clean = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
    const dir = join(this.sessionsDir, clean)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  /** Persist a full redacted tool output and return the slice sized for the model window. */
  storeEvidence(
    sessionId: string,
    evidenceId: string,
    rawText: string,
    maxChars = 20_000,
  ): { slice: string; totalChars: number; truncated: boolean; path: string } {
    const clean = redactText(rawText)
    const dir = join(this.sessionDir(sessionId), 'evidence')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${evidenceId.replace(/[^A-Za-z0-9._-]/g, '_')}.txt`)
    writeFileSync(file, clean, 'utf8')
    if (clean.length <= maxChars) {
      return { slice: clean, totalChars: clean.length, truncated: false, path: file }
    }
    const slice = `${clean.slice(0, maxChars)}\n… (${clean.length - maxChars} more chars stored; read with inspect(ref="evidence:${evidenceId}", offset=${maxChars}))`
    return { slice, totalChars: clean.length, truncated: true, path: file }
  }

  readEvidence(
    sessionId: string,
    evidenceId: string,
    offset = 0,
    length = 16_000,
  ): {
    text: string
    offset: number
    end: number
    total: number
  } {
    const file = join(
      this.sessionDir(sessionId),
      'evidence',
      `${evidenceId.replace(/[^A-Za-z0-9._-]/g, '_')}.txt`,
    )
    if (!existsSync(file)) throw new Error(`No evidence "${evidenceId}" found in this session.`)
    const full = readFileSync(file, 'utf8')
    const start = Math.max(0, Math.min(offset, full.length))
    const end = Math.min(full.length, start + Math.max(1, length))
    return { text: full.slice(start, end), offset: start, end, total: full.length }
  }

  readObjectRef(
    sessionId: string,
    ref: string,
    offset = 0,
    length = 16_000,
  ): {
    text: string
    offset: number
    end: number
    total: number
  } {
    const clean = ref.replace(/^\/+/, '')
    if (!clean.startsWith('objects/') || clean.includes('..')) {
      throw new SecurityPolicyError('INVALID_OBJECT_REF', `Invalid object ref "${ref}".`)
    }
    const fullPath = resolve(this.sessionDir(sessionId), clean)
    if (!fullPath.startsWith(resolve(this.sessionDir(sessionId)) + sep) || !existsSync(fullPath)) {
      throw new Error(`Object ref "${ref}" not found in session.`)
    }
    const content = redactText(readFileSync(fullPath, 'utf8'))
    const start = Math.max(0, Math.min(offset, content.length))
    const end = Math.min(content.length, start + Math.max(1, length))
    return { text: content.slice(start, end), offset: start, end, total: content.length }
  }

  resolveWorkspacePath(relPath: string): string {
    const clean = String(relPath ?? '')
      .replaceAll('\\', '/')
      .replace(/^\.\/+/, '')
    if (!clean || clean === '.') return this.workspaceDir
    if (clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) {
      throw new SecurityPolicyError(
        'WORKSPACE_PATH_ESCAPE',
        `"${relPath}" is absolute; workspace paths must be relative.`,
      )
    }
    const rootReal = realpathSync(this.workspaceDir)
    const full = resolve(rootReal, clean)
    if (full !== rootReal && !full.startsWith(rootReal + sep)) {
      throw new SecurityPolicyError('WORKSPACE_PATH_ESCAPE', `"${relPath}" escapes the workspace.`)
    }
    let probe = full
    while (!existsSync(probe) && probe !== rootReal) probe = dirname(probe)
    const probeReal = realpathSync(probe)
    if (probeReal !== rootReal && !probeReal.startsWith(rootReal + sep)) {
      throw new SecurityPolicyError(
        'WORKSPACE_SYMLINK_ESCAPE',
        `"${relPath}" escapes the workspace via symlink.`,
      )
    }
    return full
  }

  list(relPath = '', depth = 3): WorkspaceEntry[] {
    const target = this.resolveWorkspacePath(relPath)
    if (!existsSync(target)) return []
    const out: WorkspaceEntry[] = []
    const walk = (dir: string, level: number) => {
      for (const name of readdirSync(dir).sort()) {
        const full = join(dir, name)
        const info = lstatSync(full)
        if (info.isSymbolicLink()) continue
        const kind = info.isDirectory() ? 'dir' : 'file'
        out.push({
          path: relative(this.workspaceDir, full).split(sep).join('/'),
          kind,
          bytes: kind === 'file' ? info.size : 0,
          modifiedAt: info.mtime.toISOString(),
        })
        if (kind === 'dir' && level < depth) walk(full, level + 1)
      }
    }
    if (statSync(target).isDirectory()) walk(target, 1)
    return out
  }

  read(
    relPath: string,
    offset = 0,
    length = 32_000,
  ): {
    text: string
    offset: number
    end: number
    total: number
  } {
    const full = this.resolveWorkspacePath(relPath)
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`Workspace file "${relPath}" not found.`)
    }
    const content = readFileSync(full, 'utf8')
    const start = Math.max(0, Math.min(offset, content.length))
    const end = Math.min(content.length, start + Math.max(1, length))
    return { text: content.slice(start, end), offset: start, end, total: content.length }
  }

  write(relPath: string, content: string): WorkspaceEntry {
    const full = this.resolveWorkspacePath(relPath)
    if (full === this.workspaceDir) throw new Error('Specify a file path inside the workspace.')
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, redactText(content), 'utf8')
    const info = statSync(full)
    return {
      path: relative(this.workspaceDir, full).split(sep).join('/'),
      kind: 'file',
      bytes: info.size,
      modifiedAt: info.mtime.toISOString(),
    }
  }

  delete(relPath: string): void {
    const full = this.resolveWorkspacePath(relPath)
    if (full === this.workspaceDir) throw new Error('Cannot delete workspace root.')
    if (!existsSync(full)) throw new Error(`Workspace path "${relPath}" not found.`)
    rmSync(full, { recursive: true, force: true })
  }

  search(
    query: string,
    relPath = '',
    limit = 100,
  ): Array<{ path: string; line: number; text: string }> {
    const needle = query.toLowerCase()
    if (!needle) return []
    const hits: Array<{ path: string; line: number; text: string }> = []
    for (const entry of this.list(relPath, 10)) {
      if (entry.kind !== 'file' || entry.bytes > 4 * 1024 * 1024) continue
      if (/\.(parquet|sqlite|db|gz|zip|png|jpe?g|bin)$/i.test(entry.path)) continue
      const lines = readFileSync(join(this.workspaceDir, entry.path), 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          hits.push({ path: entry.path, line: i + 1, text: lines[i]!.slice(0, 300) })
          if (hits.length >= limit) return hits
        }
      }
    }
    return hits
  }

  summary(): string {
    const entries = this.list('', 2).filter((e) => e.kind === 'file')
    if (entries.length === 0) return 'empty'
    return `${entries.length} file(s): ${entries
      .slice(0, 8)
      .map((e) => e.path)
      .join(', ')}${entries.length > 8 ? '…' : ''}`
  }
}
