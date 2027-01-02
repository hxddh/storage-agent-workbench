/**
 * What is known about all buckets, as tables the agent can ask in SQL. Everything here was read
 * before or is read now from settings and monitoring; no objects are listed, and no keys or other
 * secrets are in any table. What a deny rule covers is left out before the query runs.
 */
import { listChanges } from '../change/store.js'
import type { Change, PlanStep } from '../change/types.js'
import { getDriver } from '../drivers/registry.js'
import type { BucketGovernance } from '../drivers/types.js'
import { allFound } from '../engine/find.js'
import { namesIn, type OwnTable, queryTables } from '../engine/sql.js'
import { allShut } from '../goals/evaluate.js'
import { goalInput } from '../goals/input.js'
import { news } from '../goals/news.js'
import {
  connectionsInUse,
  failuresOf,
  once,
  overview,
  refreshOverview,
  storedFacts,
} from '../goals/overview.js'
import { isOpen } from '../goals/seen.js'
import { historyOf, listGoals, placeOf, type StoredFacts, storeOf } from '../goals/store.js'
import type { Goal } from '../goals/types.js'
import type { BucketFilter, FilterFor } from '../safety/policy.js'

type Cell = string | number | null
type Row = Array<Cell | boolean | undefined>
interface Table {
  columns: string
  /** The other reads that say the same. A deny rule about one of them holds here too. */
  like: string[]
  rows: (ctx: Context) => Row[]
}
interface Context {
  filter?: BucketFilter
  /** A bucket that two connections reach has one of their names in every table, so that joins work. */
  nameOf: (connection: string, bucket: string) => string
  facts: StoredFacts[]
  known: ReturnType<typeof overview>
  notes: string[]
}

const MAX_DAYS = 400_000
const CHANGES_KEPT = 2000
const REFRESH_MS = 40_000

const settingsOf = (f: StoredFacts): BucketGovernance | undefined =>
  f.settings && !('error' in f.settings) ? f.settings : undefined
const readable = (s: BucketGovernance, section: string) =>
  !s.unreadableSections?.some((x) => x === section) &&
  !s.unsupportedSections?.some((x) => x === section)

/** 1, 0, or unknown when something that decides it could not be read. */
function isPublic(f: StoredFacts, s: BucketGovernance): boolean | undefined {
  if (isOpen(f, s)) return true
  if (allShut(f.provider, s)) return false
  if (f.provider === 'r2' || (!readable(s, 'acl') && !readable(s, 'policy'))) return undefined
  return s.unreadableSections?.some((x) => ['acl', 'policy', 'publicAccessBlock'].includes(x))
    ? undefined
    : false
}

const unitsOf = (
  c: Change,
): Array<Pick<PlanStep, 'connectionId' | 'bucket' | 'title' | 'status'>> =>
  c.op.kind === 'goal' ? [] : c.op.kind === 'plan' ? c.op.steps : [c as never]

/** Changes that touched nothing a deny rule covers. */
const changes = ({ filter, notes }: Context) => {
  const all = listChanges({ limit: CHANGES_KEPT })
  if (all.length === CHANGES_KEPT && !notes.some((n) => n.startsWith('changes '))) {
    notes.push(`changes holds only the newest ${CHANGES_KEPT}.`)
  }
  return all.filter((c) => mayShow(c, filter))
}

export const mayShow = (c: Change, filter?: BucketFilter): boolean =>
  !filter ||
  (c.op.kind === 'goal'
    ? [c.op.before, c.op.after].every((g) => !g || mayName(g, filter))
    : unitsOf(c).every((u) => !u.bucket || filter(u.connectionId, u.bucket)))

/** Whether the sentence of a goal names nothing a deny rule covers. */
function mayName(goal: Goal, filter: BucketFilter): boolean {
  const { connections, buckets } = goal.scope
  const named = [
    ...buckets.flatMap((b) => (connections.length > 0 ? connections : inUse()).map((c) => [c, b])),
    ...(buckets.length === 0 ? connections.map((c) => [c, '*']) : []),
    ...goal.exceptions.flatMap((e) =>
      (e.connection ? [e.connection] : inUse()).map((c) => [c, e.bucket]),
    ),
  ]
  return named.every(([c, b]) => filter(c!, b!))
}

const goals = ({ filter, known }: Context) =>
  known.goals.filter(({ goal }) => !filter || mayName(goal, filter))
const inUse = () => connectionsInUse(listGoals())

