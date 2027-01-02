#!/usr/bin/env node
/** `sagent`: the command line. Run `sagent --help` for the commands. */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { runAgentTurn } from './agent/loop.js'
import { explainModelError } from './agent/model.js'
import { readBucket, sameJson } from './change/config.js'
import {
  applyChange,
  changeView,
  proposeGoal,
  proposeUndo,
  rejectChange,
  risksOf,
} from './change/kernel.js'
import { getChange, listChanges } from './change/store.js'
import { groupsOf, rangesText, removalText } from './change/summary.js'
import type { Change, ChangeReceipt } from './change/types.js'
import {
  openBrowserUrl,
  printMcpConfig,
  runDoctor,
  runSelfUpdate,
  runSetupWizard,
  runStorageSetupWizard,
  runUninstall,
} from './cli/manage.js'
import { getDriver, listConnections } from './drivers/registry.js'
import {
  auditExitCode,
  formatAuditTerminal,
  parseFailOn,
  renderAuditHtml,
  runAudit,
  runDemoAudit,
} from './engine/audit.js'
import { previewObject } from './engine/preview.js'
import { APP_VERSION } from './generated/assets.js'
import { evaluateAccess } from './generated/eval-access.mjs'
import { inspectLocalTable } from './generated/inspect-table.mjs'
import { goalInput, newGoal, parseGoal } from './goals/input.js'
import { overview, refreshOverview } from './goals/overview.js'
import { goalText } from './goals/scope.js'
import { listGoals } from './goals/store.js'
import type { Goal, GoalSpec } from './goals/types.js'
import { findUnmanaged, unmanaged } from './goals/unmanaged.js'
import { startMcpServer } from './mcp-server.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
  SAFETY_MODES,
  type SafetyMode,
} from './safety/policy.js'
import { redactSecrets } from './safety/redact.js'
import { createSession, loadSession, setDefaultStorageProfile } from './state/files.js'
import { listSkillSummaries } from './state/skills.js'
import {
  formatCostTerminal,
  type StorageTier,
  simulateStorageTransition,
  UnknownTierError,
} from './storage/cost.js'
import {
  explainPresignedUrl,
  formatPresignedReport,
  isLikelyPresignedUrl,
} from './storage/presigned.js'
import { connectMcpServers } from './tools/mcp.js'
import { startWebServer } from './web/server.js'

const HELP = `Storage Agent v${APP_VERSION} (sagent): a workbench and agent for object storage

  sagent                                Open the workbench in your browser
  sagent "<question>"                   Ask the agent once, in this terminal
  sagent audit [bucket] [--demo] [--report file.html] [--fail-on critical|high|medium]
                                        Check buckets. With --fail-on: exit 2 on findings, 3 if incomplete

Goals (what must stay true about your buckets):
  sagent goals [export | import <file> | remove <id>]
                                        List them, or move them as a JSON file
  sagent check [--goals file.json]      Read the buckets now. Exit 2 when a goal is not met, 3 when
                                        something could not be checked
  sagent unmanaged [bucket]             Folders with dates in their names that no rule looks after

Read:
  sagent s3 connections | default <connection>
                                        List your connections, or choose the default one
  sagent s3 test | ls [bucket[/prefix]] | stat <bucket/key> | head <bucket/key> | config <bucket>
  sagent explain-url "<presigned-url>"  Why a presigned URL fails (offline)
  sagent cost --objects N --avg-kb K --to STANDARD_IA [--from STANDARD] [--days 30]
  sagent eval-access [--input file]     Why AWS returns 403, from a JSON description
  sagent inspect-table --format delta|iceberg|hudi --dir <local table>

Changes (proposed by the agent, an MCP client or the workbench):
  sagent changes [id]                   List changes, or show one in full
  sagent apply <id> [--drop 2,3] | reject <id>
                                        Decide on one. Applying needs a person at a terminal;
                                        --drop leaves out steps of a plan
  sagent undo <id> [--steps 2,3] [--except "<reason>" | --remove-goal]
                                        Take it back, or some steps of it. What was done for a goal
                                        also needs an exception, or the goal removed

Set up:
  sagent setup | storage | doctor [--live] | skills | update | uninstall
  sagent mcp [config]                   Run as an MCP server, or print how to configure one

Options:
  --connection <name>   Storage connection (default: the default one; "sandbox" is demo data)
  --model <provider/model>   --mode default|plan   --resume <session-id>   --json
  --port <n>  --host <address>  --no-open      Workbench. Set its token with SAGENT_TOKEN
  -v, --version   -h, --help`

class UsageError extends Error {}

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  demo: { type: 'boolean' },
  live: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  mode: { type: 'string' },
  model: { type: 'string' },
  resume: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  input: { type: 'string' },
  format: { type: 'string' },
  dir: { type: 'string' },
  'retention-days': { type: 'string' },
  connection: { type: 'string' },
  report: { type: 'string' },
  'fail-on': { type: 'string' },
  limit: { type: 'string' },
  objects: { type: 'string' },
  'avg-kb': { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  days: { type: 'string' },
  drop: { type: 'string' },
  steps: { type: 'string' },
  except: { type: 'string' },
  'remove-goal': { type: 'boolean' },
  goals: { type: 'string' },
} as const
type Flag = keyof typeof OPTIONS

