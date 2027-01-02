/**
 * All buckets of all connections: how much they hold, how that grows, and whether they meet the
 * goals. Reads settings and monitoring, never a listing of objects, so a bucket costs the same at any
 * size. What was read is stored, so the page has something to show before anything is read again.
 */

import { sameJson } from '../change/config.js'
import { eachLimit } from '../change/jobs.js'
import type { Change } from '../change/types.js'
import { getDriver, listConnections } from '../drivers/registry.js'
import type { BucketTotals, StorageDriver } from '../drivers/types.js'
import { waitFor } from '../engine/space.js'
import { redactSecrets } from '../safety/redact.js'
import { transact } from '../state/db.js'
import { evaluate, growthOf, isPublic } from './evaluate.js'
import { covers, exceptionsFor, goalText, withStores } from './scope.js'
import {
  factsOf,
  historyOf,
  keepFacts,
  keyOf,
  listGoals,
  loadFacts,
  placeOf,
  recordTotals,
  replaceGoal,
  type StoredFacts,
  saveFacts,
  storeOf,
  wasListed,
} from './store.js'
import type { Goal, GoalSpec, GoalStatus, Verdict } from './types.js'

const SETTINGS_FOR_MS = 3600_000
/** Providers measure sizes once a day or every few hours. */
const TOTALS_FOR_MS = 3 * 3600_000
const TOTALS_TIMEOUT_MS = 60_000
const CONNECTIONS = 4
const BUCKETS = 4

const wordsOf = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err))
const older = (at: string | undefined, ms: number) => !at || Date.now() - Date.parse(at) > ms

/** Demo data shows up only while nothing is connected, or when a goal names it. */
export function connectionsInUse(goals: GoalSpec[]): string[] {
  const all = listConnections()
  const own = all.filter((c) => !c.builtIn).map((c) => c.id)
  // Nothing saved: the AWS credentials of this computer, or the demo when there are none.
  if (own.length === 0) own.push(...[getDriver().id].filter((id) => id !== 'sandbox'))
  const demo =
    own.length === 0 ||
    goals.some((g) => g.scope.connections.some((c) => c.toLowerCase() === 'sandbox'))
  return [...own, ...(demo ? ['sandbox'] : [])]
}

export interface Progress {
  running: boolean
  startedAt?: string
  finishedAt?: string
  /** Buckets whose settings are read, and how many of them are done. */
  done: number
  total: number
}
let progress: Progress = { running: false, done: 0, total: 0 }
const failures = new Map<string, string>()
let current: Promise<void> | undefined

async function readSettings(driver: StorageDriver, facts: StoredFacts): Promise<StoredFacts> {
  const settingsAt = new Date().toISOString()
  try {
    const gov = await driver.getBucketGovernance(facts.bucket)
    // Long lists that no goal looks at.
    return {
      ...facts,
      settingsAt,
      settings: { ...gov, corsRules: [], incompleteMultiparts: [] },
    }
  } catch (err) {
    return { ...facts, settingsAt, settings: { error: wordsOf(err) } }
  }
}

/** Sizes, or newer settings, can have been stored while these settings were read. */
function saveSettings(read: StoredFacts): StoredFacts {
  return transact(() => {
    const stored = factsOf(read.place, read.bucket) ?? read
    const newer = (stored.settingsAt ?? '') > read.settingsAt!
    const facts = newer
      ? stored
      : { ...stored, settings: read.settings, settingsAt: read.settingsAt }
    saveFacts(facts)
    return facts
  })
}

async function readAllTotals(driver: StorageDriver, buckets: string[], signal?: AbortSignal) {
  const out = new Map<string, BucketTotals | { error: string }>()
  if (buckets.length === 0) return out
  if (!driver.getBucketTotals) {
    const error = 'This storage does not report the size of a bucket.'
    for (const b of buckets) out.set(b, { error })
    return out
  }
  if (driver.getManyTotals) {
    try {
      const found = await driver.getManyTotals(buckets, signal)
      for (const b of buckets) {
        const t = found.get(b)
        out.set(b, t && !(t instanceof Error) ? t : { error: wordsOf(t ?? 'No answer.') })
      }
    } catch (err) {
      for (const b of buckets) out.set(b, { error: wordsOf(err) })
    }
    return out
  }
  await eachLimit(buckets, BUCKETS, async (b) => {
    try {
      out.set(b, await waitFor(driver.getBucketTotals!(b, signal), TOTALS_TIMEOUT_MS, signal))
    } catch (err) {
      out.set(b, { error: wordsOf(err) })
    }
  })
  return out
}

