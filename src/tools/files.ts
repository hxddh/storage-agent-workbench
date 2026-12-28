/**
 * Clean File Primitives (`read_file`, `write_file`, `edit_file`) with Permission Gate & redaction.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { PermissionGate } from '../safety/policy.js'
import { isProtectedCredentialPath, redactSecrets } from '../safety/redact.js'
import { getTmpDir } from '../state/files.js'

const MAX_READ_CHARS = 32_000

function resolveUserPath(rawPath: string, cwd: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(homedir(), rawPath.slice(2))
  }
  return resolve(cwd, rawPath)
}

function isInsideDir(parentDir: string, candidate: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function assertNotProtectedCredential(rawPath: string, cwd: string): void {
  if (isProtectedCredentialPath(rawPath, cwd)) {
    throw new Error(
      `Security boundary: access to protected credential file "${rawPath}" is blocked.`,
    )
  }
}

export function execReadFile(params: {
  cwd: string
  path: string
  offset?: number
  limit?: number
}): string {
  assertNotProtectedCredential(params.path, params.cwd)
  const abs = resolveUserPath(params.path, params.cwd)
  if (!existsSync(abs)) throw new Error(`File not found: ${abs}`)
  const st = statSync(abs)
  if (st.isDirectory()) throw new Error(`Path is a directory (use bash ls): ${abs}`)
  const MAX_READ_FILE_BYTES = 10 * 1024 * 1024
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new Error(
      `File is too large for read_file (${(st.size / (1024 * 1024)).toFixed(1)} MiB > 10 MiB limit). Use bash (head/tail/rg/duckdb) instead: ${abs}`,
    )
  }

  const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
  const start = Math.max(1, params.offset ?? 1)
  const limit = Math.max(1, Math.min(params.limit ?? 250, 1000))
  const slice = lines.slice(start - 1, start - 1 + limit)
  const numbered = slice.map((line, i) => `${start + i}: ${line}`).join('\n')
  const redacted = redactSecrets(numbered)
  const clipped =
    redacted.length > MAX_READ_CHARS
      ? `${redacted.slice(0, MAX_READ_CHARS)}\n... [truncated at ${MAX_READ_CHARS} chars]`
      : redacted
  return `File: ${abs} (lines ${start}-${start + slice.length - 1} of ${lines.length})\n${clipped}`
}

export async function execWriteFile(params: {
  cwd: string
  path: string
  content: string
  gate: PermissionGate
}): Promise<string> {
  assertNotProtectedCredential(params.path, params.cwd)
  const abs = resolveUserPath(params.path, params.cwd)
  const isTemp = isInsideDir(getTmpDir(), abs)
  const existed = existsSync(abs)

  if (!isTemp) {
    await params.gate.check({
      tool: 'write_file',
      risk: 'write',
      category: 'filesystem',
      reason: existed ? `Overwrite existing file ${abs}` : `Create file ${abs}`,
      preview: `${existed ? 'OVERWRITE' : 'CREATE'} ${abs} (${params.content.length} chars)\n${params.content.slice(0, 300)}`,
    })
  }

  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, params.content, 'utf8')
  return `Wrote ${params.content.length} chars to ${abs}`
}

export async function execEditFile(params: {
  cwd: string
  path: string
  oldString: string
  newString: string
  replaceAll?: boolean
  gate: PermissionGate
}): Promise<string> {
  assertNotProtectedCredential(params.path, params.cwd)
  const abs = resolveUserPath(params.path, params.cwd)
  if (!existsSync(abs)) throw new Error(`File not found: ${abs}`)
  const current = readFileSync(abs, 'utf8')
  if (!params.oldString) throw new Error('old_string must be non-empty')

  const count = current.split(params.oldString).length - 1
  if (count === 0) {
    throw new Error(`old_string not found in ${abs}. Read the file first to verify exact text.`)
  }
  if (count > 1 && !params.replaceAll) {
    throw new Error(
      `old_string matched ${count} times in ${abs}. Provide more surrounding context or set replace_all=true.`,
    )
  }

  const diffPreview = [
    `EDIT ${abs} (${params.replaceAll ? `${count} occurrences` : '1 occurrence'})`,
    `- ${params.oldString.slice(0, 200)}`,
    `+ ${params.newString.slice(0, 200)}`,
  ].join('\n')

  await params.gate.check({
    tool: 'edit_file',
    risk: 'write',
    category: 'filesystem',
    reason: `Edit ${abs}`,
    preview: diffPreview,
  })

  const next = params.replaceAll
    ? current.replaceAll(params.oldString, params.newString)
    : current.replace(params.oldString, params.newString)
  writeFileSync(abs, next, 'utf8')
  return `Updated ${abs} (${params.replaceAll ? count : 1} replacement${count > 1 && params.replaceAll ? 's' : ''}).`
}