/** Which options each command takes, and how many arguments. Anything else is an error, not ignored. */
const COMMANDS: Record<string, { flags: Flag[]; args: number }> = {
  '': { flags: ['port', 'host', 'no-open', 'mode', 'model'], args: 0 },
  ask: { flags: ['model', 'mode', 'resume', 'connection', 'json'], args: 1 },
  audit: { flags: ['connection', 'demo', 'report', 'fail-on', 'json'], args: 1 },
  goals: { flags: ['json'], args: 2 },
  check: { flags: ['goals', 'connection', 'json'], args: 0 },
  unmanaged: { flags: ['connection', 'json'], args: 1 },
  s3: { flags: ['connection', 'limit', 'json'], args: 2 },
  'explain-url': { flags: ['json'], args: 1 },
  cost: { flags: ['objects', 'avg-kb', 'from', 'to', 'days', 'json'], args: 0 },
  'eval-access': { flags: ['input'], args: 0 },
  'inspect-table': { flags: ['format', 'dir', 'retention-days'], args: 0 },
  changes: { flags: ['json', 'limit'], args: 1 },
  apply: { flags: ['json', 'drop'], args: 1 },
  reject: { flags: ['json'], args: 1 },
  undo: { flags: ['json', 'steps', 'except', 'remove-goal'], args: 1 },
  setup: { flags: [], args: 0 },
  storage: { flags: [], args: 0 },
  doctor: { flags: ['live', 'model'], args: 0 },
  skills: { flags: [], args: 0 },
  update: { flags: [], args: 0 },
  uninstall: { flags: [], args: 0 },
  mcp: { flags: [], args: 1 },
}

function parseCommandLine(argv: string[]) {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: OPTIONS })
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err))
  }
  const { positionals, values } = parsed
  const first = positionals[0]
  const named = first !== undefined && first in COMMANDS && first !== '' && first !== 'ask'
  const command = first === undefined ? '' : named ? first : 'ask'
  const args = named ? positionals.slice(1) : positionals
  const spec = COMMANDS[command]!
  if (!values.help && !values.version) {
    for (const flag of Object.keys(values) as Flag[]) {
      if (!spec.flags.includes(flag)) {
        throw new UsageError(
          `--${flag} does not apply to "sagent ${command}".`.replace(' "sagent "', ' "sagent"'),
        )
      }
    }
    // A single unquoted word is far more likely a mistyped command than a question.
    if (
      command === 'ask' &&
      !values.resume &&
      positionals.length === 1 &&
      !/[\s:?？\u0080-\uffff]/.test(first!)
    ) {
      throw new UsageError(`Unknown command "${first}". Put a question in quotes.`)
    }
    if (command !== 'ask' && args.length > spec.args) {
      throw new UsageError(`Unexpected argument "${args[spec.args]}".`)
    }
  }
  return { command, args, values }
}

function number(raw: string | undefined, flag: string, min: number): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(n) || n < min) {
    throw new UsageError(`--${flag} must be a number of at least ${min}, not "${raw}".`)
  }
  return n
}

const limitOf = (raw: string | undefined): number | undefined => {
  const n = number(raw, 'limit', 1)
  if (n !== undefined && !Number.isInteger(n)) {
    throw new UsageError(`--limit must be a whole number, not "${raw}".`)
  }
  return n
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))
const color = (code: number) => (s: string) =>
  process.stderr.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s
const [red, green, yellow, dim] = [color(31), color(32), color(33), color(2)]

/** Object keys and policies come from the cloud, so they must not be able to drive the terminal. */
function plain(s: string): string {
  let out = ''
  for (const ch of s) {
    const code = ch.codePointAt(0)!
    const control = (code < 32 && ch !== '\n' && ch !== '\t') || (code >= 127 && code < 160)
    const bidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
    out += control || bidi ? `\\u{${code.toString(16)}}` : ch
  }
  return out
}

/** The places a change writes to, each once. */
function placesOf(change: Change): string[] {
  if (change.op.kind === 'goal') return ['goal']
  const units = change.op.kind === 'plan' ? change.op.steps : [change]
  return [...new Set(units.map((u) => `${u.connectionId}/${u.bucket}`))]
}

/** Where a change writes, on one line. */
function whereOf(change: Change): string {
  const places = placesOf(change)
  return places.length > 3 ? `${places.length} buckets` : places.join(', ')
}

function printDiff(diff: string, id: string, indent: string, full: boolean): void {
  const lines = plain(diff).split('\n')
  const shown = full ? lines : lines.slice(0, 60)
  for (const line of shown) {
    const paint = line.startsWith('+') ? green : line.startsWith('-') ? red : dim
    process.stderr.write(`${indent}${paint(line)}\n`)
  }
  if (shown.length < lines.length) {
    const more = `… ${lines.length - shown.length} more lines: sagent changes ${id}`
    process.stderr.write(`${indent}${yellow(more)}\n`)
  }
}

