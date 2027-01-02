/**
 * What happened to the buckets since a person last looked: settings that were changed somewhere else,
 * buckets that are new or gone, sizes that jumped, and rules made here that seem to have no effect.
 * Nothing is read here. Something stays until it is put back or the person says that it is fine.
 */
import { createHash } from 'node:crypto'
import { canWriteSection, lifecycleFields, sameJson } from '../change/config.js'
import { changesRemoving, changesSince } from '../change/store.js'
import type { Change, ConfigSection, ConfigValues, SingleOp, StepImpact } from '../change/types.js'
import { getDriver, listConnections } from '../drivers/registry.js'
import type { BucketGovernance } from '../drivers/types.js'
import { transact } from '../state/db.js'
import { connectionsInUse, once, seenBefore, storedFacts } from './overview.js'
import { bytesText } from './scope.js'
import { differences, isOpen, seenWithOwn, sizeDifference, stateOf, takeOver } from './seen.js'
import {
  dismiss,
  dismissals,
  factsOf,
  goneFrom,
  historyOf,
  keyOf,
  listGoals,
  placeOf,
  type StoredFacts,
  saveFacts,
  saveGone,
  storeOf,
} from './store.js'

const DAY = 86_400_000
/** Providers run their rules once a day, and measure later. */
const WAIT_DAYS = 7
/** After that, so much else happened that two sizes say nothing. */
const LOOK_BACK_DAYS = 60
/** Rules that were made here delete more for some time. */
const OWN_CLEANUP_DAYS = 30

export interface NewsItem {
  kind: 'setting' | 'new' | 'gone' | 'size' | 'effect'
  text: string
  urgent?: true
  section?: ConfigSection
  /** The change made here that it is about. */
  change?: string
}
export interface BucketNews {
  /** Changes with what it says, so that nobody agrees to something they did not see. */
  id: string
  connection: string
  bucket: string
  /** When it was last as the person knew it. */
  since?: string
  urgent: boolean
  publicNow?: true
  items: NewsItem[]
  /** Settings that can be put back as they were. */
  back: ConfigSection[]
}

// ---------------------------------------------------------------- did it work

export interface Effect {
  connection: string
  bucket: string
  before: { date: string; bytes: number }
  now: { date: string; bytes: number }
  /** What the rule was to delete at once, when that was counted. */
  expected?: NonNullable<StepImpact['removes']>
  /**
   * `waiting`: too early to tell. `unseen`: the size did not fall by even half of it. Absent when only
   * an upper limit was known, or nothing.
   */
  result?: 'seen' | 'unseen' | 'waiting'
}

interface Ran {
  connectionId: string
  bucket: string
  op: SingleOp
  impact?: StepImpact
  status: string
  undoneBy?: string
  receipt?: Change['receipt']
}
const unitsOf = (c: Change): Ran[] =>
  c.op.kind === 'goal' ? [] : c.op.kind === 'plan' ? c.op.steps : [{ ...c, op: c.op }]

function effectOf(u: Ran, finishedAt: string): Effect | undefined {
  const history = historyOf(placeOf(u.connectionId), u.bucket)
  const at = finishedAt.slice(0, 10)
  const before = history.filter((p) => p.date <= at).at(-1)
  const now = history.at(-1)
  if (!before || !now || now.date <= before.date) return undefined
  const removes = u.impact?.removes
  const expected = removes && removes.bytes > 0 ? removes : undefined
  const days = (Date.parse(now.date) - Date.parse(at)) / DAY
  const fell = before.bytes - now.bytes
  return {
    connection: u.connectionId,
    bucket: u.bucket,
    before,
    now,
    ...(expected ? { expected } : {}),
    ...(expected && expected.bound !== 'atMost'
      ? {
          result: fell >= expected.bytes / 2 ? 'seen' : days < WAIT_DAYS ? 'waiting' : 'unseen',
        }
      : {}),
  }
}

/**
 * How large the buckets of an applied change were then and are now. Only two measurements: other
 * things can have changed the size too.
 */
