import { Readable } from 'node:stream'
import type { ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { splitSafeCompactionBoundary } from '../src/agent/loop.js'
import { SpaceAnalyticsReportSchema } from '../src/contracts/api.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { ListPage, ObjectEntry, StorageDriver } from '../src/drivers/types.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { analyzeBucketInventory, InventoryValidationError } from '../src/engine/inventory.js'
import { inspectCloudLakehouseDetailed, parseIcebergMetaVersion } from '../src/engine/lakehouse.js'
import { previewObject } from '../src/engine/preview.js'
import { executeSqlOnRows, queryCloudObjectSql } from '../src/engine/sql.js'
import { classifyBashCommand } from '../src/safety/policy.js'
import {
  assertSafeCosEndpoint,
  assertSafeExternalUrl,
  isMetadataOrLinkLocalHost,
  parseStrictBpaConfig,
  parseStrictPascalBpaSpec,
  validateBucketName,
} from '../src/safety/url.js'

/** Deterministic LCG PRNG so fuzz suites are 100% reproducible in CI. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Configurable in-memory driver that enforces tiny page sizes and can inject
 * broken pagination (`truncated: true` with `nextCursor: undefined`) to test invariants.
 */
function createPaginatedDriver(opts: {
  bucket: string
  files: Map<string, Buffer>
  pageSize: number
  dropNextCursorOnTruncate?: boolean
}): StorageDriver {
  const { bucket, files, pageSize, dropNextCursorOnTruncate = false } = opts
  const allKeys = [...files.keys()].sort()

  return {
    id: 'paginated-test',
    provider: 'aws',
    region: 'us-east-1',
    async testConnection() {
      return { ok: true, latencyMs: 1, bucketCount: 1 }
    },
    async listBuckets() {
      return [{ name: bucket }]
    },
    async createBucket() {},
    async listObjects(bkt, listOpts): Promise<ListPage> {
      if (bkt !== bucket) throw new Error(`NoSuchBucket: ${bkt}`)
      const prefix = listOpts?.prefix ?? ''
      const delimiter = listOpts?.delimiter
      const start = Number.parseInt(listOpts?.cursor ?? '0', 10) || 0
      const maxKeys = Math.min(pageSize, Math.max(1, listOpts?.maxKeys ?? pageSize))

      const matching = allKeys.filter((k) => k.startsWith(prefix))
      if (delimiter === '/') {
        const folderSet = new Set<string>()
        const directObjects: ObjectEntry[] = []
        for (const k of matching) {
          const rest = k.slice(prefix.length)
          const idx = rest.indexOf('/')
          if (idx >= 0) {
            folderSet.add(`${prefix}${rest.slice(0, idx + 1)}`)
          } else {
            const buf = files.get(k)!
            directObjects.push({
              key: k,
              name: rest,
              isFolder: false,
              size: buf.length,
              storageClass: 'STANDARD',
              lastModified: '2026-12-01T00:00:00.000Z',
            })
          }
        }
        const combined: Array<{ isFolder: boolean; key: string; entry?: ObjectEntry }> = [
          ...[...folderSet].sort().map((f) => ({ isFolder: true, key: f })),
          ...directObjects.map((o) => ({ isFolder: false, key: o.key, entry: o })),
        ]
        const slice = combined.slice(start, start + maxKeys)
        const truncated = start + slice.length < combined.length
        return {
          bucket,
          prefix,
          folders: slice
            .filter((x) => x.isFolder)
            .map((x) => ({
              key: x.key,
              name: x.key.slice(prefix.length),
              isFolder: true,
              size: 0,
            })),
          objects: slice.filter((x) => !x.isFolder).map((x) => x.entry!),
          truncated,
          nextCursor:
            truncated && !dropNextCursorOnTruncate ? String(start + slice.length) : undefined,
        }
      }

      const slice = matching.slice(start, start + maxKeys)
      const truncated = start + slice.length < matching.length
      return {
        bucket,
        prefix,
        folders: [],
        objects: slice.map((k) => ({
          key: k,
          name: k.slice(prefix.length),
          isFolder: false,
          size: files.get(k)!.length,
          storageClass: 'STANDARD',
          lastModified: '2026-12-01T00:00:00.000Z',
        })),
        truncated,
        nextCursor:
          truncated && !dropNextCursorOnTruncate ? String(start + slice.length) : undefined,
      }
    },
    async statObject(bkt, key) {
      const buf = files.get(key)
      if (bkt !== bucket || !buf) throw new Error(`NoSuchKey: ${key}`)
      return {
        key,
        size: buf.length,
        contentType: 'application/octet-stream',
        storageClass: 'STANDARD',
        lastModified: '2026-12-01T00:00:00.000Z',
        metadata: {},
        tags: {},
      }
    },
    async getObjectRange(bkt, key, start, endInclusive) {
      const buf = files.get(key)
      if (bkt !== bucket || !buf) throw new Error(`NoSuchKey: ${key}`)
      const s = Math.max(0, start)
      const e = Math.min(buf.length - 1, endInclusive)
      return new Uint8Array(buf.subarray(s, e + 1))
    },
    async getObjectStream(bkt, key) {
      const buf = files.get(key)
      if (bkt !== bucket || !buf) throw new Error(`NoSuchKey: ${key}`)
      return {
        stream: Readable.from([buf]),
        size: buf.length,
        contentType: 'application/octet-stream',
      }
    },
    async putObject(bkt, key, body) {
      if (bkt !== bucket) throw new Error(`NoSuchBucket: ${bkt}`)
      if (Buffer.isBuffer(body)) {
        files.set(key, body)
      } else if (body instanceof Uint8Array) {
        files.set(key, Buffer.from(body))
      } else {
        const chunks: Buffer[] = []
        for await (const c of body) chunks.push(Buffer.from(c))
        files.set(key, Buffer.concat(chunks))
      }
      return { etag: '"mock"' }
    },
    async deleteObjects() {
      return { deleted: 0, errors: [] }
    },
    async copyObject() {
      return { etag: '"mock"' }
    },
    async getPresignedUrl(_bkt, key) {
      return `https://example.test/${key}`
    },
    async listObjectVersions() {
      return []
    },
    async listMultipartUploads() {
      return []
    },
    async abortMultipartUpload() {},
    async setObjectTags() {},
    async getBucketGovernance(bkt) {
      return {
        bucket: bkt,
        provider: 'aws',
        versioning: 'Disabled',
        encryption: 'None',
        cors: [],
        lifecycle: [],
        incompleteMultiparts: 0,
      }
    },
  }
}

describe('Layer 2: Property-Based Invariants & Adversarial Fuzz Matrix', () => {
  it('Numeric Sanitization Matrix: NaN / Infinity / negative / string budgets never poison Space Lens, Preview, SQL, or Inventory', async () => {
    const sandbox = new SandboxStorageDriver()
    const poisonedNumbers = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -100,
      0,
      0.4,
      'not-a-number' as unknown as number,
      undefined as unknown as number,
    ]

    for (const bad of poisonedNumbers) {
      // Space Lens
      const space = await analyzeBucketSpace(sandbox, 'prod-datalake', {
        mode: 'quick',
        maxObjects: bad,
        versionsTimeoutMs: bad,
      })
      const parsed = SpaceAnalyticsReportSchema.parse(space)
      expect(parsed.scannedObjects).toBeGreaterThan(0)
      expect(parsed.totalBytes).toBeGreaterThan(0)

      // Preview (Parquet)
      const prev = await previewObject(
        sandbox,
        'prod-datalake',
        'events/dt=2026-12-25/part-00000.parquet',
        { maxRows: bad },
      )
      expect(prev.kind).toBe('parquet')
      if (prev.kind === 'parquet') {
        expect(prev.rows.length).toBeGreaterThan(0)
      }

      // SQL Query
      const sql = await queryCloudObjectSql(
        sandbox,
        'prod-datalake',
        'events/dt=2026-12-25/part-00000.parquet',
        'SELECT * FROM data LIMIT 5',
        bad,
      )
      expect(sql.rows.length).toBeGreaterThan(0)
      expect(Number.isFinite(sql.scannedRows)).toBe(true)
    }

    // Inventory with poisoned maxRows / maxFiles
    const files = new Map<string, Buffer>([
      [
        'inv/manifest.json',
        Buffer.from(
          JSON.stringify({
            sourceBucket: 'inv-bucket',
            fileFormat: 'CSV',
            fileSchema: 'Bucket, Key, Size, StorageClass',
            files: [{ key: 'inv/data.csv', size: 100 }],
          }),
        ),
      ],
      [
        'inv/data.csv',
        Buffer.from(
          [
            'inv-bucket,dir/file+with+spaces.parquet,1024,STANDARD',
            'inv-bucket,dir/normal%20file.csv,2048,GLACIER',
          ].join('\n'),
        ),
      ],
    ])
    const driver = createPaginatedDriver({ bucket: 'inv-bucket', files, pageSize: 2 })
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 'bad' as unknown as number]) {
      const invReport = await analyzeBucketInventory(driver, 'inv-bucket', 'inv/manifest.json', {
        maxRows: bad,
        maxFiles: bad,
      })
      expect(invReport.scannedObjects).toBe(2)
      expect(invReport.totalBytes).toBe(3072)
    }
  })

  it('Pagination & Accounting Invariants: multi-page root listing discovers ALL folders & totals balance across page sizes 1, 2, 3, 7', async () => {
    const files = new Map<string, Buffer>()
    const folderCount = 9
    for (let f = 0; f < folderCount; f++) {
      const dir = `folder-${String(f).padStart(2, '0')}/`
      for (let k = 0; k < 3; k++) {
        files.set(`${dir}obj-${k}.bin`, Buffer.alloc((f + 1) * 100 + k * 10))
      }
    }
    files.set('root-a.txt', Buffer.alloc(250))
    files.set('root-b.txt', Buffer.alloc(350))

    const expectedObjects = folderCount * 3 + 2
    const expectedBytes = [...files.values()].reduce((s, b) => s + b.length, 0)

    for (const pageSize of [1, 2, 3, 7]) {
      const driver = createPaginatedDriver({ bucket: 'paged-bkt', files, pageSize })
      // Deep mode must discover all 9 folders and exact object/byte counts
      const deep = await analyzeBucketSpace(driver, 'paged-bkt', {
        mode: 'deep',
        maxObjects: 500,
      })
      expect(deep.scannedObjects).toBe(expectedObjects)
      expect(deep.totalBytes).toBe(expectedBytes)
      expect(deep.truncated).toBe(false)

      // Accounting invariants:
      const sumClassBytes = deep.storageClasses.reduce((s, c) => s + c.bytes, 0)
      const sumHistCount = deep.sizeHistogram.reduce((s, h) => s + h.count, 0)
      const sumHistBytes = deep.sizeHistogram.reduce((s, h) => s + h.bytes, 0)
      expect(sumClassBytes).toBe(deep.totalBytes)
      expect(sumHistCount).toBe(deep.scannedObjects)
      expect(sumHistBytes).toBe(deep.totalBytes)

      // Quick mode root pagination MUST discover all 9 top-level folders even when pageSize=2
      const quick = await analyzeBucketSpace(driver, 'paged-bkt', { mode: 'quick' })
      expect(quick.totalTopLevelFolders).toBe(folderCount)
      expect(quick.scannedObjects).toBeGreaterThanOrEqual(folderCount)
    }
  })

  it('Inventory boundary & encoding invariants: exact maxRows truncation, +/%20/CJK keys, and strict ORC rejection', async () => {
    const baseRows = [
      'bkt,a/b+c+space.txt,100000,STANDARD',
      'bkt,a/hello%20world%2Fsub.json,200000,STANDARD',
      'bkt,a/%E4%B8%AD%E6%96%87+file.parquet,300000,STANDARD_IA',
    ]
    const makeCsv = (total: number) => {
      const lines = [...baseRows]
      for (let i = baseRows.length; i < total; i++) {
        lines.push(`bkt,data/row-${i}.bin,100,STANDARD`)
      }
      return Buffer.from(lines.join('\n'))
    }
    const files = new Map<string, Buffer>([
      [
        'inv/manifest-1000.json',
        Buffer.from(
          JSON.stringify({
            sourceBucket: 'bkt',
            fileFormat: 'CSV',
            fileSchema: 'Bucket, Key, Size, StorageClass',
            files: [{ key: 'inv/part1000.csv', size: 40000 }],
          }),
        ),
      ],
      [
        'inv/manifest-1001.json',
        Buffer.from(
          JSON.stringify({
            sourceBucket: 'bkt',
            fileFormat: 'CSV',
            fileSchema: 'Bucket, Key, Size, StorageClass',
            files: [{ key: 'inv/part1001.csv', size: 40040 }],
          }),
        ),
      ],
      ['inv/part1000.csv', makeCsv(1000)],
      ['inv/part1001.csv', makeCsv(1001)],
      ['inv/unsupported.orc', Buffer.from('ORC\x00dummy')],
    ])
    const driver = createPaginatedDriver({ bucket: 'bkt', files, pageSize: 10 })

    // Exact boundary at minimum maxRows clamp (1000):
    // 1000 rows with maxRows=1000 -> MUST NOT falsely report truncated!
    const exact1000 = await analyzeBucketInventory(driver, 'bkt', 'inv/manifest-1000.json', {
      maxRows: 1000,
    })
    expect(exact1000.scannedObjects).toBe(1000)
    expect(exact1000.truncated).toBe(false)

    // 1001 rows with maxRows=1000 -> MUST report truncated=true and stop at 1000!
    const over1001 = await analyzeBucketInventory(driver, 'bkt', 'inv/manifest-1001.json', {
      maxRows: 1000,
    })
    expect(over1001.scannedObjects).toBe(1000)
    expect(over1001.truncated).toBe(true)

    // Decoded keys preserve spaces from '+' even with '/' in path
    const keys = exact1000.topLargestObjects.map((o) => o.key)
    expect(keys).toContain('a/b c space.txt')
    expect(keys).toContain('a/中文 file.parquet')

    // Direct .orc file must throw InventoryValidationError
    await expect(
      analyzeBucketInventory(driver, 'bkt', 'inv/unsupported.orc'),
    ).rejects.toBeInstanceOf(InventoryValidationError)
  })

  it('Lakehouse broken-pagination invariant: truncated=true with missing nextCursor NEVER produces false-positive orphans', async () => {
    const commit0 = [
      JSON.stringify({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } }),
      JSON.stringify({
        metaData: {
          id: 't1',
          schemaString: JSON.stringify({
            type: 'struct',
            fields: [{ name: 'id', type: 'long', nullable: false }],
          }),
          partitionColumns: [],
        },
      }),
      JSON.stringify({
        add: { path: 'part-000.parquet', size: 1024, modificationTime: 1700000000000 },
      }),
    ].join('\n')

    const files = new Map<string, Buffer>([
      ['tbl/_delta_log/00000000000000000000.json', Buffer.from(commit0)],
      ['tbl/part-000.parquet', Buffer.alloc(1024)],
      ['tbl/untracked-a.parquet', Buffer.alloc(2048)],
      ['tbl/untracked-b.parquet', Buffer.alloc(2048)],
    ])
    // pageSize=1 + dropNextCursorOnTruncate=true simulates buggy S3-compatible provider returning IsTruncated=true without NextContinuationToken
    const brokenDriver = createPaginatedDriver({
      bucket: 'lh-bkt',
      files,
      pageSize: 1,
      dropNextCursorOnTruncate: true,
    })

    const res = await inspectCloudLakehouseDetailed(brokenDriver, 'lh-bkt', 'tbl/')
    // Either table is skipped or if discovered, orphan candidates MUST be empty when log listing was truncated
    for (const t of res.tables) {
      expect(t.orphanCandidates).toEqual([])
    }
  })

  it('SQL Parser & Iceberg Version Sorting Adversarial Matrix', () => {
    const rows = [
      { id: 1, name: "O'Brien AND x", region: 'us-east', amount: 100, note: null },
      { id: 2, name: "D'Angelo OR y", region: 'eu-west', amount: 250, note: 'vip' },
      { id: 3, name: 'plain', region: 'us-east', amount: 50, note: 'ok' },
    ]
    const cols = ['id', 'name', 'region', 'amount', 'note']

    // Escaped quotes containing SQL keywords AND/OR
    const q1 = executeSqlOnRows(
      rows,
      cols,
      "SELECT id, name FROM data WHERE name = 'O''Brien AND x' AND region = 'us-east'",
    )
    expect(q1.rows).toHaveLength(1)
    expect(q1.rows[0]?.id).toBe(1)

    const q2 = executeSqlOnRows(
      rows,
      cols,
      "SELECT id FROM data WHERE name = 'D''Angelo OR y' OR amount < 60 ORDER BY id ASC",
    )
    expect(q2.rows.map((r) => r.id)).toEqual([2, 3])

    // IS NULL / IS NOT NULL + GROUP BY aggregation
    const q3 = executeSqlOnRows(
      rows,
      cols,
      'SELECT region, COUNT(*) AS cnt, SUM(amount) AS total FROM data WHERE note IS NOT NULL GROUP BY region ORDER BY total DESC',
    )
    expect(q3.rows).toEqual([
      { region: 'eu-west', cnt: 1, total: 250 },
      { region: 'us-east', cnt: 1, total: 50 },
    ])

    // Prototype pollution safety: blocked identifiers must be rejected loudly
    expect(() => executeSqlOnRows(rows, cols, 'SELECT __proto__, id FROM data LIMIT 1')).toThrow(
      /Disallowed SQL column/,
    )
    expect(() => executeSqlOnRows(rows, cols, 'SELECT constructor, id FROM data LIMIT 1')).toThrow(
      /Disallowed SQL column/,
    )

    // Iceberg metadata version extraction must sort numerically (v10 > v2)
    expect(parseIcebergMetaVersion('metadata/v10.metadata.json')).toBeGreaterThan(
      parseIcebergMetaVersion('metadata/v2.metadata.json'),
    )
    expect(parseIcebergMetaVersion('metadata/00010-abc.metadata.json')).toBeGreaterThan(
      parseIcebergMetaVersion('metadata/00002-xyz.metadata.json'),
    )
  })

  it('Security & Policy Matrix: mutating shell commands, SSRF hosts, strict BPA booleans, and bucket name rules', () => {
    // 1. Mutating shell commands MUST NEVER be classified as read-only
    const mutatingCommands = [
      'curl -o out.txt https://example.com/a',
      'curl --output=out.txt https://example.com/a',
      'curl -O https://example.com/a',
      'curl --json \'{"a":1}\' https://example.com/api',
      'curl -X DELETE https://example.com/item/1',
      'curl --request=PUT https://example.com/item/1',
      'curl --request POST https://example.com/item/1',
      'curl -d "x=1" https://example.com/api',
      'wget -O dump.bin https://example.com/file',
      'wget --output-document=dump.bin https://example.com/file',
      'aws s3 cp a.txt s3://bucket/a.txt',
      'aws s3 rm s3://bucket/a.txt',
      'ls -la && rm -rf /tmp/foo',
      'echo hi > /tmp/pwn.txt',
      'echo $(rm -f /tmp/x)',
    ]
    for (const cmd of mutatingCommands) {
      const cls = classifyBashCommand(cmd)
      expect(cls.risk, `Command must not be classified read-only: ${cmd}`).not.toBe('read')
    }

    // 2. Metadata / link-local SSRF host matrix
    const ssrfHosts = [
      '169.254.169.254',
      '169.254.170.2',
      'metadata.google.internal',
      'metadata.goog',
      '100.100.100.200',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fd00:ec2::254',
    ]
    for (const host of ssrfHosts) {
      expect(isMetadataOrLinkLocalHost(host), `Host should be blocked: ${host}`).toBe(true)
      const url = host.includes(':')
        ? `http://[${host}]/latest/meta-data/`
        : `http://${host}/latest/meta-data/`
      expect(() => assertSafeExternalUrl(url), `URL should be blocked: ${url}`).toThrow()
    }
    expect(() => assertSafeCosEndpoint('http://169.254.169.254')).toThrow()
    expect(() => assertSafeCosEndpoint('https://metadata.google.internal')).toThrow()

    // 3. Strict BPA boolean rejection
    for (const badVal of ['false', 'true', 0, 1, null, {}]) {
      expect(() =>
        parseStrictBpaConfig({
          blockPublicAcls: badVal,
          ignorePublicAcls: true,
          blockPublicPolicy: true,
          restrictPublicBuckets: true,
        }),
      ).toThrow()
      expect(() =>
        parseStrictPascalBpaSpec({
          BlockPublicAcls: badVal,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        }),
      ).toThrow()
    }

    // 4. Bucket name validation matrix
    const badBuckets = [
      '',
      'a',
      'ab',
      'UpperCase',
      'has_underscore',
      '-starts-hyphen',
      'ends-hyphen-',
      'two..dots',
      '192.168.1.1',
      '../etc/passwd',
      'a'.repeat(64),
    ]
    for (const b of badBuckets) {
      expect(validateBucketName(b).ok, `Bucket name must be rejected: ${b}`).toBe(false)
    }
    expect(validateBucketName('prod-datalake-2026')).toEqual({
      ok: true,
      name: 'prod-datalake-2026',
    })
  })

  it('Compaction Boundary Fuzz Invariant: 60 randomized tool conversations never orphan a tool result message', () => {
    const rng = mulberry32(20261229)
    for (let trial = 0; trial < 60; trial++) {
      const msgs: ModelMessage[] = []
      const turnCount = 2 + Math.floor(rng() * 8)
      for (let t = 0; t < turnCount; t++) {
        msgs.push({ role: 'user', content: `user turn ${t}` })
        const toolSteps = Math.floor(rng() * 4)
        for (let s = 0; s < toolSteps; s++) {
          const cid = `call_${t}_${s}`
          msgs.push({
            role: 'assistant',
            content: [
              { type: 'tool-call', toolCallId: cid, toolName: 'inspect_storage', input: {} },
            ],
          })
          msgs.push({
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: cid,
                toolName: 'inspect_storage',
                output: { type: 'text', value: '{}' },
              },
            ],
          })
        }
        msgs.push({ role: 'assistant', content: `answer ${t}` })
      }

      const minKeep = 1 + Math.floor(rng() * 6)
      const { older, keepRecent } = splitSafeCompactionBoundary(msgs, minKeep)
      expect(older.length + keepRecent.length).toBe(msgs.length)
      if (older.length > 0) {
        expect(keepRecent[0]?.role).toBe('user')
      }
      // Every tool message in keepRecent must be preceded by an assistant message inside keepRecent
      for (let i = 0; i < keepRecent.length; i++) {
        if (keepRecent[i]?.role === 'tool') {
          expect(i).toBeGreaterThan(0)
          expect(keepRecent[i - 1]?.role).toBe('assistant')
        }
      }
    }
  })
})