function printChange(change: Change, full: boolean, drop: number[] = []): void {
  const out = (s: string) => process.stderr.write(`${s}\n`)
  const { op } = change
  out('')
  out(yellow(plain(change.goal ?? change.title)))
  out(`  ${change.id}  ${plain(whereOf(change))}  by ${change.actor}  [${change.status}]`)
  if (change.goal && change.goal !== change.title) out(`  ${plain(change.title)}`)
  if (change.reason) out(dim(`  Why: ${plain(change.reason).replaceAll('\n', '\n  ')}`))
  if (op.kind !== 'plan') {
    for (const risk of change.risks) out(red(`  ! ${plain(risk.message)}`))
    for (const note of change.notes) out(dim(`  ${plain(note)}`))
    printDiff(change.diff, change.id, '  ', full)
    printChecks(change.receipt)
    return
  }
  const kept = op.steps.map((step, i) => ({ step, i })).filter(({ i }) => !drop.includes(i))
  for (const risk of risksOf(kept, op.goals)) out(red(`  ! ${plain(risk.message)}`))
  for (const line of removalText(kept.map((k) => k.step))) out(yellow(`  ${plain(line)}`))
  for (const note of change.notes) out(dim(`  ${plain(note)}`))
  // The same change in many buckets is shown once, with the name of each bucket.
  const groups =
    change.status === 'pending' ? groupsOf(op.steps).filter((g) => g.steps.length > 1) : []
  const grouped = new Set(groups.flatMap((g) => g.steps))
  for (const { title, steps: at } of groups) {
    const own = at.filter((i) => !drop.includes(i))
    if (own.length === 0) continue
    const first = op.steps[own[0]!]!
    const shared = first.notes.filter((n) => own.every((i) => op.steps[i]!.notes.includes(n)))
    out('')
    out(`  ${rangesText(own.map((i) => i + 1))}. ${plain(title)}  ${dim(`${own.length} buckets`)}`)
    for (const i of own) {
      const { connectionId, bucket, impact } = op.steps[i]!
      const facts = [
        impact?.publicNow && 'public now',
        impact?.noFolder && `has no ${impact.noFolder.join(', ')}`,
      ].filter(Boolean)
      out(
        dim(
          `     ${i + 1}  ${plain(`${connectionId}/${bucket}`)}${facts.length > 0 ? `  (${plain(facts.join('; '))})` : ''}`,
        ),
      )
      for (const note of op.steps[i]!.notes) {
        if (!shared.includes(note)) out(dim(`        ${plain(note)}`))
      }
    }
    for (const note of shared) out(dim(`     ${plain(note)}`))
    printDiff(first.diff, change.id, '     ', full)
  }
  for (const [i, step] of op.steps.entries()) {
    if (grouped.has(i)) continue
    out('')
    const state = drop.includes(i) ? 'left out' : step.status
    out(
      `  ${i + 1}. ${plain(step.title)}  ${dim(`${step.connectionId}/${plain(step.bucket)}`)}${state === 'pending' ? '' : `  [${state}]`}`,
    )
    if (drop.includes(i)) continue
    if (step.permanent) out(yellow(`     Cannot be undone: ${plain(step.permanent)}`))
    for (const note of step.notes) out(dim(`     ${plain(note)}`))
    if (step.receipt?.error) out(red(`     ${plain(step.receipt.error)}`))
    printDiff(step.diff, change.id, '     ', full)
  }
  printChecks(change.receipt)
}

/** Whether the problems it was made for are gone. */
function printChecks(receipt: ChangeReceipt | undefined): void {
  const marks = {
    solved: green('✓ solved'),
    open: red('✗ still open'),
    unknown: yellow('? unknown'),
  }
  for (const c of receipt?.checks ?? []) {
    process.stderr.write(
      `  ${marks[c.result]}: ${c.code} in ${plain(c.bucket)}: ${plain(c.message)}\n`,
    )
  }
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return (await rl.question(question)).trim().toLowerCase()
  } finally {
    rl.close()
  }
}

function reportDetails(r: ChangeReceipt | undefined, indent = '  '): void {
  if (!r) return
  if (r.itemsTotal > 1) console.log(`${indent}${r.itemsDone} of ${r.itemsTotal} items`)
  for (const w of r.warnings ?? []) console.log(`${indent}! ${plain(w)}`)
  for (const p of r.problems.slice(0, 20)) {
    console.log(`${indent}${p.reason}: ${plain(p.key)}: ${plain(p.message)}`)
  }
  if (r.problemsTotal > 20) console.log(`${indent}… ${r.problemsTotal - 20} more problems`)
  if (r.shareUrl) console.log(`${indent}${r.shareUrl}`)
}

function report(change: Change): void {
  const { receipt: r, op } = change
  if (change.status === 'applied') {
    const checked = r?.verified === 'verified' ? ', read back and confirmed' : ''
    console.log(`✓ Applied${checked}: ${plain(change.goal ?? change.title)} (${change.id})`)
  } else {
    console.error(`✗ ${change.status}: ${plain(r?.error ?? change.title)}`)
  }
  if (op.kind === 'plan') {
    for (const [i, step] of op.steps.entries()) {
      const mark = { applied: '✓', dropped: '-', skipped: '-' }[step.status as string] ?? '✗'
      const why = step.receipt?.error ? `: ${plain(step.receipt.error)}` : ''
      const state = { dropped: 'left out', skipped: 'not run' }[step.status as string]
      console.log(`  ${mark} ${i + 1}. ${plain(step.title)} [${state ?? step.status}]${why}`)
      reportDetails(step.receipt, '     ')
    }
  } else reportDetails(r)
  printChecks(r)
}

