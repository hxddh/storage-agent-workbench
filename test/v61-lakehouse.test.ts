import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { afterEach, describe, expect, it } from 'vitest'
import { LakehouseInspectionResultSchema } from '../src/contracts/api.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { inspectCloudLakehouseDetailed, parseJsonExactInts } from '../src/engine/lakehouse.js'
import { encodeSampleLanceManifest, formatLanceV2ManifestName } from '../src/engine/lance.js'

type Files = Record<string, string | Uint8Array>

/** In-memory bucket with S3 ordering, delimiter and paging rules. `fail` makes a GET return 503. */
function bucketOf(files: Files, fail: (key: string) => boolean = () => false): StorageDriver {
  const data = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v as string)]))
  const keys = [...data.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  const read = (key: string) => {
    if (fail(key)) throw Object.assign(new Error('SlowDown'), { statusCode: 503 })
    const b = data.get(key)
    if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
    return b
  }
  return {
    id: 'fake',
    provider: 'aws',
    region: 'r',
    async listObjects(bucket: string, opts: Record<string, any> = {}) {
      const { prefix = '', delimiter = '', cursor, maxKeys = 1000 } = opts
      const folders: any[] = []
      const objects: any[] = []
      let last: string | undefined
      let truncated = false
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue
        const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1
        const item = cut >= 0 ? key.slice(0, cut + 1) : key
        if (item === last || (cursor !== undefined && item <= cursor)) continue
        if (folders.length + objects.length >= maxKeys) {
          truncated = true
          break
        }
        last = item
        if (item !== key) folders.push({ key: item, name: item, isFolder: true, size: 0 })
        else {
          objects.push({
            key,
            name: key,
            isFolder: false,
            size: data.get(key)!.length,
            lastModified: '2026-01-01T00:00:00Z',
          })
        }
      }
      return {
        bucket,
        prefix,
        folders,
        objects,
        truncated,
        nextCursor: truncated ? last : undefined,
      }
    },
    async statObject(_b: string, key: string) {
      return { key, size: read(key).length, metadata: {}, tags: {} }
    },
    async getObjectRange(_b: string, key: string, start: number, end: number) {
      return new Uint8Array(read(key).subarray(start, end + 1))
    },
  } as unknown as StorageDriver
}

const v = (n: number) => String(n).padStart(20, '0')
const lines = (...actions: unknown[]) => actions.map((a) => JSON.stringify(a)).join('\n')
const META = {
  metaData: {
    schemaString: '{"fields":[{"name":"id","type":"long","nullable":true}]}',
    partitionColumns: [],
  },
}
const add = (path: string, size = 5, extra = {}) => ({ add: { path, size, ...extra } })

async function inspect(files: Files, fail?: (key: string) => boolean, prefix = '') {
  const res = await inspectCloudLakehouseDetailed(bucketOf(files, fail), 'b', prefix)
  LakehouseInspectionResultSchema.parse(res)
  return res
}

async function onlyTable(files: Files, fail?: (key: string) => boolean) {
  const res = await inspect(files, fail)
  expect(res.tables).toHaveLength(1)
  const table = res.tables[0]!
  expect(table).not.toHaveProperty('orphanCandidates')
  if (!table.metadataComplete) {
    expect(table.incompleteReasons.length).toBeGreaterThan(0)
    expect(table.healthStatus).toBe('unknown')
    expect(table.activeDataFiles).toBeUndefined()
    expect(table.activeBytes).toBeUndefined()
    expect(table.smallFilesUnder32MiB).toBeUndefined()
    expect(table.safeSqlCommands).toEqual([])
  }
  return table
}

