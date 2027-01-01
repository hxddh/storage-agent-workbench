import { createHash, createHmac } from 'node:crypto'
import http from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import type { S3Client } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fullyDescribed } from '../src/change/config.js'
import { CosStorageDriver } from '../src/drivers/cos.js'
import { classifyStorageError } from '../src/drivers/errors.js'
import { OssStorageDriver } from '../src/drivers/oss.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { GovernanceSection, StorageDriver } from '../src/drivers/types.js'

interface Req {
  method: string
  path: string
  query: URLSearchParams
  headers: http.IncomingHttpHeaders
  body: Buffer
}
type Reply = { status?: number; body?: string; headers?: Record<string, string> } | 'hang'

const MIB = 1024 * 1024
const GIB = 1024 * MIB
const DATE = '2026-01-01T00:00:00.000Z'
const OWNER = '<Owner><ID>1</ID><DisplayName>1</DisplayName></Owner>'

let handler: (r: Req) => Reply = () => ({})
let log: Req[] = []
let endpoint = ''
const server = http.createServer((q, s) => {
  const chunks: Buffer[] = []
  q.on('data', (c) => chunks.push(c))
  q.on('error', () => {})
  q.on('end', () => {
    const url = new URL(q.url || '/', 'http://x')
    const req: Req = {
      method: q.method || '',
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      headers: q.headers,
      body: Buffer.concat(chunks),
    }
    log.push(req)
    const reply = handler(req)
    if (reply === 'hang') return
    s.writeHead(reply.status || 200, {
      'content-type': 'application/xml',
      etag: '"e"',
      ...reply.headers,
    })
    s.end(q.method === 'HEAD' ? undefined : reply.body)
  })
})

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})
beforeEach(() => {
  log = []
  handler = () => ({})
})

const profile = (provider: any, extra = {}) => ({
  name: provider,
  provider,
  region: 'us-east-1',
  endpoint,
  accessKeyId: 'AK',
  secretAccessKey: 'SK',
  forcePathStyle: true,
  ...extra,
})
const s3 = (provider = 'aws') => new S3StorageDriver(profile(provider))
const oss = () => new OssStorageDriver(profile('oss', { region: 'oss-cn-hangzhou' }))
// The endpoint is an IP address, which serves one bucket only.
const cos = () =>
  new CosStorageDriver(profile('cos', { region: 'ap-guangzhou', defaultBucket: 'bkt-125' }))