/** "2,3" as the person counts them, to indexes. */
const MAX_STEP = 100_000
/** "2,5-9" as 0-based indexes. */
function stepList(raw: string | undefined, flag: string, total = MAX_STEP): number[] {
  if (raw === undefined) return []
  const out = new Set<number>()
  for (const part of raw.split(',')) {
    const [, a, b = a] = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part) ?? []
    const [from, to] = [Number(a), Number(b)]
    if (!(from >= 1 && to >= from && to <= total)) {
      throw new UsageError(
        `${flag} takes step numbers${total === MAX_STEP ? '' : ` from 1 to ${total}`}, such as 2,5-9.`,
      )
    }
    for (let n = from; n <= to; n++) out.add(n - 1)
  }
  return [...out]
}

function parseDrop(raw: string | undefined, change: Change): number[] {
  if (raw === undefined) return []
  if (change.op.kind !== 'plan') throw new UsageError('--drop is only for a plan with steps.')
  const total = change.op.steps.length
  const drop = stepList(raw, '--drop', total)
  if (drop.length === total) {
    throw new UsageError(`That leaves no step. To decline it: sagent reject ${change.id}`)
  }
  return drop
}

/** Shows the change and asks. There is no flag to skip this: scripts and agents must not approve. */
async function confirmAndApply(change: Change, json: boolean, dropped?: string): Promise<void> {
  const drop = parseDrop(dropped, change)
  if (change.op.kind === 'put') {
    throw new UsageError(
      'An upload can only be finished in the workbench window that has the file.',
    )
  }
  printChange(change, true, drop)
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new UsageError('Applying a change needs a person at an interactive terminal.')
  }
  const kept = change.op.kind === 'plan' ? change.op.steps.filter((_, i) => !drop.includes(i)) : []
  const risks = change.op.kind === 'plan' ? kept.flatMap((s) => s.risks) : change.risks
  const strong = risks.some((r) => r.code !== 'overwrite' && r.code !== 'goal')
  const buckets = new Set(kept.length > 0 ? kept.map((s) => s.bucket) : [change.bucket])
  const name = buckets.size === 1 ? [...buckets][0]!.toLowerCase() : 'apply'
  const word = strong ? name : 'y'
  const answer = await ask(
    !strong
      ? '\nApply this change? [y/N]: '
      : buckets.size === 1
        ? '\nType the bucket name to apply this: '
        : `\nThis changes ${buckets.size} buckets. Type "apply" to apply it: `,
  )
  if (answer !== word && !(word === 'y' && answer === 'yes')) {
    console.error('Not applied. It stays pending; "sagent reject" removes it.')
    process.exitCode = 1
    return
  }
  const done = await applyChange(change.id, { confirmed: true, drop })
  if (json) print(changeView(done, true))
  else report(done)
  if (done.status !== 'applied') process.exitCode = 1
}

let prompts: Promise<ApprovalDecision> = Promise.resolve('dismissed')

/**
 * One question at a time: tool calls run in parallel, and one "y" must never answer two of them.
 * Ctrl-C at a question stops the turn, and the change stays pending.
 */
const terminalPrompter =
  (abort: AbortController) =>
  (req: ApprovalRequest): Promise<ApprovalDecision> => {
    prompts = prompts.then(async () => {
      if (abort.signal.aborted) return 'dismissed'
      try {
        return await askApproval(req)
      } catch {
        abort.abort(new Error('Interrupted'))
        return 'dismissed'
      }
    })
    return prompts
  }

async function askApproval(req: ApprovalRequest): Promise<ApprovalDecision> {
  if (req.change) {
    const change = getChange(req.change.id)
    if (change) {
      printChange(change, true)
      const kept = change.op.kind === 'plan' ? change.op.steps : []
      const risks = change.op.kind === 'plan' ? kept.flatMap((s) => s.risks) : change.risks
      const strong = risks.some((r) => r.code !== 'overwrite' && r.code !== 'goal')
      if (strong) {
        const buckets = new Set(kept.length > 0 ? kept.map((s) => s.bucket) : [change.bucket])
        const word = buckets.size === 1 ? [...buckets][0]!.toLowerCase() : 'apply'
        const answer = await ask(
          buckets.size === 1
            ? '\nType the bucket name to apply this: '
            : `\nThis changes ${buckets.size} buckets. Type "apply" to apply it: `,
        )
        return answer === word ? 'allow-once' : 'deny'
      }
    }
  } else process.stderr.write(`\n${yellow(plain(req.reason))}\n${dim(plain(req.preview))}\n`)
  const answer = await ask(
    req.sessionGrant ? 'Allow? [y] once / [s] for this session / [N] no: ' : 'Apply this? [y/N]: ',
  )
  if (answer === 'y' || answer === 'yes') return 'allow-once'
  return answer === 's' && req.sessionGrant ? 'allow-session' : 'deny'
}