describe('v61 Delta', () => {
  it('reads a commit larger than 512 KiB completely', async () => {
    const adds = Array.from({ length: 900 }, (_, i) =>
      add(`part-${i}-${'x'.repeat(900)}.parquet`, 10),
    )
    const t = await onlyTable({ [`t/_delta_log/${v(0)}.json`]: lines(META, ...adds) })
    expect(t.metadataComplete).toBe(true)
    expect(t.activeDataFiles).toBe(900)
    expect(t.activeBytes).toBe(9000)
  })

  it('reports unknown, not low numbers, when a commit cannot be read or parsed', async () => {
    const files = {
      [`t/_delta_log/${v(0)}.json`]: lines(META, add('a.parquet')),
      [`t/_delta_log/${v(1)}.json`]: lines({ remove: { path: 'a.parquet' } }, add('b.parquet')),
    }
    const failed = await onlyTable(files, (k) => k.endsWith('01.json'))
    expect(failed.metadataComplete).toBe(false)
    expect(failed.incompleteReasons[0]!.code).toBe('unreadable')
    expect(failed.schema).toHaveLength(1)

    const corrupt = await onlyTable({ ...files, [`t/_delta_log/${v(1)}.json`]: '{"add":{"pa' })
    expect(corrupt.metadataComplete).toBe(false)
  })

  it('keeps a file whose DELETE re-adds it with a deletion vector', async () => {
    const dv = {
      storageType: 'u',
      pathOrInlineDv: 'abc',
      offset: 1,
      sizeInBytes: 4,
      cardinality: 1,
    }
    const t = await onlyTable({
      [`t/_delta_log/${v(0)}.json`]: lines(META, add('a.parquet')),
      [`t/_delta_log/${v(1)}.json`]: lines(add('a.parquet', 5, { deletionVector: dv }), {
        remove: { path: 'a.parquet', deletionTimestamp: 1 },
      }),
    })
    expect(t.metadataComplete).toBe(true)
    expect(t.activeDataFiles).toBe(1)
  })

  it('uses commitInfo for the history and never invents a time', async () => {
    const t = await onlyTable({
      [`t/_delta_log/${v(0)}.json`]: lines(
        { commitInfo: { timestamp: 1_600_000_000_000, operation: 'SET TBLPROPERTIES' } },
        META,
      ),
      [`t/_delta_log/${v(1)}.json`]: lines(add('a.parquet')),
    })
    expect(t.snapshots.map((s) => [s.operation, s.timestamp])).toEqual([
      ['COMMIT', '2026-01-01T00:00:00Z'],
      ['SET TBLPROPERTIES', '2020-09-13T12:26:40.000Z'],
    ])
  })

  it('fails closed on V2 sidecar checkpoints, too large checkpoints, gaps and catalog tables', async () => {
    const parquet = (columnData: any[]) => new Uint8Array(parquetWriteBuffer({ columnData }))
    const sidecar = await onlyTable({
      [`t/_delta_log/${v(10)}.checkpoint.parquet`]: parquet([
        { name: 'sidecar', data: [{ path: 'u1.parquet' }] },
      ]),
      [`t/_delta_log/${v(11)}.json`]: lines(add('n.parquet')),
    })
    expect(sidecar.incompleteReasons[0]!.code).toBe('unsupported')

    const huge = await onlyTable({
      [`t/_delta_log/${v(10)}.checkpoint.parquet`]: parquet([
        { name: 'n', data: Array.from({ length: 50_001 }, (_, i) => i) },
      ]),
      [`t/_delta_log/${v(11)}.json`]: lines(add('n.parquet')),
    })
    expect(huge.incompleteReasons[0]!.code).toBe('too-large')

    const gap = await onlyTable({
      [`t/_delta_log/${v(0)}.json`]: lines(META, add('a.parquet')),
      [`t/_delta_log/${v(2)}.json`]: lines(add('b.parquet')),
    })
    expect(gap.incompleteReasons[0]!.code).toBe('history-gap')

    const catalog = await onlyTable({
      [`t/_delta_log/${v(0)}.json`]: lines(
        {
          protocol: {
            minReaderVersion: 3,
            minWriterVersion: 7,
            readerFeatures: ['catalogManaged'],
          },
        },
        META,
      ),
    })
    expect(catalog.incompleteReasons[0]!.code).toBe('unsupported')
  })

  it('falls back to the full commit history when the checkpoint is unreadable', async () => {
    const t = await onlyTable({
      [`t/_delta_log/${v(0)}.json`]: lines(META, add('a.parquet')),
      [`t/_delta_log/${v(0)}.checkpoint.parquet`]: 'broken',
      [`t/_delta_log/${v(1)}.json`]: lines(add('b.parquet')),
    })
    expect(t.metadataComplete).toBe(true)
    expect(t.activeDataFiles).toBe(2)
  })
})

function iceberg(files: number, id = `305172967557459700${files % 10}`, pad = '') {
  return `{"format-version":2,"pad":"${pad}","last-updated-ms":${1.7e12 + files},"current-snapshot-id":${id},
    "current-schema-id":0,"schemas":[{"schema-id":0,"fields":[]}],
    "snapshots":[{"snapshot-id":${id},"timestamp-ms":1700000000000,"summary":{"operation":"append",
    "total-data-files":"${files}","total-files-size":"${files * 1e8}","total-records":"${files}"}}]}`
}