export function effectsOf(change: Change): Effect[] {
  const at = change.receipt?.finishedAt
  if (!at) return []
  const places = new Map(
    unitsOf(change)
      .filter(
        (u) =>
          u.op.kind === 'config' &&
          u.op.section === 'lifecycle' &&
          (change.op.kind !== 'plan' || u.status === 'applied'),
      )
      .map((u) => [JSON.stringify([u.connectionId, u.bucket]), u]),
  )
  return [...places.values()].flatMap((u) => effectOf(u, at) ?? [])
}

/** The rules that the change added are still there, so they should have worked. */
function stillThere(u: Ran, f: StoredFacts | undefined): boolean {
  if (u.op.kind !== 'config' || !f?.settings || 'error' in f.settings) return false
  const plain = lifecycleFields
  const rules = (v: unknown) => (v as ConfigValues['lifecycle']).rules
  const before = rules(u.op.before)
  const now = f.settings.lifecycleRules
  return rules(u.op.after)
    .filter((r) => r.expirationDays && !before.some((b) => sameJson(plain(b), plain(r))))
    .every((r) => now.some((n) => sameJson(plain(n), plain(r))))
}

const effectCode = (change: string) => `effect:${change}`

function withoutEffect(known: (connection: string) => boolean) {
  const since = new Date(Date.now() - LOOK_BACK_DAYS * DAY).toISOString()
  return changesRemoving(since).flatMap((change) => {
    const at = change.receipt?.finishedAt
    if (!at || change.undoneBy) return []
    return unitsOf(change).flatMap((u) => {
      if (u.undoneBy || u.status !== (change.op.kind === 'plan' ? 'applied' : change.status))
        return []
      if (!u.impact?.removes || !known(u.connectionId)) return []
      const effect = effectOf(u, at)
      if (effect?.result !== 'unseen') return []
      const facts = factsOf(keyOf(u.connectionId), u.bucket)
      if (!stillThere(u, facts)) return []
      if (dismissals(placeOf(u.connectionId)).has(`${u.bucket}\0${effectCode(change.id)}`))
        return []
      const { before, now, expected } = effect
      const kept =
        facts?.settings && !('error' in facts.settings) && facts.settings.versioning !== 'Disabled'
      const item: NewsItem = {
        kind: 'effect',
        change: change.id,
        text: `The rule made here on ${at.slice(0, 10)} was to delete ${bytesText(expected!.bytes)}, but the size went from ${bytesText(before.bytes)} to ${bytesText(now.bytes)}. ${
          kept
            ? 'The bucket keeps old versions, so what is deleted still takes space until those go too.'
            : 'New data can hide it.'
        }`,
      }
      return [{ connection: u.connectionId, bucket: u.bucket, item }]
    })
  })
}

// ---------------------------------------------------------------- the list

/** Other names for the same bucket: one look at it is enough. */
const sameBucket = (connection: string, bucket: string): string[] => {
  const store = storeOf(connection)
  const all = listConnections().map((c) => c.id)
  return [...new Set([connection, ...all.filter((id) => storeOf(id) === store)])].filter((id) =>
    factsOf(keyOf(id), bucket),
  )
}

/** How many bytes this step can have removed from its bucket. Infinity: a new rule that nobody counted. */
function removedBy({ op, impact }: Ran): number {
  if (op.kind === 'delete' || op.kind === 'move') {
    return op.items.reduce((n, i) => n + (i.size ?? 0), 0)
  }
  if (op.kind !== 'config' || op.section !== 'lifecycle') return 0
  const deleting = (v: unknown) =>
    ((v as ConfigValues['lifecycle'] | null)?.rules ?? []).filter(
      (r) => r.status === 'Enabled' && (r.expirationDays || r.noncurrentExpirationDays),
    )
  const before = deleting(op.before).map(lifecycleFields)
  const added = deleting(op.after).filter(
    (r) => !before.some((b) => sameJson(b, lifecycleFields(r))),
  )
  if (added.length === 0) return 0
  // A rule goes on deleting, and what it was to delete at once is only its first day.
  return impact?.removes && !added.some((r) => r.noncurrentExpirationDays)
    ? impact.removes.bytes * 2
    : Infinity
}