function splitTarget(target = ''): { bucket: string; key: string } {
  const clean = target.replace(/^(s3|oss|cos|bos):\/\//i, '')
  const slash = clean.indexOf('/')
  return slash < 0
    ? { bucket: clean, key: '' }
    : { bucket: clean.slice(0, slash), key: clean.slice(slash + 1) }
}

async function runS3(
  args: string[],
  values: { connection?: string; limit?: string; json?: boolean },
) {
  const [action, target] = args
  if (action === 'connections') {
    const all = listConnections()
    if (values.json) return print(all)
    for (const c of all) {
      console.log(
        `${c.isDefault ? '*' : ' '} ${c.name}  ${c.provider}  ${c.region}  ${c.endpoint ?? ''}`,
      )
    }
    return
  }
  if (action === 'default') {
    if (!target || values.connection) throw new UsageError('Usage: sagent s3 default <connection>')
    const name = setDefaultStorageProfile(target)
    if (!name) throw new UsageError(`No saved connection is called "${target}".`)
    if (values.json) print({ default: name })
    else console.log(`✓ ${plain(name)} is the default connection now.`)
    return
  }
  const driver = getDriver(values.connection)
  const { bucket, key } = splitTarget(target)
  const need = (value: string, what: string) => {
    if (!value) throw new UsageError(`Usage: sagent s3 ${action} <${what}>`)
    return value
  }
  if (action === 'test') {
    const res = await driver.testConnection()
    if (!res.ok) process.exitCode = 1
    if (values.json) return print({ connectionId: driver.id, ...res })
    console.log(
      res.ok ? `✓ ${driver.id} works (${res.latencyMs} ms)` : `✗ ${driver.id}: ${res.error}`,
    )
    if (res.hint) console.log(`  ${res.hint}`)
    return
  }
  if (action === 'ls') {
    if (!bucket) {
      const buckets = await driver.listBuckets()
      if (values.json) return print({ connectionId: driver.id, buckets })
      for (const b of buckets) console.log(plain(b.name))
      return
    }
    const page = await driver.listObjects(bucket, {
      prefix: key,
      delimiter: '/',
      maxKeys: Math.min(1000, limitOf(values.limit) ?? 1000),
    })
    if (values.json) return print(page)
    for (const f of page.folders)
      console.log(`${'-'.padStart(14)}  ${' '.repeat(24)}  ${plain(f.key)}`)
    for (const o of page.objects) {
      console.log(
        `${String(o.size).padStart(14)}  ${(o.lastModified ?? '').padEnd(24)}  ${plain(o.key)}`,
      )
    }
    if (page.truncated) console.log('… more objects exist; list a longer prefix to see them.')
    return
  }
  if (action === 'stat')
    return print(await driver.statObject(need(bucket, 'bucket/key'), need(key, 'bucket/key')))
  if (action === 'head') {
    const maxRows = Math.min(1000, limitOf(values.limit) ?? 20)
    return print(
      await previewObject(driver, need(bucket, 'bucket/key'), need(key, 'bucket/key'), { maxRows }),
    )
  }
  if (action === 'config') return print(await readBucket(driver, need(bucket, 'bucket')))
  throw new UsageError('Usage: sagent s3 connections | default | test | ls | stat | head | config')
}

async function runWorkbench(
  cwd: string,
  mode: SafetyMode,
  values: { host?: string; port?: string; model?: string; 'no-open'?: boolean },
): Promise<void> {
  const wanted = values.port === undefined ? 7420 : Number(values.port)
  if (!Number.isInteger(wanted) || wanted < 0 || wanted > 65535 || values.port?.trim() === '') {
    throw new UsageError(`--port must be a whole number from 0 to 65535, not "${values.port}".`)
  }
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined
  const attempts = values.port === undefined ? 10 : 1
  for (let i = 0; !server; i++) {
    try {
      server = await startWebServer({
        cwd,
        mode,
        modelSpec: values.model,
        host: values.host,
        port: wanted + i,
        token: process.env.SAGENT_TOKEN?.trim() || undefined,
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || i + 1 >= attempts) throw err
    }
  }
  const running = server
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void running.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const desktop = process.env.SAGENT_DESKTOP_PARENT === '1'
  if (desktop) {
    // The desktop app holds our stdin open; when it dies, so do we.
    process.stdin.resume()
    process.stdin.once('end', stop)
    process.stdin.once('close', stop)
  }
  console.log(`Storage Agent v${APP_VERSION} listening on ${running.url}`)
  if (!desktop) {
    const url = `${running.url}/?token=${encodeURIComponent(running.token)}`
    console.log(`Open: ${url}`)
    if (!values['no-open'] && process.stdout.isTTY && !process.env.CI) openBrowserUrl(url)
  }
  await new Promise(() => {})
}

async function runQuestion(
  cwd: string,
  mode: SafetyMode,
  prompt: string,
  values: { model?: string; resume?: string; json?: boolean; connection?: string },
): Promise<void> {
  // A misspelled name is an error before a model is asked.
  const connection = values.connection ? getDriver(values.connection).id : undefined
  const resumed = values.resume ? loadSession(values.resume) : null
  if (values.resume && !resumed) throw new UsageError(`Session "${values.resume}" not found.`)
  const session = resumed ?? createSession(cwd, prompt.slice(0, 60), values.model)
  const interactive = process.stdin.isTTY && process.stderr.isTTY && !values.json
  const abort = new AbortController()
  const gate = new PermissionGate(mode, interactive ? terminalPrompter(abort) : undefined)
  const mcp = await connectMcpServers(cwd, () => gate)
  for (const p of mcp.problems) process.stderr.write(`${yellow('!')} ${p}\n`)
  process.once('SIGINT', () => abort.abort(new Error('Interrupted')))
  let wrote = false
  try {
    const res = await runAgentTurn({
      session,
      prompt,
      cwd,
      mode,
      modelSpec: values.model,
      connection,
      gate,
      signal: abort.signal,
      extraTools: mcp.tools,
      onEvent: (ev) => {
        if (ev.type === 'change' && ev.change.receipt?.shareUrl) {
          process.stderr.write(`Share link: ${ev.change.receipt.shareUrl}\n`)
        }
        if (values.json) return
        // Also reaches the terminal when a long copy ends after the agent stopped waiting for it.
        if (ev.type === 'change' && ev.change.receipt) {
          const { status, title, receipt } = ev.change
          process.stderr.write(`${plain(`${status}: ${receipt.error ?? title}`)}\n`)
          printChecks(receipt)
        }
        if (ev.type === 'tool_start') process.stderr.write(`▸ ${ev.name}\n`)
        else if (ev.type === 'tool_end') {
          process.stderr.write(`${ev.ok ? '✓' : '✗'} ${ev.name}: ${plain(ev.summary)}\n`)
        } else if (ev.type === 'notice') process.stderr.write(`${yellow('!')} ${ev.message}\n`)
        else if (ev.type === 'text') {
          wrote = true
          process.stdout.write(plain(ev.delta))
        }
      },
    })
    if (values.json) print({ sessionId: session.meta.id, ...res })
    else if (wrote) process.stdout.write('\n')
    if (res.stopReason !== 'complete') {
      const why = {
        step_limit: 'it reached the step limit',
        length: 'the reply hit the length limit',
        blocked: 'the provider stopped the reply',
        interrupted: 'the provider ended the reply abnormally',
        cancelled: 'it was cancelled',
      }[res.stopReason]
      process.stderr.write(
        `${yellow('!')} Unfinished: ${why}. Continue with: sagent --resume ${session.meta.id} "continue"\n`,
      )
      process.exitCode = 4
    }
  } catch (err) {
    throw new Error(await explainModelError(err, values.model ?? session.meta.model))
  } finally {
    await mcp.close()
  }
}

function goalsFrom(file: string): GoalSpec[] {
  const input: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(input) || input.length === 0) {
    throw new UsageError(`${file} must hold a list of goals, as "sagent goals export" writes it.`)
  }
  return input.map(parseGoal)
}

async function runGoals([action, target]: string[], json: boolean): Promise<void> {
  if (action === 'export') return print(listGoals().map(goalInput))
  if (action === 'import' && target) {
    const results: Array<{ status: string; goal: string; id: string }> = []
    let hadFailure = false
    for (const spec of goalsFrom(target)) {
      if (listGoals().some((g) => sameJson(goalInput(g), goalInput(spec)))) continue
      const change = proposeGoal({ spec, actor: 'human' })
      const done = await applyChange(change.id, { confirmed: true })
      if (done.status !== 'applied') hadFailure = true
      results.push({ id: done.id, status: done.status, goal: goalText(spec) })
      if (!json) console.log(`${done.status}: ${plain(goalText(spec))}`)
    }
    if (json) print({ imported: results })
    if (hadFailure) process.exitCode = 1
    return
  }
  if (action === 'remove' && target) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new UsageError('Removing a goal needs a person at an interactive terminal.')
    }
    return confirmAndApply(proposeGoal({ id: target, spec: null, actor: 'human' }), json)
  }
  if (action) throw new UsageError('Usage: sagent goals [export | import <file> | remove <id>]')
  if (json) return print(listGoals())
  if (listGoals().length === 0)
    console.log('No goals yet. Add them in the workbench: run "sagent".')
  for (const g of listGoals()) console.log(`${g.id}  ${plain(goalText(g))}`)
}