/** `name type` for each column. The text is also what the model reads. */
const TABLES: Record<string, Table> = {
  buckets: {
    like: ['bucket_config', 'audit', 'space', 'overview'],
    columns:
      'connection, provider, bucket, region, bytes INTEGER, objects INTEGER, usd_per_month REAL, growth_bytes INTEGER, growth_days INTEGER, measured_at, size_problem, versioning, encryption, public INTEGER, logging INTEGER, lifecycle_rules INTEGER, policy, acl, settings_at, settings_problem, is_new INTEGER',
    rows: ({ facts, known }) => {
      // Two connections can reach a bucket, and the size may be known by the other name.
      const idOf = (b: { connection: string; bucket: string }) =>
        JSON.stringify([storeOf(b.connection), b.bucket])
      const sizes = new Map(known.buckets.map((b) => [idOf(b), b]))
      return facts.map((f) => {
        const b = sizes.get(idOf(f))
        const s = settingsOf(f)
        const value = (section: string, v: unknown) => (s && readable(s, section) ? v : undefined)
        return [
          f.connection,
          f.provider,
          f.bucket,
          f.region,
          b?.bytes,
          b?.objects,
          b?.monthlyUsd,
          b?.growth?.bytes,
          b?.growth?.days,
          b?.asOf,
          b?.sizeError,
          s && s.versioning !== 'Unknown' ? s.versioning : undefined,
          s?.encryption === 'Unknown'
            ? undefined
            : (value('encryption', s?.encryption || 'None') as string),
          s && isPublic(f, s),
          s?.loggingEnabled,
          value('lifecycle', s?.lifecycleRules.length) as number,
          value('policy', s?.policy ? JSON.stringify(s.policy) : 'None') as string,
          value('acl', s?.acl) as string,
          f.settingsAt,
          f.settings && 'error' in f.settings
            ? f.settings.error
            : s?.unreadableSections?.length
              ? `not readable: ${s.unreadableSections.join(', ')}`
              : undefined,
          Boolean(f.foundAt),
        ]
      })
    },
  },
  rules: {
    like: ['bucket_config', 'audit', 'overview'],
    columns:
      'connection, bucket, rule, enabled INTEGER, prefix, delete_after_days INTEGER, move_after_days INTEGER, move_to, old_versions_days INTEGER, unfinished_uploads_days INTEGER',
    rows: ({ facts }) =>
      facts.flatMap((f) =>
        (settingsOf(f)?.lifecycleRules ?? []).flatMap((r) => {
          const moves = r.transitions?.length ? r.transitions : [undefined]
          return moves.map(
            (t): Row => [
              f.connection,
              f.bucket,
              r.id,
              r.status === 'Enabled',
              r.prefix ?? '',
              r.expirationDays,
              t?.days,
              t?.storageClass,
              r.noncurrentExpirationDays,
              r.abortIncompleteMultipartDays,
            ],
          )
        }),
      ),
  },
  sizes: {
    like: ['space', 'overview'],
    columns: 'connection, bucket, day, bytes INTEGER, objects INTEGER',
    rows: ({ facts, notes }) => {
      const out: Row[] = []
      for (const f of facts) {
        for (const p of historyOf(placeOf(f.connection), f.bucket)) {
          out.push([f.connection, f.bucket, p.date, p.bytes, p.objectCount])
        }
      }
      if (out.length <= MAX_DAYS) return out
      notes.push('sizes holds only the newest days, because there are too many.')
      return out.sort((a, b) => String(b[2]).localeCompare(String(a[2]))).slice(0, MAX_DAYS)
    },
  },
  goals: {
    like: ['goals'],
    columns:
      'goal_id, goal, kind, met INTEGER, unmet INTEGER, unknown INTEGER, exempt INTEGER, rule',
    rows: (ctx) =>
      goals(ctx).map(({ goal, text, buckets }) => {
        const shown = buckets.filter(
          (b) => ctx.filter?.(ctx.nameOf(b.connection, b.bucket), b.bucket) ?? true,
        )
        const count = (s: string) => shown.filter((b) => b.status === s).length
        return [
          goal.id,
          text,
          goal.rule.kind,
          count('met'),
          count('unmet'),
          count('unknown'),
          count('exempt'),
          JSON.stringify(goalInput(goal)),
        ]
      }),
  },
  goal_status: {
    like: ['goals', 'bucket_config', 'audit'],
    columns: 'goal_id, connection, bucket, status, public_now INTEGER, why, checked_at',
    rows: (ctx) =>
      goals(ctx).flatMap(({ goal, buckets }) =>
        buckets
          .filter((b) => ctx.filter?.(ctx.nameOf(b.connection, b.bucket), b.bucket) ?? true)
          .map(
            (b): Row => [
              goal.id,
              ctx.nameOf(b.connection, b.bucket),
              b.bucket,
              b.status,
              Boolean(b.publicNow),
              [...b.why, ...(b.reason ? [b.reason] : [])].join(' '),
              b.checkedAt,
            ],
          ),
      ),
  },
  news: {
    like: ['news', 'bucket_config'],
    columns:
      'connection, bucket, kind, what, urgent INTEGER, setting, can_put_back INTEGER, change_id, last_known',
    rows: ({ filter, nameOf }) =>
      news()
        .map((n) => ({ ...n, connection: nameOf(n.connection, n.bucket) }))
        .filter((n) => filter?.(n.connection, n.bucket) ?? true)
        .flatMap((n) =>
          n.items.map(
            (i): Row => [
              n.connection,
              n.bucket,
              i.kind,
              i.text,
              Boolean(i.urgent),
              i.section,
              Boolean(i.section && n.back.includes(i.section)),
              i.change,
              n.since,
            ],
          ),
        ),
  },
  changes: {
    like: ['changes'],
    columns:
      'change_id, created_at, finished_at, by, title, goal, reason, status, steps INTEGER, steps_done INTEGER, undone_by, error',
    rows: (ctx) =>
      changes(ctx).map((c) => [
        c.id,
        c.createdAt,
        c.receipt?.finishedAt,
        c.actor,
        c.title,
        c.goal,
        c.reason,
        c.status,
        unitsOf(c).length,
        unitsOf(c).filter((u) => u.status === 'applied').length,
        c.undoneBy,
        c.receipt?.error,
      ]),
  },
  change_steps: {
    like: ['changes'],
    columns: 'change_id, step INTEGER, connection, bucket, title, status',
    rows: (ctx) =>
      changes(ctx).flatMap((c) =>
        unitsOf(c).map(
          (u, i): Row => [
            c.id,
            i + 1,
            ctx.nameOf(u.connectionId, u.bucket),
            u.bucket,
            u.title,
            u.status,
          ],
        ),
      ),
  },
  objects: {
    like: ['find', 'list', 'search', 'stat'],
    columns: 'found, connection, bucket, key, bytes INTEGER, modified_at, storage_class',
    rows: ({ filter, nameOf }) =>
      allFound().flatMap(([id, f]) =>
        filter?.(f.connection, f.bucket) === false
          ? []
          : f.objects
              .filter((o) => filter?.(f.connection, f.bucket, o.key) ?? true)
              .map(
                (o): Row => [
                  id,
                  nameOf(f.connection, f.bucket),
                  f.bucket,
                  o.key,
                  o.size,
                  o.lastModified,
                  o.storageClass,
                ],
              ),
      ),
  },
}

