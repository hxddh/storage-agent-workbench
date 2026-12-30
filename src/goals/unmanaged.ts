/**
 * Data that keeps piling up although nobody has decided how long to keep it: folders with dates in
 * their names that neither a lifecycle rule nor a goal covers. Read only when somebody asks, then
 * stored, so the first page can show it. Rules and goals are compared again each time it is shown.
 */
import { eachLimit } from '../change/jobs.js'
import { getDriver } from '../drivers/registry.js'
import type { LifecycleRuleView } from '../drivers/types.js'
import { type DatedFolder, findDatedFolders } from '../engine/dated-folders.js'
import { redactSecrets } from '../safety/redact.js'
import { deletesUnseen, perPrefix } from './evaluate.js'
import {
  connectionsInUse,
  failuresOf,
  listConnection,
  once,
  rereadBuckets,
  storedFacts,
} from './overview.js'
import { covers, prefixesOf } from './scope.js'
import {
  dismissals,
  factsOf,
  keyOf,
  listGoals,
  placeOf,
  type StoredFacts,
  saveFacts,
} from './store.js'
import type { GoalSpec } from './types.js'

const BUCKETS = 4

/** A rule that deletes or moves everything under the prefix, even one with a filter: somebody decided. */
const looksAfter = (rules: LifecycleRuleView[], prefix: string) =>
  rules
    .flatMap(perPrefix)
    .some(
      (r) =>
        r.status === 'Enabled' &&
        prefix.startsWith(r.prefix ?? '') &&
        (r.expirationDays !== undefined || r.transitions?.length || deletesUnseen(r)),
    )

const decided = (goals: GoalSpec[], f: StoredFacts, prefix: string) =>
  goals.some(
    (g) =>
      (g.rule.kind === 'retention' || g.rule.kind === 'tiering') &&
      covers(g, f.connection, f.bucket) &&
      prefixesOf(g).some((p) => prefix.startsWith(p)),
  )

const rulesOf = (f: StoredFacts): LifecycleRuleView[] | { error: string } => {
  const s = f.settings
  if (!s) return { error: 'Not checked yet.' }
  if ('error' in s) return s
  if (s.unsupportedSections?.includes('lifecycle')) {
    return { error: 'This storage does not show its lifecycle rules.' }
  }
  if (s.unreadableSections?.includes('lifecycle')) return { error: 'Could not be read: lifecycle.' }
  return s.lifecycleRules
}

let runs = 0
let done = 0
let total = 0

async function look(facts: StoredFacts, goals: GoalSpec[], signal?: AbortSignal) {
  const { connection, bucket } = facts
  const at = new Date().toISOString()
  const keep = (dated: NonNullable<StoredFacts['dated']>) => {
    // Sizes or settings can have been stored in the meantime.
    const stored = factsOf(keyOf(connection), bucket)
    if (stored) saveFacts({ ...stored, dated })
  }
  try {
    const [now] = await rereadBuckets([{ connection, bucket }])
    const rules = rulesOf(now!)
    if (!Array.isArray(rules)) throw new Error(rules.error)
    keep({
      at,
      ...(await findDatedFolders(getDriver(connection), bucket, {
        managed: (p) => looksAfter(rules, p) || decided(goals, now!, p),
        signal,
      })),
    })
  } catch (err) {
    if (signal?.aborted) return
    keep({ at, error: redactSecrets(err instanceof Error ? err.message : String(err)) })
  }
}

interface Which {
  connection?: string
  bucket?: string
  buckets?: Array<{ connection: string; bucket: string }>
}
const chosen = (which: Which) => (f: { connection: string; bucket: string }) =>
  (!which.connection || f.connection.toLowerCase() === which.connection.toLowerCase()) &&
  (!which.bucket || f.bucket === which.bucket) &&
  (!which.buckets ||
    which.buckets.some(
      (b) => b.bucket === f.bucket && b.connection.toLowerCase() === f.connection.toLowerCase(),
    ))

/** Everything that is known, narrowed first, so that a chosen connection is not hidden by its twin. */
const factsFor = (goals: GoalSpec[], which: Which) =>
  once(storedFacts(goals, which.connection).filter(chosen(which)), (f) => !f.dated)

/** Looks into these buckets, or all. Buckets that `signal` cuts off keep what was known before. */
export async function findUnmanaged(which: Which & { signal?: AbortSignal } = {}): Promise<void> {
  if (runs++ === 0) {
    done = 0
    total = 0
  }
  try {
    const goals = listGoals()
    await eachLimit(
      which.connection ? [which.connection] : connectionsInUse(goals),
      BUCKETS,
      async (connection) => void (await listConnection(connection)),
    )
    const facts = factsFor(goals, which)
    total += facts.length
    await eachLimit(facts, BUCKETS, async (f) => {
      if (which.signal?.aborted) return
      await look(f, goals, which.signal)
      done++
    })
  } finally {
    runs--
  }
}

export interface UnmanagedFolder extends DatedFolder {
  connection: string
  bucket: string
}
export interface Unmanaged {
  running: boolean
  done: number
  total: number
  /** The oldest look behind what is shown. */
  readAt?: string
  folders: UnmanagedFolder[]
  /** Folders without a rule whose names carry no date: nothing is known about them. */
  undated: number
  /** Buckets of which only a part was looked at. */
  partly: number
  notRead: Array<{ connection: string; bucket: string; error: string }>
  /** Buckets nobody has looked into yet. */
  never: number
  /** Connections whose buckets could not be listed. */
  failures: Array<{ connection: string; error: string }>
}

export const dismissCode = (prefix: string) => `unmanaged:${prefix}`

export function unmanaged(which: Which = {}): Unmanaged {
  const goals = listGoals()
  const out: Unmanaged = {
    running: runs > 0,
    done,
    total,
    folders: [],
    undated: 0,
    partly: 0,
    notRead: [],
    never: 0,
    failures: failuresOf(which.connection ? [which.connection] : connectionsInUse(goals)),
  }
  const hidden = new Map<string, Set<string>>()
  for (const f of factsFor(goals, which)) {
    const { connection, bucket, dated } = f
    if (!dated) {
      out.never++
      continue
    }
    if (!out.readAt || dated.at < out.readAt) out.readAt = dated.at
    if ('error' in dated) {
      out.notRead.push({ connection, bucket, error: dated.error })
      continue
    }
    if (dated.notRead > 0 || dated.moreAtTop) out.partly++
    out.undated += dated.undated
    if (!hidden.has(connection)) hidden.set(connection, dismissals(placeOf(connection)))
    const rules = rulesOf(f)
    out.folders.push(
      ...dated.folders
        .filter(
          ({ prefix }) =>
            !(Array.isArray(rules) && looksAfter(rules, prefix)) &&
            !decided(goals, f, prefix) &&
            !hidden.get(connection)!.has(`${bucket}\0${dismissCode(prefix)}`),
        )
        .map((d) => ({ connection, bucket, ...d })),
    )
  }
  out.folders.sort((a, b) => a.since.localeCompare(b.since))
  return out
}