async function runCheck(
  values: { goals?: string; connection?: string },
  json: boolean,
): Promise<void> {
  // A misspelled name is an error, and the case of a name does not matter.
  const only = values.connection ? getDriver(values.connection).id : undefined
  const goals = (values.goals ? goalsFrom(values.goals) : listGoals()).map((g) => {
    const goal: Goal = 'id' in g ? (g as Goal) : newGoal(g)
    if (!only) return goal
    const { connections } = goal.scope
    const about =
      connections.length === 0 || connections.some((c) => c.toLowerCase() === only.toLowerCase())
    return about ? { ...goal, scope: { ...goal.scope, connections: [only] } } : null
  })
  const wanted = goals.filter((g) => g !== null)
  if (wanted.length === 0) throw new UsageError('There are no goals to check.')
  await refreshOverview({ force: true, goals: wanted })
  const result = overview(wanted)
  const failures = result.failures.filter((f) => !only || f.connection === only)
  if (json) print({ goals: result.goals, failures })
  else {
    const mark = { unmet: red('✗'), unknown: yellow('?'), met: green('✓'), exempt: dim('-') }
    for (const g of result.goals) {
      const { met, unmet, unknown } = g.counts
      console.log(`\n${plain(g.text)}\n  ${met} meet it, ${unmet} do not, ${unknown} unknown`)
      if (g.buckets.length === 0) console.log(`  ${yellow('No bucket matches this goal.')}`)
      for (const b of g.buckets) {
        if (b.status === 'met') continue
        const why = b.status === 'exempt' ? (b.reason ?? '') : b.why.join(' ')
        console.log(`  ${mark[b.status]} ${plain(`${b.connection}/${b.bucket}: ${why}`)}`)
      }
    }
    for (const f of failures) console.error(`${yellow('!')} ${f.connection}: ${plain(f.error)}`)
  }
  const unread =
    failures.length > 0 || result.goals.some((g) => g.counts.unknown > 0 || g.buckets.length === 0)
  process.exitCode = result.goals.some((g) => g.counts.unmet > 0) ? 2 : unread ? 3 : 0
}

