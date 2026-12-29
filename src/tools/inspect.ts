/** Every read the agent and MCP clients can make, behind one flat, typed input. */
import { z } from 'zod'
import { readBucket } from '../change/config.js'
import { jobs } from '../change/jobs.js'
import { changeView } from '../change/kernel.js'
import { getChange, listChanges } from '../change/store.js'
import { getDriver } from '../drivers/registry.js'
import { analyzeBucketSpace } from '../engine/analytics.js'
import { runAudit } from '../engine/audit.js'
import { probeCors } from '../engine/cors.js'
import { scanDeletedObjects } from '../engine/deleted.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../engine/inventory.js'
import { inspectCloudLakehouseDetailed } from '../engine/lakehouse.js'
import { previewObject } from '../engine/preview.js'
import { searchBucketObjects } from '../engine/search.js'
import { queryCloudObjectSql } from '../engine/sql.js'
import { evaluateAccess } from '../generated/eval-access.mjs'
import { inspectLocalTable } from '../generated/inspect-table.mjs'
import { type StorageTier, simulateStorageTransition } from '../storage/cost.js'
import { explainPresignedUrl } from '../storage/presigned.js'

export const INSPECT_DESCRIPTION = `Read cloud object storage. Never writes. Operations:
- list_buckets; list (bucket, prefix: one folder level, or recursive=true); search (bucket, query, prefix); stat (bucket, key: metadata, tags, versions)
- preview (bucket, key: text, CSV, JSON, Parquet rows); sql (bucket, key, sql: SQLite SELECT over table "data")
- bucket_config (bucket: policy, CORS, lifecycle, public access, encryption... and the "versions" needed to change a section)
- audit (all buckets, or one bucket: security, protection and cost findings)
- space (bucket, prefix, mode quick|standard|deep); inventory_discover (bucket); inventory_analyze (bucket, manifestKey, inventoryBucket): whole-bucket numbers without listing
- lakehouse (bucket, prefix: Delta, Iceberg, Lance tables); inspect_local_table (path, format)
- deleted (bucket, prefix: restorable objects); cors_probe (bucket, key, origin, method, requestHeaders, optional url)
- explain_url (url: why a presigned URL fails); eval_access (request, state: why AWS returns 403); cost (objectCount, avgObjectBytes, fromTier, toTier, retentionDays)
- changes (recent changes, or one by changeId); transfers (running and recent jobs)
Results say when they are partial, sampled or unreadable. Repeat that to the user; never treat it as "none".`

const OPERATIONS = [
  'list_buckets',
  'list',
  'search',
  'stat',
  'preview',
  'sql',
  'bucket_config',
  'audit',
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
    .describe('Connection name. Defaults to the default connection. "sandbox" is demo data.'),
  bucket: z.string().optional(),
  prefix: z.string().optional(),
  key: z.string().optional(),
  query: z.string().optional().describe('search: text the key must contain'),
  sql: z.string().optional(),
  recursive: z.boolean().optional(),
  limit: z.number().int().min(1).max(5000).optional().describe('Most items or rows to return'),
  cursor: z.string().optional().describe('list: nextCursor from the previous page'),
  mode: z.enum(['quick', 'standard', 'deep']).optional(),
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
}

const inspectSchema = z.object(inspectShape)
export type InspectInput = z.infer<typeof inspectSchema>

export async function inspectStorage(
  input: InspectInput,
  ctx: { cwd: string; signal?: AbortSignal },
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
      return inspectLocalTable(need('format'), need('path'), {
        retentionMs: (input.retentionDays ?? 7) * 864e5,
      })
    case 'transfers':
      return { jobs: jobs.list(input.limit ?? 20) }
    case 'changes': {
      if (input.changeId) {
        const change = getChange(input.changeId)
        if (!change) throw new Error(`Change "${input.changeId}" not found.`)
        return changeView(change)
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

  const driver = getDriver(input.connection)
  const prefix = input.prefix ?? ''
  const read = async (): Promise<object> => {
    if (input.operation === 'list_buckets') return { buckets: await driver.listBuckets() }
    if (input.operation === 'audit') return runAudit(driver, { bucket: input.bucket, signal })
    const bucket = need('bucket')
    switch (input.operation) {
      case 'list':
        return driver.listObjects(bucket, {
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
        return analyzeBucketSpace(driver, bucket, { prefix, mode: input.mode ?? 'quick', signal })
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
          url: input.url,
          key: input.key,
          origin: need('origin'),
          method: input.method,
          requestHeaders: input.requestHeaders,
        })
    }
  }
  return { connectionId: driver.id, bucket: input.bucket, ...(await read()) }
}