function withTotals(facts: StoredFacts, history: string, t: BucketTotals | { error: string }) {
  const totalsAt = new Date().toISOString()
  if ('error' in t) {
    // The last known size is still worth more than nothing, and it carries its date.
    const kept = facts.totals && !('error' in facts.totals) ? facts.totals : t
    return { ...facts, totalsAt, totals: kept, totalsError: t.error }
  }
  recordTotals(history, facts.bucket, t)
  const own = historyOf(history, facts.bucket)
  return {
    ...facts,
    totalsAt,
    totalsError: undefined,
    totals: { ...t, trend: own.length > t.trend.length ? own : t.trend },
  }
}

const needsSettings = (goals: GoalSpec[], connection: string, bucket: string) =>
  goals.some(
    (g) =>
      g.rule.kind !== 'capacity' &&
      covers(g, connection, bucket) &&
      !exceptionsFor(g, connection, bucket).some((e) => !e.prefix),
  )

/** The buckets of a connection. Undefined when they cannot be listed and none is known by name. */
export async function listConnection(connection: string): Promise<StoredFacts[] | undefined> {
  const driver = getDriver(connection)
  const key = keyOf(connection)
  let listed: Array<{ name: string; region?: string }>
  try {
    listed = await driver.listBuckets()
    // A single-bucket connection only sees its own bucket, never the whole account.
    if (!driver.defaultBucket) {
      keepFacts(
        key,
        listed.map((b) => b.name),
      )
    }
    failures.delete(connection)
  } catch (err) {
    failures.set(connection, wordsOf(err))
    if (!driver.defaultBucket) return undefined
    listed = [{ name: driver.defaultBucket }]
  }
  const known = loadFacts(key)
  return listed.map((b): StoredFacts => {
    const facts: StoredFacts = {
      ...known.get(b.name),
      place: key,
      connection,
      bucket: b.name,
      provider: driver.provider,
      region: b.region ?? driver.region,
    }
    if (!known.has(b.name)) saveFacts(facts)
    return facts
  })
}

async function refreshConnection(
  connection: string,
  goals: GoalSpec[],
  opts: { force: boolean; signal?: AbortSignal },
) {
  const all = await listConnection(connection)
  if (!all) return
  const driver = getDriver(connection)
  const key = keyOf(connection)
  const settings = all.filter(
    (f) =>
      needsSettings(goals, connection, f.bucket) &&
      (opts.force || older(f.settingsAt, SETTINGS_FOR_MS)),
  )
  progress.total += settings.length
  const place = placeOf(connection)
  await Promise.all([
    (async () => {
      const due = all
        .filter((f) => opts.force || older(f.totalsAt, TOTALS_FOR_MS))
        .map((f) => f.bucket)
      for (const [bucket, t] of await readAllTotals(driver, due, opts.signal)) {
        transact(() => {
          const facts = factsOf(key, bucket)
          if (facts) saveFacts(withTotals(facts, place, t))
        })
      }
    })(),
    eachLimit(settings, BUCKETS, async (f) => {
      opts.signal?.throwIfAborted()
      saveSettings(await readSettings(driver, f))
      progress.done++
    }),
  ])
}

/** Reads what is old, or everything with `force`. Callers share one run. `extra`: goals not saved yet. */
export function refreshOverview(
  opts: { force?: boolean; goals?: GoalSpec[]; signal?: AbortSignal } = {},
): Promise<void> {
  if (current) {
    if (!opts.force && !opts.goals && !opts.signal) return current
    return current.then(() => {
      if (opts.signal?.aborted) return undefined
      return refreshOverview(opts)
    })
  }
  const goals = opts.goals ?? listGoals()
  progress = { running: true, startedAt: new Date().toISOString(), done: 0, total: 0 }
  current = eachLimit(connectionsInUse(goals), CONNECTIONS, (connection) =>
    refreshConnection(connection, goals, { force: opts.force ?? false, signal: opts.signal }).catch(
      (err) => void failures.set(connection, wordsOf(err)),
    ),
  )
    .then(() => undefined)
    .finally(() => {
      progress = { ...progress, running: false, finishedAt: new Date().toISOString() }
      current = undefined
    })
  return current
}