const NEEDS_SETTINGS = ['buckets', 'rules', 'goal_status', 'goals', 'news']
const NEEDS_SIZES = [...NEEDS_SETTINGS, 'sizes']

const columnsOf = (text: string): OwnTable['columns'] =>
  text.split(', ').map((c) => {
    const [name, type = 'TEXT'] = c.split(' ')
    return { name: name!, type: type as 'TEXT' }
  })

const MEANS: Record<string, string> = {
  buckets:
    'every bucket. bytes is NULL when the provider does not say. public: 1 anyone can read something now, 0 no, NULL unknown. growth_bytes is over growth_days. usd_per_month: storage at list price. policy: JSON, or None',
  rules: 'lifecycle rules, one row per move. prefix is empty for the whole bucket',
  sizes: 'the size of each bucket per day',
  goals: 'what the person wants to stay true, and how many buckets meet it',
  goal_status:
    'one row per goal and bucket. status: met, unmet, unknown, exempt. why says what is wrong',
  news: 'what differs from what the person last saw: kind is setting (changed somewhere else, not by this tool; who did it is not known), new, gone, size or effect (a rule made here that seems to have none)',
  changes:
    'everything proposed or done here, newest first. status: pending, applying, applied, partial, failed, conflict, rejected, expired, interrupted',
  change_steps: 'the buckets of each change',
  objects: 'what "find" found in the last hour, by its id',
}

export const TABLES_TEXT = Object.entries(TABLES)
  .map(([name, t]) => `  ${name}(${t.columns}): ${MEANS[name]}`)
  .join('\n')

function explain(message: string, names: string[]): string {
  const at = names.map(
    (n) =>
      `${n}(${columnsOf(TABLES[n]!.columns)
        .map((c) => c.name)
        .join(', ')})`,
  )
  if (/no such table/.test(message)) return `${message}. Tables: ${Object.keys(TABLES).join(', ')}.`
  if (/no such column|ambiguous/.test(message)) return `${message}. Columns: ${at.join('; ')}.`
  return message
}

export interface KnownAnswer {
  columns: string[]
  rows: unknown[][]
  /** All rows of the answer, when counting them did not take too long. */
  total?: number
  /** More rows exist than `rows` holds. */
  more?: true
  notes?: string[]
}