/** What was done here not long before removed most of what is gone, so it is the likely reason. */
function ownCleanup(f: StoredFacts): Partial<NewsItem> {
  const size = f.totals && !('error' in f.totals) ? sizeDifference(f.seen, f.totals) : undefined
  const since = Date.parse(f.seen?.bytesAt ?? '')
  if (!size || Number.isNaN(since)) return {}
  const store = storeOf(f.connection)
  const lost = (f.seen?.bytes ?? 0) - (f.totals as { totalBytes: number }).totalBytes
  let explained = 0
  let own: Change | undefined
  for (const c of changesSince(new Date(since - OWN_CLEANUP_DAYS * DAY).toISOString())) {
    for (const u of unitsOf(c)) {
      if (u.bucket !== f.bucket || (c.op.kind === 'plan' && u.status !== 'applied')) continue
      try {
        if (storeOf(u.connectionId) !== store) continue
      } catch {
        continue
      }
      const bytes = removedBy(u)
      if (bytes > 0) own ??= c
      explained += bytes
    }
  }
  if (!own || explained < lost / 2) return {}
  return {
    urgent: undefined,
    change: own.id,
    text: `${size.text} A change made here on ${(own.receipt?.finishedAt ?? own.createdAt).slice(0, 10)} can be why.`,
  }
}

function itemsOf(f: StoredFacts, isNew: boolean): NewsItem[] {
  const items: NewsItem[] = []
  const now = f.settings && !('error' in f.settings) ? f.settings : undefined
  if (isNew) {
    items.push({ kind: 'new', text: 'This bucket is new.' })
    if (now && isOpen(f, now)) {
      items.push({
        kind: 'setting',
        text: 'Anyone can read something in this bucket now.',
        urgent: true,
      })
    }
  }
  if (now && f.seen?.settings) {
    items.push(
      ...differences(f, f.seen.settings, now).map((d) => ({ kind: 'setting' as const, ...d })),
    )
  }
  const size = f.totals && !('error' in f.totals) ? sizeDifference(f.seen, f.totals) : undefined
  if (size) items.push({ kind: 'size', ...size, ...(size.urgent ? ownCleanup(f) : {}) })
  return items
}

export function news(only?: string): BucketNews[] {
  const goals = listGoals()
  const inUse = only ? [only] : connectionsInUse(goals)
  const all = storedFacts(goals, only)
  const stores = new Map(inUse.map((c) => [c, storeOf(c)]))
  const idOf = (connection: string, bucket: string) => `${stores.get(connection)}\0${bucket}`
  /** Somebody who reaches it in another way knew it before. */
  const known = new Set(all.filter((f) => !f.foundAt).map((f) => idOf(f.connection, f.bucket)))
  const states = new Map<string, unknown>()
  const found = new Map<string, Omit<BucketNews, 'id' | 'urgent' | 'back'>>()
  const put = (at: { connection: string; bucket: string; since?: string }, items: NewsItem[]) => {
    if (items.length === 0) return
    const key = idOf(at.connection, at.bucket)
    const old = found.get(key)
    if (old) old.items.push(...items)
    else found.set(key, { ...at, items })
  }
  const rows = once(
    all,
    (f) => !f.settings || 'error' in f.settings,
    (next, prev) => (next.settingsAt ?? '') > (prev.settingsAt ?? ''),
  )
  for (const f of rows) {
    const { connection, bucket } = f
    put(
      { connection, bucket, since: f.seen?.at },
      itemsOf(f, Boolean(f.foundAt) && !known.has(idOf(connection, bucket))),
    )
    const entry = found.get(idOf(connection, bucket))
    if (entry?.items.some((i) => i.kind === 'setting')) {
      states.set(idOf(connection, bucket), stateOf(f.settings as BucketGovernance))
    }
    if (entry && f.settings && !('error' in f.settings) && isOpen(f, f.settings)) {
      entry.publicNow = true
    }
  }
  const there = new Set(all.map((f) => idOf(f.connection, f.bucket)))
  for (const connection of inUse) {
    for (const g of goneFrom(keyOf(connection)) ?? []) {
      if (there.has(idOf(connection, g.bucket)) || found.has(idOf(connection, g.bucket))) continue
      const text =
        g.bytes === undefined
          ? 'This bucket is not in the list of buckets any more.'
          : `This bucket is not in the list of buckets any more. It held ${bytesText(g.bytes)}.`
      put({ connection, bucket: g.bucket }, [{ kind: 'gone', text, urgent: true }])
    }
  }
  for (const { item, ...at } of withoutEffect((c) => stores.has(c))) put(at, [item])
  return [...found.values()]
    .map((n): BucketNews => {
      const sections = new Set(n.items.flatMap((i) => i.section ?? []))
      const driver = getDriver(n.connection)
      return {
        ...n,
        id: createHash('sha256')
          .update(JSON.stringify([n.items, states.get(idOf(n.connection, n.bucket))]))
          .digest('hex')
          .slice(0, 16),
        urgent: n.items.some((i) => i.urgent),
        back: [...sections].filter((s) => canWriteSection(driver, s)),
      }
    })
    .sort(
      (a, b) =>
        Number(Boolean(b.publicNow)) - Number(Boolean(a.publicNow)) ||
        Number(b.urgent) - Number(a.urgent) ||
        a.bucket.localeCompare(b.bucket),
    )
}

