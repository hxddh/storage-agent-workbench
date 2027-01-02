/** Every read the agent and MCP clients can make, behind one flat, typed input. */
import { z } from 'zod'
import { readBucket } from '../change/config.js'
import { jobs } from '../change/jobs.js'
import { changeView } from '../change/kernel.js'
import { getChange, listChanges } from '../change/store.js'
import { getDriver, listConnections } from '../drivers/registry.js'
import type { StorageDriver } from '../drivers/types.js'
import { type AuditFinding, type AuditReport, runAudit } from '../engine/audit.js'
import { probeCors } from '../engine/cors.js'
import { scanDeletedObjects } from '../engine/deleted.js'
import { findObjects, MAX_FOUND } from '../engine/find.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../engine/inventory.js'
import { inspectCloudLakehouseDetailed } from '../engine/lakehouse.js'
import { previewObject } from '../engine/preview.js'
import { searchBucketObjects } from '../engine/search.js'
import { readSpace } from '../engine/space.js'
import type { SpaceReport } from '../engine/space-types.js'
import { queryCloudObjectSql } from '../engine/sql.js'
import { evaluateAccess } from '../generated/eval-access.mjs'
import { inspectLocalTable } from '../generated/inspect-table.mjs'
import { goalInput } from '../goals/input.js'
import { effectsOf, news } from '../goals/news.js'
import {
  type BucketRow,
  connectionsInUse,
  failuresOf,
  type GoalResult,
  overview,
  refreshOverview,
} from '../goals/overview.js'
import { listGoals } from '../goals/store.js'
import { findUnmanaged, unmanaged } from '../goals/unmanaged.js'
import { type StorageTier, simulateStorageTransition } from '../storage/cost.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import { toolArgs } from './args.js'
import { allowLocalPath } from './files.js'
import { MAX_CHARS } from './output.js'
import { changeForModel } from './propose.js'

const NEWS_SHOWN = 50

export const INSPECT_DESCRIPTION = `Read cloud object storage. Never writes. Operations:
- connections: the names and providers that "connection" can be
- list_buckets; list (bucket, prefix: one folder level, or recursive=true); search (bucket, query, prefix: a name); stat (bucket, key: metadata, tags, versions)
- find (bucket, prefix, any of olderThanDays, newerThanDays, minBytes, maxBytes, nameEndsWith, nameContains, storageClass; orderBy size or age, limit, byFolder): the objects that meet all conditions: count, size, examples, and an id "found" that a propose_change step takes instead of keys, for up to an hour. byFolder adds the newest write and the bytes older than 90 days of each folder. Use it for "large files nobody changed for months"
- preview (bucket, key: text, CSV, JSON, Parquet rows); sql (bucket, key, sql: SQLite SELECT over table "data")
- bucket_config (bucket: policy, CORS, lifecycle, public access, encryption... and the "versions" needed to change a section)
- audit (all buckets, grouped by finding, or one bucket in detail: security, protection and cost findings)
- goals: every goal of the person, how many buckets meet it, and the others grouped by reason. With a bucket: that one in detail. Read this before you judge or change a bucket
- news: what happened to the buckets since the person last looked: settings changed somewhere else, such as a new rule that deletes everything or a bucket that is public now, new and missing buckets, sizes that jumped, and rules made here without effect. Use it for "what changed" and "is anything wrong"
- unmanaged (connection, bucket: optional): folders with dates in their names, such as logs/2023-12-27/, that no lifecycle rule and no goal looks after, oldest first. Names only: no size, and a date in a name is a hint, because rules count from the time an object was written. Use it when storage grows, when a size goal is exceeded, or when the person asks what can be cleaned up
- overview (orderBy growth, size or cost): every bucket of every connection with size, objects, growth and estimated storage cost, and the totals of all
- space (bucket): whole-bucket size, cost and trend from the provider's monitoring, at any size. With prefix, also exact numbers for that folder within a fixed number of requests
- inventory_discover (bucket); inventory_analyze (bucket, manifestKey, inventoryBucket): numbers from the provider's inventory files
- lakehouse (bucket, prefix: Delta, Iceberg, Lance tables); inspect_local_table (path, format)
- deleted (bucket, prefix: restorable objects); cors_probe (bucket, key, origin, method, requestHeaders: checked against the bucket's rules)
- explain_url (url: why a presigned URL fails); eval_access (request, state: why AWS returns 403); cost (objectCount, avgObjectBytes, fromTier, toTier, retentionDays)
- changes (recent changes, or one by changeId; waitSeconds waits for a person's decision and the result); transfers (running and recent jobs)
Results say when they are partial, stopped early, unknown or unreadable. Repeat that to the user; never treat it as "none". Never page through a whole large bucket: use space or find, or ask for a folder. When a result says that a list was cut, the same call with the "offset" it names shows the rest.`

