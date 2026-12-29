import { Readable } from 'node:stream'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import { SpaceAnalyticsReportSchema } from '../src/contracts/api.js'
import type { ObjectVersion, StorageDriver } from '../src/drivers/types.js'
import {
  analyzeBucketSpace,
  getProviderPricing,
  SpaceAggregator,
  unitPriceForClass,
} from '../src/engine/analytics.js'
import { analyzeBucketInventory, InventoryValidationError } from '../src/engine/inventory.js'

const GB = 1024 ** 3

function fakeDriver(overrides: Partial<StorageDriver> = {}): StorageDriver {
  return {
    id: 'fake',
    provider: 'aws',
    region: 'r',
    async listObjects(bucket: string) {
      const objects = [{ key: 'a.bin', name: 'a.bin', isFolder: false, size: 10 }]
      return { bucket, prefix: '', folders: [], objects, truncated: false }
    },
    listObjectVersions: async () => ({ versions: [], truncated: false }),
    listMultipartUploads: async () => ({ uploads: [], truncated: false }),
    ...overrides,
  } as unknown as StorageDriver
}

const denied = async () => {
  throw Object.assign(new Error('AccessDenied'), { statusCode: 403 })
}

/** `total` noncurrent 1 GB versions, in pages. */
const versions = (total: number) => async (_b: string, opts?: { cursor?: string }) => {
  const start = Number(opts?.cursor ?? 0)
  const end = Math.min(total, start + 1000)
  const page: ObjectVersion[] = []
  for (let i = start; i < end; i++) {
    page.push({
      key: 'a.bin',
      versionId: `v${i}`,
      isLatest: false,
      isDeleteMarker: false,
      size: GB,
      lastModified: '',
    })
  }
  return {
    versions: page,
    truncated: end < total,
    nextCursor: end < total ? String(end) : undefined,
  }
}

async function analyze(overrides: Partial<StorageDriver>, opts = {}) {
  const report = await analyzeBucketSpace(fakeDriver(overrides), 'b', opts)
  SpaceAnalyticsReportSchema.parse(report)
  return report
}

describe('v61 Space Lens', () => {
  it('pages through old versions and is exact only when everything was read', async () => {
    const full = await analyze({ listObjectVersions: versions(5000) })
    expect(full.coverage).toBe('exact')
    expect(full.hiddenWaste).toMatchObject({
      versionsRead: 'full',
      noncurrentVersionCount: 5000,
      noncurrentMonthlyUsd: 115,
    })

    const partial = await analyze({ listObjectVersions: versions(50_000) })
    expect(partial.coverage).toBe('objects-only')
    expect(partial.truncated).toBe(false)
    expect(partial.hiddenWaste).toMatchObject({
      versionsRead: 'partial',
      noncurrentVersionCount: 5000,
    })
  })

  it('reports denied or timed-out reads as unknown, not zero', async () => {
    const report = await analyze({ listObjectVersions: denied, listMultipartUploads: denied })
    expect(report.coverage).toBe('objects-only')
    expect(report.hiddenWaste).toEqual({ versionsRead: 'unreadable', multipartsRead: 'unreadable' })

    const slow = await analyze(
      { listObjectVersions: () => new Promise(() => {}) },
      { versionsTimeoutMs: 20 },
    )
    expect(slow.hiddenWaste.versionsRead).toBe('unreadable')
    expect(slow.hiddenWaste.noncurrentVersionCount).toBeUndefined()
  })

  it('counts incomplete uploads without inventing a cost for them', async () => {
    const report = await analyze({
      listMultipartUploads: async () => ({
        uploads: [{ key: 'x', uploadId: '1' }],
        truncated: true,
      }),
    })
    expect(report.hiddenWaste).toMatchObject({
      multipartsRead: 'partial',
      incompleteMultipartCount: 1,
      noncurrentMonthlyUsd: 0,
    })
  })

  it('prices DEEP_ARCHIVE separately from the other archive classes on AWS', () => {
    const aws = getProviderPricing('aws')
    expect(unitPriceForClass('DEEP_ARCHIVE', aws)).toBe(0.00099)
    expect(unitPriceForClass('GLACIER', aws)).toBe(0.004)
  })

  it('never drops a prefix from the treemap', () => {
    const agg = new SpaceAggregator('b', '', 'aws')
    for (let i = 0; i < 25_000; i++) agg.addObject(`p${String(i).padStart(6, '0')}/x`, 10)
    agg.addObject('zz-last/huge', 1024 * GB)
    const report = agg.finalize({
      coverage: 'inventory',
      scanMode: 'inventory',
      truncated: false,
      versionsRead: 'unreadable',
      multiparts: { read: 'unreadable', count: 0 },
      apiCost: { listCalls: 0, getCalls: 0, elapsedMs: 0, estimatedUsd: 0 },
    })
    expect(report.treemap[0]!.name).toBe('zz-last')
    expect(report.treemap.reduce((s, n) => s + n.bytes, 0)).toBe(report.totalBytes)
    expect(report.treemap.reduce((s, n) => s + n.objectCount, 0)).toBe(25_001)
    expect(report.treemap.at(-1)!.name).toBe('(other)')
  })
})

