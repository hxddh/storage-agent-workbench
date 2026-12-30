/**
 * Built-in Real Interactive Local Sandbox Driver (`sandbox`).
 *
 * Gives every user an instant, zero-credential flagship experience within 3 seconds:
 * - REAL binary `.parquet` files generated via `hyparquet-writer` (decoded live via Range requests!)
 * - REAL `.jsonl.gz` gzip logs, `.csv`, `.json`, `.svg` image preview
 * - REAL Delta Lake (`_delta_log/*.json`) & Apache Iceberg (`metadata/*.metadata.json`) cloud tables
 * - REAL object versions + Delete Markers for testing Time-Travel Undelete live
 * - REAL mutable Governance state (BPA, Policy, Lifecycle, CORS, Encryption, Multiparts) so
 *   1-Click Safe Fixes & Rollbacks change the state of the demo bucket.
 */
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { encodeSampleLanceManifest, formatLanceV2ManifestName } from '../engine/lance.js'
import { validateBucketName } from '../safety/url.js'
import {
  bodyStream,
  clamp,
  cleanEtag,
  decodeMarkers,
  encodeMarkers,
  isFolderMarker,
} from './shared.js'
import type {
  BucketGovernance,
  BucketInfo,
  BucketTotals,
  CloudProvider,
  ConnectionTestResult,
  CopyObjectOptions,
  CorsRule,
  DeleteObjectItem,
  DeleteObjectsResult,
  EncryptionConfig,
  LifecycleRuleView,
  ListPage,
  MultipartUploadPage,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  ObjectVersionPage,
  PublicAccessBlockConfig,
  PutObjectOptions,
  StorageDriver,
  WritePrecondition,
} from './types.js'

interface StoredVersion {
  versionId: string
  isDeleteMarker: boolean
  data: Uint8Array
  size: number
  lastModified: string
  etag?: string
  contentType: string
  storageClass: string
  cacheControl?: string
  contentEncoding?: string
  contentDisposition?: string
  contentLanguage?: string
  metadata: Record<string, string>
  tags: Record<string, string>
}

interface SandboxBucket {
  info: BucketInfo
  objects: Map<string, StoredVersion[]> // newest first
  governance: BucketGovernance
}

const ALL_BLOCKED: PublicAccessBlockConfig = {
  blockPublicAcls: true,
  ignorePublicAcls: true,
  blockPublicPolicy: true,
  restrictPublicBuckets: true,
}

const ABORT_STALE_UPLOADS: LifecycleRuleView = {
  id: 'abort-mpu-7d',
  status: 'Enabled',
  prefix: '',
  abortIncompleteMultipartDays: 7,
}

/** The same codes and statuses S3 answers with, so callers classify sandbox errors the same way. */
function s3Error(code: string, statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { code, statusCode })
}

function newVersionId(b: SandboxBucket): string {
  return b.governance.versioning === 'Enabled' ? `v_${randomUUID().slice(0, 8)}` : 'null'
}

function deleteMarker(versionId: string, lastModified: string): StoredVersion {
  return {
    versionId,
    isDeleteMarker: true,
    data: new Uint8Array(0),
    size: 0,
    lastModified,
    contentType: 'application/octet-stream',
    storageClass: 'STANDARD',
    metadata: {},
    tags: {},
  }
}

const byKey = <T extends { key: string }>(a: T, b: T) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0

function md5Hex(buf: Uint8Array): string {
  return createHash('md5').update(buf).digest('hex')
}

function makeSampleParquet(rowCount: number, tableKind: 'events' | 'orders'): Uint8Array {
  const now = Date.parse('2026-12-25T10:00:00Z')
  if (tableKind === 'orders') {
    const orderIds: string[] = []
    const regions: string[] = []
    const categories: string[] = []
    const amounts: number[] = []
    const statuses: string[] = []
    const createdAt: string[] = []
    const regs = ['us-east-1', 'ap-southeast-1', 'cn-hangzhou', 'eu-central-1']
    const cats = ['compute', 'object-storage', 'egress', 'lakehouse', 'cdn']
    const stats = ['paid', 'paid', 'paid', 'refunded', 'pending']
    for (let i = 0; i < rowCount; i++) {
      orderIds.push(`ORD-2026-${String(10000 + i)}`)
      regions.push(regs[i % regs.length]!)
      categories.push(cats[i % cats.length]!)
      amounts.push(Math.round((19.5 + ((i * 37) % 480)) * 100) / 100)
      statuses.push(stats[i % stats.length]!)
      createdAt.push(new Date(now - i * 3600_000).toISOString())
    }
    const ab = parquetWriteBuffer({
      columnData: [
        { name: 'order_id', data: orderIds, type: 'STRING' },
        { name: 'region', data: regions, type: 'STRING' },
        { name: 'category', data: categories, type: 'STRING' },
        { name: 'amount_usd', data: amounts, type: 'DOUBLE' },
        { name: 'status', data: statuses, type: 'STRING' },
        { name: 'created_at', data: createdAt, type: 'STRING' },
      ],
    })
    return new Uint8Array(ab)
  }

  const eventIds: string[] = []
  const buckets: string[] = []
  const ops: string[] = []
  const statusCodes: number[] = []
  const bytesTransferred: number[] = []
  const latencyMs: number[] = []
  const timestamps: string[] = []
  const opList = [
    'GetObject',
    'PutObject',
    'ListObjectsV2',
    'HeadObject',
    'CompleteMultipartUpload',
  ]
  const bList = ['prod-datalake', 'media-cdn-assets', 'encrypted-backups']
  for (let i = 0; i < rowCount; i++) {
    eventIds.push(`evt_${(100000 + i).toString(36)}`)
    buckets.push(bList[i % bList.length]!)
    ops.push(opList[i % opList.length]!)
    statusCodes.push(i % 19 === 0 ? 403 : i % 37 === 0 ? 503 : 200)
    bytesTransferred.push((i % 15 === 0 ? 4096 : 185_000) + ((i * 1237) % 900_000))
    latencyMs.push(12 + ((i * 29) % 140))
    timestamps.push(new Date(now - i * 45_000).toISOString())
  }
  const ab = parquetWriteBuffer({
    columnData: [
      { name: 'event_id', data: eventIds, type: 'STRING' },
      { name: 'bucket', data: buckets, type: 'STRING' },
      { name: 'operation', data: ops, type: 'STRING' },
      { name: 'http_status', data: statusCodes, type: 'INT32' },
      { name: 'bytes', data: bytesTransferred, type: 'INT32' },
      { name: 'latency_ms', data: latencyMs, type: 'INT32' },
      { name: 'ts', data: timestamps, type: 'STRING' },
    ],
  })
  return new Uint8Array(ab)
}

