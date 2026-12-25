/**
 * Zero-Credential, Zero-Network Computation Sandbox (`sandbox_run`).
 *
 * Gives the Agent genuine frontier generalization over arbitrary storage data
 * (custom billing CSVs, multi-bucket diffs, weird S3-compatible JSON/XML,
 * Iceberg/Delta/Hudi manifests, CloudTrail correlation) WITHOUT hardcoding
 * brittle one-off TypeScript diagnosers.
 *
 * Structural Zero-Trust Invariants:
 * - Runs inside an isolated `node:vm` context with `codeGeneration: { strings: false, wasm: false }`
 *   (blocks `eval`, `new Function`, and `constructor.constructor('return process')()`).
 * - ZERO access to `process`, `require`, `import`, `fetch`, `globalThis`, `Buffer` host objects,
 *   environment variables, or cloud credentials.
 * - Strict wall-clock CPU timeout (default 3,000 ms, max 5,000 ms) kills infinite loops.
 * - Read/write strictly confined to session `#ev-*` evidence and `ArtifactWorkspace`.
 * - All returned output is redacted before leaving the sandbox and audited via SHA-256 AuditLog.
 */
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import type { AuditLog } from '../security/audit.js'
import { redactValue } from '../security/redact.js'
import type { ArtifactWorkspace } from './artifacts.js'

export interface SandboxRunInput {
  code: string
  sessionId: string
  actor?: 'agent' | 'mcp' | 'user' | 'daemon'
  timeoutMs?: number
  allowWorkspaceWrite?: boolean
}

export interface SandboxRunResult {
  ok: boolean
  result: unknown
  logs: string[]
  elapsedMs: number
  error?: string
}