describe('v61 Iceberg', () => {
  it('keeps snapshot IDs exact', async () => {
    const t = await onlyTable({ 'i/metadata/v1.metadata.json': iceberg(1, '3051729675574597001') })
    expect(t.metadataComplete).toBe(true)
    expect(t.snapshots[0]!.id).toBe('3051729675574597001')
    expect(
      parseJsonExactInts('{"a":-9007199254740993,"b":"12345678901234567 \\" 1","c":1.5e3}'),
    ).toEqual({
      a: '-9007199254740993',
      b: '12345678901234567 " 1',
      c: 1500,
    })
  })

  it('finds the current metadata after thousands of older or Avro files', async () => {
    const many: Files = {}
    for (let i = 0; i <= 3000; i++) {
      many[`i/metadata/${String(i).padStart(5, '0')}-aaaa.metadata.json`] = iceberg(i)
    }
    expect((await onlyTable(many)).activeDataFiles).toBe(3000)

    const avro: Files = { 'i/metadata/v3.metadata.json': iceberg(3) }
    for (let i = 0; i < 2100; i++)
      avro[`i/metadata/${i.toString(16).padStart(8, '0')}-m0.avro`] = 'x'
    expect((await onlyTable(avro)).activeDataFiles).toBe(3)
  })

  it('uses version-hint.text only when the folder is too large to list, else says unknown', async () => {
    const files: Files = { 'i/metadata/v3.metadata.json': iceberg(3) }
    for (let i = 0; i < 10_001; i++) files[`i/metadata/${String(i).padStart(8, '0')}-m0.avro`] = 'x'
    const unknown = await onlyTable(files)
    expect(unknown.incompleteReasons[0]!.code).toBe('listing-truncated')
    const hinted = await onlyTable({
      ...files,
      'i/metadata/v4.metadata.json': iceberg(4),
      'i/metadata/version-hint.text': '3',
    })
    expect(hinted.activeDataFiles).toBe(4)
  })

  it('returns a table whose metadata is unreadable, and reads large and gzip metadata', async () => {
    const broken = await onlyTable({ 'i/metadata/v1.metadata.json': '{"format-version":2,' })
    expect(broken.metadataComplete).toBe(false)
    const big = await onlyTable({
      'i/metadata/00001-a.metadata.json': iceberg(1, '7', 'x'.repeat(4_500_000)),
    })
    expect(big.activeDataFiles).toBe(1)
    const gz = await onlyTable({ 'i/metadata/v2.gz.metadata.json': gzipSync(iceberg(2)) })
    expect(gz.activeDataFiles).toBe(2)
  })

  it('says unknown when two files share the newest version or totals are missing', async () => {
    const tied = await onlyTable({
      'i/metadata/00005-a.metadata.json': iceberg(5),
      'i/metadata/00005-b.metadata.json': iceberg(6),
    })
    expect(tied.incompleteReasons[0]!.code).toBe('ambiguous-latest')
    const noTotals = await onlyTable({
      'i/metadata/v1.metadata.json':
        '{"current-snapshot-id":1,"snapshots":[{"snapshot-id":1,"summary":{"operation":"append"}}]}',
      'i/data/a.parquet': 'x',
    })
    expect(noTotals.incompleteReasons[0]!.code).toBe('no-totals')
  })

  it('does not take an ordinary metadata/ or _versions/ folder for a table', async () => {
    const res = await inspect({
      'metadata/readme.txt': 'x',
      '_versions/readme.txt': 'x',
      [`warehouse/t/_delta_log/${v(0)}.json`]: lines(META, add('a.parquet')),
    })
    expect(res.tables.map((t) => t.tablePath)).toEqual(['warehouse/t/'])
    expect(res.scanTruncated).toBe(false)
  })
})

describe('v61 Lance', () => {
  const manifest = (version: number, spec: object = {}) =>
    encodeSampleLanceManifest({
      version,
      fields: [{ id: 0, parentId: -1, name: 'a', logicalType: 'int64' }],
      fragments: Array.from({ length: version }, (_, i) => ({
        id: i,
        physicalRows: 10,
        files: [{ path: `f${i}.lance`, fields: [0], sizeBytes: 100 }],
      })),
      ...spec,
    })

  it('finds the latest of 300 V1 versions', async () => {
    const files: Files = {}
    for (let i = 1; i <= 300; i++) files[`l/_versions/${i}.manifest`] = manifest(i)
    const t = await onlyTable(files)
    expect(t.lanceStats?.version).toBe(300)
    expect(t.activeDataFiles).toBe(300)
  })

  it('returns a dataset with a corrupt manifest as unknown', async () => {
    const t = await onlyTable({ 'l/_versions/1.manifest': 'not-a-manifest' })
    expect(t.format).toBe('lance')
    expect(t.metadataComplete).toBe(false)
  })

  it('does not report unknown sizes or row counts as numbers', async () => {
    const key = `l/_versions/${formatLanceV2ManifestName(1)}`
    const fragment = (sizeBytes: number, physicalRows = 10) => [
      { id: 0, physicalRows, files: [{ path: 'f.lance', fields: [0], sizeBytes }] },
    ]
    const sizes = await onlyTable({ [key]: manifest(1, { fragments: fragment(0) }) })
    expect(sizes.activeDataFiles).toBe(1)
    expect(sizes.activeBytes).toBeUndefined()
    const rows = await onlyTable({ [key]: manifest(1, { fragments: fragment(5, 0) }) })
    expect(rows.incompleteReasons[0]!.code).toBe('no-totals')
  })
})