async function runUnmanaged(
  bucket: string | undefined,
  name: string | undefined,
  json: boolean,
): Promise<void> {
  const which = { connection: name ? getDriver(name).id : undefined, bucket }
  await findUnmanaged(which)
  const { running: _running, done: _done, total: _total, ...found } = unmanaged(which)
  if (bucket && !found.readAt && found.failures.length === 0) {
    throw new UsageError(`No connection shows the bucket "${bucket}".`)
  }
  const unread = [
    ...found.failures.map((f) => ({ at: f.connection, error: f.error })),
    ...found.notRead.map((f) => ({ at: `${f.connection}/${f.bucket}`, error: f.error })),
  ]
  if (unread.length > 0) process.exitCode = 3
  if (json) return print(found)
  for (const f of found.folders) {
    const until = f.until ? `to ${f.until}` : 'newest not seen'
    const mixed = f.mixed ? yellow(' also holds names without a date') : ''
    console.log(
      `${plain(`${f.connection}/${f.bucket}/${f.prefix}`)}  ${dim(`from ${f.since} ${until}`)}${mixed}`,
    )
  }
  const whole = found.partly + found.never + unread.length === 0
  if (found.folders.length === 0) {
    console.log(
      whole
        ? 'No dated folder without a rule was found.'
        : 'No dated folder without a rule was found in what could be looked at.',
    )
  }
  if (found.undated > 0) {
    console.log(dim(`${found.undated} more folders have no rule and no date in their names.`))
  }
  if (found.partly > 0) console.log(dim(`${found.partly} buckets were looked at only in part.`))
  for (const u of unread) console.error(`${yellow('!')} ${plain(`${u.at}: ${u.error}`)}`)
}

/** What `eval-access` works on, from a file or from what is piped in. */
function accessInput(file: string | undefined) {
  const where = file ?? 'the input'
  let raw = ''
  try {
    if (file || !process.stdin.isTTY) raw = readFileSync(file ?? 0, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new UsageError(`There is no file "${file}".`)
    }
    // Reading from a closed or empty input fails in some shells.
    if (file) throw err
  }
  const shape = 'It must be JSON with "request" and "state".'
  if (!raw.trim()) throw new UsageError(`${file ? `${file} is` : 'The input is'} empty. ${shape}`)
  let input: { request?: Record<string, unknown>; state?: Record<string, unknown> }
  try {
    input = JSON.parse(raw)
  } catch {
    throw new UsageError(`${where} is not JSON. ${shape}`.replace(/^the/, 'The'))
  }
  const object = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!object(input) || !object(input.request) || !object(input.state)) {
    throw new UsageError(`"request" or "state" is missing. ${shape}`)
  }
  return { request: input.request!, state: input.state! }
}