const clouds: Array<[string, () => StorageDriver, string]> = [
  ['s3', s3, 'bkt'],
  ['oss', oss, 'bkt'],
  ['cos', cos, 'bkt-125'],
]
const xml = (body: string, headers?: Record<string, string>): Reply => ({
  body: `<?xml version="1.0" encoding="UTF-8"?>${body}`,
  headers,
})
const fail = (status: number, code: string): Reply => ({
  status,
  body: `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
})
const lastOf = (test: (r: Req) => boolean) => log.filter(test).at(-1)!

/** Answers a whole multipart upload; `part` can override the answer to a part. */
function multipartServer(head: Record<string, string>, part?: (r: Req) => Reply | undefined) {
  return (r: Req): Reply => {
    if (r.method === 'HEAD') return { headers: head }
    if (r.query.has('tagging')) {
      return xml('<Tagging><TagSet><Tag><Key>team</Key><Value>a b</Value></Tag></TagSet></Tagging>')
    }
    if (r.method === 'POST' && r.query.has('uploads')) {
      return xml(
        '<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><UploadId>U1</UploadId></InitiateMultipartUploadResult>',
      )
    }
    if (r.method === 'PUT' && r.query.has('partNumber')) {
      return (
        part?.(r) ||
        xml(
          `<CopyPartResult><ETag>"p"</ETag><LastModified>${DATE}</LastModified></CopyPartResult>`,
          {
            etag: '"p"',
          },
        )
      )
    }
    if (r.method === 'POST') {
      return xml(
        '<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>',
      )
    }
    if (r.method === 'DELETE') return { status: 204 }
    return xml(
      `<CopyObjectResult><ETag>"one"</ETag><LastModified>${DATE}</LastModified></CopyObjectResult>`,
      {
        etag: '"one"',
      },
    )
  }
}
const aborted = () => log.some((r) => r.method === 'DELETE' && r.query.get('uploadId') === 'U1')
const completed = () => log.some((r) => r.method === 'POST' && r.query.get('uploadId') === 'U1')

describe.each(clouds)('%s driver', (name, make, bucket) => {
  it('pages through versions and reports latest delete markers', async () => {
    const entry = (tag: string, key: string, id: string, latest: boolean) =>
      `<${tag}><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>${latest}</IsLatest><LastModified>${DATE}</LastModified><Size>1</Size><ETag>"e"</ETag>${OWNER}</${tag}>`
    handler = (r) =>
      r.query.get('key-marker') === 'a'
        ? xml(
            `<ListVersionsResult><IsTruncated>false</IsTruncated>${entry('Version', 'b', '3', true)}</ListVersionsResult>`,
          )
        : xml(
            `<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>a</NextKeyMarker><NextVersionIdMarker>1</NextVersionIdMarker>${entry('Version', 'a', '1', false)}${entry('DeleteMarker', 'a', '2', true)}</ListVersionsResult>`,
          )
    const first = await make().listObjectVersions!(bucket, { maxKeys: 2 })
    expect(log[0]!.query.get('max-keys')).toBe('2')
    expect(first.truncated).toBe(true)
    expect(first.versions.map((v) => [v.versionId, v.isLatest, v.isDeleteMarker])).toEqual([
      ['2', true, true],
      ['1', false, false],
    ])
    const second = await make().listObjectVersions!(bucket, { cursor: first.nextCursor })
    expect(lastOf(() => true).query.get('version-id-marker')).toBe('1')
    expect(second).toMatchObject({ truncated: false, versions: [{ key: 'b', versionId: '3' }] })
    expect(second.nextCursor).toBeUndefined()
  })

  it('throws when versions or multipart uploads cannot be read', async () => {
    handler = () => fail(403, 'AccessDenied')
    await expect(make().listObjectVersions!(bucket)).rejects.toThrow()
    await expect(make().listMultipartUploads!(bucket)).rejects.toThrow()
  })

  it('pages through multipart uploads', async () => {
    const upload = (key: string, id: string) =>
      `<Upload><Key>${key}</Key><UploadId>${id}</UploadId><Initiated>${DATE}</Initiated></Upload>`
    handler = (r) =>
      r.query.get('key-marker') === 'a'
        ? xml(
            `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${upload('b', '2')}</ListMultipartUploadsResult>`,
          )
        : xml(
            `<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>a</NextKeyMarker><NextUploadIdMarker>1</NextUploadIdMarker>${upload('a', '1')}</ListMultipartUploadsResult>`,
          )
    const first = await make().listMultipartUploads!(bucket)
    expect(first).toMatchObject({ truncated: true, uploads: [{ key: 'a', uploadId: '1' }] })
    const second = await make().listMultipartUploads!(bucket, { cursor: first.nextCursor })
    expect(lastOf(() => true).query.get('upload-id-marker')).toBe('1')
    expect(second).toMatchObject({ truncated: false, uploads: [{ key: 'b' }] })
  })

  it('marks every governance section it could not read', async () => {
    const common: GovernanceSection[] = [
      'policy',
      'cors',
      'lifecycle',
      'versioning',
      'encryption',
      'acl',
      'multiparts',
    ]
    const extra: Record<string, GovernanceSection[]> = {
      s3: ['publicAccessBlock', 'ownership', 'logging'],
      oss: ['referer', 'logging'],
      cos: [],
    }
    handler = () => fail(403, 'AccessDenied')
    const gov = await make().getBucketGovernance(bucket)
    expect([...gov.unreadableSections!].sort()).toEqual([...common, ...extra[name]!].sort())
    expect(gov).toMatchObject({ versioning: 'Unknown', encryption: 'Unknown' })

    handler = () => fail(404, 'NoSuchBucket')
    await expect(make().getBucketGovernance(bucket)).rejects.toThrow()
  })

  it('stores every object attribute it is given', async () => {
    handler = () => ({ headers: { etag: '"e"' } })
    await make().putObject(bucket, 'k', Buffer.from('hello'), {
      contentType: 'text/css',
      cacheControl: 'max-age=9',
      contentEncoding: 'gzip',
      contentDisposition: 'attachment',
      contentLanguage: 'de',
      metadata: { owner: 'me' },
      tags: { 'a b': 'c&d' },
    })
    const vendor = { s3: 'x-amz-', oss: 'x-oss-', cos: 'x-cos-' }[name]
    expect(lastOf((r) => r.method === 'PUT')).toMatchObject({
      body: Buffer.from('hello'),
      headers: {
        'content-type': 'text/css',
        'cache-control': 'max-age=9',
        'content-encoding': 'gzip',
        'content-disposition': 'attachment',
        'content-language': 'de',
        [`${vendor}meta-owner`]: 'me',
        [`${vendor}tagging`]: 'a%20b=c%26d',
      },
    })
  })

  it('says when tags are unreadable instead of reporting none', async () => {
    handler = (r) =>
      r.query.has('tagging')
        ? fail(403, 'AccessDenied')
        : { headers: { 'content-length': '3', 'content-disposition': 'inline' } }
    const stat = await make().statObject(bucket, 'k')
    expect(stat).toMatchObject({ tagsUnreadable: true, size: 3, contentDisposition: 'inline' })
  })

  it('keeps the results of finished delete batches when another batch fails', async () => {
    let calls = 0
    handler = (r) => {
      calls++
      if (r.body.includes('<Key>k1000</Key>')) return fail(403, 'AccessDenied')
      const keys = [...r.body.toString().matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1])
      const deleted = keys
        .filter((k) => k !== 'k1')
        .map(
          (k) =>
            `<Deleted><Key>${k}</Key><DeleteMarker>true</DeleteMarker><DeleteMarkerVersionId>m-${k}</DeleteMarkerVersionId></Deleted>`,
        )
      return xml(`<DeleteResult>${deleted.join('')}</DeleteResult>`)
    }
    const items = Array.from({ length: 2001 }, (_, i) => ({ key: `k${i}` }))
    const res = await make().deleteObjects(bucket, items)
    expect(calls).toBe(3)
    expect(res.deleted).toBe(1000)
    expect(res.items[0]).toEqual({ key: 'k0', deleteMarkerVersionId: 'm-k0' })
    expect(res.items.at(-1)?.key).toBe('k2000')
    expect(res.errors).toHaveLength(1001)
    expect(res.errors[0]!.key).toBe('k1')
  })

  it('says which version of the object a stream holds', async () => {
    const read = async () => {
      const { stream, etag } = await make().getObjectStream(bucket, 'k')
      let text = ''
      for await (const chunk of stream) text += chunk
      return { text, etag }
    }
    handler = () => ({ headers: { etag: '"v1"', 'content-length': '5' }, body: 'hello' })
    expect(await read()).toEqual({ text: 'hello', etag: 'v1' })
    if (name !== 'cos') return
    // COS reads the headers first, so the content must be tied to them.
    expect(lastOf((r) => r.method === 'GET').headers['if-match']).toBe('"v1"')
    handler = (r) =>
      r.method === 'HEAD'
        ? { headers: { etag: '"v1"', 'content-length': '5' } }
        : fail(412, 'PreconditionFailed')
    const err = await read().catch((e) => e)
    expect(classifyStorageError(err)).toBe('precondition')
  })

  it('refuses a body that is not the announced length', async () => {
    handler = multipartServer({})
    await expect(
      make().putObject(bucket, 'k', Readable.from([Buffer.alloc(10)]), { contentLength: 20 }),
    ).rejects.toThrow()
    expect(completed()).toBe(false)
  })

  it('stops an upload when its signal aborts', async () => {
    const controller = new AbortController()
    handler = multipartServer({})
    // The body stalls forever after a few bytes.
    const body = new Readable({ read() {} })
    body.push(Buffer.alloc(100))
    setTimeout(() => controller.abort(), 100)
    await expect(
      make().putObject(bucket, 'k', body, { contentLength: 1000, signal: controller.signal }),
    ).rejects.toThrow()
    expect(completed()).toBe(false)
  })

  it('stops waiting for a response when its signal aborts', async () => {
    const controller = new AbortController()
    handler = () => {
      controller.abort()
      return 'hang'
    }
    await expect(
      make().putObject(bucket, 'k', Buffer.from('x'), { signal: controller.signal }),
    ).rejects.toThrow()
  }, 5_000)

  it('copies a huge object in parts, keeping attributes and tags', async () => {
    const vendor = { s3: 'x-amz-', oss: 'x-oss-', cos: 'x-cos-' }[name]
    handler = multipartServer({
      'content-length': String(6 * GIB),
      etag: '"src"',
      'content-type': 'text/css',
      'cache-control': 'max-age=9',
      [`${vendor}meta-owner`]: 'me',
    })
    const res = await make().copyObject!(bucket, 'a/ü b', bucket, 'dst')
    expect(res.etag).toBe('done')
    expect(lastOf((r) => r.query.has('uploads')).headers).toMatchObject({
      'content-type': 'text/css',
      'cache-control': 'max-age=9',
      [`${vendor}meta-owner`]: 'me',
      [`${vendor}tagging`]: 'team=a%20b',
    })
    const parts = log.filter((r) => r.query.has('partNumber'))
    const ranges = parts
      .map((r) => String(r.headers[`${vendor}copy-source-range`]).replace('bytes=', '').split('-'))
      .map(([a, b]) => [Number(a), Number(b)] as const)
      .sort((x, y) => x[0] - y[0])
    expect(ranges[0]![0]).toBe(0)
    expect(ranges.at(-1)![1]).toBe(6 * GIB - 1)
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBe(ranges[i - 1]![1] + 1)
    expect(String(parts[0]!.headers[`${vendor}copy-source-if-match`])).toContain('src')
    expect(decodeURIComponent(String(parts[0]!.headers[`${vendor}copy-source`]))).toContain('a/ü b')
  })

  it('aborts a multipart copy when a part fails', async () => {
    handler = multipartServer({ 'content-length': String(6 * GIB), etag: '"src"' }, () =>
      fail(403, 'AccessDenied'),
    )
    await expect(make().copyObject!(bucket, 'a', bucket, 'b')).rejects.toThrow()
    expect(aborted()).toBe(true)
    expect(completed()).toBe(false)
  })

  it('keeps the other attributes when a copy changes the metadata', async () => {
    const vendor = { s3: 'x-amz-', oss: 'x-oss-', cos: 'x-cos-' }[name]
    handler = multipartServer({
      'content-length': '5',
      etag: '"src"',
      'content-encoding': 'gzip',
      'content-disposition': 'attachment',
      'content-type': 'text/css',
    })
    await make().copyObject!(bucket, 'a', bucket, 'a', {
      metadata: { owner: 'you' },
      sourceIfMatch: 'pinned',
    })
    const { headers } = lastOf((r) => r.method === 'PUT')
    expect(headers).toMatchObject({
      'content-encoding': 'gzip',
      'content-disposition': 'attachment',
      'content-type': 'text/css',
      [`${vendor}meta-owner`]: 'you',
    })
    expect(String(headers[`${vendor}metadata-directive`])).toMatch(/^replace/i)
    expect(String(headers[`${vendor}copy-source-if-match`])).toContain('pinned')
  })

  it('writes an untouched lifecycle rule back whole and refuses an edited one', async () => {
    const rule =
      name === 'oss'
        ? `<Rule><ID>r</ID><Prefix>a/</Prefix><Status>Enabled</Status><Filter><Not><Prefix>a/keep</Prefix></Not></Filter><Transition><Days>30</Days><StorageClass>IA</StorageClass><IsAccessTime>true</IsAccessTime></Transition><Transition><Days>90</Days><StorageClass>Archive</StorageClass></Transition></Rule>`
        : `<Rule><ID>r</ID><Filter><And><Prefix>a/</Prefix><Tag><Key>t</Key><Value>v</Value></Tag></And></Filter><Status>Enabled</Status><Transition><Days>30</Days><StorageClass>GLACIER</StorageClass></Transition></Rule>`
    handler = (r) => {
      if (r.method === 'PUT') return {}
      if (r.query.has('lifecycle')) {
        return xml(`<LifecycleConfiguration>${rule}</LifecycleConfiguration>`)
      }
      return fail(403, 'AccessDenied')
    }
    const { lifecycleRules } = await make().getBucketGovernance(bucket)
    await make().putBucketLifecycle!(bucket, lifecycleRules)
    const sent = lastOf((r) => r.method === 'PUT').body.toString()
    const elements = (s: string) =>
      [...s.matchAll(/<(\w+)>([^<]+)</g)].map((m) => m[1] + m[2]).sort()
    expect(elements(sent)).toEqual(elements(rule))

    log = []
    await expect(
      make().putBucketLifecycle!(bucket, [{ ...lifecycleRules[0]!, prefix: 'b/' }]),
    ).rejects.toThrow(/differs/)
    expect(log).toHaveLength(0)
  })
})

describe('s3', () => {
  it('sends each store only the write conditions it documents', async () => {
    const sent = async (d: StorageDriver, bucket: string) => {
      log = []
      await d.putObject(bucket, 'k', Buffer.from('x'), { ifMatch: 'e' })
      await d.putObject(bucket, 'k', Buffer.from('x'), { ifNoneMatch: '*' })
      const [a, b] = log.map((r) => r.headers)
      return [
        a!['if-match'],
        b!['if-none-match'] ?? b!['x-oss-forbid-overwrite'] ?? b!['x-cos-forbid-overwrite'],
      ]
    }
    expect(await sent(s3(), 'b')).toEqual(['e', '*'])
    for (const p of ['r2', 'minio']) expect(await sent(s3(p), 'b')).toEqual(['e', '*'])
    expect(await sent(s3('s3-compatible'), 'b')).toEqual([undefined, undefined])
    expect(await sent(oss(), 'bkt')).toEqual([undefined, 'true'])
    expect(await sent(cos(), 'bkt-125')).toEqual([undefined, 'true'])
  })

  it('reads every page of R2 buckets', async () => {
    handler = (r) => {
      const second = r.headers['cf-continuation-token'] === 'T'
      return xml(
        `<ListAllMyBucketsResult><Buckets><Bucket><Name>${second ? 'b' : 'a'}</Name></Bucket></Buckets></ListAllMyBucketsResult>`,
        second ? {} : { 'cf-next-continuation-token': 'T' },
      )
    }
    expect((await s3('r2').listBuckets()).map((b) => b.name)).toEqual(['a', 'b'])
  })

  it('refuses to rewrite lifecycle settings the SDK cannot see', async () => {
    handler = (r) =>
      r.method === 'GET'
        ? xml(
            '<LifecycleConfiguration><Rule><ID>r</ID><Status>Enabled</Status><Filter><Prefix/></Filter><DelMarkerExpiration><Days>7</Days></DelMarkerExpiration></Rule></LifecycleConfiguration>',
          )
        : {}
    const rule = { id: 'n', status: 'Enabled' as const, prefix: '', expirationDays: 1 }
    await expect(s3('minio').putBucketLifecycle('b', [rule])).rejects.toThrow(/DelMarkerExpiration/)
    expect(log.some((r) => r.method === 'PUT')).toBe(false)
  })

  it('sends preconditions on put, copy, delete and multipart completion', async () => {
    const d = s3()
    handler = multipartServer({ 'content-length': '1', etag: '"src"' })
    await d.putObject('b', 'k', Buffer.from('x'), { ifMatch: 'e1' })
    expect(lastOf((r) => r.method === 'PUT').headers['if-match']).toBe('e1')
    await d.copyObject('b', 'a', 'b', 'k', { ifNoneMatch: '*' })
    expect(lastOf((r) => r.method === 'PUT').headers['if-none-match']).toBe('*')
    await d.putObject('b', 'k', Readable.from([Buffer.alloc(9 * MIB)]), { ifNoneMatch: '*' })
    expect(lastOf((r) => r.query.get('uploadId') === 'U1').headers['if-none-match']).toBe('*')

    handler = () =>
      xml(
        '<DeleteResult><Error><Key>k</Key><Code>PreconditionFailed</Code><Message>changed</Message></Error></DeleteResult>',
      )
    const res = await d.deleteObjects('b', [{ key: 'k', ifMatch: 'e1' }])
    expect(lastOf(() => true).body.toString()).toContain('<ETag>e1</ETag>')
    expect(res).toEqual({
      deleted: 0,
      items: [],
      errors: [{ key: 'k', message: 'PreconditionFailed: changed' }],
    })
  })

  it('cleans up the parts of an aborted upload before returning', async () => {
    const controller = new AbortController()
    handler = multipartServer({}, () => {
      controller.abort()
      return 'hang'
    })
    await expect(
      s3().putObject('b', 'k', Buffer.alloc(20 * MIB), { signal: controller.signal }),
    ).rejects.toThrow()
    expect(aborted()).toBe(true)
    expect(completed()).toBe(false)
  })

  it('does not sign a checksum of an empty body into a presigned PUT', async () => {
    const url = await s3().getPresignedUrl('b', 'k', 600, 'PUT')
    expect(url).toContain('X-Amz-Signature')
    expect(url).not.toMatch(/checksum/i)
  })

  it('presigns for the region the bucket is in, not the one of the connection', async () => {
    const aws = new S3StorageDriver({
      name: 'aws',
      provider: 'aws',
      region: 'us-east-1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret',
    })
    const { client } = aws as unknown as { client: S3Client }
    const send = vi.spyOn(client, 'send')
    send.mockResolvedValueOnce({ BucketRegion: 'eu-west-1' } as never)
    const url = new URL(await aws.getPresignedUrl('my-bucket', 'k'))
    expect(url.host).toBe('my-bucket.s3.eu-west-1.amazonaws.com')
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/eu-west-1/s3/')
    send.mockRejectedValueOnce(new Error('denied') as never)
    expect(await aws.getPresignedUrl('other-bucket', 'k')).toContain('us-east-1')
    // What was learned stays known.
    expect(await aws.getPresignedUrl('my-bucket', 'k')).toContain('eu-west-1')
    expect(send).toHaveBeenCalledTimes(2)
    aws.destroy()
  })

  it('reads a bucket with nothing configured as readable', async () => {
    const absent: Record<string, string> = {
      publicAccessBlock: 'NoSuchPublicAccessBlockConfiguration',
      policy: 'NoSuchBucketPolicy',
      encryption: 'ServerSideEncryptionConfigurationNotFoundError',
      ownershipControls: 'OwnershipControlsNotFoundError',
      lifecycle: 'NoSuchLifecycleConfiguration',
      cors: 'NoSuchCORSConfiguration',
    }
    handler = (r) => {
      const section = Object.keys(absent).find((s) => r.query.has(s))
      return section ? fail(404, absent[section]!) : xml('<Result></Result>')
    }
    const gov = await s3().getBucketGovernance('b')
    expect(gov.unreadableSections).toBeUndefined()
    expect(gov).toMatchObject({
      publicAccessBlock: null,
      policy: null,
      encryption: 'None',
      versioning: 'Disabled',
      loggingEnabled: false,
      acl: 'private',
    })
  })

  it('reads and resends encryption details, transition size and public grants', async () => {
    handler = (r) => {
      if (r.method !== 'GET') return {}
      if (r.query.has('encryption')) {
        return xml(
          '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>aws:kms:dsse</SSEAlgorithm><KMSMasterKeyID>key-1</KMSMasterKeyID></ApplyServerSideEncryptionByDefault><BucketKeyEnabled>false</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>',
        )
      }
      if (r.query.has('lifecycle')) {
        return xml(
          '<LifecycleConfiguration><Rule><ID>r</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>',
          { 'x-amz-transition-default-minimum-object-size': 'varies_by_storage_class' },
        )
      }
      if (r.query.has('acl')) {
        return xml(
          '<AccessControlPolicy><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Group"><URI>http://acs.amazonaws.com/groups/global/AllUsers</URI></Grantee><Permission>READ</Permission></Grant></AccessControlList></AccessControlPolicy>',
        )
      }
      if (r.query.has('policy')) return { body: '{not json' }
      return xml('<Result></Result>')
    }
    const d = s3()
    const gov = await d.getBucketGovernance('b')
    expect(gov).toMatchObject({
      encryption: 'aws:kms:dsse',
      encryptionKmsKeyId: 'key-1',
      encryptionBucketKey: false,
      lifecycleTransitionMinSize: 'varies_by_storage_class',
      acl: 'public-read',
      unreadableSections: ['policy'],
    })
    await d.putBucketLifecycle('b', gov.lifecycleRules, {
      transitionMinSize: gov.lifecycleTransitionMinSize,
    })
    expect(
      lastOf((r) => r.method === 'PUT').headers['x-amz-transition-default-minimum-object-size'],
    ).toBe('varies_by_storage_class')
    await d.putBucketEncryption('b', {
      algorithm: 'aws:kms:dsse',
      kmsKeyId: 'key-1',
      bucketKeyEnabled: false,
    })
    const sent = lastOf((r) => r.method === 'PUT').body.toString()
    expect(sent).toContain('<KMSMasterKeyID>key-1</KMSMasterKeyID>')
    expect(sent).toContain('<BucketKeyEnabled>false</BucketKeyEnabled>')
  })

  it('deletes a configuration that is set to null', async () => {
    handler = () => ({ status: 204 })
    await s3().putBucketPublicAccessBlock('b', null)
    await s3().putBucketEncryption('b', null)
    expect(log.map((r) => [r.method, [...r.query.keys()][0]])).toEqual([
      ['DELETE', 'publicAccessBlock'],
      ['DELETE', 'encryption'],
    ])
  })

  it('lists every page of buckets', async () => {
    handler = (r) =>
      r.query.get('continuation-token')
        ? xml(
            '<ListAllMyBucketsResult><Buckets><Bucket><Name>b2</Name></Bucket></Buckets></ListAllMyBucketsResult>',
          )
        : xml(
            '<ListAllMyBucketsResult><Buckets><Bucket><Name>b1</Name><BucketRegion>eu-west-1</BucketRegion></Bucket></Buckets><ContinuationToken>t</ContinuationToken></ListAllMyBucketsResult>',
          )
    const buckets = await s3().listBuckets()
    expect(buckets.map((b) => [b.name, b.region])).toEqual([
      ['b1', 'eu-west-1'],
      ['b2', 'us-east-1'],
    ])
  })
})

describe('oss', () => {
  it('uploads a large stream in parts and gives each request time to finish', async () => {
    handler = multipartServer({})
    const data = Buffer.alloc(20 * MIB, 7)
    const d = oss()
    const seen: number[] = []
    const res = await d.putObject('bkt', 'k', Readable.from([data]), {
      contentLength: data.length,
      metadata: { owner: 'me' },
      onProgress: (n) => seen.push(n),
    })
    expect(res.etag).toBe('done')
    expect(seen.at(-1)).toBe(data.length)
    expect(lastOf((r) => r.query.has('uploads')).headers['x-oss-meta-owner']).toBe('me')
    const parts = log
      .filter((r) => r.query.has('partNumber'))
      .sort((a, b) => Number(a.query.get('partNumber')) - Number(b.query.get('partNumber')))
    expect(Buffer.concat(parts.map((p) => p.body)).equals(data)).toBe(true)
    expect(parts[0]!.headers['content-md5']).toBe(
      createHash('md5').update(parts[0]!.body).digest('base64'),
    )
  })

  it('aborts the parts of a cancelled upload', async () => {
    const controller = new AbortController()
    handler = multipartServer({}, () => {
      controller.abort()
      return 'hang'
    })
    // The body has more to send than fits in flight, so workers are waiting for it as well.
    const body = Readable.from([Buffer.alloc(9 * MIB), Buffer.alloc(9 * MIB)])
    const upload = oss().putObject('bkt', 'k', body, { signal: controller.signal })
    await expect(upload).rejects.toThrow()
    expect(aborted()).toBe(true)
    expect(completed()).toBe(false)
  }, 10_000)

  it('refuses names the SDK would silently rewrite', async () => {
    await expect(oss().putObject('bkt', '/k', Buffer.from('x'))).rejects.toThrow('cannot start')
    const res = await oss().deleteObjects('bkt', [{ key: '/k' }])
    expect(res.errors).toHaveLength(1)
    expect(log).toHaveLength(0)
  })

  it('lists every page of buckets', async () => {
    const page = (name: string, more: string) =>
      xml(
        `<ListAllMyBucketsResult>${OWNER}${more}<Buckets><Bucket><Name>${name}</Name><Region>cn-beijing</Region><Location>oss-cn-beijing</Location></Bucket></Buckets></ListAllMyBucketsResult>`,
      )
    handler = (r) =>
      r.query.get('marker') === 'b1'
        ? page('b2', '<IsTruncated>false</IsTruncated>')
        : page('b1', '<IsTruncated>true</IsTruncated><NextMarker>b1</NextMarker>')
    expect((await oss().listBuckets()).map((b) => b.name)).toEqual(['b1', 'b2'])
  })

  it('keeps settings the contract cannot express when it rewrites cors and referer', async () => {
    handler = (r) => {
      if (r.method === 'PUT') return {}
      return r.query.has('cors')
        ? xml(
            '<CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule><ResponseVary>true</ResponseVary></CORSConfiguration>',
          )
        : xml(
            '<RefererConfiguration><AllowEmptyReferer>true</AllowEmptyReferer><RefererList><Referer>http://a</Referer></RefererList><RefererBlacklist><Referer>http://bad</Referer></RefererBlacklist></RefererConfiguration>',
          )
    }
    await oss().putBucketCors('bkt', [
      { allowedOrigins: ['https://a?x&y'], allowedMethods: ['PUT'] },
    ])
    const corsXml = lastOf((r) => r.method === 'PUT').body.toString()
    expect(corsXml).toContain('<AllowedOrigin>https://a?x&amp;y</AllowedOrigin>')
    expect(corsXml).toContain('<ResponseVary>true</ResponseVary>')
    await oss().putBucketReferer('bkt', { allowEmpty: false, referers: ['http://b'] })
    const refererXml = lastOf((r) => r.method === 'PUT').body.toString()
    expect(refererXml).toContain('<AllowEmptyReferer>false</AllowEmptyReferer>')
    expect(refererXml).toContain('<RefererList><Referer>http://b</Referer></RefererList>')
    expect(refererXml).toContain('<RefererBlacklist><Referer>http://bad</Referer>')
    await oss().putBucketReferer('bkt', null)
    expect(lastOf((r) => r.method === 'PUT').body.toString()).toContain(
      '<AllowEmptyReferer>true</AllowEmptyReferer>',
    )
  })

  it('sends requests to the region a bucket is in', async () => {
    const fromTest = createRequire(import.meta.url)
    const urllib = createRequire(fromTest.resolve('ali-oss'))('urllib')
    const original = urllib.request
    const hosts: string[] = []
    urllib.request = (url: string, ...rest: unknown[]) => {
      const u = new URL(url)
      hosts.push(u.host)
      return original.call(urllib, `${endpoint}${u.pathname}${u.search}`, ...rest)
    }
    handler = (r) =>
      r.query.has('prefix') && !r.query.has('list-type')
        ? xml(
            `<ListAllMyBucketsResult>${OWNER}<Buckets><Bucket><Name>far</Name><Location>oss-cn-beijing</Location><Region>cn-beijing</Region></Bucket></Buckets></ListAllMyBucketsResult>`,
          )
        : xml('<ListBucketResult></ListBucketResult>')
    try {
      const d = new OssStorageDriver(
        profile('oss', { endpoint: undefined, region: 'oss-cn-hangzhou' }),
      )
      await d.listObjects('far')
      await d.listObjects('far')
      await expect(d.copyObject('far', 'k', 'near', 'k')).rejects.toThrow('between regions')
    } finally {
      urllib.request = original
    }
    expect(hosts.slice(0, 3)).toEqual([
      'oss-cn-hangzhou.aliyuncs.com',
      'far.oss-cn-beijing.aliyuncs.com',
      'far.oss-cn-beijing.aliyuncs.com',
    ])
  })
})

describe('cos', () => {
  it('reports a policy it cannot parse as unreadable', async () => {
    handler = (r) => (r.query.has('policy') ? { body: '{broken' } : xml('<Result></Result>'))
    const gov = await cos().getBucketGovernance('bkt-125')
    expect(gov.unreadableSections).toContain('policy')
  })

  it('sends requests to the region a bucket is in', async () => {
    const d = new CosStorageDriver(
      profile('cos', { endpoint: undefined, region: 'ap-guangzhou' }),
    ) as any
    const hosts: string[] = []
    d.cos.on('before-send', (opt: { url: string; agent?: unknown }) => {
      opt.agent = undefined // the one for https
      const u = new URL(opt.url)
      hosts.push(u.host)
      opt.url = `${endpoint}${u.pathname}${u.search}`
    })
    handler = (r) =>
      r.query.has('prefix') || r.query.has('delimiter')
        ? xml('<ListBucketResult></ListBucketResult>')
        : xml(
            '<ListAllMyBucketsResult><Buckets><Bucket><Name>far-125</Name><Location>ap-beijing</Location></Bucket></Buckets></ListAllMyBucketsResult>',
          )
    await d.listObjects('far-125')
    expect(hosts.at(-1)).toBe('far-125.cos.ap-beijing.myqcloud.com')
  })
})

describe('sandbox', () => {
  const setup = async (versioning: 'Enabled' | 'Disabled' = 'Disabled') => {
    const d = new SandboxStorageDriver()
    await d.createBucket('kernel-test')
    ;(d as any).buckets.get('kernel-test').governance.versioning = versioning
    return d
  }
  const b = 'kernel-test'

  it('keeps versions, delete markers and undelete working like S3', async () => {
    const d = await setup('Enabled')
    const one = await d.putObject(b, 'k', Buffer.from('1'))
    expect(one.etag).toBe(createHash('md5').update('1').digest('hex'))
    await d.putObject(b, 'k', Buffer.from('2'))
    const { items } = await d.deleteObjects(b, [{ key: 'k' }])
    await expect(d.statObject(b, 'k')).rejects.toMatchObject({ statusCode: 404 })
    const { versions } = await d.listObjectVersions(b, { prefix: 'k' })
    expect(versions.map((v) => [v.isLatest, v.isDeleteMarker])).toEqual([
      [true, true],
      [false, false],
      [false, false],
    ])
    expect(versions[0]!.versionId).toBe(items[0]!.deleteMarkerVersionId)
    await d.deleteObjects(b, [{ key: 'k', versionId: items[0]!.deleteMarkerVersionId }])
    expect((await d.statObject(b, 'k')).etag).toBe(createHash('md5').update('2').digest('hex'))
  })

  it('overwrites and deletes for good without versioning', async () => {
    const d = await setup()
    await d.putObject(b, 'k', Buffer.from('1'))
    await d.putObject(b, 'k', Buffer.from('2'))
    expect((await d.listObjectVersions(b)).versions).toHaveLength(1)
    expect((await d.deleteObjects(b, [{ key: 'k' }])).items).toEqual([{ key: 'k' }])
    expect((await d.listObjectVersions(b)).versions).toHaveLength(0)
  })

  it('enforces preconditions', async () => {
    const d = await setup()
    const { etag } = await d.putObject(b, 'k', Buffer.from('1'), { ifNoneMatch: '*' })
    const changed = { statusCode: 412 }
    await expect(d.putObject(b, 'k', Buffer.from('2'), { ifNoneMatch: '*' })).rejects.toMatchObject(
      changed,
    )
    await expect(d.putObject(b, 'k', Buffer.from('2'), { ifMatch: 'other' })).rejects.toMatchObject(
      changed,
    )
    await expect(d.copyObject(b, 'k', b, 'c', { sourceIfMatch: 'other' })).rejects.toMatchObject(
      changed,
    )
    const refused = await d.deleteObjects(b, [{ key: 'k', ifMatch: 'other' }])
    expect(refused).toMatchObject({ deleted: 0, errors: [{ key: 'k' }] })
    expect((await d.deleteObjects(b, [{ key: 'k', ifMatch: etag }])).deleted).toBe(1)
  })

  it('pages through versions without losing or repeating any', async () => {
    const d = await setup('Enabled')
    for (const key of ['a', 'a', 'a', 'b', 'c']) await d.putObject(b, key, Buffer.from(key))
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await d.listObjectVersions(b, { cursor, maxKeys: 2 })
      seen.push(...page.versions.map((v) => v.versionId))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(5)
    expect(new Set(seen).size).toBe(5)
  })

  it('stores attributes, tags and governance sections', async () => {
    const d = await setup()
    await d.putObject(b, 'k', Buffer.from('1'), {
      contentEncoding: 'gzip',
      metadata: { a: '1' },
      tags: { t: 'v' },
    })
    await d.copyObject(b, 'k', b, 'c')
    expect(await d.statObject(b, 'c')).toMatchObject({
      contentEncoding: 'gzip',
      metadata: { a: '1' },
      tags: { t: 'v' },
    })
    await d.putBucketEncryption(b, { algorithm: 'aws:kms', kmsKeyId: 'k1', bucketKeyEnabled: true })
    await d.putBucketPublicAccessBlock(b, null)
    expect(await d.getBucketGovernance(b)).toMatchObject({
      encryption: 'aws:kms',
      encryptionKmsKeyId: 'k1',
      encryptionBucketKey: true,
      publicAccessBlock: null,
    })
    await d.putBucketEncryption(b, null)
    expect((await d.getBucketGovernance(b)).encryption).toBe('None')
  })
})

describe('rewriting an object in place', () => {
  const head = (prefix: string): Record<string, string> => ({
    'content-length': '5',
    etag: '"e"',
    'content-type': 'text/plain',
    expires: 'Thu, 01 Jan 2032 00:00:00 GMT',
    ...(prefix === 'x-amz-'
      ? {
          'x-amz-server-side-encryption': 'aws:kms',
          'x-amz-server-side-encryption-aws-kms-key-id': 'key-1',
        }
      : {
          [`${prefix}server-side-encryption`]: 'KMS',
          [`${prefix}server-side-encryption-key-id`]: 'key-1',
          [`${prefix}meta-name`]: Buffer.from('中文').toString('latin1'),
        }),
  })
  const cases: Array<[string, () => StorageDriver, string, string]> = [
    ['s3', s3, 'bkt', 'x-amz-'],
    ['oss', oss, 'bkt', 'x-oss-'],
    ['cos', cos, 'bkt-125', 'x-cos-'],
  ]

  it.each(cases)('%s keeps encryption, expiry and ACL', async (name, make, bucket, prefix) => {
    handler = (r) =>
      r.method === 'HEAD'
        ? { headers: head(prefix) }
        : r.query.has('tagging')
          ? xml('<Tagging><TagSet/></Tagging>')
          : xml('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>', { etag: '"e"' })
    const acl = name === 'oss' ? 'x-oss-object-acl' : `${prefix}acl`
    const keyId = Object.keys(head(prefix)).find((k) => k.endsWith('key-id'))!

    await make().copyObject(bucket, 'k', bucket, 'k', { storageClass: 'IA', acl: 'public-read' })
    const copy = lastOf((r) => r.method === 'PUT').headers
    expect(copy).toMatchObject({ [keyId]: 'key-1', [acl]: 'public-read' })
    if (name !== 's3') {
      expect(copy[`${prefix}metadata-directive`]).toMatch(/^REPLACED?$/i)
      expect(copy.expires).toBe('Thu, 01 Jan 2032 00:00:00 GMT')
    }

    const { native, metadata } = await make().statObject(bucket, 'k')
    if (name !== 's3') expect(metadata).toEqual({ name: '中文' })
    await make().putObject(bucket, 'k', Buffer.from('x'), { native, metadata, acl: 'public-read' })
    const put = lastOf((r) => r.method === 'PUT').headers
    expect(put).toMatchObject({
      [keyId]: 'key-1',
      [acl]: 'public-read',
      expires: 'Thu, 01 Jan 2032 00:00:00 GMT',
    })
    if (name !== 's3') {
      expect(Buffer.from(String(put[`${prefix}meta-name`]), 'latin1').toString()).toBe('中文')
    }
  })

  it('knows an own ACL from an inherited one, and grants it cannot repeat', async () => {
    const all = 'http://acs.amazonaws.com/groups/global/AllUsers'
    const grant = (who: string, permission: string) =>
      `<Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="X">${who}</Grantee><Permission>${permission}</Permission></Grant>`
    const s3Acl = (extra: string) => () =>
      xml(
        `<AccessControlPolicy><Owner><ID>1</ID></Owner><AccessControlList>${grant('<ID>1</ID>', 'FULL_CONTROL')}${extra}</AccessControlList></AccessControlPolicy>`,
      )
    handler = s3Acl('')
    expect(await s3().getObjectAcl('b', 'k')).toBeNull()
    await expect(cos().getObjectAcl('bkt-125', 'k')).rejects.toThrow(/did not say/)
    handler = s3Acl(grant(`<URI>${all}</URI>`, 'READ'))
    expect(await s3().getObjectAcl('b', 'k')).toBe('public-read')
    handler = s3Acl(grant('<ID>2</ID>', 'READ'))
    expect(await s3().getObjectAcl('b', 'k')).toBe('custom')
    expect(await cos().getObjectAcl('bkt-125', 'k')).toBe('custom')
    const ossAcl = (acl: string) => () =>
      xml(
        `<AccessControlPolicy><Owner><ID>1</ID><DisplayName>1</DisplayName></Owner><AccessControlList><Grant>${acl}</Grant></AccessControlList></AccessControlPolicy>`,
      )
    handler = ossAcl('default')
    expect(await oss().getObjectAcl('bkt', 'k')).toBeNull()
    handler = ossAcl('private')
    expect(await oss().getObjectAcl('bkt', 'k')).toBe('private')
  })
})

describe('OSS V4 signatures', () => {
  const hmac = (key: string | Buffer, text: string) =>
    createHmac('sha256', key).update(text).digest()
  const sign = (canonical: string, time: string) => {
    const day = time.slice(0, 8)
    const scope = `${day}/cn-hangzhou/oss/aliyun_v4_request`
    const hash = createHash('sha256').update(canonical).digest('hex')
    const key = ['cn-hangzhou', 'oss', 'aliyun_v4_request'].reduce<Buffer>(
      (k, part) => hmac(k, part),
      hmac('aliyun_v4SK', day),
    )
    return hmac(key, `OSS4-HMAC-SHA256\n${time}\n${scope}\n${hash}`).toString('hex')
  }

  it('match the bytes on the wire, also for Chinese text', async () => {
    await oss().putObject('bkt', 'k', Buffer.from('x'), {
      contentType: 'text/plain',
      metadata: { name: '中文' },
    })
    const { headers } = log[0]!
    const signed = Object.keys(headers)
      .filter((k) => k.startsWith('x-oss-') || k === 'content-type' || k === 'content-md5')
      .sort()
      .map((k) => `${k}:${Buffer.from(String(headers[k]), 'latin1').toString().trim()}\n`)
      .join('')
    const canonical = `PUT\n/bkt/k\n\n${signed}\n\nUNSIGNED-PAYLOAD`
    expect(headers.authorization).toContain(
      `Signature=${sign(canonical, String(headers['x-oss-date']))}`,
    )
  })

  it('are used for links', async () => {
    const { searchParams: q } = new URL(await oss().getPresignedUrl('bkt', 'a/b c', 600, 'PUT'))
    const query = [...q.entries()]
      .filter(([k]) => k !== 'x-oss-signature')
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&')
    const canonical = `PUT\n/bkt/a/b%20c\n${query}\n\n\nUNSIGNED-PAYLOAD`
    expect(q.get('x-oss-expires')).toBe('600')
    expect(q.get('x-oss-signature')).toBe(sign(canonical, q.get('x-oss-date')!))
  })
})

describe('lifecycle rules of several kinds in one bucket', () => {
  const own = {
    id: 'mine',
    status: 'Enabled' as const,
    prefix: '',
    abortIncompleteMultipartDays: 7,
  }

  it('AWS: a rule in the old form, or with an empty filter, is written with a filter', async () => {
    handler = (r) =>
      r.method === 'GET' && r.query.has('lifecycle')
        ? xml(
            `<LifecycleConfiguration><Rule><ID>old</ID><Prefix>logs/</Prefix><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule><Rule><ID>all</ID><Filter/><Status>Enabled</Status><Expiration><Days>900</Days></Expiration></Rule></LifecycleConfiguration>`,
          )
        : {}
    const d = s3()
    const { lifecycleRules } = await d.getBucketGovernance('b')
    expect(lifecycleRules.map((r) => [r.prefix, fullyDescribed(r)])).toEqual([
      ['logs/', true],
      ['', true],
    ])
    await d.putBucketLifecycle('b', [...lifecycleRules, own])
    const { body } = lastOf((r) => r.method === 'PUT' && r.query.has('lifecycle'))
    expect(String(body)).toContain('<Filter><Prefix>logs/</Prefix></Filter>')
    expect(String(body).replace(/<Filter>.*?<\/Filter>/g, '')).not.toContain('<Prefix>')
    expect(String(body).match(/<Filter>/g)).toHaveLength(3)
  })

  it('OSS: rules that overlap are allowed', async () => {
    await oss().putBucketLifecycle!('bkt', [own, { ...own, id: 'logs', prefix: 'logs/' }])
    const put = lastOf((r) => r.method === 'PUT' && r.query.has('lifecycle'))
    expect(put.headers['x-oss-allow-same-action-overlap']).toBe('true')
  })
})
