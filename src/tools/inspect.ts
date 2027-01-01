/** Every read the agent and MCP clients can make, behind one flat, typed input. */
import { z } from 'zod'
import { readBucket } from '../change/config.js'
import { jobs } from '../change/jobs.js'
import { changeView } from '../change/kernel.js'
import { getChange, listChanges } from '../change/store.js'
import { getDriver } from '../drivers/registry.js'
import type { StorageDriver } from '../drivers/types.js'
import { type AuditFinding, type AuditReport, runAudit } from '../engine/audit.js'
import { probeCors } from '../engine/cors.js'
import { scanDeletedObjects } from '../engine/deleted.js'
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
import { type GoalResult, overview, refreshOverview } from '../goals/overview.js'
import { findUnmanaged, unmanaged } from '../goals/unmanaged.js'
import { type StorageTier, simulateStorageTransition } from '../storage/cost.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import { allowLocalPath } from './files.js'
import { MAX_CHARS } from './output.js'
import { changeForModel } from './propose.js'

export const INSPECT_DESCRIPTION = `Read cloud object storage. Never writes. Operations:
- list_buckets; list (bucket, prefix: one folder level, or recursive=true); search (bucket, query, prefix); stat (bucket, key: metadata, tags, versions)
- preview (bucket, key: text, CSV, JSON, Parquet rows); sql (bucket, key, sql: SQLite SELECT over table "data")
- bucket_config (bucket: policy, CORS, lifecycle, public access, encryption... and the "versions" needed to change a section)
- audit (all buckets, grouped by finding, or one bucket in detail: security, protection and cost findings)
- goals: every goal of the person, how many buckets meet it, and the others grouped by reason. With a bucket: that one in detail. Read this before you judge or change a bucket
- unmanaged (connection, bucket: optional): folders with dates in their names, such as logs/2023-12-27/, that no lifecycle rule and no goal looks after, oldest first. Names only: no size, and a date in a name is a hint, because rules count from the time an object was written. Use it when storage grows, when a size goal is exceeded, or when the person asks what can be cleaned up
- overview: every bucket of every connection with size, objects and growth, largest growth first
- space (bucket): whole-bucket size, cost and trend from the provider's monitoring, at any size. With prefix, also exact numbers for that folder within a fixed number of requests
- inventory_discover (bucket); inventory_analyze (bucket, manifestKey, inventoryBucket): numbers from the provider's inventory files
- lakehouse (bucket, prefix: Delta, Iceberg, Lance tables); inspect_local_table (path, format)
- deleted (bucket, prefix: restorable objects); cors_probe (bucket, key, origin, method, requestHeaders: checked against the bucket's rules)
- explain_url (url: why a presigned URL fails); eval_access (request, state: why AWS returns 403); cost (objectCount, avgObjectBytes, fromTier, toTier, retentionDays)
- changes (recent changes, or one by changeId; waitSeconds waits for a person's decision and the result); transfers (running and recent jobs)
Results say when they are partial, stopped early, unknown or unreadable. Repeat that to the user; never treat it as "none". Never page through a whole large bucket: use space, or ask for a folder.`

const OPERATIONS = [
  'list_buckets',
  'list',
  'search',
  'stat',
  'preview',
  'sql',
  'bucket_config',
  'audit',
  'goals',
  'overview',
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
  limit: z.number().int().min(1).max(5000).optional().describe('Most items or rows to return'),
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

const inspectSchema = z.object(inspectShape)
export type InspectInput = z.infer<typeof inspectSchema>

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

  // These do not touch a connection.
  switch (input.operation) {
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
        return changeForModel(changeView(change))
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
    await refreshOverview()
    const now = overview()
    const mine = (b: { connection: string; bucket: string }) =>
      (!input.connection || b.connection.toLowerCase() === input.connection.toLowerCase()) &&
      (!input.bucket || b.bucket === input.bucket)
    const limit = input.limit ?? 100
    const cut = <T>(list: T[]) => ({
      buckets: list.slice(0, limit),
      ...(list.length > limit ? { bucketsNotShown: list.length - limit } : {}),
    })
    const shared = { failures: now.failures, ...(now.demo ? { demo: true } : {}) }
    if (input.operation === 'overview') {
      const rows = now.buckets
        .filter(mine)
        .sort((a, b) => (b.growth?.bytes ?? -Infinity) - (a.growth?.bytes ?? -Infinity))
      return { ...shared, ...cut(rows) }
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