/** Reads the settings of these buckets again, for example after they were changed. */
export async function rereadBuckets(
  places: Array<{ connection: string; bucket: string }>,
): Promise<StoredFacts[]> {
  const out: StoredFacts[] = []
  await eachLimit(places, BUCKETS, async ({ connection, bucket }) => {
    const driver = getDriver(connection)
    const key = keyOf(connection)
    const facts = factsOf(key, bucket) ?? {
      place: key,
      connection,
      bucket,
      provider: driver.provider,
      region: driver.region,
    }
    // The record can carry the name of another connection to the same account.
    out.push({ ...saveSettings(await readSettings(driver, facts)), connection, bucket })
  })
  return out
}

export interface BucketRow {
  connection: string
  provider: string
  bucket: string
  region?: string
  bytes?: number
  objects?: number
  /** When the provider measured it. */
  asOf?: string
  source?: string
  growth?: { bytes: number; days: number }
  /** Why the size is missing, or not the newest. */
  sizeError?: string
}

export interface GoalResult extends Pick<Verdict, 'status' | 'notes' | 'reason'> {
  connection: string
  bucket: string
  /** Anyone can read something in it now, and the goal says nobody should. */
  publicNow?: true
  /** What is wrong, or why it is not known. */
  why: string[]
  checkedAt?: string
}

export interface GoalReport {
  goal: Goal
  text: string
  counts: Record<GoalStatus, number>
  buckets: GoalResult[]
}

export interface Overview {
  progress: Progress
  goals: GoalReport[]
  buckets: BucketRow[]
  /** Connections whose buckets could not be listed. */
  failures: Array<{ connection: string; error: string }>
  /** Every connection that was looked at has at least been listed once. */
  read: boolean
  /** The oldest reading behind what is shown. */
  readAt?: string
  demo: boolean
}

export function storedFacts(goals: GoalSpec[], only?: string): StoredFacts[] {
  return (only ? [only] : connectionsInUse(goals)).flatMap((connection) => {
    // Two connections can share an account. Each shows its own name.
    return [...loadFacts(keyOf(connection)).values()].map((f) => ({ ...f, connection }))
  })
}

/** One entry for a bucket that several connections reach: the one that says most. */
export function once<T extends { connection: string; bucket: string }>(
  rows: T[],
  vague: (row: T) => boolean,
  prefer?: (next: T, prev: T) => boolean,
): T[] {
  const stores = new Map<string, string>()
  const found = new Map<string, T>()
  for (const row of rows) {
    if (!stores.has(row.connection)) stores.set(row.connection, storeOf(row.connection))
    const id = `${stores.get(row.connection)}\0${row.bucket}`
    const other = found.get(id)
    if (!other || (vague(other) && !vague(row)) || (!vague(row) && prefer?.(row, other))) {
      found.set(id, row)
    }
  }
  return [...found.values()]
}

export function judge(goal: GoalSpec, facts: StoredFacts[]): GoalResult[] {
  const order: GoalStatus[] = ['unmet', 'unknown', 'met', 'exempt']
  const all = facts
    .filter((f) => covers(goal, f.connection, f.bucket))
    .map((f) => {
      const v = evaluate(goal, f)
      return {
        connection: f.connection,
        bucket: f.bucket,
        status: v.status,
        ...(goal.rule.kind === 'private' && isPublic(v.problems)
          ? { publicNow: true as const }
          : {}),
        why: v.status === 'unmet' ? v.problems.map((p) => p.message) : v.unknown,
        notes: v.notes,
        ...(v.reason ? { reason: v.reason } : {}),
        checkedAt: goal.rule.kind === 'capacity' ? f.totalsAt : f.settingsAt,
      }
    })
  const prefer = (next: GoalResult, prev: GoalResult) => {
    if (next.status === 'unmet' && prev.status !== 'unmet') return true
    if (prev.status === 'unmet' && next.status !== 'unmet') return false
    return (next.checkedAt ?? '') > (prev.checkedAt ?? '')
  }
  return once(all, (r) => r.status === 'unknown', prefer).sort(
    (a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) ||
      Number(Boolean(b.publicNow)) - Number(Boolean(a.publicNow)),
  )
}