function inferMime(key: string): string {
  const lower = key.toLowerCase()
  if (lower.endsWith('.parquet')) return 'application/vnd.apache.parquet'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'application/x-ndjson'
  if (lower.endsWith('.gz')) return 'application/gzip'
  if (lower.endsWith('.csv')) return 'text/csv'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain'
  return 'application/octet-stream'
}

export class SandboxStorageDriver implements StorageDriver {
  readonly id = 'sandbox'
  readonly provider: CloudProvider = 'sandbox'
  readonly region = 'us-east-1'
  readonly endpoint = 'sandbox://local'
  readonly defaultBucket?: string = undefined

  private readonly buckets = new Map<string, SandboxBucket>()

  constructor() {
    this.seed()
  }

  private putSeed(
    bucket: SandboxBucket,
    key: string,
    data: Uint8Array | string,
    opts?: {
      contentType?: string
      contentEncoding?: string
      storageClass?: string
      lastModified?: string
      virtualSize?: number
      tags?: Record<string, string>
      metadata?: Record<string, string>
      extraOldVersions?: Array<{ size: number; lastModified: string; isDeleteMarker?: boolean }>
    },
  ): void {
    const bytes = typeof data === 'string' ? new Uint8Array(Buffer.from(data, 'utf8')) : data
    const contentType = opts?.contentType || inferMime(key)
    const storageClass = opts?.storageClass || 'STANDARD'
    const lastModified = opts?.lastModified || '2026-12-25T10:12:00.000Z'
    const versions: StoredVersion[] = [
      {
        versionId: newVersionId(bucket),
        isDeleteMarker: false,
        data: bytes,
        size: opts?.virtualSize ?? bytes.byteLength,
        lastModified,
        etag: md5Hex(bytes),
        contentType,
        contentEncoding: opts?.contentEncoding,
        storageClass,
        metadata: opts?.metadata || {},
        tags: opts?.tags || {},
      },
    ]
    for (const old of opts?.extraOldVersions || []) {
      versions.push(
        old.isDeleteMarker
          ? deleteMarker(newVersionId(bucket), old.lastModified)
          : {
              ...versions[0]!,
              versionId: newVersionId(bucket),
              size: old.size,
              lastModified: old.lastModified,
              metadata: {},
              tags: {},
            },
      )
    }
    versions.sort((a, b) => b.lastModified.localeCompare(a.lastModified))
    bucket.objects.set(key, versions)
  }