const OPERATIONS = [
  'connections',
  'list_buckets',
  'list',
  'search',
  'find',
  'stat',
  'preview',
  'sql',
  'bucket_config',
  'audit',
  'goals',
  'overview',
  'news',
  'unmanaged',
  'space',
  'inventory_discover',
  'inventory_analyze',
  'lakehouse',
  'inspect_local_table',
  'deleted',
  'cors_probe',
  'explain_url',
  'eval_access',
  'cost',
  'changes',
  'transfers',
] as const

export const inspectShape = {
  operation: z.enum(OPERATIONS),
  connection: z
    .string()
    .optional()
    .describe(
      'Connection name. Without it, the current connection is used. "sandbox" is demo data.',
    ),
  bucket: z.string().optional(),
  prefix: z.string().optional(),
  key: z.string().optional(),
  query: z.string().optional().describe('search: text the key must contain'),
  sql: z.string().optional(),
  recursive: z.boolean().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_FOUND)
    .optional()
    .describe('Most items or rows to return. find: most objects to select'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Only to read on after a cut result: how many entries to skip'),
  olderThanDays: z.number().min(0).optional().describe('find: last written at least this long ago'),
  newerThanDays: z.number().min(0).optional().describe('find: last written within this time'),
  minBytes: z.number().min(0).optional(),
  maxBytes: z.number().min(0).optional(),
  nameEndsWith: z.string().min(1).optional().describe('find: such as ".csv", in any case'),
  nameContains: z.string().min(1).optional().describe('find: text in the key, in any case'),
  storageClass: z.string().min(1).optional().describe('find: the class the objects are in now'),
  orderBy: z.enum(['size', 'age', 'growth', 'cost']).optional(),
  byFolder: z.boolean().optional(),
  cursor: z.string().optional().describe('list: nextCursor from the previous page'),
  manifestKey: z.string().optional(),
  inventoryBucket: z.string().optional(),
  url: z.string().optional(),
  origin: z.string().optional(),
  method: z.string().optional(),
  requestHeaders: z.array(z.string()).optional(),
  request: z.record(z.string(), z.unknown()).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  objectCount: z.number().min(1).optional(),
  avgObjectBytes: z.number().min(0).optional(),
  fromTier: z.string().optional(),
  toTier: z.string().optional(),
  retentionDays: z.number().min(0).optional(),
  path: z.string().optional().describe('inspect_local_table: local table directory'),
  format: z.enum(['delta', 'iceberg', 'hudi']).optional(),
  changeId: z.string().optional(),
  waitSeconds: z.number().int().min(0).max(50).optional(),
}

export const inspectArgs = toolArgs(inspectShape)
export type InspectInput = z.infer<typeof inspectArgs>

/** The change once it is decided and finished, or as it is when the time is up. */
async function settled(id: string, waitSeconds: number, signal?: AbortSignal) {
  const until = Date.now() + waitSeconds * 1000
  for (;;) {
    const change = getChange(id)
    const open = change?.status === 'pending' || change?.status === 'applying'
    if (!open || Date.now() >= until || signal?.aborted) return change
    await new Promise((r) => setTimeout(r, 500))
  }
}

const FOLDERS_SHOWN = 50
/** MCP clients commonly give up on a tool after 60 seconds, and would then get nothing at all. */
const FOLDER_TIME_LIMIT_MS = 45_000

