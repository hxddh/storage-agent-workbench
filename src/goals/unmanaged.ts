/**
 * Data that keeps piling up although nobody has decided how long to keep it: folders with dates in
 * their names that neither a lifecycle rule nor a goal covers. Read only when somebody asks, then
 * stored, so the first page can show it. Rules and goals are compared again each time it is shown.
 */
import { eachLimit } from '../change/jobs.js'
import { getDriver } from '../drivers/registry.js'
import type { LifecycleRuleView } from '../drivers/types.js'
import { type DatedFolder, findDatedFolders } from '../engine/dated-folders.js'
import { waitFor } from '../engine/space.js'
import { redactSecrets } from '../safety/redact.js'
import { certain, deletesUnseen, perPrefix } from './evaluate.js'
import { exceptionsAt } from './guard.js'
import {
  connectionsInUse,
  failuresOf,
  listConnection,
  listingFailed,
  once,
  rereadBuckets,
  storedFacts,
} from './overview.js'
import { prefixesOf } from './scope.js'
import {
  dismissals,
  factsOf,
  keyOf,
  listGoals,
  placeOf,
  type StoredFacts,
  saveFacts,
  storeOf,
} from './store.js'
import type { GoalSpec } from './types.js'

const BUCKETS = 4
const SETTINGS_TIMEOUT_MS = 60_000
const LISTING_TIMEOUT_MS = 30_000

/**
 * A rule that deletes or moves what is under the prefix. One with a filter counts too, because
 * somebody decided, but not when it is about the whole bucket: *.tmp says nothing about logs.
 */
const looksAfter = (rules: LifecycleRuleView[], prefix: string) =>
  rules
    .flatMap(perPrefix)
    .some(
      (r) =>
        r.status === 'Enabled' &&
        prefix.startsWith(r.prefix ?? '') &&
        (r.prefix || certain(r)) &&
        (r.expirationDays !== undefined || r.transitions?.length || deletesUnseen(r)),
    )

/** A goal for the folder. Where it makes an exception, nobody looks after the data either. */
const decided = (goals: GoalSpec[], { connection, bucket }: StoredFacts, prefix: string) =>
  goals.some(
    (g) =>
      // "Keep for at least" says nothing about when the data goes.
      (g.rule.kind === 'tiering' || (g.rule.kind === 'retention' && g.rule.deleteAfterDays)) &&
      prefixesOf(g).some((p) => prefix.startsWith(p)) &&
      exceptionsAt(g, { connection, bucket })?.every((e) => !prefix.startsWith(e.prefix ?? '')),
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

/** False when it failed, so that another connection to the same bucket can be tried. */
async function look(facts: StoredFacts, goals: GoalSpec[], signal?: AbortSignal): Promise<boolean> {
  const { connection, bucket } = facts
  const at = new Date().toISOString()
  const keep = (dated: NonNullable<StoredFacts['dated']>) => {
    // Sizes or settings can have been stored in the meantime, or the connection may have been removed.
    try {
      const stored = factsOf(keyOf(connection), bucket)
      if (stored) saveFacts({ ...stored, dated })
    } catch {
      // Connection was removed mid-scan; ignore safely.
    }
  }
  try {
    const [now] = await waitFor(
      rereadBuckets([{ connection, bucket }]),
      SETTINGS_TIMEOUT_MS,
      signal,
    )
    const rules = rulesOf(now!)
    if (!Array.isArray(rules)) throw new Error(rules.error)
    keep({
      at,
      ...(await findDatedFolders(getDriver(connection), bucket, {
        managed: (p) => looksAfter(rules, p) || decided(goals, now!, p),
        signal,
      })),
    })
    return true
  } catch (err) {
    if (signal?.aborted) return true
    keep({ at, error: redactSecrets(err instanceof Error ? err.message : String(err)) })
    return false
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
  once(allFacts(goals, which), (f) => !f.dated || 'error' in f.dated)
const allFacts = (goals: GoalSpec[], which: Which) =>
  storedFacts(goals, which.connection).filter(chosen(which))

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
      async (connection) => {
        try {
          await waitFor(listConnection(connection), LISTING_TIMEOUT_MS, which.signal)
        } catch (err) {
          // One connection that does not work does not stop the others.
          if (!which.signal?.aborted) listingFailed(connection, err)
        }
      },
    )
    const facts = factsFor(goals, which)
    total += facts.length
    await eachLimit(facts, BUCKETS, async (f) => {
      if (which.signal?.aborted) return
      const store = storeOf(f.connection)
      const twins = allFacts(goals, which).filter(
        (t) =>
          t.bucket === f.bucket && t.connection !== f.connection && storeOf(t.connection) === store,
      )
      for (const one of [f, ...twins]) if (await look(one, goals, which.signal)) break
      done++
    })
  } finally {
    runs--
  }
}

export interface UnmanagedFolder extends Omit<DatedFolder, 'start'> {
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
          ({ prefix, start = prefix }) =>
            !(Array.isArray(rules) && looksAfter(rules, start)) &&
            !decided(goals, f, start) &&
            !hidden.get(connection)!.has(`${bucket}\0${dismissCode(prefix)}`),
        )
        .map(({ start: _start, ...d }) => ({ connection, bucket, ...d })),
    )
  }
  out.folders.sort((a, b) => a.since.localeCompare(b.since))
  return out
}
