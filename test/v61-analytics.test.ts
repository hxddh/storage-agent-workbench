import { Readable } from 'node:stream'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import type { StorageDriver } from '../src/drivers/types.js'
import { analyzeBucketInventory, InventoryValidationError } from '../src/engine/inventory.js'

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
    expect(report.largest[0]!.key).toBe('c++/a%20b.txt')
    expect(report.oldVersions).toEqual({ state: 'unreadable' })
    expect(report.unfinishedUploads).toEqual({ state: 'unreadable' })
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
    expect(report.bytes).toBe(5)
    expect(report.oldVersions).toMatchObject({ state: 'complete', bytes: 7, deleteMarkers: 1 })
  })
})
