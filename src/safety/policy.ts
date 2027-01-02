/** Who may do what in an agent turn: reads run, everything else waits for a person. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChangeView } from '../change/kernel.js'
import { connectionTarget, getDriver, listConnections, storeOf } from '../drivers/registry.js'
import { goalInput } from '../goals/input.js'
import { getGoal } from '../goals/store.js'
import { getHomeDir } from '../state/db.js'
import { expandUserPath, realPath } from './redact.js'

/** `plan`: the agent reads and prepares changes, but nothing is applied during the turn. */
export type SafetyMode = 'default' | 'plan'
export const SAFETY_MODES = ['default', 'plan'] as const satisfies readonly SafetyMode[]

/** `dismissed`: nobody answered, because the page went away or the turn was cancelled. */
export type ApprovalDecision = 'allow-once' | 'allow-session' | 'deny' | 'dismissed'
/** `drop`: plan steps the person took out, by index. */
export type ApprovalAnswer = ApprovalDecision | { decision: ApprovalDecision; drop?: number[] }

export interface ApprovalRequest {
  id: string
  tool: string
  reason: string
  /** The complete call or diff. Never cut without saying so. */
  preview: string
  /** Whether "allow for this session" may be offered. Never for cloud changes. */
  sessionGrant: boolean
  change?: ChangeView
}

export type ApprovalPrompter = (req: ApprovalRequest) => Promise<ApprovalAnswer>

export class DeniedError extends Error {}

/**
 * `policy.json` in the home directory: `{ "deny": ["regex", ...] }`, matched against
 * `<tool> <full JSON input>`. A file that cannot be understood is an error, because skipping it
 * would silently lift the user's own rules.
 */
