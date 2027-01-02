/** Goals, what was last read about each bucket, and one size per bucket and day. All in state.db. */
import { sameJson } from '../change/config.js'
import { ChangeError } from '../change/errors.js'
import { connectionTarget, listConnections, storeOf } from '../drivers/registry.js'
import type { BucketTotals } from '../drivers/types.js'
import type { DatedReport } from '../engine/dated-folders.js'
import { getDb, transact } from '../state/db.js'
import type { BucketFacts } from './evaluate.js'
import type { Seen } from './seen.js'
import type { Goal } from './types.js'

/** Settings and history of a bucket belong to its provider and endpoint, not to a connection name. */
export function placeOf(connection: string): string {
  try {
    return connectionTarget(connection).place
  } catch {
    // A driver made without a saved connection.
    return connection
  }
}

/** Settings of an endpoint as one account sees them. */
export const keyOf = (connection: string): string => {
  const { place, account } = connectionTarget(connection)
  return account ? `${place} ${account}` : place
}

export { storeOf }

const parse = (row: Record<string, unknown>) => JSON.parse(String(row.body))

export function listGoals(): Goal[] {
  return getDb().prepare('SELECT body FROM goal ORDER BY rowid').all().map(parse)
}

export function getGoal(id: string): Goal | null {
  const row = getDb().prepare('SELECT body FROM goal WHERE id = ?').get(id)
  return row ? parse(row) : null
}

/** Refused when the goal is no longer what the person saw. */
export function replaceGoal(before: Goal | null, after: Goal | null): void {
  const id = (after ?? before)!.id
  transact((db) => {
    if (!sameJson(getGoal(id), before)) {
      throw new ChangeError('conflict', 'This goal was changed in the meantime. Nothing was saved.')
    }
    if (!after) db.prepare('DELETE FROM goal WHERE id = ?').run(id)
    else {
      db.prepare(
        'INSERT INTO goal (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body',
      ).run(id, JSON.stringify(after))
    }
  })
}

/** Facts belong to an endpoint and account, so an edited connection does not inherit them. */
export interface StoredFacts extends BucketFacts {
  place: string
  /** Where a bucket name means the same bucket. */
  store?: string
  region?: string
  settingsAt?: string
  totalsAt?: string
  /** What a look for folders with dates in their names found. Only made when somebody asks. */
  dated?: { at: string } & (DatedReport | { error: string })
  /** What a person last saw of it. */
  seen?: Seen
  /** It was not there when the buckets were listed before. */
  foundAt?: string
}

/** The demo lives in the memory of one program, and so does what is known about it. */
const demo = new Map<string, StoredFacts>()

export function saveFacts(f: StoredFacts): void {
  if (f.place === 'sandbox') {
    demo.set(f.bucket, f)
    return
  }
  getDb()
    .prepare(
      `INSERT INTO bucket_fact (place, bucket, body) VALUES (?, ?, ?)
       ON CONFLICT (place, bucket) DO UPDATE SET body = excluded.body`,
    )
    .run(f.place, f.bucket, JSON.stringify({ ...f, store: storeOf(f.connection) }))
}

export function factsOf(place: string, bucket: string): StoredFacts | undefined {
  if (place === 'sandbox') return demo.get(bucket)
  const row = getDb()
    .prepare('SELECT body FROM bucket_fact WHERE place = ? AND bucket = ?')
    .get(place, bucket)
  return row ? parse(row) : undefined
}

export function loadFacts(place: string): Map<string, StoredFacts> {
  if (place === 'sandbox') return new Map(demo)
  const rows = getDb().prepare('SELECT bucket, body FROM bucket_fact WHERE place = ?').all(place)
  return new Map(rows.map((r) => [String(r.bucket), parse(r) as StoredFacts]))
}

/** What is stored under keys that no connection has any more, for a connection never listed before. */
function formerPlaces(connection: string): Array<[place: string, StoredFacts[]]> {
  const key = keyOf(connection)
  if (key === 'sandbox' || goneFrom(key) !== undefined) return []
  const inUse = new Set(listConnections().map((c) => keyOf(c.id)))
  const store = storeOf(connection)
  const rows = getDb()
    .prepare("SELECT place, body FROM bucket_fact WHERE lower(body->>'$.connection') = ?")
    .all(connection.toLowerCase())
  return [...Map.groupBy(rows, (r) => String(r.place))].flatMap(([place, list]) =>
    !inUse.has(place) && list.every((r) => parse(r).store === store)
      ? [[place, list.map((r) => parse(r) as StoredFacts)] as [string, StoredFacts[]]]
      : [],
  )
}
/** Whether the key was renewed and nobody has listed its buckets since. */
export const mayBeRenewed = (connection: string) => formerPlaces(connection).length > 0

/**
 * A renewed key looks like another account. When the same connection shows the same buckets of the
 * same store, it is the same one, and what the person saw of them and what waits for them stays.
 */