describe('v61 inventory', () => {
  const inventory = (files: Record<string, string | Uint8Array>, key: string, opts = {}) => {
    const buf = (k: string) => Buffer.from(files[k] as string)
    return analyzeBucketInventory(
      fakeDriver({
        statObject: async (_b, k) => ({ key: k, size: buf(k).length, metadata: {}, tags: {} }),
        getObjectRange: async (_b, k, s, e) => new Uint8Array(buf(k).subarray(s, e + 1)),
        getObjectStream: async (_b, k) => ({
          stream: Readable.from([buf(k)]),
          size: buf(k).length,
        }),
      }),
      'b',
      key,
      opts,
    )
  }
  const parquet = (names: string[], ...cols: any[][]) =>
    new Uint8Array(
      parquetWriteBuffer({ columnData: names.map((name, i) => ({ name, data: cols[i]! })) }),
    )

  it('does not URL-decode keys from Parquet', async () => {
    const files = { 'i.parquet': parquet(['key', 'size'], ['c++/a%20b.txt'], [5]) }
    const report = await inventory(files, 'i.parquet', { prefix: 'c++/' })
    expect(report.topLargestObjects[0]!.key).toBe('c++/a%20b.txt')
    expect(report.hiddenWaste).toEqual({ versionsRead: 'unreadable', multipartsRead: 'unreadable' })
  })

  it('refuses inventories without usable sizes instead of reporting 0 bytes', async () => {
    const manifest = (fileSchema: string) =>
      JSON.stringify({ fileFormat: 'CSV', fileSchema, files: [{ key: 'd.csv' }] })
    await expect(
      inventory({ 'm.json': manifest('Bucket, Key'), 'd.csv': 'b,a.txt\n' }, 'm.json'),
    ).rejects.toThrow(InventoryValidationError)
    await expect(inventory({ 'i.parquet': parquet(['key'], ['a']) }, 'i.parquet')).rejects.toThrow(
      /no Size column/,
    )
    // Headerless file with versions: Bucket,Key,VersionId,IsLatest,IsDeleteMarker,Size
    await expect(
      inventory({ 'd.csv': '"b","a.txt","v1","true","false","500"\n' }, 'd.csv'),
    ).rejects.toThrow(/manifest\.json/)
  })

  it('reads versions when the inventory has them', async () => {
    const report = await inventory(
      {
        'm.json': JSON.stringify({
          fileFormat: 'CSV',
          fileSchema: 'Bucket, Key, VersionId, IsLatest, IsDeleteMarker, Size',
          files: [{ key: 'd.csv' }],
        }),
        'd.csv': 'b,a,v2,true,false,5\nb,a,v1,false,false,7\nb,z,v3,true,true,\n',
      },
      'm.json',
    )
    expect(report.totalBytes).toBe(5)
    expect(report.hiddenWaste).toMatchObject({
      versionsRead: 'full',
      noncurrentVersionBytes: 7,
      deleteMarkerCount: 1,
    })
  })
})
