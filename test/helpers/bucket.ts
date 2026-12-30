import { Readable } from 'node:stream'
import type { ObjectEntry, StorageDriver } from '../../src/drivers/types.js'

export type Files = Record<string, string | Uint8Array>

/** An in-memory bucket with the ordering, delimiter and paging rules of S3. */
export function bucketOf(
  files: Files | Map<string, Buffer>,
  opts: {
    pageSize?: number
    /** Says "truncated" without a cursor, as some S3-compatible servers do. */
    loseCursor?: boolean
    over?: Partial<StorageDriver>
  } = {},
): StorageDriver {
  const data =
    files instanceof Map
      ? files
      : new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v as string)]))
  const read = (key: string) => {
    const body = data.get(key)
    if (!body) {
      throw Object.assign(new Error(`NoSuchKey: ${key}`), { name: 'NoSuchKey', statusCode: 404 })
    }
    return body
  }
  return {
    id: 'memory',
    provider: 'aws',
    region: 'us-east-1',
    async listObjects(bucket: string, o: Record<string, any> = {}) {
      const { prefix = '', delimiter = '', cursor } = o
      const limit = Math.min(opts.pageSize ?? 1000, o.maxKeys ?? 1000)
      const folders: ObjectEntry[] = []
      const objects: ObjectEntry[] = []
      let last: string | undefined
      let truncated = false
      for (const key of [...data.keys()].sort()) {
        if (!key.startsWith(prefix)) continue
        const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1
        const item = cut >= 0 ? key.slice(0, cut + 1) : key
        if (item === last || (cursor !== undefined && item <= cursor)) continue
        if (folders.length + objects.length >= limit) {
          truncated = true
          break
        }
        last = item
        const name = item.slice(prefix.length)
        if (item !== key) folders.push({ key: item, name, isFolder: true, size: 0 })
        else {
          objects.push({
            key,
            name,
            isFolder: false,
            size: read(key).length,
            storageClass: 'STANDARD',
            lastModified: '2026-01-01T00:00:00.000Z',
          })
        }
      }
      const nextCursor = truncated && !opts.loseCursor ? last : undefined
      return { bucket, prefix, folders, objects, truncated, nextCursor }
    },
    async statObject(_bucket: string, key: string) {
      return { key, size: read(key).length, etag: 'v1', metadata: {}, tags: {} }
    },
    async getObjectRange(_bucket: string, key: string, start: number, end: number) {
      return new Uint8Array(read(key).subarray(start, end + 1))
    },
    async getObjectStream(_bucket: string, key: string) {
      return { stream: Readable.from([read(key)]), size: read(key).length }
    },
    listObjectVersions: async () => ({ versions: [], truncated: false }),
    getVersioning: async () => 'Disabled',
    listMultipartUploads: async () => ({ uploads: [], truncated: false }),
    ...opts.over,
  } as unknown as StorageDriver
}
