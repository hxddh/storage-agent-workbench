/**
 * A shell in the task's own sandbox directory.
 *
 * The agent runs a command — a local check, a file inspection, a one-off
 * transform, or a verification with whatever tool is on the machine — in a
 * working directory made for the task, under the same
 * audit/redaction/envelope discipline as every other tool. There is no
 * command allowlist: what a command may reach is bounded by where it runs
 * and by the credentials it is handed, not by a list of verbs. When the run
 * names an account, the command is handed that account's credentials in its
 * environment only (never in the prompt, the log or the window); a command
 * that writes still has to go through `change` to be approved, because the
 * shell itself approves nothing.
 *
 * Hard edges, kept because they are properties rather than policy:
 * - the working directory is the task's sandbox folder (created on demand);
 * - credentials live only in the child process environment;
 * - output is kept whole for `more` and cut to the window's piece;
 * - Stop ends the command, and its process tree with it.
 */
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { agentTool, providerParam, type ToolDeps } from './policy'

const TIMEOUT_MS = 10 * 60_000
const TAIL_CHARS = 200_000

export function shellTool(deps: ToolDeps) {
  return agentTool(deps, {
    name: 'shell',
    deferred: true,
    description:
      'Run one shell command in this task’s sandbox folder (under the task directory). Use it for a local check the other tools cannot do: inspect a file you staged, run a small transform, or verify with a tool on this machine (for example `aws s3api get-bucket-policy` when `provider_id` names the account — its credentials are in the command’s environment only). Output (stdout and stderr, interleaved) comes back whole when it fits and cut to one piece when it does not — `more` reads the rest. Stop ends the command.',
    parameters: obj({
      provider_id: providerParam,
      command: str({
        minLength: 1,
        description: 'The command line to run, e.g. "jq -r .[].Bucket out.json | head".',
      }),
      timeout_ms: opt(
        int({
          minimum: 1_000,
          description: `How long to let it run before stopping it (default ${TIMEOUT_MS}).`,
        }),
      ),
    }),
    target: (args) => args.command.slice(0, 120),
    run: async (args, run) => {
      const workdir = join(deps.taskDir(run.conversationId), 'shell')
      await mkdir(workdir, { recursive: true })
      const timeout = args.timeout_ms ?? TIMEOUT_MS
      const env = cleanEnv()
      // The named account's credentials, in the child's environment only.
      // A profile account needs none (the SDK resolves it); keys go as env.
      try {
        const { config } = await run.provider(args.provider_id)
        const creds = config.credentials
        if (creds.kind === 'keys') {
          env.AWS_ACCESS_KEY_ID = creds.accessKeyId
          env.AWS_SECRET_ACCESS_KEY = creds.secretAccessKey
          if (creds.sessionToken) env.AWS_SESSION_TOKEN = creds.sessionToken
        }
        if (config.region) env.AWS_DEFAULT_REGION = config.region
        if (config.endpoint) env.AWS_ENDPOINT_URL = config.endpoint
      } catch {
        // No account named, or none configured: the command runs without one.
      }
      return new Promise((resolve, reject) => {
        const child = spawn(args.command, {
          cwd: workdir,
          shell: true,
          env,
          detached: true,
        })
        let tail = ''
        let timedOut = false
        const collect = (chunk: Buffer) => {
          tail = (tail + chunk.toString('utf8')).slice(-TAIL_CHARS)
        }
        child.stdout?.on('data', collect)
        child.stderr?.on('data', collect)
        const timer = setTimeout(() => {
          timedOut = true
          killTree(child.pid)
        }, timeout)
        const onAbort = () => killTree(child.pid)
        if (run.signal.aborted) onAbort()
        else run.signal.addEventListener('abort', onAbort, { once: true })
        child.on('error', (error) => {
          clearTimeout(timer)
          run.signal.removeEventListener('abort', onAbort)
          reject(error)
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          run.signal.removeEventListener('abort', onAbort)
          const status = code ?? 1
          const header = timedOut
            ? `[stopped after ${timeout} ms]\n`
            : run.signal.aborted
              ? '[stopped]\n'
              : status === 0
                ? ''
                : `[exit ${status}]\n`
          resolve({
            model: `${header}${tail}`.trim() || '(no output)',
            view: { kind: 'note' as const, text: args.command },
            ...(timedOut ? { note: 'timed out' } : status === 0 ? {} : { note: `exit ${status}` }),
          })
        })
      })
    },
  })
}

/** The environment a shell command inherits: the machine's basics, no keys. */
function cleanEnv(): Record<string, string> {
  const keep = [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'TERM',
    'TMPDIR',
    'SHELL',
    'SystemRoot',
    'windir',
  ]
  const env: Record<string, string> = {}
  for (const key of keep) {
    const value = process.env[key]
    if (typeof value === 'string') env[key] = value
  }
  return env
}

/** Kill a detached process group, so children the command spawned die too. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
}
