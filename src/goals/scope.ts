/** Which buckets and keys a goal is about, and the goal as one fixed sentence. */
import { listConnections, storeOf } from '../drivers/registry.js'
import { factsOf, keyOf } from './store.js'
import type { GoalException, GoalRule, GoalSpec } from './types.js'

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

function matches(pattern: string, bucket: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`, 'i').test(bucket)
}

/** Read once for everything that is judged in one go. */
let saved:
  | { names: Set<string>; stores: Map<string, string>; accounts: Map<string, string> }
  | undefined
function connectionsNow() {
  if (!saved) {
    saved = {
      names: new Set(listConnections().map((c) => c.id.toLowerCase())),
      stores: new Map(),
      accounts: new Map(),
    }
    queueMicrotask(() => {
      saved = undefined
    })
  }
  return saved
}
function storeNow(connection: string): string {
  const { stores } = connectionsNow()
  if (!stores.has(connection)) stores.set(connection, storeOf(connection))
  return stores.get(connection)!
}

function accountNow(connection: string): string {
  const { accounts } = connectionsNow()
  if (!accounts.has(connection)) accounts.set(connection, keyOf(connection))
  return accounts.get(connection)!
}

/**
 * The name means this connection. A goal must not end because a connection got a new name or new
 * keys, so one that is gone means its account, and the buckets it showed through any other
 * connection. It never means the other accounts at the same cloud. `exact`: one bucket, which is the
 * same one through every connection to its store. Without a bucket: some bucket can be meant.
 */
function means(
  goal: GoalSpec,
  name: string,
  connection: string,
  bucket?: string,
  exact = false,
): boolean {
  if (same(name, connection)) return true
  const gone = name.toLowerCase()
  const store = goal.stores?.[gone]
  if (!store || (!exact && connectionsNow().names.has(gone))) return false
  if (store !== storeNow(connection)) return false
  if (exact || bucket === undefined) return true
  const account = goal.accounts?.[gone]
  if (!account) return false
  return account === accountNow(connection) || factsOf(account, bucket) !== undefined
}

/** Whether the connection can show buckets that the goal is about. */
export const asksOf = (goal: GoalSpec, connection: string): boolean =>
  goal.scope.connections.length === 0 ||
  goal.scope.connections.some((c) => means(goal, c, connection))

/** Notes the store of every connection that a goal names. */
export function withStores<T extends GoalSpec>(goal: T): T {
  const names = [...goal.scope.connections, ...goal.exceptions.flatMap((e) => e.connection ?? [])]
  const known = connectionsNow().names
  const note = (now: (name: string) => string, old: Record<string, string> = {}) =>
    Object.fromEntries(
      names.flatMap((n) => {
        const name = n.toLowerCase()
        const value = known.has(name) ? now(n) : old[name]
        return value ? [[name, value]] : []
      }),
    )
  const { stores: _stores, accounts: _accounts, ...rest } = goal
  if (names.length === 0) return rest as T
  return {
    ...rest,
    stores: note(storeNow, goal.stores),
    accounts: note(accountNow, goal.accounts),
  } as T
}

/** Demo data is only meant when it is named. */
export function covers(goal: GoalSpec, connection: string, bucket: string): boolean {
  const { connections, buckets } = goal.scope
  const byConnection =
    connections.length > 0
      ? connections.some((c) => means(goal, c, connection, bucket))
      : !same(connection, 'sandbox')
  return byConnection && (buckets.length === 0 || buckets.some((p) => matches(p, bucket)))
}

/** The exceptions of this bucket. One without a folder leaves out the whole bucket. */
export function exceptionsFor(goal: GoalSpec, connection: string, bucket: string): GoalException[] {
  return goal.exceptions.filter(
    (e) =>
      matches(e.bucket, bucket) &&
      (!e.connection || means(goal, e.connection, connection, bucket, !e.bucket.includes('*'))),
  )
}

export const prefixesOf = (goal: GoalSpec): string[] =>
  goal.scope.prefixes.length > 0 ? goal.scope.prefixes : ['']

/** Some key can start with both. */
export const overlap = (a: string, b: string) => a.startsWith(b) || b.startsWith(a)

export function reachesKey(goal: GoalSpec, exceptions: GoalException[], key: string): boolean {
  return (
    prefixesOf(goal).some((p) => key.startsWith(p)) &&
    !exceptions.some((e) => key.startsWith(e.prefix ?? ''))
  )
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
export function bytesText(bytes: number): string {
  let i = 0
  let n = bytes
  while (n >= 1024 && i < UNITS.length - 1) {
    n /= 1024
    i++
  }
  return `${Number(n.toFixed(n < 10 ? 2 : 1))} ${UNITS[i]}`
}

/** Without rounding, so that two different goals never read the same. */
function exactBytes(bytes: number): string {
  for (let i = UNITS.length - 1; i > 0; i--) {
    const n = Number((bytes / 1024 ** i).toFixed(3))
    if (n >= 1 && Math.round(n * 1024 ** i) === bytes) return `${n} ${UNITS[i]}`
  }
  return `${bytes} B`
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

export function ruleText(rule: GoalRule): string {
  const parts: Array<string | false | 0 | undefined> =
    rule.kind === 'private'
      ? ['Not public']
      : rule.kind === 'retention'
        ? [
            rule.keepDays && `Kept for at least ${days(rule.keepDays)}`,
            rule.deleteAfterDays && `Deleted after ${days(rule.deleteAfterDays)}`,
          ]
        : rule.kind === 'tiering'
          ? [
              `Moved to ${rule.to === 'archive' ? 'archive' : 'infrequent access'} after ${days(rule.afterDays)}`,
            ]
          : rule.kind === 'cleanup'
            ? [
                rule.uploadsDays && `Unfinished uploads removed after ${days(rule.uploadsDays)}`,
                rule.oldVersionsDays && `Old versions removed after ${days(rule.oldVersionsDays)}`,
              ]
            : [
                rule.maxBytes && `At most ${exactBytes(rule.maxBytes)}`,
                rule.maxGrowthBytes &&
                  `At most ${exactBytes(rule.maxGrowthBytes)} of growth in 30 days`,
              ]
  return parts.filter(Boolean).join('; ')
}

export function goalText(goal: GoalSpec): string {
  const { connections, buckets, prefixes } = goal.scope
  const where = [
    buckets.length > 0 ? buckets.join(', ') : 'all buckets',
    connections.length > 0 ? `on ${connections.join(', ')}` : '',
    prefixes.length > 0 ? `under ${prefixes.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  const except = goal.exceptions
    .map(
      (e) =>
        `${e.bucket}${e.prefix ? `/${e.prefix}` : ''}${e.connection ? ` on ${e.connection}` : ''} (${e.reason})`,
    )
    .join(', ')
  return `${ruleText(goal.rule)}: ${where}${except ? `, except ${except}` : ''}`
}

function samePlace(a: string, b: string): boolean {
  if (same(a, b)) return true
  try {
    return storeNow(a) === storeNow(b)
  } catch {
    return false
  }
}

/** The exceptions at each place that both goals are about. Places left out as a whole are not listed. */
function sharedPlaces(a: GoalSpec, b: GoalSpec): GoalException[][] {
  const [x, y] = [a.scope.connections, b.scope.connections]
  const demo = (c: string) => same(c, 'sandbox')
  const connections =
    x.length > 0 && y.length > 0
      ? x.filter((c) => y.some((d) => samePlace(c, d)))
      : [...x, ...y].filter((c) => !demo(c))
  if (x.length + y.length > 0 && connections.length === 0) return []
  const all = (g: GoalSpec) => (g.scope.buckets.length > 0 ? g.scope.buckets : ['*'])
  // Names that one goal has and a pattern of the other takes in. Patterns that only cross are left
  // to the buckets that are known.
  const names = all(a).flatMap((p) =>
    all(b).flatMap((q) => (matches(p, q) ? [q] : matches(q, p) ? [p] : [])),
  )
  const places = names.flatMap((name) =>
    (connections.length > 0 ? connections : [undefined]).map((connection) =>
      [...a.exceptions, ...b.exceptions].filter(
        (e) =>
          matches(e.bucket, name) &&
          (!e.connection || (connection !== undefined && samePlace(connection, e.connection))),
      ),
    ),
  )
  return places.filter((list) => list.every((e) => e.prefix))
}

/** Two goals that a bucket cannot meet at once. Exceptions count: they can keep the goals apart. */
export function contradiction(
  a: GoalSpec,
  b: GoalSpec,
  at?: { connection: string; bucket: string },
): boolean {
  const keep = (g: GoalSpec) => (g.rule.kind === 'retention' ? (g.rule.keepDays ?? 0) : 0)
  const gone = (g: GoalSpec) =>
    g.rule.kind === 'retention' ? (g.rule.deleteAfterDays ?? Infinity) : Infinity
  return (keep(a) > gone(b) || keep(b) > gone(a)) && shareObjects(a, b, at)
}

/**
 * One goal keeps objects for longer than the other lets old versions stay. An object that is
 * replaced or deleted would be gone too early, so no change may add such a rule.
 */
export function versionsClash(
  a: GoalSpec,
  b: GoalSpec,
  at?: { connection: string; bucket: string },
): boolean {
  const early = (x: GoalSpec, y: GoalSpec) =>
    x.rule.kind === 'retention' &&
    y.rule.kind === 'cleanup' &&
    (x.rule.keepDays ?? 0) > (y.rule.oldVersionsDays ?? Infinity)
  return (early(a, b) || early(b, a)) && shareObjects(a, b, at)
}

/** Some object is meant by both goals. */
function shareObjects(
  a: GoalSpec,
  b: GoalSpec,
  at?: { connection: string; bucket: string },
): boolean {
  if (at && !(covers(a, at.connection, at.bucket) && covers(b, at.connection, at.bucket))) {
    return false
  }
  const places = at
    ? [[a, b].flatMap((g) => exceptionsFor(g, at.connection, at.bucket))]
    : sharedPlaces(a, b)
  return places.some((out) =>
    prefixesOf(a).some((p) =>
      prefixesOf(b).some((q) => {
        const both = p.length > q.length ? p : q
        return overlap(p, q) && !out.some((e) => both.startsWith(e.prefix ?? ''))
      }),
    ),
  )
}