/** The person has seen these. One that says something else by now stays. */
export function acceptNews(asked: Array<{ connection: string; bucket: string; id: string }>): void {
  const now = new Map(news().map((n) => [JSON.stringify([n.connection, n.bucket, n.id]), n]))
  transact(() => {
    for (const { connection, bucket, id } of asked) {
      const n = now.get(JSON.stringify([connection, bucket, id]))
      if (!n) continue
      for (const { kind, change } of n.items) {
        if (kind === 'effect') {
          dismiss({ place: placeOf(connection), bucket, code: effectCode(change!) }, true)
        }
      }
      if (n.items.every((i) => i.kind === 'effect')) continue
      const shown = factsOf(keyOf(connection), bucket)
      const known = shown?.settings && !('error' in shown.settings) ? shown.settings : undefined
      for (const c of sameBucket(connection, bucket)) {
        const key = keyOf(c)
        const { foundAt: _new, ...f } = factsOf(key, bucket)!
        const was = seenBefore(f)?.settings
        const size = f.totals && !('error' in f.totals) ? f.totals : undefined
        saveFacts({
          ...f,
          seen: {
            ...f.seen,
            ...(known
              ? { at: shown!.settingsAt, settings: was ? takeOver(was, known) : known }
              : {}),
            ...(size ? { bytes: size.totalBytes, bytesAt: size.asOf } : {}),
          },
        })
      }
      const store = storeOf(connection)
      for (const c of connectionsInUse(listGoals())) {
        const gone = storeOf(c) === store ? goneFrom(keyOf(c)) : undefined
        if (gone?.some((g) => g.bucket === bucket)) {
          saveGone(
            keyOf(c),
            gone.filter((g) => g.bucket !== bucket),
          )
        }
      }
    }
  })
}

/** What was written through this tool is known, so it is not reported as done by somebody else. */
export function rememberOwn(units: Ran[]): void {
  transact(() => {
    for (const { connectionId, bucket, op, status, receipt } of units) {
      if (status !== 'applied' || !(op.kind === 'config' || op.kind === 'create_bucket')) continue
      if (op.kind === 'create_bucket') {
        const place = keyOf(connectionId)
        if (factsOf(place, bucket)) continue
        const { provider, region } = getDriver(connectionId)
        saveFacts({ place, connection: connectionId, bucket, provider, region })
        continue
      }
      for (const c of sameBucket(connectionId, bucket)) {
        const f = factsOf(keyOf(c), bucket)!
        const seen = seenBefore(f)
        if (!seen?.settings) continue
        const after =
          receipt?.verified === 'unreadable' ? op.after : (receipt?.observed ?? op.after)
        saveFacts({ ...f, seen: seenWithOwn(seen, op.section, op.before, after) })
      }
    }
  })
}