  private seed(): void {
    const eventsParquet = makeSampleParquet(120, 'events')
    const ordersParquet = makeSampleParquet(80, 'orders')

    // 1) prod-datalake: rich real Parquet + Delta + Iceberg + tiny-file trap + versions + delete markers + audit findings
    const lake: SandboxBucket = {
      info: {
        name: 'prod-datalake',
        region: 'us-east-1',
        creationDate: '2025-04-12T08:00:00.000Z',
        storageClass: 'STANDARD',
      },
      objects: new Map(),
      governance: {
        bucket: 'prod-datalake',
        provider: 'sandbox',
        region: 'us-east-1',
        versioning: 'Enabled',
        encryption: 'AES256',
        ownership: 'BucketOwnerEnforced',
        publicAccessBlock: {
          blockPublicAcls: true,
          ignorePublicAcls: true,
          blockPublicPolicy: false,
          restrictPublicBuckets: false,
        },
        policy: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'LegacyPartnerRead',
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::prod-datalake/public-exports/*',
            },
          ],
        },
        lifecycleRules: [
          {
            id: 'archive-events-no-size-filter',
            status: 'Enabled',
            prefix: 'raw-iot-tiny/',
            transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
          },
        ],
        corsRules: [
          {
            id: 'web-dashboard-cors',
            allowedOrigins: ['https://analytics.internal.example'],
            allowedMethods: ['GET', 'HEAD'],
            allowedHeaders: ['*'],
            maxAgeSeconds: 3600,
          },
        ],
        loggingEnabled: false,
        incompleteMultiparts: [
          {
            key: 'staging/backfill-2026-11.tar.zst',
            uploadId: 'mpu_9a82f1b4c3d0',
            initiated: '2026-11-18T03:14:22.000Z',
          },
          {
            key: 'warehouse/orders_delta/part-00099.parquet',
            uploadId: 'mpu_7c11e8a0921f',
            initiated: '2026-12-01T14:05:11.000Z',
          },
        ],
      },
    }

    this.putSeed(lake, 'events/dt=2026-12-25/part-00000.parquet', eventsParquet, {
      tags: { env: 'prod', owner: 'data-platform', format: 'parquet' },
      metadata: { 'spark-version': '3.5.3', pipeline: 'clickstream-etl' },
      extraOldVersions: [
        { size: eventsParquet.byteLength, lastModified: '2026-12-24T09:00:00.000Z' },
        { size: eventsParquet.byteLength, lastModified: '2026-12-23T09:00:00.000Z' },
      ],
    })
    this.putSeed(lake, 'events/dt=2026-12-24/part-00000.parquet', eventsParquet, {
      storageClass: 'STANDARD_IA',
      lastModified: '2026-12-24T18:30:00.000Z',
    })

    const sampleJsonl = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        ts: new Date(Date.parse('2026-12-25T09:00:00Z') + i * 15000).toISOString(),
        level: i % 9 === 0 ? 'ERROR' : i % 4 === 0 ? 'WARN' : 'INFO',
        service: 's3-gateway',
        bucket: 'prod-datalake',
        status: i % 9 === 0 ? 403 : 200,
        latency_ms: 15 + ((i * 17) % 180),
        msg:
          i % 9 === 0
            ? 'AccessDenied: missing x-amz-security-token on STS presigned URL'
            : 'GetObject completed',
      }),
    ).join('\n')
    this.putSeed(lake, 'logs/gateway-2026-12-25.jsonl.gz', gzipSync(Buffer.from(sampleJsonl)), {
      contentType: 'application/gzip',
      contentEncoding: 'gzip',
      tags: { retention: '90d' },
    })

    // Nobody has decided how long these stay. The first page finds them.
    for (const day of ['2023-12-27', '2024-06-30', '2025-03-31', '2025-12-31', '2026-06-30']) {
      this.putSeed(lake, `logs/gateway-${day}.jsonl.gz`, gzipSync(Buffer.from(sampleJsonl)), {
        contentType: 'application/gzip',
        contentEncoding: 'gzip',
        lastModified: `${day}T23:59:00.000Z`,
      })
    }

    const csvText = [
      'prefix,object_count,total_gb,avg_kb,monthly_cost_usd,recommendation',
      'warehouse/orders_delta/,14200,1840.5,135840,42.33,Healthy Parquet sizing',
      'raw-iot-tiny/,2850000,52.4,19.3,184.60,CRITICAL: 128KiB STANDARD_IA trap — compact first',
      'events/dt=2026-12-25/,410,96.2,246010,2.21,Optimal ZSTD Parquet',
      'staging/,38,412.0,11367200,9.48,Clean up stale incomplete multiparts',
    ].join('\n')
    this.putSeed(lake, 'reports/storage-cost-summary.csv', csvText, {
      contentType: 'text/csv',
    })

    // Real Delta Lake table (`warehouse/orders_delta/`)
    const deltaCommit0 = [
      JSON.stringify({
        protocol: { minReaderVersion: 1, minWriterVersion: 2 },
      }),
      JSON.stringify({
        metaData: {
          id: 'tbl-orders-delta-01',
          format: { provider: 'parquet', options: {} },
          schemaString: JSON.stringify({
            type: 'struct',
            fields: [
              { name: 'order_id', type: 'string', nullable: false },
              { name: 'region', type: 'string', nullable: true },
              { name: 'category', type: 'string', nullable: true },
              { name: 'amount_usd', type: 'double', nullable: true },
              { name: 'status', type: 'string', nullable: true },
              { name: 'created_at', type: 'string', nullable: true },
            ],
          }),
          partitionColumns: ['region'],
          createdTime: Date.parse('2026-12-20T00:00:00Z'),
        },
      }),
      JSON.stringify({
        add: {
          path: 'part-00000.parquet',
          size: ordersParquet.byteLength,
          modificationTime: Date.parse('2026-12-20T01:00:00Z'),
          dataChange: true,
        },
      }),
      JSON.stringify({
        add: {
          path: 'part-00001-tiny.parquet',
          size: 14200,
          modificationTime: Date.parse('2026-12-21T01:00:00Z'),
          dataChange: true,
        },
      }),
    ].join('\n')
    const deltaCommit1 = [
      JSON.stringify({
        remove: {
          path: 'part-00001-tiny.parquet',
          deletionTimestamp: Date.parse('2026-12-24T04:00:00Z'),
          dataChange: true,
        },
      }),
      JSON.stringify({
        add: {
          path: 'part-00002.parquet',
          size: ordersParquet.byteLength,
          modificationTime: Date.parse('2026-12-24T04:00:00Z'),
          dataChange: true,
        },
      }),
    ].join('\n')
    this.putSeed(lake, 'warehouse/orders_delta/_delta_log/00000000000000000000.json', deltaCommit0)
    this.putSeed(lake, 'warehouse/orders_delta/_delta_log/00000000000000000001.json', deltaCommit1)
    this.putSeed(lake, 'warehouse/orders_delta/part-00000.parquet', ordersParquet)
    this.putSeed(lake, 'warehouse/orders_delta/part-00002.parquet', ordersParquet)
    this.putSeed(
      lake,
      'warehouse/orders_delta/part-00001-tiny.parquet',
      ordersParquet.slice(0, 14200),
    )
    this.putSeed(
      lake,
      'warehouse/orders_delta/orphan-untracked-tmp.parquet',
      ordersParquet.slice(0, 9800),
    )

    // Real Apache Iceberg table (`warehouse/metrics_iceberg/`)
    const icebergMeta = JSON.stringify(
      {
        'format-version': 2,
        'table-uuid': 'a1b2c3d4-e5f6-4789-abcd-1234567890ef',
        location: 's3://prod-datalake/warehouse/metrics_iceberg',
        'last-updated-ms': Date.parse('2026-12-25T08:00:00Z'),
        'current-snapshot-id': 88421002,
        schemas: [
          {
            'schema-id': 0,
            type: 'struct',
            fields: [
              { id: 1, name: 'event_id', required: true, type: 'string' },
              { id: 2, name: 'bucket', required: true, type: 'string' },
              { id: 3, name: 'http_status', required: false, type: 'int' },
              { id: 4, name: 'latency_ms', required: false, type: 'int' },
              { id: 5, name: 'ts', required: true, type: 'timestamptz' },
            ],
          },
        ],
        'partition-specs': [
          {
            'spec-id': 0,
            fields: [{ 'source-id': 5, 'field-id': 1000, name: 'ts_day', transform: 'day' }],
          },
        ],
        snapshots: [
          {
            'snapshot-id': 88421001,
            'timestamp-ms': Date.parse('2026-12-24T08:00:00Z'),
            summary: { operation: 'append', 'added-data-files': '12', 'total-records': '1450000' },
          },
          {
            'snapshot-id': 88421002,
            'parent-snapshot-id': 88421001,
            'timestamp-ms': Date.parse('2026-12-25T08:00:00Z'),
            summary: { operation: 'append', 'added-data-files': '18', 'total-records': '3210000' },
          },
        ],
      },
      null,
      2,
    )
    this.putSeed(lake, 'warehouse/metrics_iceberg/metadata/v2.metadata.json', icebergMeta)
    this.putSeed(lake, 'warehouse/metrics_iceberg/data/part-00000.parquet', eventsParquet)

    // Real binary Lance AI-Native Lakehouse dataset (`warehouse/embeddings.lance/`)
    // Spec-compliant V2 reversed manifests, vector<float>[1536] + blob columns, soft-deletion bloat,
    // IVF_PQ vector index covering 3/4 fragments, plus 1 unreferenced orphan `.lance` data file.
    const lanceFields = [
      { id: 0, parentId: -1, name: 'doc_id', logicalType: 'string', nullable: false },
      { id: 1, parentId: -1, name: 'title', logicalType: 'string', nullable: true },
      {
        id: 2,
        parentId: -1,
        name: 'embedding',
        logicalType: 'fixed_size_list:float:1536',
        nullable: false,
      },
      {
        id: 3,
        parentId: -1,
        name: 'thumbnail',
        logicalType: 'large_binary',
        nullable: true,
        metadata: { 'lance-encoding:blob': 'true' },
      },
      { id: 4, parentId: -1, name: 'created_at', logicalType: 'timestamp:us:UTC', nullable: false },
    ]
    const lanceManifestV1 = encodeSampleLanceManifest({
      version: 1,
      timestampSec: Math.floor(Date.parse('2026-12-23T09:00:00Z') / 1000),
      writerLibrary: 'lance',
      writerVersion: '0.25.0',
      dataFormatVersion: '2.1',
      fields: lanceFields,
      fragments: [
        {
          id: 0,
          physicalRows: 250_000,
          files: [{ path: 'frag-0000.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 48_000_000 }],
        },
        {
          id: 1,
          physicalRows: 250_000,
          files: [{ path: 'frag-0001.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 46_500_000 }],
        },
      ],
    })
    const lanceManifestV2 = encodeSampleLanceManifest({
      version: 2,
      timestampSec: Math.floor(Date.parse('2026-12-25T09:30:00Z') / 1000),
      writerLibrary: 'lance',
      writerVersion: '0.25.0',
      dataFormatVersion: '2.1',
      branch: 'main',
      fields: lanceFields,
      fragments: [
        {
          id: 0,
          physicalRows: 250_000,
          deletedRows: 42_000,
          files: [{ path: 'frag-0000.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 48_000_000 }],
        },
        {
          id: 1,
          physicalRows: 250_000,
          deletedRows: 38_000,
          files: [{ path: 'frag-0001.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 46_500_000 }],
        },
        {
          id: 2,
          physicalRows: 45_000,
          deletedRows: 6_500,
          files: [{ path: 'frag-0002.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 9_200_000 }],
        },
        {
          id: 3,
          physicalRows: 32_000,
          files: [{ path: 'frag-0003.lance', fields: [0, 1, 2, 3, 4], sizeBytes: 6_800_000 }],
        },
      ],
      indices: [
        {
          name: 'embedding_ivf_pq_idx',
          fields: [2],
          datasetVersion: 2,
          fragmentIds: [0, 1, 2], // frag 3 unindexed -> triggers optimize_indices() insight!
          typeUrl: '/lance.table.VectorIndexDetails',
          sizeBytes: 18_400_000,
        },
        {
          name: 'doc_id_btree_idx',
          fields: [0],
          datasetVersion: 2,
          fragmentIds: [0, 1, 2, 3],
          typeUrl: '/lance.table.BTreeIndexDetails',
          sizeBytes: 2_100_000,
        },
      ],
    })
    this.putSeed(
      lake,
      `warehouse/embeddings.lance/_versions/${formatLanceV2ManifestName(1)}`,
      lanceManifestV1,
      { lastModified: '2026-12-23T09:00:00.000Z' },
    )
    this.putSeed(
      lake,
      `warehouse/embeddings.lance/_versions/${formatLanceV2ManifestName(2)}`,
      lanceManifestV2,
      { lastModified: '2026-12-25T09:30:00.000Z' },
    )
    this.putSeed(
      lake,
      'warehouse/embeddings.lance/_versions/latest_version_hint.json',
      JSON.stringify({ version: 2 }),
    )
    const lanceFiles: Array<[name: string, content: string, virtualSize: number]> = [
      ['frag-0000', 'LANC_DATA_0', 48_000_000],
      ['frag-0001', 'LANC_DATA_1', 46_500_000],
      ['frag-0002', 'LANC_DATA_2', 9_200_000],
      ['frag-0003', 'LANC_DATA_3', 6_800_000],
      ['orphan-aborted-write', 'LANC_ORPHAN', 4_100_000],
    ]
    for (const [name, content, virtualSize] of lanceFiles) {
      this.putSeed(lake, `warehouse/embeddings.lance/data/${name}.lance`, content, { virtualSize })
    }

    // Real S3/OSS-compatible Offline Bucket Inventory (`_inventory/prod-datalake/manifest.json` + `.csv.gz`)
    // Demonstrates 0-LIST billion-object offline space & cost analytics!
    const invCsvLines = [
      'prod-datalake,warehouse/embeddings.lance/data/frag-0000.lance,v1,true,false,48000000,2026-12-25T09:30:00Z,STANDARD',
      'prod-datalake,warehouse/embeddings.lance/data/frag-0001.lance,v1,true,false,46500000,2026-12-25T09:30:00Z,STANDARD',
      'prod-datalake,warehouse/orders_delta/part-00000.parquet,v1,true,false,128000000,2026-12-25T08:00:00Z,STANDARD',
      'prod-datalake,warehouse/metrics_iceberg/data/part-00000.parquet,v1,true,false,256000000,2026-12-25T08:00:00Z,STANDARD',
      'prod-datalake,archive-cold/2025/telemetry-bundle-01.tar.zst,v1,true,false,1850000000,2026-06-12T03:00:00Z,GLACIER',
      'prod-datalake,raw-iot-tiny/device-00/msg-0001.json,v1,true,false,14000,2026-12-25T06:00:00Z,STANDARD_IA',
      'prod-datalake,raw-iot-tiny/device-01/msg-0002.json,v1,true,false,18000,2026-12-25T06:00:00Z,STANDARD_IA',
      'prod-datalake,raw-iot-tiny/device-02/msg-0003.json,v1,true,false,12000,2026-12-25T06:00:00Z,STANDARD_IA',
      'prod-datalake,events/dt=2026-12-25/part-00000.parquet,v_old,false,false,64000000,2026-12-20T04:00:00Z,STANDARD',
      'prod-datalake,finance/2026-Q4-revenue-ledger.csv,v_dm,true,true,0,2026-12-25T09:45:00Z,STANDARD',
    ].join('\n')
    const invGz = gzipSync(Buffer.from(invCsvLines, 'utf8'))
    const invDataKey = '_inventory/prod-datalake/data/part-000.csv.gz'
    this.putSeed(lake, invDataKey, invGz, {
      contentType: 'application/gzip',
      contentEncoding: 'gzip',
    })
    this.putSeed(
      lake,
      '_inventory/prod-datalake/manifest.json',
      JSON.stringify(
        {
          sourceBucket: 'prod-datalake',
          destinationBucket: 'arn:aws:s3:::prod-datalake',
          version: '2016-11-30',
          creationTimestamp: String(Date.parse('2026-12-25T10:00:00Z')),
          fileFormat: 'CSV',
          fileSchema:
            'Bucket, Key, VersionId, IsLatest, IsDeleteMarker, Size, LastModifiedDate, StorageClass',
          files: [{ key: invDataKey, size: invGz.byteLength }],
        },
        null,
        2,
      ),
    )

    // Small-file prefix so Space & Cost Treemap + Size Histogram show real <128 KiB skew!
    for (let i = 0; i < 36; i++) {
      const key = `raw-iot-tiny/device-${String(i % 6).padStart(2, '0')}/msg-${String(i).padStart(4, '0')}.json`
      const payload = JSON.stringify({
        device: `sensor-${i % 6}`,
        seq: i,
        tempC: 21.4 + (i % 7) * 0.3,
        ts: '2026-12-25T06:00:00Z',
      })
      this.putSeed(lake, key, payload, {
        storageClass: 'STANDARD_IA',
        virtualSize: 12_000 + (i % 15) * 2048,
      })
    }

    // Accidentally deleted files with Delete Markers (for Time-Travel Undelete demo!)
    const deletedKeys = ['finance/2026-Q4-revenue-ledger.csv', 'finance/2026-Q4-tax-export.json']
    for (const dk of deletedKeys) {
      this.putSeed(lake, dk, `{"recovered":true,"file":"${dk}","status":"restored"}`, {
        lastModified: '2026-12-24T12:00:00.000Z',
        extraOldVersions: [
          { size: 0, lastModified: '2026-12-25T09:45:00.000Z', isDeleteMarker: true },
        ],
      })
    }

    // 2) media-cdn-assets
    const media: SandboxBucket = {
      info: {
        name: 'media-cdn-assets',
        region: 'us-east-1',
        creationDate: '2025-08-03T12:00:00.000Z',
        storageClass: 'STANDARD',
      },
      objects: new Map(),
      governance: {
        bucket: 'media-cdn-assets',
        provider: 'sandbox',
        region: 'us-east-1',
        versioning: 'Disabled',
        encryption: 'AES256',
        publicAccessBlock: { ...ALL_BLOCKED },
        policy: null,
        lifecycleRules: [
          {
            id: 'abort-stale-mpu-7d',
            status: 'Enabled',
            prefix: '',
            abortIncompleteMultipartDays: 7,
          },
        ],
        corsRules: [
          {
            id: 'cdn-cors',
            allowedOrigins: ['https://app.example.com'],
            allowedMethods: ['GET', 'HEAD'],
            allowedHeaders: ['*'],
            maxAgeSeconds: 86400,
          },
        ],
        loggingEnabled: true,
        incompleteMultiparts: [],
      },
    }
    const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#818cf8"/></linearGradient></defs><rect width="420" height="180" rx="16" fill="#0f172a"/><rect x="24" y="24" width="372" height="132" rx="12" fill="url(#g)" fill-opacity="0.14" stroke="#38bdf8" stroke-opacity="0.4"/><text x="48" y="82" fill="#f8fafc" font-family="system-ui" font-size="22" font-weight="700">Storage Agent Workbench</text><text x="48" y="114" fill="#94a3b8" font-family="system-ui" font-size="13">Live SVG / Image Preview · Zero External Dependencies</text></svg>`
    this.putSeed(media, 'brand/hero-banner.svg', sampleSvg, { contentType: 'image/svg+xml' })
    this.putSeed(
      media,
      'config/cdn-routes.json',
      JSON.stringify({ origin: 'media-cdn-assets', ttl: 86400, compress: true }, null, 2),
    )

    // 3) encrypted-backups (100% clean bucket)
    const backups: SandboxBucket = {
      info: {
        name: 'encrypted-backups',
        region: 'us-east-1',
        creationDate: '2025-01-15T00:00:00.000Z',
        storageClass: 'GLACIER_IR',
      },
      objects: new Map(),
      governance: {
        bucket: 'encrypted-backups',
        provider: 'sandbox',
        region: 'us-east-1',
        versioning: 'Enabled',
        encryption: 'aws:kms',
        ownership: 'BucketOwnerEnforced',
        publicAccessBlock: { ...ALL_BLOCKED },
        policy: null,
        lifecycleRules: [
          { ...ABORT_STALE_UPLOADS },
          {
            id: 'expire-noncurrent-90d',
            status: 'Enabled',
            prefix: '',
            noncurrentExpirationDays: 90,
          },
        ],
        corsRules: [],
        loggingEnabled: true,
        incompleteMultiparts: [],
      },
    }
    this.putSeed(
      backups,
      'pg-snapshots/2026-12-25/manifest.json',
      JSON.stringify({ engine: 'postgres-17', encrypted: 'aws:kms', verified: true }, null, 2),
      {
        storageClass: 'GLACIER_IR',
      },
    )

    this.buckets.set(lake.info.name, lake)
    this.buckets.set(media.info.name, media)
    this.buckets.set(backups.info.name, backups)
  }

  private getBucket(name: string): SandboxBucket {
    const b = this.buckets.get(name)
    if (!b) throw s3Error('NoSuchBucket', 404, `Sandbox bucket "${name}" not found.`)
    return b
  }

  private current(b: SandboxBucket, key: string): StoredVersion | undefined {
    const latest = b.objects.get(key)?.[0]
    return latest?.isDeleteMarker ? undefined : latest
  }

  private getCurrent(bucket: string, key: string): StoredVersion {
    const latest = this.current(this.getBucket(bucket), key)
    if (!latest) throw s3Error('NoSuchKey', 404, `Object not found: ${bucket}/${key}`)
    return latest
  }

  private checkMatch(object: StoredVersion | undefined, etag: string, key: string): void {
    if (!object) throw s3Error('NoSuchKey', 404, `Object not found: ${key}`)
    if (object.etag !== cleanEtag(etag)) {
      throw s3Error('PreconditionFailed', 412, `The object has changed: ${key}`)
    }
  }

  /** Makes `version` current. Without versioning, and while suspended, it replaces the "null" one. */
  private write(
    bucket: string,
    key: string,
    version: Omit<StoredVersion, 'versionId' | 'lastModified'>,
    opts?: WritePrecondition,
  ): { etag?: string } {
    const b = this.getBucket(bucket)
    const existing = this.current(b, key)
    if (opts?.ifMatch) this.checkMatch(existing, opts.ifMatch, key)
    if (opts?.ifNoneMatch && existing) {
      throw s3Error('PreconditionFailed', 412, `The object already exists: ${key}`)
    }
    this.push(b, key, {
      ...version,
      versionId: newVersionId(b),
      lastModified: new Date().toISOString(),
    })
    return { etag: version.etag }
  }

  private push(b: SandboxBucket, key: string, version: StoredVersion): void {
    const kept = (b.objects.get(key) || []).filter((v) => v.versionId !== version.versionId)
    b.objects.set(key, [version, ...kept])
  }

  async testConnection(): Promise<ConnectionTestResult> {
    return {
      ok: true,
      latencyMs: 2,
      buckets: await this.listBuckets(),
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    return [...this.buckets.values()].map((b) => b.info)
  }

  async createBucket(name: string): Promise<void> {
    const checked = validateBucketName(name)
    if (!checked.ok) throw new Error(checked.error)
    const clean = checked.name
    if (this.buckets.has(clean)) {
      throw s3Error('BucketAlreadyOwnedByYou', 409, `Bucket "${clean}" already exists.`)
    }
    this.buckets.set(clean, {
      info: {
        name: clean,
        region: this.region,
        creationDate: new Date().toISOString(),
        storageClass: 'STANDARD',
      },
      objects: new Map(),
      governance: {
        bucket: clean,
        provider: 'sandbox',
        region: this.region,
        versioning: 'Enabled',
        encryption: 'AES256',
        ownership: 'BucketOwnerEnforced',
        publicAccessBlock: { ...ALL_BLOCKED },
        policy: null,
        lifecycleRules: [{ ...ABORT_STALE_UPLOADS }],
        corsRules: [],
        loggingEnabled: false,
        incompleteMultiparts: [],
      },
    })
  }

  /** What a provider's monitoring would report: old versions and delete markers included. */
  async getBucketTotals(bucketName: string): Promise<BucketTotals> {
    const versions = [...this.getBucket(bucketName).objects.values()].flat()
    // Demo files have old dates, so the trend shows them being added.
    const classes = new Map<string, { bytes: number; objectCount: number }>()
    const added = new Map<string, { bytes: number; objectCount: number }>()
    for (const v of versions) {
      for (const [map, key] of [
        [classes, v.storageClass],
        [added, v.lastModified.slice(0, 10)],
      ] as const) {
        const sum = map.get(key) ?? { bytes: 0, objectCount: 0 }
        map.set(key, { bytes: sum.bytes + v.size, objectCount: sum.objectCount + 1 })
      }
    }
    const trend: BucketTotals['trend'] = []
    let bytes = 0
    let objectCount = 0
    const today = Date.now()
    const start = new Date(today - 89 * 86_400_000).toISOString().slice(0, 10)
    for (const [date, day] of added) {
      if (date < start) {
        bytes += day.bytes
        objectCount += day.objectCount
      }
    }
    for (let i = 89; i >= 0; i--) {
      const date = new Date(today - i * 86_400_000).toISOString().slice(0, 10)
      bytes += added.get(date)?.bytes ?? 0
      objectCount += added.get(date)?.objectCount ?? 0
      trend.push({ date, bytes, objectCount })
    }
    return {
      source: 'Sandbox demo data',
      asOf: new Date(today).toISOString(),
      totalBytes: versions.reduce((n, v) => n + v.size, 0),
      objectCount: versions.length,
      classes: [...classes].map(([storageClass, sum]) => ({ storageClass, ...sum })),
      trend,
      notes: ['Includes old versions.'],
    }
  }

  async listObjects(
    bucketName: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const b = this.getBucket(bucketName)
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter
    const maxKeys = clamp(opts?.maxKeys, 500, 1000)

    const entries = new Map<string, ObjectEntry>()
    for (const key of b.objects.keys()) {
      const latest = this.current(b, key)
      if (!latest || !key.startsWith(prefix)) continue
      if (isFolderMarker(key, latest.size, prefix)) continue
      const rest = key.slice(prefix.length)
      const cut = delimiter ? rest.indexOf(delimiter) : -1
      if (cut >= 0) {
        const name = rest.slice(0, cut)
        const folder = prefix + name + delimiter
        entries.set(folder, { key: folder, name, isFolder: true, size: 0 })
        continue
      }
      entries.set(key, {
        key,
        name: rest || key.split('/').pop() || key,
        isFolder: key.endsWith('/') && latest.size === 0,
        size: latest.size,
        lastModified: latest.lastModified,
        storageClass: latest.storageClass,
        etag: latest.etag,
        versionId: latest.versionId,
      })
    }

    // Folders and objects share one ordering and one page, as in S3.
    const after = opts?.cursor || ''
    const rest = [...entries.values()].filter((e) => e.key > after).sort(byKey)
    const page = rest.slice(0, maxKeys)
    const truncated = rest.length > page.length
    const isPrefix = (e: ObjectEntry) => e.lastModified === undefined
    return {
      bucket: bucketName,
      prefix,
      folders: page.filter(isPrefix),
      objects: page.filter((e) => !isPrefix(e)),
      nextCursor: truncated ? page.at(-1)?.key : undefined,
      truncated,
    }
  }

  async statObject(bucketName: string, key: string): Promise<ObjectStat> {
    const { data: _data, isDeleteMarker: _marker, ...stat } = this.getCurrent(bucketName, key)
    return {
      ...structuredClone(stat),
      key,
      versionId: stat.versionId === 'null' ? undefined : stat.versionId,
    }
  }

  async getObjectRange(
    bucketName: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const latest = this.getCurrent(bucketName, key)
    const s = Math.max(0, start)
    const e = Math.min(latest.data.byteLength - 1, endInclusive)
    if (s > e || latest.data.byteLength === 0) return new Uint8Array(0)
    return latest.data.slice(s, e + 1)
  }

  async getObjectStream(
    bucketName: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string; etag?: string }> {
    const latest = this.getCurrent(bucketName, key)
    return {
      stream: Readable.from([Buffer.from(latest.data)]),
      size: latest.data.byteLength,
      contentType: latest.contentType,
      etag: latest.etag,
    }
  }

  async putObject(
    bucketName: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions & WritePrecondition,
  ): Promise<{ etag?: string }> {
    this.getBucket(bucketName)
    opts?.signal?.throwIfAborted()
    let bytes: Uint8Array
    if (body instanceof Readable) {
      const chunks: Buffer[] = []
      for await (const c of bodyStream(body, opts)) chunks.push(Buffer.from(c))
      bytes = new Uint8Array(Buffer.concat(chunks))
    } else {
      bytes = new Uint8Array(body)
    }
    const res = this.write(
      bucketName,
      key,
      {
        isDeleteMarker: false,
        data: bytes,
        size: bytes.byteLength,
        etag: md5Hex(bytes),
        contentType: opts?.contentType || inferMime(key),
        storageClass: opts?.storageClass || 'STANDARD',
        cacheControl: opts?.cacheControl,
        contentEncoding: opts?.contentEncoding,
        contentDisposition: opts?.contentDisposition,
        contentLanguage: opts?.contentLanguage,
        metadata: { ...opts?.metadata },
        tags: { ...opts?.tags },
      },
      opts,
    )
    opts?.onProgress?.(bytes.byteLength, bytes.byteLength)
    return res
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: CopyObjectOptions,
  ): Promise<{ etag?: string }> {
    const source = this.getCurrent(sourceBucket, sourceKey)
    if (opts?.sourceIfMatch) this.checkMatch(source, opts.sourceIfMatch, sourceKey)
    return this.write(
      destBucket,
      destKey,
      {
        ...source,
        storageClass: opts?.storageClass || 'STANDARD', // S3 does not keep the source's class either
        contentType: opts?.contentType ?? source.contentType,
        metadata: { ...(opts?.metadata ?? source.metadata) },
        tags: { ...source.tags },
      },
      opts,
    )
  }

  async deleteObjects(bucketName: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult> {
    const b = this.getBucket(bucketName)
    const out: DeleteObjectsResult = { deleted: 0, items: [], errors: [] }
    for (const { key, versionId, ifMatch } of items) {
      try {
        if (versionId) {
          const kept = (b.objects.get(key) || []).filter((v) => v.versionId !== versionId)
          if (kept.length > 0) b.objects.set(key, kept)
          else b.objects.delete(key)
          out.items.push({ key, versionId })
          continue
        }
        if (ifMatch) this.checkMatch(this.current(b, key), ifMatch, key)
        if (b.governance.versioning === 'Disabled') {
          b.objects.delete(key)
          out.items.push({ key })
          continue
        }
        const marker = deleteMarker(newVersionId(b), new Date().toISOString())
        this.push(b, key, marker)
        out.items.push({ key, deleteMarkerVersionId: marker.versionId })
      } catch (err) {
        const e = err as Error & { code?: string }
        out.errors.push({ key, message: `${e.code}: ${e.message}` })
      }
    }
    out.deleted = out.items.length
    return out
  }

  async getPresignedUrl(bucket: string, key: string, expiresInSec = 3600): Promise<string> {
    const ts = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`
    return `https://${bucket}.s3.us-east-1.amazonaws.com/${key.split('/').map(encodeURIComponent).join('/')}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=SANDBOX%2F${ts.slice(0, 8)}%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=${ts}&X-Amz-Expires=${expiresInSec}&X-Amz-SignedHeaders=host&X-Amz-Signature=sandbox0000demo`
  }

  async listObjectVersions(
    bucketName: string,
    opts?: { prefix?: string; cursor?: string; maxKeys?: number },
  ): Promise<ObjectVersionPage> {
    const all: ObjectVersion[] = [...this.getBucket(bucketName).objects.entries()]
      .map(([key, versions]) => ({ key, versions }))
      .filter((o) => o.key.startsWith(opts?.prefix ?? ''))
      .sort(byKey)
      .flatMap(({ key, versions }) =>
        versions.map((v, idx) => ({
          key,
          versionId: v.versionId,
          isLatest: idx === 0,
          isDeleteMarker: v.isDeleteMarker,
          size: v.size,
          lastModified: v.lastModified,
          etag: v.etag,
          storageClass: v.isDeleteMarker ? undefined : v.storageClass,
        })),
      )
    const { page, truncated } = pageAfter(all, (v) => v.versionId, opts?.cursor, opts?.maxKeys)
    const last = page.at(-1)
    return {
      versions: page,
      truncated,
      nextCursor: truncated ? encodeMarkers(last?.key, last?.versionId) : undefined,
    }
  }

  async listMultipartUploads(
    bucketName: string,
    opts?: { cursor?: string; maxUploads?: number },
  ): Promise<MultipartUploadPage> {
    const all = structuredClone(this.getBucket(bucketName).governance.incompleteMultiparts)
    const { page, truncated } = pageAfter(
      all.sort(byKey),
      (u) => u.uploadId,
      opts?.cursor,
      opts?.maxUploads,
    )
    const last = page.at(-1)
    return {
      uploads: page,
      truncated,
      nextCursor: truncated ? encodeMarkers(last?.key, last?.uploadId) : undefined,
    }
  }

  async abortMultipartUpload(bucketName: string, key: string, uploadId: string): Promise<void> {
    const gov = this.getBucket(bucketName).governance
    const kept = gov.incompleteMultiparts.filter((u) => u.key !== key || u.uploadId !== uploadId)
    if (kept.length === gov.incompleteMultiparts.length) {
      throw s3Error('NoSuchUpload', 404, `No such multipart upload: ${key}`)
    }
    gov.incompleteMultiparts = kept
  }

  async getObjectAcl(): Promise<null> {
    return null
  }

  async setObjectTags(
    bucketName: string,
    key: string,
    tags: Record<string, string>,
  ): Promise<void> {
    this.getCurrent(bucketName, key).tags = { ...tags }
  }

  async getVersioning(bucketName: string): Promise<BucketGovernance['versioning']> {
    return this.getBucket(bucketName).governance.versioning
  }

  async getBucketGovernance(bucketName: string): Promise<BucketGovernance> {
    return structuredClone(this.getBucket(bucketName).governance)
  }

  async putBucketPublicAccessBlock(
    bucketName: string,
    cfg: PublicAccessBlockConfig | null,
  ): Promise<void> {
    this.getBucket(bucketName).governance.publicAccessBlock = cfg && { ...cfg }
  }

  async putBucketAcl(bucketName: string, acl: string): Promise<void> {
    this.getBucket(bucketName).governance.acl = acl
  }

  async putBucketPolicy(bucketName: string, policy: Record<string, unknown> | null): Promise<void> {
    this.getBucket(bucketName).governance.policy = policy ? structuredClone(policy) : null
  }

  async putBucketCors(bucketName: string, rules: CorsRule[]): Promise<void> {
    this.getBucket(bucketName).governance.corsRules = structuredClone(rules)
  }

  async putBucketLifecycle(
    bucketName: string,
    rules: LifecycleRuleView[],
    opts?: { transitionMinSize?: string },
  ): Promise<void> {
    const gov = this.getBucket(bucketName).governance
    gov.lifecycleRules = structuredClone(rules)
    // Omitting the value resets it, as in S3.
    gov.lifecycleTransitionMinSize = opts?.transitionMinSize ?? 'all_storage_classes_128K'
  }

  async putBucketEncryption(bucketName: string, cfg: EncryptionConfig | null): Promise<void> {
    const gov = this.getBucket(bucketName).governance
    gov.encryption = cfg?.algorithm ?? 'None'
    gov.encryptionKmsKeyId = cfg?.kmsKeyId
    gov.encryptionBucketKey = cfg?.bucketKeyEnabled
  }
}

function pageAfter<T extends { key: string }>(
  sorted: T[],
  idOf: (item: T) => string,
  cursor?: string,
  max?: number,
): { page: T[]; truncated: boolean } {
  const { key, id } = decodeMarkers(cursor)
  let rest = sorted
  if (key !== undefined) {
    const at = sorted.findIndex((x) => x.key === key && idOf(x) === id)
    rest = at >= 0 ? sorted.slice(at + 1) : sorted.filter((x) => x.key >= key)
  }
  const page = rest.slice(0, clamp(max, 1000, 1000))
  return { page, truncated: rest.length > page.length }
}
