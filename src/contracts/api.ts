/**
 * Canonical runtime Zod contracts shared across Backend API responses, Agent Action Cards,
 * SSE stream events, and contract tests.
 *
 * Prevents silent field-name drift (e.g., `scannedObjects` vs `totalObjects`, `items` vs `keys`,
 * `q` vs `query`) before code ever reaches production.
 */
import { z } from 'zod'

export const SafeFixActionIdSchema = z.enum([
  'enable_bpa',
  'add_abort_mpu_7d',
  'fix_128kib_lifecycle',
  'enable_encryption_aes256',
  'remove_public_policy_wildcard',
  'add_noncurrent_expire_90d',
  'abort_stale_multiparts',
  'apply_cors_rule',
])

export const SafeFixActionCardSchema = z.object({
  kind: z.literal('safe_fix'),
  id: z.string().min(1),
  connectionId: z.string().min(1),
  bucket: z.string().min(1),
  actionId: SafeFixActionIdSchema.optional(),
  snapshotId: z.string().min(1).optional(),
  title: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'info']).optional(),
  summary: z.string(),
  applied: z.boolean().optional(),
  rollback: z.boolean().optional(),
  diff: z.string().optional(),
  terraformHcl: z.string().optional(),
})

export const SqlResultActionCardSchema = z.object({
  kind: z.literal('sql_result'),
  id: z.string().min(1),
  connectionId: z.string().min(1),
  bucket: z.string().min(1),
  key: z.string().min(1),
  sql: z.string().min(1),
  columns: z.array(z.string().min(1)).min(1),
  rows: z.array(z.record(z.string(), z.unknown())),
  totalMatched: z.number().int().nonnegative(),
  scannedRows: z.number().int().nonnegative(),
  sourceTruncated: z.boolean().optional(),
})

export const InsightSummaryActionCardSchema = z.object({
  kind: z.literal('insight_summary'),
  id: z.string().min(1),
  connectionId: z.string().min(1),
  bucket: z.string().min(1),
  prefix: z.string(),
  subtype: z.enum(['space', 'lakehouse', 'inventory']),
  title: z.string().min(1),
  metrics: z
    .array(
      z.object({
        label: z.string().min(1),
        value: z.string().min(1),
        tone: z.enum(['default', 'warn', 'good']).optional(),
      }),
    )
    .min(1),
  hasInventoryOption: z.boolean().optional(),
  inventoryManifestKey: z.string().optional(),
  inventoryBucket: z.string().optional(),
})

export const TransferJobActionCardSchema = z.object({
  kind: z.literal('transfer_job'),
  id: z.string().min(1),
  jobId: z.string().min(1),
  jobKind: z.string().min(1),
  title: z.string().min(1),
  source: z.string().optional(),
  destination: z.string().min(1),
  status: z.string().min(1),
  itemsTotal: z.number().int().nonnegative(),
})

export const AgentActionCardSchema = z.discriminatedUnion('kind', [
  SafeFixActionCardSchema,
  SqlResultActionCardSchema,
  InsightSummaryActionCardSchema,
  TransferJobActionCardSchema,
])

export const AgentUiEffectSchema = z.object({
  kind: z.literal('refresh_views'),
  connectionId: z.string().optional(),
  bucket: z.string().optional(),
  reason: z.string().min(1),
})

const FiniteNonNegNumber = z.number().finite().nonnegative()