export function loadDenyRules(): RegExp[] {
  const path = join(getHomeDir(), 'policy.json')
  // lstat, so a link to a missing file is an error and not "no rules".
  if (!lstatSync(path, { throwIfNoEntry: false })) return []
  const fail = (why: string): never => {
    throw new Error(
      `${path} is not valid (${why}). Fix or remove it; the agent stays off until then.`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('not an object')
  const unknown = Object.keys(parsed).filter((k) => k !== 'deny')
  if (unknown.length > 0) return fail(`unsupported key "${unknown[0]}"; only "deny" is supported`)
  const deny = 'deny' in parsed ? parsed.deny : []
  if (!Array.isArray(deny) || deny.some((r) => typeof r !== 'string' || !r)) {
    return fail('"deny" must be a list of regular expressions')
  }
  return deny.map((rule: string) => {
    try {
      return new RegExp(rule, 'i')
    } catch (err) {
      return fail(err instanceof Error ? err.message : `bad pattern "${rule}"`)
    }
  })
}

/** A local path as written, as a full path, and where its links lead. */
function pathSpellings(input: unknown, cwd: string): unknown[] {
  const path = input && typeof input === 'object' && 'path' in input ? input.path : undefined
  if (typeof path !== 'string' || !path) return []
  const full = expandUserPath(path, cwd)
  return [...new Set([full, realPath(full)])].map((p) => ({ ...(input as object), path: p }))
}

/** Numbers of AWS accounts by access key, and when AWS last did not say. */
const awsAccounts = new Map<string, { number?: string; at: number }>()
const ASK_AGAIN_MS = 5 * 60_000

/** Asks AWS whose keys these are, so that a rule about one connection holds for another key too. */
export async function learnAccounts(rules: RegExp[]): Promise<void> {
  if (rules.length === 0) return
  const unknown = listConnections().flatMap(({ id, provider }) => {
    if (provider !== 'aws') return []
    try {
      const key = connectionTarget(id).account
      const had = awsAccounts.get(key)
      return had?.number || (had && Date.now() - had.at < ASK_AGAIN_MS) ? [] : [{ id, key }]
    } catch {
      return []
    }
  })
  await Promise.all(
    unknown.map(async ({ id, key }) => {
      const number = await Promise.resolve()
        .then(() => getDriver(id).accountId?.())
        .catch(() => undefined)
      awsAccounts.set(key, { number, at: Date.now() })
    }),
  )
}

/** The input as sent, and with the connection it really resolves to, so leaving it out changes nothing. */
function spellings(input: unknown): unknown[] {
  if (!input || typeof input !== 'object' || !('bucket' in input || 'operation' in input)) {
    return [input ?? {}]
  }
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) rest[k] = typeof v === 'string' ? v.trim() : v
  const rawConn = String(rest.connection || '')
  const rawDestConn = String(rest.destConnection || '')
  const real: Record<string, string> = {}
  for (const [field, raw] of [
    ['connection', rawConn],
    ['destConnection', rawDestConn || rawConn],
  ] as const) {
    if (field === 'destConnection' && !rest.destBucket) continue
    try {
      real[field] = getDriver(raw).id
    } catch {
      // No such connection: the call itself will fail.
    }
    delete rest[field]
  }
  const out: unknown[] = [input, { ...real, ...rest }, { ...rest, ...real }]
  // Expand sibling connections pointing to the same canonical store so connection-alias bypasses are caught.
  if (real.connection || real.destConnection) {
    try {
      const conns = listConnections().filter((c) => !c.builtIn)
      // The same account at the same store. Another one there is somebody else's, also when both are AWS.
      const placeOf = (id: string) => {
        const key = connectionTarget(id).account
        return `${storeOf(id)} ${awsAccounts.get(key)?.number ?? key}`
      }
      const byStore = (id: string) => {
        const hit = conns.find((c) => c.id.toLowerCase() === id.toLowerCase())
        if (!hit) return []
        const place = placeOf(hit.id)
        return conns.filter((c) => c.id !== hit.id && placeOf(c.id) === place).map((c) => c.id)
      }
      if (real.connection) {
        for (const alias of byStore(real.connection)) {
          out.push({ ...real, connection: alias, ...rest }, { ...rest, ...real, connection: alias })
        }
      }
      if (real.destConnection) {
        for (const alias of byStore(real.destConnection)) {
          out.push(
            { ...real, destConnection: alias, ...rest },
            { ...rest, ...real, destConnection: alias },
          )
        }
      }
    } catch {
      // Ignore connection listing errors during deny spelling expansion
    }
  }
  return out
}

/** A goal is also judged by the one it replaces, and by every connection it is about. */
function goalSpellings(input: unknown): unknown[] {
  if (!input || typeof input !== 'object') return [input ?? {}]
  const { goalId, exceptions: _e, ...now } = input as Record<string, unknown>
  const before = typeof goalId === 'string' ? getGoal(goalId.trim()) : null
  const about = [now, ...(before ? [goalInput(before)] : [])] as Array<Record<string, unknown>>
  return [
    input,
    ...about.flatMap((goal) => {
      const named = Array.isArray(goal.connections) ? goal.connections : []
      const all = listConnections()
        .filter((c) => !c.builtIn)
        .map((c) => c.id)
      const connections = named.length > 0 ? named : all
      const buckets = Array.isArray(goal.buckets) && goal.buckets.length > 0 ? goal.buckets : ['*']
      return [
        goal,
        ...connections.flatMap((c) => {
          const connection = all.find((id) => id.toLowerCase() === String(c).toLowerCase()) ?? c
          return buckets.flatMap((bucket) => [
            { ...goal, connection, bucket },
            { connection, bucket, ...goal },
          ])
        }),
      ]
    }),
  ]
}

/**
 * For reads about every connection: what a rule keeps out of the answer. A rule about any of these
 * operations holds, because the answer says the same as they would. Undefined when there is no rule.
 */
export function bucketFilter(rules: RegExp[], ...operations: string[]): BucketFilter | undefined {
  if (rules.length === 0) return undefined
  // The input is spelled out once for each connection, with marks where the bucket and key go.
  const [BUCKET, KEY] = ['\u0001', '\u0002']
  const inside = (text: string) => JSON.stringify(text).slice(1, -1)
  const [bucketMark, keyMark] = [inside(BUCKET), inside(KEY)]
  const hit = (text: string) => rules.some((r) => r.test(text))
  const spelled = new Map<string, { bucket: string[]; key: string[] }>()
  const textsFor = (connection: string) => {
    let texts = spelled.get(connection)
    if (!texts) {
      const say = (more: object) =>
        operations.flatMap((operation) =>
          spellings({ operation, connection, bucket: BUCKET, ...more }).map(
            (x) => `inspect_storage ${JSON.stringify(x)}`,
          ),
        )
      texts = { bucket: say({}), key: [...say({ prefix: KEY }), ...say({ key: KEY })] }
      spelled.set(connection, texts)
    }
    return texts
  }
  const known = new Map<string, boolean>()
  return (connection, bucket, key) => {
    const texts = textsFor(connection)
    const id = JSON.stringify([connection, bucket])
    const named = (text: string) => text.replaceAll(bucketMark, () => inside(bucket))
    let open = known.get(id)
    if (open === undefined) {
      open = !texts.bucket.some((t) => hit(named(t)))
      known.set(id, open)
    }
    if (!open || key === undefined) return open
    // The object itself, and each folder it is in.
    const folders = [...key.matchAll(/\//g)].map((m) => key.slice(0, m.index + 1))
    return ![key, ...folders].some((k) =>
      texts.key.some((t) => hit(named(t).replaceAll(keyMark, () => inside(k)))),
    )
  }
}
export type BucketFilter = (connection: string, bucket: string, key?: string) => boolean
/** The filter for an answer that says what these operations would. */
export type FilterFor = (...operations: string[]) => BucketFilter | undefined

/** Reads that are about every connection when they name none. Their answers are filtered instead. */
export const WIDE = ['query', 'unmanaged', 'changes']
const isWide = (tool: string, input: unknown) => {
  const { operation, connection } = (input ?? {}) as Record<string, unknown>
  return tool === 'inspect_storage' && WIDE.includes(String(operation)) && !connection
}

export function assertAllowed(
  rules: RegExp[],
  tool: string,
  input: unknown,
  cwd = process.cwd(),
): void {
  if (rules.length === 0) return
  // Each step of a plan is judged alone, as if it had been proposed alone. The goal is only prose.
  const steps = tool === 'propose_change' && (input as { steps?: unknown } | null)?.steps
  const parts = Array.isArray(steps) ? steps : [input]
  const spelled = isWide(tool, input)
    ? (x: unknown) => [x]
    : tool === 'propose_goal'
      ? goalSpellings
      : spellings
  const all = parts.flatMap((p) => [p, ...pathSpellings(p, cwd)])
  const texts = all.flatMap(spelled).map((x) => `${tool} ${JSON.stringify(x)}`)
  const rule = rules.find((r) => texts.some((text) => r.test(text)))
  if (rule) throw new DeniedError(`Blocked by your deny rule ${rule} in policy.json.`)
}

export class PermissionGate {
  private readonly deny = loadDenyRules()

  constructor(
    readonly mode: SafetyMode,
    private readonly prompter?: ApprovalPrompter,
    /** External tools and local folders the person allowed for this session. */
    private readonly granted = new Set<string>(),
  ) {}

  learnAccounts = (): Promise<void> => learnAccounts(this.deny)

  assertAllowed(tool: string, input: unknown, cwd?: string): void {
    assertAllowed(this.deny, tool, input, cwd)
  }

  bucketFilter: FilterFor = (...operations) => bucketFilter(this.deny, ...operations)

  /** Ask a person about one cloud change. `later`: nobody can answer now, so it stays pending. */
  async askChange(
    change: ChangeView,
  ): Promise<{ answer: 'yes' | 'no' | 'later'; drop?: number[] }> {
    if (this.mode === 'plan' || !this.prompter) return { answer: 'later' }
    const { decision, drop } = await this.ask({
      id: `ap_${randomUUID()}`,
      tool: 'propose_change',
      reason: change.title,
      preview: change.diff,
      sessionGrant: false,
      change,
    })
    if (decision === 'dismissed') return { answer: 'later' }
    return decision === 'deny' ? { answer: 'no' } : { answer: 'yes', drop }
  }

  private async ask(
    req: ApprovalRequest,
  ): Promise<{ decision: ApprovalDecision; drop?: number[] }> {
    const answer = await this.prompter!(req)
    return typeof answer === 'string' ? { decision: answer } : answer
  }

  /** Ask before reading a local file outside the project. Allowed for a session: that folder. */
  async askRead(folder: string, path: string): Promise<void> {
    const key = `read_file ${folder}`
    if (this.granted.has(key)) return
    const reason = `Read a local file outside the project: ${path}`
    if (!this.prompter) {
      throw new DeniedError(`${reason}: this needs a person's approval, and nobody can be asked.`)
    }
    const { decision } = await this.ask({
      id: `ap_${randomUUID()}`,
      tool: 'read_file',
      reason,
      preview: `File: ${path}\nFolder: ${folder}\nIts text goes to the AI model. "For this session" allows this folder.`,
      sessionGrant: true,
    })
    if (decision === 'deny') throw new DeniedError(`The user declined: ${reason}`)
    if (decision === 'dismissed') throw new DeniedError(`Nobody answered: ${reason}`)
    if (decision === 'allow-session') this.granted.add(key)
  }

  /** Ask before an external MCP tool that is not declared read-only. */
  async askTool(req: { tool: string; input: unknown; reason: string; destructive: boolean }) {
    if (this.mode === 'plan') {
      throw new DeniedError(`${req.reason}: not available in plan mode, because it may write.`)
    }
    if (!req.destructive && this.granted.has(req.tool)) return
    if (!this.prompter) {
      throw new DeniedError(
        `${req.reason}: this needs a person's approval, and nobody can be asked.`,
      )
    }
    const { decision } = await this.ask({
      id: `ap_${randomUUID()}`,
      tool: req.tool,
      reason: req.reason,
      preview: JSON.stringify(req.input, null, 2),
      sessionGrant: !req.destructive,
    })
    if (decision === 'deny') throw new DeniedError(`The user declined: ${req.reason}`)
    if (decision === 'dismissed') throw new DeniedError(`Nobody answered: ${req.reason}`)
    if (decision === 'allow-session' && !req.destructive) this.granted.add(req.tool)
  }
}