/** Answers from what is stored when reading it again takes too long, and says so. */
async function refreshed(
  names: string[],
  filter?: BucketFilter,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!names.some((n) => NEEDS_SIZES.includes(n))) return []
  let timer: NodeJS.Timeout | undefined
  const work = refreshOverview({ everything: names.some((n) => NEEDS_SETTINGS.includes(n)) })
  const late = await Promise.race([
    work.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), REFRESH_MS)
      signal?.addEventListener('abort', () => resolve(true), { once: true })
    }),
  ]).finally(() => clearTimeout(timer))
  signal?.throwIfAborted()
  const notes = failuresOf(inUse())
    .filter((f) => filter?.(f.connection, '*') ?? true)
    .map((f) => `The buckets of "${f.connection}" could not be listed: ${f.error}`)
  if (late) {
    notes.push(
      'Not everything has been read yet, so this is partly older or missing. Reading goes on; ask again for the rest.',
    )
  }
  return notes
}

/** Runs one SELECT over the tables above. */
export async function queryKnown(
  sql: string,
  opts: { maxRows: number; filter?: FilterFor; signal?: AbortSignal },
): Promise<KnownAnswer> {
  const said = namesIn(sql)
  const names = Object.keys(TABLES).filter((n) => said.has(n))
  const notes = await refreshed(names, opts.filter?.('query'), opts.signal)
  const known = overview()
  const all = storedFacts(listGoals())
  /** What each table may hold: a rule can be about one kind of answer only. */
  const filters = new Map(names.map((n) => [n, opts.filter?.('query', ...TABLES[n]!.like)]))
  const left = (filter?: BucketFilter) =>
    filter ? all.filter((f) => filter(f.connection, f.bucket)) : all
  const factsFor = new Map(
    names.map((n) => [n, once(left(filters.get(n)), (f) => !settingsOf(f))] as const),
  )
  if (names.some((n) => left(filters.get(n)).length < all.length)) {
    notes.push('Buckets that a deny rule covers are left out.')
  }
  const allowed = left(opts.filter?.('query'))
  const facts = once(allowed, (f) => !settingsOf(f))
  const stores = new Map<string, string>()
  const idOf = (connection: string, bucket: string) => {
    if (!stores.has(connection)) stores.set(connection, storeOf(connection))
    return JSON.stringify([stores.get(connection), bucket])
  }
  const shownAs = new Map(facts.map((f) => [idOf(f.connection, f.bucket), f.connection]))
  const nameOf = (connection: string, bucket: string) => {
    try {
      return shownAs.get(idOf(connection, bucket)) ?? connection
    } catch {
      return connection
    }
  }
  if (names.length > 0) {
    const elsewhere = Map.groupBy(
      allowed.filter((f) => nameOf(f.connection, f.bucket) !== f.connection),
      (f) => `"${f.connection}" are also reached by "${nameOf(f.connection, f.bucket)}"`,
    )
    for (const [what, list] of elsewhere) {
      notes.push(`${list.length} bucket(s) of ${what} and listed only under that name.`)
    }
  }
  const unread = facts.filter((f) => !f.settings).length
  if (unread > 0 && names.some((n) => NEEDS_SETTINGS.includes(n))) {
    notes.push(`The settings of ${unread} bucket(s) are not read yet, so they are NULL.`)
  }
  const tables = names.map(
    (name): OwnTable => ({
      name,
      columns: columnsOf(TABLES[name]!.columns),
      rows: TABLES[name]!.rows({
        filter: filters.get(name),
        facts: factsFor
          .get(name)!
          .map((f) => ({ ...f, connection: nameOf(f.connection, f.bucket) })),
        nameOf,
        known,
        notes,
      }).map((r) =>
        r.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)),
      ),
    }),
  )
  try {
    const { columns, rows, total } = await queryTables(sql, tables, opts)
    return {
      columns,
      rows,
      ...(total === null ? {} : { total }),
      ...(total === null || total > rows.length ? { more: true as const } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    }
  } catch (err) {
    throw new Error(explain(err instanceof Error ? err.message : String(err), names))
  }
}

const MAX_CHOSEN = 1000

/** The buckets that a query names, for the steps of a plan. */
export async function bucketsOf(
  sql: string,
  opts: { filter?: FilterFor; signal?: AbortSignal },
): Promise<Array<{ connection: string; bucket: string }>> {
  const { columns, rows, more } = await queryKnown(sql, { ...opts, maxRows: MAX_CHOSEN })
  const [c, b] = [columns.indexOf('connection'), columns.indexOf('bucket')]
  if (c < 0 || b < 0) throw new Error('The query for "buckets" must return connection and bucket.')
  if (more) throw new Error(`The query names more than ${MAX_CHOSEN} buckets. Choose fewer.`)
  const places = new Map<string, { connection: string; bucket: string }>()
  for (const r of rows) {
    if (typeof r[c] !== 'string' || typeof r[b] !== 'string') {
      throw new Error('The query for "buckets" returned a row without connection or bucket.')
    }
    places.set(JSON.stringify([r[c], r[b]]), { connection: getDriver(r[c]).id, bucket: r[b] })
  }
  return [...places.values()]
}