async function main(): Promise<void> {
  const { command, args, values } = parseCommandLine(process.argv.slice(2))
  if (values.version) return console.log(`sagent ${APP_VERSION}`)
  if (values.help) return console.log(HELP)
  const cwd = process.cwd()
  const mode = SAFETY_MODES.find((m) => m === (values.mode ?? 'default'))
  if (!mode) throw new UsageError(`--mode must be one of: ${SAFETY_MODES.join(', ')}`)
  const json = Boolean(values.json)

  switch (command) {
    case '':
      return runWorkbench(cwd, mode, values)
    case 'audit': {
      const failOn = values['fail-on'] === undefined ? undefined : parseFailOn(values['fail-on'])
      if (values.report !== undefined && !values.report.trim()) {
        throw new UsageError('--report needs a file name.')
      }
      const result = values.demo
        ? await runDemoAudit()
        : await runAudit(getDriver(values.connection), { bucket: args[0] })
      if (values.report) {
        writeFileSync(values.report, renderAuditHtml(result), 'utf8')
        process.stderr.write(`✓ Report written to ${values.report}\n`)
      }
      if (json) print(result)
      else console.log(formatAuditTerminal(result))
      if (failOn) process.exitCode = auditExitCode(result, failOn)
      return
    }
    case 'goals':
      return runGoals(args, json)
    case 'check':
      return runCheck(values, json)
    case 'unmanaged':
      return runUnmanaged(args[0], values.connection, json)
    case 's3':
      return runS3(args, values)
    case 'explain-url': {
      if (!args[0]) throw new UsageError('Usage: sagent explain-url "<presigned-url>"')
      const diagnosis = explainPresignedUrl(args[0])
      if (json) print(diagnosis)
      else console.log(formatPresignedReport(diagnosis))
      if (!diagnosis.valid) process.exitCode = 1
      return
    }
    case 'cost': {
      const objects = number(values.objects, 'objects', 1)
      const avgKb = number(values['avg-kb'], 'avg-kb', 0)
      if (!objects || avgKb === undefined || !values.to) {
        throw new UsageError(
          'Usage: sagent cost --objects N --avg-kb K --to STANDARD_IA [--from STANDARD] [--days 30]',
        )
      }
      const result = simulateStorageTransition({
        objectCount: objects,
        avgObjectBytes: avgKb * 1024,
        fromTier: (values.from ?? 'STANDARD').toUpperCase() as StorageTier,
        toTier: values.to.toUpperCase() as StorageTier,
        expectedRetentionDays: number(values.days, 'days', 0),
      })
      if (json) print(result)
      else console.log(formatCostTerminal(result))
      return
    }
    case 'eval-access': {
      const input = accessInput(values.input)
      return print(evaluateAccess(input.request, input.state))
    }
    case 'inspect-table': {
      if (!values.format || !values.dir) {
        throw new UsageError(
          'Usage: sagent inspect-table --format delta|iceberg|hudi --dir <folder>',
        )
      }
      const days = number(values['retention-days'], 'retention-days', 0) ?? 7
      if (!statSync(values.dir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new UsageError(`There is no folder "${values.dir}".`)
      }
      return print(inspectLocalTable(values.format, values.dir, { retentionMs: days * 864e5 }))
    }
    case 'changes': {
      if (args[0]) {
        const change = getChange(args[0])
        if (!change) throw new UsageError(`Change "${args[0]}" not found.`)
        if (json) print(changeView(change, true))
        else printChange(change, true)
        return
      }
      const found = listChanges({ limit: limitOf(values.limit) ?? 40 })
      if (json) return print(found.map((x) => changeView(x)))
      if (found.length === 0) console.log('No changes yet.')
      for (const x of found) {
        console.log(
          `${x.id}  ${x.createdAt.slice(0, 16)}  ${x.status.padEnd(11)} ${plain(whereOf(x))}  ${plain(x.title)}`,
        )
      }
      return
    }
    case 'apply':
    case 'reject':
    case 'undo': {
      if (!args[0]) throw new UsageError(`Usage: sagent ${command} <change-id>`)
      if (command === 'reject') {
        const rejected = rejectChange(args[0])
        if (json) print(changeView(rejected, true))
        else console.log(`Rejected ${rejected.id}.`)
        return
      }
      if (values.except !== undefined && !values.except.trim()) {
        throw new UsageError('--except needs the reason for the exception.')
      }
      if (values.except && values['remove-goal']) {
        throw new UsageError('Use --except or --remove-goal, not both.')
      }
      if (command === 'undo' && (!process.stdin.isTTY || !process.stderr.isTTY)) {
        throw new UsageError('Undoing a change needs a person at an interactive terminal.')
      }
      const change =
        command === 'undo'
          ? await proposeUndo(args[0], {
              actor: 'human',
              steps: stepList(values.steps, '--steps'),
              exception: values.except,
              removeGoals: values['remove-goal'],
            })
          : getChange(args[0])
      if (!change) throw new UsageError(`Change "${args[0]}" not found.`)
      if (change.status !== 'pending') {
        throw new UsageError(`This change is already ${change.status}.`)
      }
      return confirmAndApply(change, json, values.drop)
    }
    case 'setup':
      if (!(await runSetupWizard(false))) process.exitCode = 1
      return
    case 'storage':
      if (!(await runStorageSetupWizard())) process.exitCode = 1
      return
    case 'doctor':
      return runDoctor(cwd, values.model, Boolean(values.live))
    case 'skills':
      return print(listSkillSummaries(cwd))
    case 'update':
      return runSelfUpdate()
    case 'uninstall':
      runUninstall()
      return
    case 'mcp':
      if (args[0] === 'config') return printMcpConfig()
      if (args[0]) throw new UsageError(`Unknown argument "${args[0]}". Did you mean "mcp config"?`)
      return startMcpServer(cwd)
  }

  const prompt = args.join(' ').trim()
  // Pasting a presigned URL needs no model.
  if (isLikelyPresignedUrl(prompt)) {
    const diagnosis = explainPresignedUrl(prompt)
    if (json) print(diagnosis)
    else console.log(formatPresignedReport(diagnosis))
    if (!diagnosis.valid) process.exitCode = 1
    return
  }
  return runQuestion(cwd, mode, prompt, values)
}

main().catch((err) => {
  console.error(redactSecrets(err instanceof Error ? err.message : String(err)))
  const usage = err instanceof UsageError || err instanceof UnknownTierError
  if (usage) console.error('Run "sagent --help" for the commands.')
  process.exitCode = usage ? 64 : 1
})