export const SpaceAnalyticsReportSchema = z.object({
  bucket: z.string().min(1),
  prefix: z.string(),
  provider: z.string().min(1),
  pricing: z.object({
    currency: z.string().min(1),
    symbol: z.string().min(1),
    standardPerGbMonth: FiniteNonNegNumber,
    iaPerGbMonth: FiniteNonNegNumber,
    archivePerGbMonth: FiniteNonNegNumber,
    deepArchivePerGbMonth: FiniteNonNegNumber.optional(),
    iaMinBillableBytes: FiniteNonNegNumber,
  }),
  coverage: z.enum(['exact', 'objects-only', 'provider-stat', 'stratified-sample', 'inventory']),
  scanMode: z.enum(['quick', 'standard', 'deep', 'inventory']).optional(),
  cached: z.boolean().optional(),
  scannedObjects: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sampledFolders: z.number().int().nonnegative().optional(),
  totalTopLevelFolders: z.number().int().nonnegative().optional(),
  apiCost: z
    .object({
      listCalls: z.number().int().nonnegative(),
      getCalls: z.number().int().nonnegative(),
      elapsedMs: FiniteNonNegNumber,
      estimatedUsd: FiniteNonNegNumber,
    })
    .optional(),
  inventorySource: z
    .object({
      manifestKey: z.string().min(1),
      format: z.string().min(1),
      filesProcessed: z.number().int().nonnegative(),
      totalFiles: z.number().int().nonnegative(),
      rowsProcessed: z.number().int().nonnegative(),
      truncated: z.boolean(),
    })
    .optional(),
  discoveredInventories: z
    .array(
      z.object({
        id: z.string().min(1),
        bucket: z.string().min(1),
        manifestKey: z.string().min(1),
        format: z.string().optional(),
        source: z.enum(['bucket-config', 'prefix-probe']),
      }),
    )
    .optional(),
  totalBytes: FiniteNonNegNumber,
  totalBillableBytes: FiniteNonNegNumber,
  estimatedMonthlyUsd: FiniteNonNegNumber,
  smallObjectCount: z.number().int().nonnegative(),
  smallFileIaPenaltyBytes: FiniteNonNegNumber,
  smallFileIaWasteUsd: FiniteNonNegNumber,
  treemap: z.array(
    z.object({
      prefix: z.string(),
      name: z.string(),
      isFolder: z.boolean(),
      bytes: FiniteNonNegNumber,
      billableBytes: FiniteNonNegNumber,
      objectCount: z.number().int().nonnegative(),
      smallUnder128KiB: z.number().int().nonnegative(),
      estimatedMonthlyUsd: FiniteNonNegNumber,
      sharePct: FiniteNonNegNumber,
    }),
  ),
  sizeHistogram: z.array(
    z.object({
      label: z.string().min(1),
      minBytes: FiniteNonNegNumber,
      maxBytes: FiniteNonNegNumber.nullable(),
      count: z.number().int().nonnegative(),
      bytes: FiniteNonNegNumber,
    }),
  ),
  storageClasses: z.array(
    z.object({
      storageClass: z.string().min(1),
      count: z.number().int().nonnegative(),
      bytes: FiniteNonNegNumber,
      billableBytes: FiniteNonNegNumber,
      estimatedMonthlyUsd: FiniteNonNegNumber,
    }),
  ),
  // Absent numbers are unknown, not zero.
  hiddenWaste: z.object({
    versionsRead: z.enum(['full', 'partial', 'unreadable']),
    noncurrentVersionCount: z.number().int().nonnegative().optional(),
    noncurrentVersionBytes: FiniteNonNegNumber.optional(),
    deleteMarkerCount: z.number().int().nonnegative().optional(),
    multipartsRead: z.enum(['full', 'partial', 'unreadable']),
    incompleteMultipartCount: z.number().int().nonnegative().optional(),
    noncurrentMonthlyUsd: FiniteNonNegNumber.optional(),
  }),
  topLargestObjects: z.array(
    z.object({
      key: z.string().min(1),
      size: FiniteNonNegNumber,
      storageClass: z.string().min(1),
      lastModified: z.string().optional(),
    }),
  ),
})

export const LanceIndexSummarySchema = z.object({
  name: z.string(),
  indexType: z.string(),
  columns: z.array(z.string()),
  indexedFragments: z.number().int().nonnegative().optional(),
  unindexedFragments: z.number().int().nonnegative().optional(),
  totalFragments: z.number().int().nonnegative(),
  sizeBytes: FiniteNonNegNumber,
  datasetVersion: z.number().int().nonnegative(),
})

