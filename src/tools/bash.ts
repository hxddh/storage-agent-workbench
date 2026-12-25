/**
 * Real Shell Execution Primitive (`bash`) with:
 * - Semantic Object-Storage Permission Gate (PreToolUse)
 * - Live streaming stdout/stderr + automatic secret redaction
 * - AbortSignal kill (SIGTERM -> SIGKILL) + timeout
 * - Automatic large-output spillover to ~/.sagent/tmp/
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyBashCommand, type PermissionGate } from '../safety/policy.js'
import { redactSecrets } from '../safety/redact.js'
import { getTmpDir } from '../state/files.js'

const MAX_INLINE_CHARS = 14_000
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024

export interface BashResult {
  exitCode: number | null
  output: string
  spilledTo?: string
  timedOut?: boolean
  aborted?: boolean
}

export async function runBashCommand(params: {
  command: string
  cwd: string
  gate: PermissionGate
  timeoutMs?: number
  signal?: AbortSignal
  onOutput?: (chunk: string) => void
}): Promise<BashResult> {
  const { command, cwd, gate, signal, onOutput } = params
  const timeoutMs = Math.max(1000, Math.min(params.timeoutMs ?? 120_000, 600_000))

  // 1. Semantic Permission Gate BEFORE spawning anything
  const cls = classifyBashCommand(command)
  await gate.check({
    tool: 'bash',
    risk: cls.risk,
    category: cls.category,
    reason: cls.reason,
    preview: cls.commandPreview,
  })

  if (signal?.aborted) {
    return { exitCode: null, output: 'Command cancelled before start.', aborted: true }
  }

  return new Promise<BashResult>((resolvePromise) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'bash'
    const args =
      process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-lc', command]
    const child = spawn(shell, args, {
      cwd,
      env: { ...process.env, PAGER: 'cat', AWS_PAGER: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let combined = ''
    let capturedBytes = 0
    let timedOut = false
    let aborted = false

    const killTree = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 1500).unref()
    }

    const onAbort = () => {
      aborted = true
      killTree()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)

    const onData = (buf: Buffer) => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) return
      const text = redactSecrets(buf.toString('utf8'))
      capturedBytes += buf.length
      combined += text
      onOutput?.(text)
    }

    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)

    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: 1, output: `Failed to spawn shell: ${err.message}` })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const clean = redactSecrets(combined.trimEnd())
      let output = clean
      let spilledTo: string | undefined

      if (clean.length > MAX_INLINE_CHARS) {
        spilledTo = join(
          getTmpDir(),
          `cmd-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}.log`,
        )
        writeFileSync(spilledTo, clean, { mode: 0o600 })
        const head = clean.slice(0, 6000)
        const tail = clean.slice(-6000)
        output = `${head}\n\n... [${clean.length - 12000} chars omitted; full output saved to ${spilledTo} — use read_file or rg/jq/duckdb on it] ...\n\n${tail}`
      }

      if (timedOut) output += `\n[Timed out after ${timeoutMs}ms]`
      if (aborted) output += '\n[Aborted by user]'
      resolvePromise({
        exitCode: code,
        output: output || '(no output)',
        spilledTo,
        timedOut,
        aborted,
      })
    })
  })
}