export function report(goal: Goal, facts = storedFacts([goal])): GoalReport {
  const buckets = judge(goal, facts)
  const listedAny = facts.length > 0 || connectionsInUse([goal]).some((c) => wasListed(keyOf(c)))
  // A name that is gone or mistyped must not make the goal look met.
  for (const bucket of listedAny ? goal.scope.buckets : []) {
    if (
      bucket.includes('*') ||
      buckets.some((b) => b.bucket.toLowerCase() === bucket.toLowerCase())
    ) {
      continue
    }
    const connection = goal.scope.connections[0] ?? ''
    const why = ['No connection shows this bucket.']
    buckets.unshift({ connection, bucket, status: 'unknown', why, notes: [] })
  }
  const counts = { met: 0, unmet: 0, unknown: 0, exempt: 0 }
  for (const b of buckets) counts[b.status]++
  return { goal, text: goalText(goal), counts, buckets }
}

/** Goals of before this was noted get it while the connections they name are still there. */
export function noteConnections(): void {
  for (const g of listGoals()) {
    const after = withStores(g)
    if (!sameJson(after, g)) replaceGoal(g, after)
  }
}

export const listingFailed = (connection: string, err: unknown) =>
  void failures.set(connection, wordsOf(err))
export const failuresOf = (connections: string[]) =>
  connections.flatMap((connection) => {
    const error = failures.get(connection)
    return error ? [{ connection, error }] : []
  })

/** `only`: what one connection shows, also where another one reaches the same buckets. */
export function overview(goals = listGoals(), only?: string): Overview {
  const facts = storedFacts(goals, only)
  const inUse = only ? [only] : connectionsInUse(goals)
  const reports = goals.map((g) => report(g, facts))
  const times = [
    ...facts.map((f) => f.totalsAt),
    ...reports.flatMap((r) => r.buckets.map((b) => b.checkedAt)),
  ].filter((t) => t !== undefined)
  return {
    progress,
    goals: reports,
    ...(times.length > 0 ? { readAt: times.sort()[0] } : {}),
    buckets: once(facts, (f) => !f.totals || 'error' in f.totals).map((f) => {
      const t = f.totals && !('error' in f.totals) ? f.totals : undefined
      const growth = t && growthOf(t.trend)
      return {
        connection: f.connection,
        provider: f.provider,
        bucket: f.bucket,
        region: f.region,
        ...(t
          ? { bytes: t.totalBytes, objects: t.objectCount, asOf: t.asOf, source: t.source }
          : {}),
        ...(growth ? { growth } : {}),
        ...(f.totalsError ? { sizeError: f.totalsError } : {}),
      }
    }),
    failures: failuresOf(inUse),
    read: facts.length > 0 || Boolean(progress.finishedAt),
    demo: inUse.length === 1 && inUse[0] === 'sandbox',
  }
}

/** Buckets that are known by now, for the text a person confirms. */
export function affected(goal: GoalSpec): GoalResult[] {
  return judge(goal, storedFacts([goal]))
}

/**
 * How large the buckets of an applied change were then and are now. Only two measurements: other
 * things can have changed the size too.
 */
export function sizesSince(change: Change) {
  const at = change.receipt?.finishedAt
  if (!at || change.op.kind === 'goal') return []
  const units = change.op.kind === 'plan' ? change.op.steps : [change]
  const places = new Map(
    units
      .filter((u) => u.op.kind === 'config' && u.op.section === 'lifecycle')
      .map((u) => [JSON.stringify([u.connectionId, u.bucket]), u]),
  )
  return [...places.values()].flatMap(({ connectionId, bucket }) => {
    const history = historyOf(placeOf(connectionId), bucket)
    const before = history.filter((p) => p.date <= at.slice(0, 10)).at(-1)
    const now = history.at(-1)
    return before && now && now.date > before.date
      ? [{ connection: connectionId, bucket, before, now }]
      : []
  })
}