export const LanceTableStatsSchema = z.object({
  version: z.number().int().nonnegative(),
  totalVersionsListed: z.number().int().nonnegative(),
  versionsTruncated: z.boolean(),
  namingScheme: z.enum(['v1', 'v2']),
  writerVersion: z.string().optional(),
  branch: z.string().optional(),
  fragmentCount: z.number().int().nonnegative(),
  physicalRows: z.number().int().nonnegative(),
  deletedRows: z.number().int().nonnegative(),
  logicalRows: z.number().int().nonnegative(),
  deletionRatioPct: FiniteNonNegNumber,
  smallFragmentsUnder32MiB: z.number().int().nonnegative(),
  vectorColumns: z.array(z.string()),
  blobColumns: z.array(z.string()),
  indices: z.array(LanceIndexSummarySchema).optional(),
  unindexedFragments: z.number().int().nonnegative().optional(),
  basePaths: z.array(z.string()),
})

export const LakehouseTableSchema = z.object({
  format: z.enum(['delta', 'iceberg', 'lance']),
  bucket: z.string().min(1),
  tablePath: z.string(),
  tableName: z.string().min(1),
  formatVersion: z.string().optional(),
  metadataComplete: z.boolean(),
  incompleteReasons: z.array(
    z.object({
      code: z.enum([
        'listing-truncated',
        'unreadable',
        'too-large',
        'history-gap',
        'unsupported',
        'ambiguous-latest',
        'no-totals',
      ]),
      detail: z.string(),
    }),
  ),
  schema: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      nullable: z.boolean(),
    }),
  ),
  partitions: z.array(z.string()),
  snapshots: z.array(
    z.object({
      id: z.string(),
      timestamp: z.string(),
      operation: z.string(),
      summary: z.string(),
    }),
  ),
  // Absent numbers are unknown, not zero.
  activeDataFiles: z.number().int().nonnegative().optional(),
  activeBytes: FiniteNonNegNumber.optional(),
  smallFilesUnder32MiB: z.number().int().nonnegative().optional(),
  healthStatus: z.enum(['healthy', 'needs-compaction', 'unknown']),
  recommendations: z.array(z.string()),
  safeSqlCommands: z.array(z.string()),
  lanceStats: LanceTableStatsSchema.optional(),
})

export const LakehouseInspectionResultSchema = z.object({
  tables: z.array(LakehouseTableSchema),
  apiCost: z.object({
    listCalls: z.number().int().nonnegative(),
    getCalls: z.number().int().nonnegative(),
    elapsedMs: FiniteNonNegNumber,
    estimatedUsd: FiniteNonNegNumber,
  }),
  scannedDirs: z.number().int().nonnegative(),
  scanTruncated: z.boolean(),
})

export const ObjectSearchResponseSchema = z.object({
  bucket: z.string().min(1),
  prefix: z.string(),
  q: z.string(),
  scanned: z.number().int().nonnegative(),
  truncated: z.boolean(),
  objects: z.array(
    z.object({
      key: z.string().min(1),
      name: z.string().min(1),
      isFolder: z.boolean(),
      size: FiniteNonNegNumber,
    }),
  ),
})

export const SqlQueryResponseSchema = z.object({
  sql: z.string().min(1),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  totalMatched: z.number().int().nonnegative(),
  scannedRows: z.number().int().nonnegative(),
  truncatedSource: z.boolean(),
  elapsedMs: FiniteNonNegNumber,
  engine: z.literal('builtin-sql'),
})

export const SqlAssistResponseSchema = z.object({
  sql: z.string().min(1),
  explanation: z.string().min(1),
  mode: z.enum(['ai', 'heuristic']),
  configured: z.boolean(),
})

export const SessionDetailResponseSchema = z.object({
  meta: z.object({
    id: z.string().min(1),
    title: z.string(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    cwd: z.string(),
    model: z.string().optional(),
    mode: z.string().optional(),
  }),
  messages: z.array(z.unknown()),
  cardsByCallId: z.record(z.string(), z.array(AgentActionCardSchema)),
})

export const SseDonePayloadSchema = z.object({
  sessionId: z.string().min(1),
  answer: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  aborted: z.boolean(),
  unconsumedSteers: z.array(z.string().min(1)).optional(),
})