export function adoptFacts(connection: string, buckets: string[]): void {
  const key = keyOf(connection)
  const now = new Set(buckets)
  const old = formerPlaces(connection)
    .filter(([, list]) => list.filter((f) => now.has(f.bucket)).length * 2 >= list.length)
    .sort((a, b) => b[1].length - a[1].length)[0]?.[0]
  if (!old) return
  // A change can have read a bucket with the new key before all were listed.
  const fresh = loadFacts(key)
  transact((db) => {
    for (const f of fresh.values()) {
      const before = factsOf(old, f.bucket)
      if (!before) continue
      db.prepare('DELETE FROM bucket_fact WHERE place = ? AND bucket = ?').run(old, f.bucket)
      saveFacts({
        ...before,
        ...f,
        ...(before.seen ? { seen: before.seen } : {}),
        ...(before.foundAt ? { foundAt: before.foundAt } : {}),
      })
    }
    db.prepare(
      "UPDATE bucket_fact SET place = ?1, body = json_set(body, '$.place', ?1) WHERE place = ?2",
    ).run(key, old)
    db.prepare('UPDATE listing SET place = ? WHERE place = ?').run(key, old)
  })
}

/** When this program listed the buckets of an account. One without a bucket leaves no record. */
const listed = new Map<string, number>()
export const wasListed = (place: string) => listed.has(place) || loadFacts(place).size > 0
export const listedAt = (place: string) => listed.get(place) ?? 0

/** A bucket that a later listing no longer had. */
export interface GoneBucket {
  bucket: string
  at: string
  bytes?: number
}
/** Undefined when the buckets of this account were never listed as a whole. */
export function goneFrom(place: string): GoneBucket[] | undefined {
  const row = getDb().prepare('SELECT body FROM listing WHERE place = ?').get(place)
  return row ? parse(row).gone : undefined
}
export function saveGone(place: string, gone: GoneBucket[]): void {
  getDb()
    .prepare(
      'INSERT INTO listing (place, body) VALUES (?, ?) ON CONFLICT (place) DO UPDATE SET body = excluded.body',
    )
    .run(place, JSON.stringify({ gone }))
}

/** Forgets the buckets that a complete listing no longer has, except that they were there. */
export function keepFacts(place: string, buckets: string[]): void {
  listed.set(place, Date.now())
  const now = new Set(buckets)
  if (place === 'sandbox') {
    for (const b of demo.keys()) if (!now.has(b)) demo.delete(b)
    return
  }
  transact((db) => {
    const before = goneFrom(place)
    const gone = (before ?? []).filter((g) => !now.has(g.bucket))
    for (const [bucket, f] of loadFacts(place)) {
      if (now.has(bucket)) continue
      db.prepare('DELETE FROM bucket_fact WHERE place = ? AND bucket = ?').run(place, bucket)
      const bytes = f.totals && !('error' in f.totals) ? f.totals.totalBytes : undefined
      gone.push({ bucket, at: new Date().toISOString(), ...(bytes === undefined ? {} : { bytes }) })
    }
    saveGone(place, before ? gone : [])
  })
}

const HISTORY_DAYS = 400

export function recordTotals(place: string, bucket: string, t: BucketTotals): void {
  if (place === 'sandbox') return
  transact((db) => {
    const put = db.prepare(
      `INSERT INTO bucket_total (place, bucket, day, bytes, objects) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (place, bucket, day) DO UPDATE SET bytes = excluded.bytes, objects = excluded.objects`,
    )
    const points =
      t.trend.length > 0
        ? t.trend
        : [{ date: t.asOf, bytes: t.totalBytes, objectCount: t.objectCount }]
    for (const p of points) {
      put.run(place, bucket, p.date.slice(0, 10), p.bytes, p.objectCount ?? null)
    }
    db.prepare(
      `DELETE FROM bucket_total WHERE place = ? AND bucket = ? AND day < date('now', ?)`,
    ).run(place, bucket, `-${HISTORY_DAYS} days`)
  })
}

export function historyOf(place: string, bucket: string): BucketTotals['trend'] {
  return getDb()
    .prepare(
      'SELECT day, bytes, objects FROM bucket_total WHERE place = ? AND bucket = ? ORDER BY day',
    )
    .all(place, bucket)
    .map((r) => ({
      date: String(r.day),
      bytes: Number(r.bytes),
      ...(r.objects === null ? {} : { objectCount: Number(r.objects) }),
    }))
}

/** Suggestions a person does not want to see again. */
export interface Dismissal {
  place: string
  bucket: string
  code: string
}
export function dismiss(d: Dismissal, on: boolean): void {
  getDb()
    .prepare(
      on
        ? 'INSERT OR IGNORE INTO dismissal (place, bucket, code) VALUES (?, ?, ?)'
        : 'DELETE FROM dismissal WHERE place = ? AND bucket = ? AND code = ?',
    )
    .run(d.place, d.bucket, d.code)
}
export function dismissals(place: string): Set<string> {
  const rows = getDb().prepare('SELECT bucket, code FROM dismissal WHERE place = ?').all(place)
  return new Set(rows.map((r) => `${r.bucket}\0${r.code}`))
}