describe('v61 inspect-table.mjs', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const old = Date.now() / 1000 - 30 * 86400
  function tableDir(files: Files, mtime = old): string {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-v61-tbl-'))
    dirs.push(dir)
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), content)
      utimesSync(join(dir, rel), mtime, mtime)
    }
    return dir
  }
  async function check(format: string, files: Files, mtime?: number, options = {}) {
    // @ts-expect-error plain JS skill script
    const mod = await import('../skills/lakehouse-tables/scripts/inspect-table.mjs')
    return mod.inspectLocalTable(format, tableDir(files, mtime), options)
  }

  it('Delta: deletion vectors, absolute paths, change data and young files are not orphans', async () => {
    const files = {
      [`_delta_log/${v(0)}.json`]: lines(META, add('a.parquet'), add('s3://b/t/abs.parquet')),
      [`_delta_log/${v(1)}.json`]: lines(
        add('a.parquet', 5, {
          deletionVector: { storageType: 'u', pathOrInlineDv: 'x', offset: 1 },
        }),
        { remove: { path: 'a.parquet', deletionTimestamp: 1 } },
        { remove: { path: 'no-time.parquet' } },
      ),
      'a.parquet': 'x',
      'abs.parquet': 'x',
      'no-time.parquet': 'x',
      '_change_data/c.parquet': 'x',
      'stray.parquet': 'x',
    }
    expect(await check('delta', files)).toMatchObject({
      lineageComplete: true,
      orphanSamples: ['stray.parquet'],
    })
    // The same stray file written just now may belong to a running write, whatever retention is asked.
    expect(await check('delta', files, Date.now() / 1000, { retentionMs: 0 })).toMatchObject({
      lineageComplete: true,
      orphanCount: 0,
    })
  })

  it('Delta: gaps and unreadable retention fail closed with unknown, not zero', async () => {
    const gap = await check('delta', {
      [`_delta_log/${v(3)}.json`]: lines(META, add('a.parquet')),
      'b.parquet': 'x',
    })
    expect(gap).toMatchObject({ lineageComplete: false, orphanCount: null, orphanSamples: null })
    const retention = await check('delta', {
      [`_delta_log/${v(0)}.json`]: lines({
        metaData: { configuration: { 'delta.deletedFileRetentionDuration': 'interval 3 months' } },
      }),
      'b.parquet': 'x',
    })
    expect(retention).toMatchObject({ lineageComplete: false, orphanCount: null })
  })

  it('Iceberg: v10 is newer than v9, and unreadable manifests fail closed', async () => {
    const files: Files = { 'data/f10.parquet': 'x' }
    for (let i = 1; i <= 10; i++) files[`metadata/v${i}.metadata.json`] = '{"snapshots":[]}'
    files['metadata/v10.metadata.json'] =
      '{"snapshots":[{"snapshot-id":1,"manifest-list":"s3://b/t/metadata/snap-1.avro"}]}'
    const missing = await check('iceberg', files)
    expect(missing.lineageComplete).toBe(false)
    expect(missing.warnings[0]).toContain('snap-1.avro')
    const corrupt = await check('iceberg', { ...files, 'metadata/snap-1.avro': 'junk' })
    expect(corrupt).toMatchObject({ lineageComplete: false, orphanCount: null })
  })

  it('Hudi: archived, pending or missing commits fail closed', async () => {
    const commit =
      '{"partitionToWriteStats":{"p=2":[{"path":"p=2/hot_0_20240105000000000.parquet"}]}}'
    const files = {
      '.hoodie/20240105000000000.commit': commit,
      'p=2/hot_0_20240105000000000.parquet': 'x',
    }
    expect(await check('hudi', files)).toMatchObject({ lineageComplete: true, orphanCount: 0 })
    for (const extra of [
      { '.hoodie/archived/.commits_.archive.1_1-0-1': 'x' },
      { 'p=1/cold_0_20230101000000000.parquet': 'x' },
      { '.hoodie/20240106000000000.commit.requested': '' },
    ]) {
      expect(await check('hudi', { ...files, ...extra })).toMatchObject({
        lineageComplete: false,
        orphanCount: null,
      })
    }
    expect((await check('hudi', { 'p=1/a.parquet': 'x' })).lineageComplete).toBe(false)
  })

  it('an unknown format is not a table full of orphans', async () => {
    expect(await check('lance', { 'a.parquet': 'x' })).toMatchObject({
      lineageComplete: false,
      orphanCount: null,
    })
  })
})