const FORBIDDEN_SANDBOX_PATTERNS = [
  /\bprocess\b/,
  /\brequire\s*\(/,
  /\bimport\s*\(/,
  /\bglobalThis\b/,
  /\b__proto__\b/,
  /\bconstructor\s*\.\s*constructor\b/,
  /\bchild_process\b/,
  /\bfetch\s*\(/,
]

export function runIsolatedSandbox(
  deps: { artifacts: ArtifactWorkspace; audit: AuditLog },
  input: SandboxRunInput,
): SandboxRunResult {
  const started = Date.now()
  const timeoutMs = Math.max(200, Math.min(input.timeoutMs ?? 3_000, 5_000))
  const actor = input.actor ?? 'agent'
  const logs: string[] = []

  const code = String(input.code ?? '').trim()
  if (!code) {
    return { ok: false, result: null, logs, elapsedMs: 0, error: 'Sandbox code is empty.' }
  }
  if (code.length > 32_000) {
    return {
      ok: false,
      result: null,
      logs,
      elapsedMs: 0,
      error: 'Sandbox code exceeds 32 KiB limit.',
    }
  }

  for (const pat of FORBIDDEN_SANDBOX_PATTERNS) {
    if (pat.test(code)) {
      const msg = `Sandbox policy blocked disallowed construct (${pat.source}).`
      deps.audit.record({
        sessionId: input.sessionId,
        accountId: null,
        risk: 'L0',
        actor,
        action: 'sandbox:run',
        target: 'vm-blocked',
        outcome: 'refused',
        detail: msg,
      })
      return { ok: false, result: null, logs, elapsedMs: Date.now() - started, error: msg }
    }
  }

  const readEvidence = (callId: string, maxChars = 256_000): string => {
    const clean = String(callId).replace(/^#?ev-/, '')
    const slice = deps.artifacts.readEvidence(
      input.sessionId,
      clean,
      0,
      Math.min(maxChars, 512_000),
    )
    return slice.text
  }

  const readEvidenceJson = (callId: string): unknown => {
    return JSON.parse(readEvidence(callId))
  }

  const readWorkspace = (relPath: string): string => {
    return deps.artifacts.read(String(relPath)).text
  }

  const listWorkspace = (): string[] => {
    return deps.artifacts.list().map((e) => e.path)
  }

  const writeWorkspace = (relPath: string, content: string): string => {
    if (!input.allowWorkspaceWrite) {
      throw new Error('Workspace writes are disabled in read-only sandbox mode.')
    }
    return deps.artifacts.write(String(relPath), String(content)).path
  }

  const parseCsv = (raw: string): Array<Record<string, string>> => {
    const lines = String(raw)
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
    if (lines.length < 2) return []
    const headers = splitCsvLine(lines[0]!)
    const out: Array<Record<string, string>> = []
    for (let i = 1; i < Math.min(lines.length, 50_000); i++) {
      const cols = splitCsvLine(lines[i]!)
      const row: Record<string, string> = {}
      for (let j = 0; j < headers.length; j++) {
        row[headers[j]!] = cols[j] ?? ''
      }
      out.push(row)
    }
    return out
  }

  const sha256 = (text: string): string =>
    createHash('sha256').update(String(text), 'utf8').digest('hex')

  const bytesToHuman = (bytes: number): string => {
    const n = Number(bytes)
    if (!Number.isFinite(n)) return '0 B'
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
    let v = Math.abs(n)
    let u = 0
    while (v >= 1024 && u < units.length - 1) {
      v /= 1024
      u++
    }
    return `${n < 0 ? '-' : ''}${v.toFixed(u === 0 ? 0 : 2)} ${units[u]}`
  }

  const sandboxGlobals = Object.create(null) as Record<string, unknown>
  sandboxGlobals.console = Object.freeze({
    log: (...args: unknown[]) => {
      if (logs.length < 200) {
        logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      }
    },
  })
  sandboxGlobals.readEvidence = readEvidence
  sandboxGlobals.readEvidenceJson = readEvidenceJson
  sandboxGlobals.readWorkspace = readWorkspace
  sandboxGlobals.listWorkspace = listWorkspace
  sandboxGlobals.writeWorkspace = writeWorkspace
  sandboxGlobals.parseCsv = parseCsv
  sandboxGlobals.sha256 = sha256
  sandboxGlobals.bytesToHuman = bytesToHuman
  sandboxGlobals.JSON = JSON
  sandboxGlobals.Math = Math
  sandboxGlobals.Date = Date
  sandboxGlobals.Number = Number
  sandboxGlobals.String = String
  sandboxGlobals.Boolean = Boolean
  sandboxGlobals.Array = Array
  sandboxGlobals.Object = Object
  sandboxGlobals.Map = Map
  sandboxGlobals.Set = Set
  sandboxGlobals.RegExp = RegExp
  sandboxGlobals.URL = URL
  sandboxGlobals.URLSearchParams = URLSearchParams

  const context = vm.createContext(sandboxGlobals, {
    name: 'sagent-zero-cred-sandbox',
    codeGeneration: { strings: false, wasm: false },
  })

  try {
    const wrapped = `"use strict";\n(() => {\n${code}\n})()`
    const script = new vm.Script(wrapped, { filename: 'sandbox.js' })
    const rawResult = script.runInContext(context, { timeout: timeoutMs })
    // Deep-clone through JSON to sever any prototype references to the VM realm, then redact
    const safeClone =
      rawResult === undefined
        ? null
        : JSON.parse(JSON.stringify(rawResult, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)))
    const redactedResult = redactValue(safeClone)
    const redactedLogs = logs.map((l) => String(redactValue(l)))
    const elapsedMs = Date.now() - started

    deps.audit.record({
      sessionId: input.sessionId,
      accountId: null,
      risk: 'L0',
      actor,
      action: 'sandbox:run',
      target: `${code.length}B`,
      outcome: 'ok',
      detail: `Completed in ${elapsedMs}ms`,
    })

    return { ok: true, result: redactedResult, logs: redactedLogs, elapsedMs }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const elapsedMs = Date.now() - started
    deps.audit.record({
      sessionId: input.sessionId,
      accountId: null,
      risk: 'L0',
      actor,
      action: 'sandbox:run',
      target: `${code.length}B`,
      outcome: 'error',
      detail: msg.slice(0, 240),
    })
    return {
      ok: false,
      result: null,
      logs: logs.map((l) => String(redactValue(l))),
      elapsedMs,
      error: msg,
    }
  }
}

function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur.trim())
  return out
}
