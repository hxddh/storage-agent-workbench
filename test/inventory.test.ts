import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import {
  analyzeBucketInventory,
  discoverBucketInventories,
  InventoryValidationError,
} from '../src/engine/inventory.js'
import { bucketOf, type Files } from './helpers/bucket.js'

const analyze = (files: Files, key: string, opts = {}) =>
  analyzeBucketInventory(bucketOf(files), 'b', key, opts)
const manifest = (key: string, extra = {}) =>
  JSON.stringify({
    fileFormat: 'CSV',
    fileSchema: 'Bucket, Key, Size, StorageClass',
    files: [{ key }],
    ...extra,
  })
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => `b,p/${i}.bin,10,STANDARD`).join('\n')

describe('inventory of a demo bucket', () => {
  it('is discovered and read without listing the bucket', async () => {
    const sandbox = new SandboxStorageDriver()
    const key = '_inventory/prod-datalake/manifest.json'
    const found = await discoverBucketInventories(sandbox, 'prod-datalake')
    expect(found.map((d) => d.manifestKey)).toContain(key)

    const report = await analyzeBucketInventory(sandbox, 'prod-datalake', key)
    // 10 rows: 8 live objects, 1 old version, 1 delete marker. 2 GETs: the manifest and its CSV.
    expect(report).toMatchObject({
      coverage: 'inventory',
      scannedObjects: 8,
      truncated: false,
      apiCost: { listCalls: 0, getCalls: 2 },
      hiddenWaste: { noncurrentVersionCount: 1, deleteMarkerCount: 1 },
    })
    expect(report.treemap.map((n) => n.name)).toContain('archive-cold')
  })
})

describe('CSV inventory', () => {
  it('decodes keys with +, %20, %2F and non-ASCII characters', async () => {
    const csv = [
      'b,my+report.csv,1,STANDARD',
      'b,a/b+c+space.txt,2,STANDARD',
      'b,a/hello%20world%2Fsub.json,3,STANDARD',
      'b,a/%E4%B8%AD%E6%96%87+file.parquet,4,STANDARD_IA',
    ].join('\n')
    const report = await analyze({ 'm.json': manifest('d.csv'), 'd.csv': csv }, 'm.json')
    expect(report.topLargestObjects.map((o) => o.key).sort()).toEqual([
      'a/b c space.txt',
      'a/hello world/sub.json',
      'a/中文 file.parquet',
      'my report.csv',
    ])
  })

  it('skips a header row, but not a data row whose key is called "size"', async () => {
    const header = 'Bucket,Key,Size,StorageClass\nb,x,5,STANDARD\n'
    const withSchema = await analyze({ 'm.json': manifest('d.csv'), 'd.csv': header }, 'm.json')
    expect(withSchema).toMatchObject({ scannedObjects: 1, totalBytes: 5 })
    expect((await analyze({ 'd.csv': header }, 'd.csv')).totalBytes).toBe(5)
    const headerless = 'b,size,100,2026-01-01,STANDARD\nb,other.bin,200,2026-01-01,STANDARD\n'
    expect(await analyze({ 'd.csv': headerless }, 'd.csv')).toMatchObject({
      scannedObjects: 2,
      totalBytes: 300,
    })
  })

  it('is truncated only when a row beyond the limit exists', async () => {
    const files = { 'm.json': manifest('d.csv'), 'd.csv': rows(1000) }
    const exact = await analyze(files, 'm.json', { maxRows: 1000 })
    expect(exact).toMatchObject({ scannedObjects: 1000, truncated: false })
    expect(exact.inventorySource?.truncated).toBe(false)
    const over = await analyze({ ...files, 'd.csv': rows(1001) }, 'm.json', { maxRows: 1000 })
    expect(over).toMatchObject({ scannedObjects: 1000, truncated: true })
    const few = await analyze(files, 'm.json', { maxRows: 5 })
    expect(few).toMatchObject({ scannedObjects: 5, truncated: true })
  })

  it('says so when it reads only some of the files', async () => {
    const files = {
      'm.json': manifest('1.csv', { files: [{ key: '1.csv' }, { key: '2.csv' }] }),
      '1.csv': rows(3),
      '2.csv': rows(4),
    }
    expect((await analyze(files, 'm.json')).scannedObjects).toBe(7)
    const one = await analyze(files, 'm.json', { maxFiles: 1 })
    expect(one).toMatchObject({ scannedObjects: 3, truncated: true })
    expect(one.inventorySource).toMatchObject({ filesProcessed: 1, totalFiles: 2 })
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 'bad'])(
    'uses the default limits for %s',
    async (bad) => {
      const files = { 'm.json': manifest('d.csv'), 'd.csv': rows(20) }
      const report = await analyze(files, 'm.json', { maxRows: bad, maxFiles: bad })
      expect(report).toMatchObject({ scannedObjects: 20, totalBytes: 200, truncated: false })
    },
  )
})

describe('Parquet inventory', () => {
  it('reads a data file directly', async () => {
    const parquet = parquetWriteBuffer({
      columnData: [
        { name: 'key', data: ['d/0.bin', 'd/1.bin', 'logs/tiny.txt', 'd/0.bin'], type: 'STRING' },
        { name: 'size', data: [500_000_000n, 300_000_000n, 4096n, 7n], type: 'INT64' },
        { name: 'storage_class', data: ['STANDARD', 'STANDARD', 'STANDARD_IA', 'STANDARD'] },
        { name: 'is_latest', data: [true, true, true, false], type: 'BOOLEAN' },
        { name: 'is_delete_marker', data: [false, false, false, false], type: 'BOOLEAN' },
      ],
    })
    const report = await analyze({ 'i.parquet': new Uint8Array(parquet) }, 'i.parquet')
    expect(report).toMatchObject({
      scannedObjects: 3,
      totalBytes: 800_004_096,
      apiCost: { listCalls: 0 },
      hiddenWaste: { noncurrentVersionCount: 1, noncurrentVersionBytes: 7 },
    })
  })
})

describe('unusable inventories', () => {
  it.each([
    ['an ORC file', 'x.orc', {}],
    ['a manifest in ORC format', 'm.json', { 'm.json': manifest('x', { fileFormat: 'ORC' }) }],
    ['a manifest that lists ORC files', 'm.json', { 'm.json': manifest('x.orc') }],
    ['a null manifest', 'm.json', { 'm.json': 'null' }],
    ['a list as manifest', 'm.json', { 'm.json': '[]' }],
    ['broken JSON', 'm.json', { 'm.json': '{' }],
    ['a manifest without files', 'm.json', { 'm.json': manifest('x', { files: [] }) }],
  ])('refuses %s', async (_name, key, files) => {
    await expect(analyze({ 'x.orc': 'ORC', ...files }, key)).rejects.toThrow(
      InventoryValidationError,
    )
  })
})
