/**
 * A whole AWS account in memory: settings, objects and sizes of any number of buckets, and the writes a
 * change makes to them. The driver class itself is real; only its requests are replaced.
 */
import { vi } from 'vitest'
import { getDriver } from '../../src/drivers/registry.js'
import { S3StorageDriver, serializeS3LifecycleRule } from '../../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView } from '../../src/drivers/types.js'
import { upsertStorageProfile } from '../../src/state/files.js'

export const DAY = 86_400_000
export const GIB = 1024 ** 3
const proto = S3StorageDriver.prototype

export const CLOSED = {
  blockPublicAcls: true,
  ignorePublicAcls: true,
  blockPublicPolicy: true,
  restrictPublicBuckets: true,
}
export const rule = (r: Partial<LifecycleRuleView>): LifecycleRuleView => {
  const full = { id: 'r', status: 'Enabled' as const, prefix: '', ...r }
  return { ...full, raw: serializeS3LifecycleRule(full) }
}
export const openTo = (name: string, what = '*') => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: '*',
      Action: 's3:GetObject',
      Resource: `arn:aws:s3:::${name}/${what}`,
    },
  ],
})

interface Held {
  key: string
  size: number
  lastModified: string
  storageClass: string
  etag: string
}

export class Account {
  readonly buckets = new Map<string, BucketGovernance>()
  readonly objects = new Map<string, Map<string, Held>>()
  /** GiB per day, the newest last. */
  readonly sizes = new Map<string, number[]>()
  /** Every write that reached the cloud. */
  readonly writes: string[] = []
  /** Buckets this key may not change. */
  readonly refuse = new Set<string>()

  constructor() {
    const wrote = (what: string) => {
      const [, bucket = ''] = what.split(/[ /]/)
      if (this.refuse.has(bucket)) {
        throw Object.assign(new Error('Access Denied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        })
      }
      this.writes.push(what)
    }
    const on = <K extends keyof S3StorageDriver>(name: K, run: S3StorageDriver[K]) =>
      vi.spyOn(proto, name as never).mockImplementation(run as never)
    on('listBuckets', async () => [...this.buckets.keys()].map((name) => ({ name })))
    on('getBucketGovernance', async (b: string) => structuredClone(this.bucket(b)))
    on('getVersioning', async (b: string) => this.bucket(b).versioning as never)
    on('putBucketLifecycle', async (b: string, rules: LifecycleRuleView[]) => {
      wrote(`lifecycle ${b}`)
      this.bucket(b).lifecycleRules = rules.map((r) => rule({ ...r, raw: undefined }))
    })
    on('putBucketPublicAccessBlock', async (b: string, v) => {
      wrote(`publicAccessBlock ${b}`)
      this.bucket(b).publicAccessBlock = v
    })
    on('putBucketPolicy', async (b: string, v) => {
      wrote(`policy ${b}`)
      this.bucket(b).policy = v
    })
    on('putBucketAcl', async (b: string, v) => {
      wrote(`acl ${b}`)
      this.bucket(b).acl = v
    })
    on('listObjects', async (b: string, o = {}) => {
      const { prefix = '', delimiter } = o
      const folders = new Set<string>()
      const objects = [...this.held(b).values()]
        .filter((x) => x.key.startsWith(prefix))
        .filter((x) => {
          const cut = delimiter ? x.key.indexOf(delimiter, prefix.length) : -1
          if (cut >= 0) folders.add(x.key.slice(0, cut + 1))
          return cut < 0
        })
        .map((x) => ({ ...x, name: x.key.slice(prefix.length), isFolder: false }))
      return {
        bucket: b,
        prefix,
        folders: [...folders].map((key) => ({
          key,
          name: key.slice(prefix.length),
          isFolder: true,
          size: 0,
        })),
        objects,
        truncated: false,
      }
    })
    on('statObject', async (b: string, key: string) => {
      const found = this.held(b).get(key)
      if (!found) throw Object.assign(new Error(`NotFound: ${key}`), { name: 'NotFound' })
      return { ...found } as never
    })
    on('deleteObjects', async (b: string, items) => {
      for (const { key } of items) {
        wrote(`delete ${b}/${key}`)
        this.held(b).delete(key)
      }
      return { deleted: items.length, items: items.map(({ key }) => ({ key })) } as never
    })
  }

  connect(name: string, accessKeyId = 'AKIAAAAAAAAAAAAAAAAA'): void {
    upsertStorageProfile({
      name,
      provider: 'aws',
      region: 'us-east-1',
      accessKeyId,
      secretAccessKey: 's',
    })
    Object.assign(getDriver(name), {
      getBucketTotals: async (b: string) => {
        const days = this.sizes.get(b)
        if (!days) throw new Error('This key may not read the monitoring of this bucket.')
        const on = (i: number) => new Date(Date.now() - (days.length - 1 - i) * DAY).toISOString()
        const bytes = Math.round(days.at(-1)! * GIB)
        return {
          source: 'test',
          asOf: on(days.length - 1),
          totalBytes: bytes,
          objectCount: 1000,
          classes: [{ storageClass: 'STANDARD', bytes }],
          trend: days.map((gib, i) => ({
            date: on(i).slice(0, 10),
            bytes: Math.round(gib * GIB),
            objectCount: 1000,
          })),
          notes: [],
        }
      },
    })
  }

  add(name: string, g: Partial<BucketGovernance> = {}, days?: number[]): BucketGovernance {
    const bucket: BucketGovernance = {
      bucket: name,
      provider: 'aws',
      region: 'us-east-1',
      versioning: 'Disabled',
      encryption: 'AES256',
      ownership: 'ObjectWriter',
      acl: 'private',
      policy: null,
      publicAccessBlock: CLOSED,
      accountPublicAccessBlock: null,
      lifecycleRules: [],
      corsRules: [],
      incompleteMultiparts: [],
      ...g,
    }
    this.buckets.set(name, bucket)
    if (days) this.sizes.set(name, days)
    return bucket
  }

  put(bucket: string, key: string, size: number, daysOld: number, storageClass = 'STANDARD'): void {
    this.held(bucket).set(key, {
      key,
      size,
      storageClass,
      lastModified: new Date(Date.now() - daysOld * DAY).toISOString(),
      etag: `"${key.length}-${size}"`,
    })
  }

  bucket(name: string): BucketGovernance {
    const found = this.buckets.get(name)
    if (!found) {
      throw Object.assign(new Error('The specified bucket does not exist'), {
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      })
    }
    return found
  }

  held(bucket: string): Map<string, Held> {
    this.bucket(bucket)
    if (!this.objects.has(bucket)) this.objects.set(bucket, new Map())
    return this.objects.get(bucket)!
  }
}