/** The biggest folders. The rest are counted, so the list does not look whole. */
function shortSpace(report: SpaceReport) {
  const { folder } = report
  const more = (folder?.folders.length ?? 0) - FOLDERS_SHOWN
  if (!folder || more <= 0) return report
  return {
    ...report,
    folder: { ...folder, folders: folder.folders.slice(0, FOLDERS_SHOWN), foldersNotShown: more },
  }
}

const NAMES_SHOWN = 20
/** The names behind one sentence. The count is always whole. */
const names = (list: string[], limit = NAMES_SHOWN) => ({
  count: list.length,
  buckets: list.slice(0, limit),
  ...(list.length > limit ? { bucketsNotShown: list.length - limit } : {}),
})

/** "97 buckets: no rule" instead of 97 entries. Numbers and names in a sentence do not split a group. */
function byReason(rows: GoalResult[], limit?: number) {
  const kind = (b: GoalResult) =>
    JSON.stringify([b.status, b.publicNow, b.why.map((w) => w.replace(/"[^"]*"|[\d.,]+/g, '#'))])
  return [...Map.groupBy(rows, kind).values()]
    .sort((a, b) => Number(Boolean(b[0]!.publicNow)) - Number(Boolean(a[0]!.publicNow)))
    .map((list) => {
      const { status, why, publicNow, reason } = list[0]!
      const same = list.every((b) => JSON.stringify(b.why) === JSON.stringify(why))
      return {
        status,
        ...(publicNow ? { publicNow } : {}),
        ...(status === 'exempt' ? { example: reason } : same ? { why } : { whyForExample: why }),
        ...names(
          list.map((b) => `${b.connection}/${b.bucket}`),
          limit,
        ),
      }
    })
}

const ROWS_SHOWN = 300

/** All buckets in short: the totals, then one line each, the biggest first. */
function shortOverview(rows: BucketRow[], orderBy: 'size' | 'growth' | 'cost', limit = ROWS_SHOWN) {
  const costOf = (b: BucketRow) => b.monthlyUsd
  const by = {
    size: (b: BucketRow) => b.bytes,
    growth: (b: BucketRow) => b.growth?.bytes,
    cost: costOf,
  }
  const value = (b: BucketRow) => by[orderBy](b) ?? -Infinity
  const sorted = [...rows].sort((a, b) => (value(b) > value(a) ? 1 : value(b) < value(a) ? -1 : 0))
  const sum = (list: BucketRow[], of: (b: BucketRow) => number | undefined) =>
    list.reduce((n, b) => n + (of(b) ?? 0), 0)
  const usd = (n: number) => Math.round(n * 100) / 100
  const sized = rows.filter((b) => b.bytes !== undefined)
  const priced = rows.filter((b) => costOf(b) !== undefined)
  const rest = sorted.slice(limit)
  const unread = Map.groupBy(
    rows.filter((b) => b.sizeError),
    (b) => b.sizeError!,
  )
  return {
    totals: {
      buckets: rows.length,
      bytes: sum(rows, (b) => b.bytes),
      objects: sum(rows, (b) => b.objects),
      monthlyUsd: usd(sum(rows, costOf)),
      ...(sized.length < rows.length ? { withoutSize: rows.length - sized.length } : {}),
      ...(priced.length < rows.length ? { withoutCost: rows.length - priced.length } : {}),
    },
    orderBy,
    columns:
      'connection/bucket | bytes | objects | growth in bytes | in days | storage, USD per month',
    buckets: sorted
      .slice(0, limit)
      .map((b) =>
        [
          `${b.connection}/${b.bucket}`,
          b.bytes,
          b.objects,
          b.growth?.bytes,
          b.growth?.days,
          costOf(b) === undefined ? undefined : usd(costOf(b)!),
        ]
          .map((v) => v ?? '?')
          .join(' | '),
      ),
    ...(rest.length > 0
      ? { bucketsNotShown: { count: rest.length, bytes: sum(rest, (b) => b.bytes) } }
      : {}),
    ...(unread.size > 0
      ? {
          sizeProblems: [...unread].map(([why, list]) => ({
            why,
            ...names(list.map((b) => `${b.connection}/${b.bucket}`)),
          })),
        }
      : {}),
    meaning:
      '"?" is not known, and the totals leave it out. Cost is storage at list price, without requests and traffic. Sizes are what the provider measured last, usually hours to two days ago.',
  }
}

const AUDITED_IN_FULL = 10

/** Many buckets: what is wrong, and where. One bucket can be asked for in full. */
function shortAudit(report: AuditReport) {
  const { buckets, incompleteReasons, ...rest } = report
  if (buckets.length <= AUDITED_IN_FULL) return report
  const order = ['critical', 'high', 'medium', 'info']
  const all = buckets.flatMap((b) => b.findings)
  const found = (list: AuditFinding[]) =>
    [...Map.groupBy(list, (f) => `${f.code}\0${f.severity}`).values()]
      .sort((a, b) => order.indexOf(a[0]!.severity) - order.indexOf(b[0]!.severity))
      .map((same) => {
        const { code, severity, category, title, remediation, fix, goal } = same[0]!
        return {
          code,
          severity,
          category,
          title,
          remediation,
          ...(fix ? { fix } : {}),
          ...(goal ? { goal } : {}),
          ...names(same.map((f) => f.bucket)),
        }
      })
  const unread = Map.groupBy(
    buckets.filter((b) => b.status !== 'scanned'),
    (b) => b.error ?? `not checked: ${b.unreadable.join(', ')}`,
  )
  const own = new Set(buckets.map((b) => `${b.bucket}: `))
  return {
    ...rest,
    incompleteReasons: incompleteReasons.filter((r) => ![...own].some((b) => r.startsWith(b))),
    unread: [...unread].map(([why, list]) => ({ why, ...names(list.map((b) => b.bucket)) })),
    findings: found(all.filter((f) => !f.dismissed)),
    dismissed: all.filter((f) => f.dismissed).length,
    withoutFindings: buckets.filter((b) => b.status === 'scanned' && b.findings.length === 0)
      .length,
    more: 'Ask with a bucket for the details of one.',
  }
}

/**
 * One page, small enough to be shown whole. Cutting it afterwards would lose the entries between the
 * cut and `nextCursor`.
 */
async function listPage(
  driver: StorageDriver,
  bucket: string,
  opts: { prefix: string; delimiter: string; cursor?: string; maxKeys: number },
) {
  for (let { maxKeys } = opts; ; ) {
    const page = await driver.listObjects(bucket, { ...opts, maxKeys })
    const short = {
      prefix: page.prefix,
      folders: page.folders.map((f) => f.key),
      objects: page.objects.map(({ name: _name, isFolder: _folder, ...o }) => o),
      truncated: page.truncated,
      nextCursor: page.nextCursor,
    }
    const size = JSON.stringify(short, null, 1).length
    if (size < MAX_CHARS * 0.9 || maxKeys <= 1) return short
    maxKeys = Math.max(1, Math.floor((maxKeys * MAX_CHARS * 0.7) / size))
  }
}

export async function inspectStorage(
  input: InspectInput,
  ctx: {
    cwd: string
    /** The connection that is meant when the input names none. */
    connection?: string
    signal?: AbortSignal
    /** Asks a person for a local folder. Without it, only the project can be read. */
    askRead?: (folder: string, path: string) => Promise<void>
  },
): Promise<unknown> {
  const { signal } = ctx
  const need = <K extends keyof InspectInput>(name: K): NonNullable<InspectInput[K]> => {
    const value = input[name]
    if (value === undefined || value === '') {
      throw new Error(`"${name}" is required for ${input.operation}.`)
    }
    return value as NonNullable<InspectInput[K]>
  }

  if (input.operation !== 'find' && (input.limit ?? 0) > 5000) {
    throw new Error(`"limit" can be at most 5000 for ${input.operation}.`)
  }

  // These do not touch a connection.
  switch (input.operation) {
    case 'connections':
      return {
        connections: listConnections().map(({ id, provider, isDefault, builtIn }) => ({
          name: id,
          provider,
          ...(isDefault ? { default: true } : {}),
          ...(builtIn ? { demo: true } : {}),
        })),
        ...(ctx.connection ? { current: ctx.connection } : {}),
      }
    case 'explain_url':
      return explainPresignedUrl(need('url'))
    case 'eval_access':
      return evaluateAccess(need('request'), need('state'))
    case 'cost':
      return simulateStorageTransition({
        objectCount: need('objectCount'),
        avgObjectBytes: need('avgObjectBytes'),
        fromTier: (input.fromTier ?? 'STANDARD') as StorageTier,
        toTier: need('toTier') as StorageTier,
        expectedRetentionDays: input.retentionDays,
      })
    case 'inspect_local_table':
      return inspectLocalTable(
        need('format'),
        await allowLocalPath(ctx.cwd, need('path'), ctx.askRead),
        {
          retentionMs: (input.retentionDays ?? 7) * 864e5,
        },
      )
    case 'transfers':
      return { jobs: jobs.list(input.limit ?? 20) }
    case 'changes': {
      if (input.changeId) {
        const change = await settled(input.changeId, input.waitSeconds ?? 0, signal)
        if (!change) throw new Error(`Change "${input.changeId}" not found.`)
        const sizes = effectsOf(change)
        return {
          ...changeForModel(changeView(change)),
          // Two measurements. `expected` is what a new rule was to delete at once.
          ...(sizes.length > 0 ? { sizes: sizes.slice(0, NEWS_SHOWN) } : {}),
        }
      }
      const found = listChanges({
        limit: input.limit ?? 20,
        connectionId: input.connection,
        bucket: input.bucket,
      })
      return {
        changes: found.map(({ id, createdAt, actor, connectionId, bucket, title, status }) => ({
          id,
          createdAt,
          actor,
          connectionId,
          bucket,
          title,
          status,
        })),
      }
    }
  }

  if (input.operation === 'goals' || input.operation === 'overview') {
    const only = input.connection ? getDriver(input.connection).id : undefined
    if (only && !connectionsInUse(listGoals()).includes(only)) {
      throw new Error(`"${only}" is not part of the overview. Leave the connection out.`)
    }
    await refreshOverview()
    const now = overview(undefined, only)
    const mine = (b: { bucket: string }) => !input.bucket || b.bucket === input.bucket
    const shared = { failures: now.failures, ...(now.demo ? { demo: true } : {}) }
    if (input.operation === 'overview') {
      const { orderBy = 'growth' } = input
      if (orderBy === 'age') throw new Error('"orderBy" is growth, size or cost for overview.')
      return { ...shared, ...shortOverview(now.buckets.filter(mine), orderBy, input.limit) }
    }
    return {
      ...shared,
      goals: now.goals.map((g) => ({
        goalId: g.goal.id,
        goal: g.text,
        input: goalInput(g.goal),
        counts: g.counts,
        ...(input.bucket
          ? { buckets: g.buckets.filter(mine) }
          : // Those that meet it are only counted.
            {
              groups: byReason(
                g.buckets.filter((b) => mine(b) && b.status !== 'met'),
                input.limit,
              ),
            }),
      })),
    }
  }

  if (input.operation === 'news') {
    const only = input.connection ? getDriver(input.connection).id : undefined
    if (only && !connectionsInUse(listGoals()).includes(only)) {
      throw new Error(`"${only}" is not part of the overview. Leave the connection out.`)
    }
    await refreshOverview({ everything: true })
    const all = news(only).filter((n) => !input.bucket || n.bucket === input.bucket)
    const from = input.offset ?? 0
    const shown = all.slice(from, from + (input.limit ?? NEWS_SHOWN))
    const next = from + shown.length
    return {
      failures: failuresOf(only ? [only] : connectionsInUse(listGoals())),
      total: all.length,
      buckets: shown.map(({ id: _id, since, back, items, ...n }) => ({
        ...n,
        lastKnown: since,
        changes: items.map(({ text, urgent, change }) => ({
          text,
          ...(urgent ? { urgent } : {}),
          ...(change ? { changeId: change } : {}),
        })),
        ...(back.length > 0 ? { canPutBack: back } : {}),
      })),
      ...(next < all.length ? { more: `Use offset ${next} for the rest.` } : {}),
      meaning:
        'Settings were changed somewhere else, not through this tool. Who did it, and exactly when, is not known. An empty list means that nothing differs in what could be read.',
    }
  }

  if (input.operation === 'unmanaged') {
    const connection = input.connection && getDriver(input.connection).id
    const which = {
      connection: connection || undefined,
      ...(input.bucket ? { bucket: input.bucket } : {}),
    }
    const time = AbortSignal.timeout(FOLDER_TIME_LIMIT_MS)
    await findUnmanaged({ ...which, signal: signal ? AbortSignal.any([signal, time]) : time })
    signal?.throwIfAborted()
    const { folders, running: _running, done: _done, total: _total, ...rest } = unmanaged(which)
    const limit = input.limit ?? 100
    return {
      folders: folders.slice(0, limit),
      ...(folders.length > limit ? { foldersNotShown: folders.length - limit } : {}),
      ...rest,
      meaning:
        'undated: folders without a rule whose names carry no date, so nothing is known about them. partly: buckets of which only a part was looked at. never: buckets not looked at, because the time ran out; ask for them one by one.',
    }
  }

  const driver = getDriver(input.connection || ctx.connection)
  const prefix = input.prefix ?? ''
  const read = async (): Promise<object> => {
    if (input.operation === 'list_buckets') return { buckets: await driver.listBuckets() }
    if (input.operation === 'audit') {
      return shortAudit(
        await runAudit(driver, {
          bucket: input.bucket,
          timeLimitMs: FOLDER_TIME_LIMIT_MS,
          signal,
        }),
      )
    }
    const bucket = need('bucket')
    switch (input.operation) {
      case 'list':
        return listPage(driver, bucket, {
          prefix,
          delimiter: input.recursive ? '' : '/',
          cursor: input.cursor,
          maxKeys: Math.min(1000, input.limit ?? 200),
        })
      case 'search':
        return searchBucketObjects(driver, bucket, {
          prefix,
          query: need('query'),
          limit: input.limit ?? 100,
          maxScan: 20_000,
          signal,
        })
      case 'find': {
        const { orderBy } = input
        if (orderBy === 'growth' || orderBy === 'cost') {
          throw new Error('"orderBy" is size or age for find.')
        }
        return findObjects(driver, bucket, {
          ...input,
          orderBy,
          timeLimitMs: FOLDER_TIME_LIMIT_MS,
          signal,
        })
      }
      case 'stat': {
        const key = need('key')
        const stat = await driver.statObject(bucket, key)
        const page = await driver
          .listObjectVersions(bucket, { prefix: key, maxKeys: 50 })
          .catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
        if ('error' in page) return { stat, versionsUnreadable: page.error }
        return {
          stat,
          versions: page.versions.filter((v) => v.key === key),
          versionsTruncated: page.truncated && page.versions.at(-1)?.key === key,
        }
      }
      case 'preview':
        return previewObject(driver, bucket, need('key'), { maxRows: input.limit ?? 50 })
      case 'sql':
        return queryCloudObjectSql(driver, bucket, need('key'), need('sql'), {
          maxResultRows: input.limit ?? 200,
          signal,
        })
      case 'bucket_config':
        return readBucket(driver, bucket)
      case 'space':
        return shortSpace(
          await readSpace(driver, bucket, {
            prefix,
            folder: input.prefix !== undefined,
            timeLimitMs: FOLDER_TIME_LIMIT_MS,
            signal,
          }),
        )
      case 'inventory_discover': {
        const problems: string[] = []
        const inventories = await discoverBucketInventories(driver, bucket, signal, problems)
        return { inventories, problems }
      }
      case 'inventory_analyze':
        return analyzeBucketInventory(driver, bucket, need('manifestKey'), {
          inventoryBucket: input.inventoryBucket,
          prefix,
          signal,
        })
      case 'lakehouse':
        return inspectCloudLakehouseDetailed(driver, bucket, prefix, { signal })
      case 'deleted':
        return scanDeletedObjects(driver, bucket, prefix, signal)
      default:
        return probeCors(driver, bucket, {
          key: input.key,
          origin: need('origin'),
          method: input.method,
          requestHeaders: input.requestHeaders,
        })
    }
  }
  return { connectionId: driver.id, bucket: input.bucket, ...(await read()) }
}
