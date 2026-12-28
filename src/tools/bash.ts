/**
 * Real Shell Execution Primitive (`bash`) with:
 * - Semantic Object-Storage Permission Gate (PreToolUse)
 * - Live streaming stdout/stderr + automatic secret redaction
 * - AbortSignal kill (SIGTERM -> SIGKILL) + timeout
 * - Automatic large-output spillover to ~/.sagent/tmp/
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { classifyBashCommand, type PermissionGate } from '../safety/policy.js'
import {
  buildSanitizedChildEnv,
  redactSecrets,
  referencesProtectedCredentialPath,
} from '../safety/redact.js'
import { detectPreferredShell, getTmpDir } from '../state/files.js'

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

  // 0. Hard credential security boundary (cannot be bypassed by Prompt Injection or --yolo)
  if (referencesProtectedCredentialPath(command)) {
    throw new Error(
      'Security boundary: shell commands referencing local credential files (~/.sagent/*, ~/.aws/credentials, ~/.ssh/*, secret env vars) are blocked.',
    )
  }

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
    const detected = detectPreferredShell()
    const args =
      detected.kind === 'powershell' ? ['-NoProfile', '-Command', command] : ['-lc', command]
    const exeDir = dirname(process.execPath)
    const curPath = process.env.PATH || ''
    const mergedPath = curPath.split(delimiter).includes(exeDir)
      ? curPath
      : `${exeDir}${delimiter}${curPath}`
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn(detected.executable, args, {
      cwd,
      detached: useProcessGroup,
      env: buildSanitizedChildEnv({ PATH: mergedPath, PAGER: 'cat', AWS_PAGER: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let combined = ''
    let capturedBytes = 0
    let timedOut = false
    let aborted = false

    const signalTree = (sig: NodeJS.Signals) => {
      if (process.platform === 'win32' && child.pid) {
        try {
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 2000,
          })
          return
        } catch {
          // fallback to direct kill
        }
      }
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, sig)
          return
        } catch {
          // fallback to direct kill
        }
      }
      try {
        child.kill(sig)
      } catch {
        // ignore
      }
    }

    const killTree = () => {
      signalTree('SIGTERM')
      setTimeout(() => signalTree('SIGKILL'), 1500).unref()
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

    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const onData = (decoder: StringDecoder) => (buf: Buffer) => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) return
      const text = redactSecrets(decoder.write(buf))
      capturedBytes += buf.length
      if (text) {
        combined += text
        onOutput?.(text)
      }
    }

    child.stdout?.on('data', onData(stdoutDecoder))
    child.stderr?.on('data', onData(stderrDecoder))

    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode: 1, output: `Failed to spawn shell: ${err.message}` })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const tailText = redactSecrets(stdoutDecoder.end() + stderrDecoder.end())
      if (tailText && capturedBytes < MAX_CAPTURE_BYTES) {
        combined += tailText
        onOutput?.(tailText)
      }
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
