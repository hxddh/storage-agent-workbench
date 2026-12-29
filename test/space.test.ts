import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import { type AnalyzeSpaceOptions, analyzeBucketSpace } from '../src/engine/analytics.js'
import { bucketOf, type Files } from './helpers/bucket.js'

/** 9 folders with 3 objects each, and 2 objects at the root. */
const files: Files = { 'root-a.txt': Buffer.alloc(250), 'root-b.txt': Buffer.alloc(350) }
for (let f = 0; f < 9; f++) {
  for (let k = 0; k < 3; k++) files[`folder-${f}/${k}.bin`] = Buffer.alloc((f + 1) * 100 + k * 10)
}
const totalBytes = Object.values(files).reduce((sum, b) => sum + b.length, 0)

describe('space report', () => {
  it.each([1, 2, 3, 7])(
    'finds every folder and balances its totals, page size %i',
    async (pageSize) => {
      const deep = await analyzeBucketSpace(bucketOf(files, { pageSize }), 'b', {
        mode: 'standard',
        maxObjects: 500,
      })
      expect(deep).toMatchObject({ scannedObjects: 29, totalBytes, truncated: false })
      expect(deep.coverage).toBe('exact')
      const sum = (list: object[], key: string) =>
        list.reduce((s, x) => s + (x as Record<string, number>)[key]!, 0)
      expect(sum(deep.storageClasses, 'bytes')).toBe(totalBytes)
      expect(sum(deep.sizeHistogram, 'count')).toBe(29)
      expect(sum(deep.sizeHistogram, 'bytes')).toBe(totalBytes)
      expect(sum(deep.treemap, 'bytes')).toBe(totalBytes)

      const quick = await analyzeBucketSpace(bucketOf(files, { pageSize }), 'b')
      expect(quick.totalTopLevelFolders).toBe(9)
      expect(quick.sampledFolders).toBe(9)
    },
  )

  it('samples every folder of a bucket that starts with a huge one', async () => {
    const big: Files = { 'z_training/weights.bin': Buffer.alloc(64 * 1024), 'z_lake/a': 'x' }
    for (let i = 0; i < 1200; i++) big[`a_logs/2026/${String(i).padStart(5, '0')}.json`] = '{}'
    const report = await analyzeBucketSpace(bucketOf(big), 'b', { mode: 'quick' })
    expect(report).toMatchObject({
      coverage: 'stratified-sample',
      truncated: true,
      totalTopLevelFolders: 3,
      sampledFolders: 3,
    })
    expect(report.treemap.map((n) => n.name).sort()).toEqual(['a_logs', 'z_lake', 'z_training'])
    expect(report.apiCost.listCalls).toBeLessThanOrEqual(15)
  })

  it.each([1, 5, 10])('never reads more than maxObjects = %i', async (maxObjects) => {
    const report = await analyzeBucketSpace(bucketOf(files), 'b', { maxObjects })
    expect(report.scannedObjects).toBeLessThanOrEqual(maxObjects)
    expect(report.scannedObjects).toBeGreaterThan(0)
    expect(report.truncated).toBe(true)
    expect(report.coverage).toBe('stratified-sample')
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -100, 0, 0.4, 'bad', undefined])(
    'uses the default limits for %s',
    async (bad) => {
      const opts = { maxObjects: bad, versionsTimeoutMs: bad } as AnalyzeSpaceOptions
      const report = await analyzeBucketSpace(bucketOf(files), 'b', opts)
      expect(report).toMatchObject({ scannedObjects: 29, totalBytes })
      // NaN and Infinity would turn into null on the way to the browser.
      expect(JSON.stringify(report).replace('"maxBytes":null', '')).not.toContain('null')
    },
  )

  it('is not exact when the server loses the cursor', async () => {
    const report = await analyzeBucketSpace(bucketOf(files, { pageSize: 5, loseCursor: true }), 'b')
    expect(report.truncated).toBe(true)
    expect(report.coverage).toBe('stratified-sample')
  })

  it('takes the totals from the provider when it has them', async () => {
    const TB = 1e12
    const getBucketStat = async () => ({
      source: 'oss-bucket-stat',
      totalBytes: 50 * TB,
      totalBillableBytes: 50.5 * TB,
      objectCount: 100_000_000,
      multipartUploadCount: 7,
      storageClasses: [
        { storageClass: 'STANDARD', count: 80_000_000, bytes: 40 * TB, billableBytes: 40 * TB },
        { storageClass: 'IA', count: 20_000_000, bytes: 10 * TB, billableBytes: 10.5 * TB },
      ],
    })
    const driver = bucketOf(files, { over: { provider: 'oss', getBucketStat } })
    const report = await analyzeBucketSpace(driver, 'b')
    expect(report).toMatchObject({
      coverage: 'provider-stat',
      scannedObjects: 100_000_000,
      totalBytes: 50 * TB,
      smallFileIaPenaltyBytes: 0.5 * TB,
      hiddenWaste: { incompleteMultipartCount: 7 },
    })
    // The provider's totals are for the bucket, so they say nothing about one prefix.
    const prefix = await analyzeBucketSpace(driver, 'b', { prefix: 'folder-1/' })
    expect(prefix.scannedObjects).toBe(3)
  })

  it('finds the problems of the demo bucket', async () => {
    const report = await analyzeBucketSpace(new SandboxStorageDriver(), 'prod-datalake')
    expect(report.smallObjectCount).toBeGreaterThanOrEqual(36)
    expect(report.smallFileIaPenaltyBytes).toBeGreaterThan(0)
    expect(report.treemap.map((t) => t.name)).toContain('raw-iot-tiny')
    expect(report.hiddenWaste).toMatchObject({ versionsRead: 'full', incompleteMultipartCount: 2 })
    expect(report.hiddenWaste.noncurrentVersionCount).toBeGreaterThanOrEqual(2)
    expect(report.hiddenWaste.deleteMarkerCount).toBeGreaterThanOrEqual(2)
  })
})
