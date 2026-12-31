/** Regression tests for the storage drivers in v62. */
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { canWriteSection } from '../src/change/config.js'
import { CosStorageDriver } from '../src/drivers/cos.js'
import { classifyStorageError } from '../src/drivers/errors.js'
import {
  bosBucketTotals,
  cloudWatchBucketTotals,
  signAws,
  signBaidu,
  signTencent,
  tencentBucketTotals,
} from '../src/drivers/monitoring.js'
import { OssStorageDriver } from '../src/drivers/oss.js'
import { createDriverFromProfile, discoverAmbientConnections } from '../src/drivers/registry.js'
import { asBosProfile, S3StorageDriver } from '../src/drivers/s3.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { readSpace } from '../src/engine/space.js'
import { explainPresignedUrl } from '../src/storage/presigned.js'

interface Req {
  method: string
  path: string
  query: URLSearchParams
  headers: http.IncomingHttpHeaders
  body: string
}
interface Reply {
  status?: number
  body?: string
  headers?: Record<string, string>
}

let handler: (r: Req, res: http.ServerResponse) => Reply | undefined = () => ({})
let log: Req[] = []
let endpoint = ''
const server = http.createServer((q, s) => {
  const chunks: Buffer[] = []
  q.on('data', (c) => chunks.push(c))
  q.on('end', () => {
    const url = new URL(q.url || '/', 'http://x')
    const req: Req = {
      method: q.method || '',
      path: url.pathname,
      query: url.searchParams,
      headers: q.headers,
      body: Buffer.concat(chunks).toString(),
    }
    log.push(req)
    const reply = handler(req, s)
    if (!reply) return
    s.writeHead(reply.status || 200, { etag: '"e"', ...reply.headers })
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
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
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
const s3 = (provider = 'minio', extra = {}) => new S3StorageDriver(profile(provider, extra))
const oss = (extra = {}) =>
  new OssStorageDriver(profile('oss', { region: 'oss-cn-hangzhou', ...extra }))
const cos = (extra = {}) =>
  new CosStorageDriver(
    profile('cos', { region: 'ap-guangzhou', defaultBucket: 'bkt-125', ...extra }),
  )
const clouds: Array<[string, () => StorageDriver]> = [
  ['s3', s3],
  ['oss', oss],
  ['cos', cos],
]
const BUCKET = 'bkt-125'
const list = (entries: string) =>
  `<ListBucketResult><IsTruncated>false</IsTruncated>${entries}</ListBucketResult>`
const fail = (status: number, code: string): Reply => ({
  status,
  body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
})

describe.each(clouds)('%s', (name, make) => {
  it.each([
    ['a web page', '<!doctype html><html><body>Console</body></html>'],
    ['an XHTML page', '<?xml version="1.0"?><html><body>Console</body></html>'],
    ['plain text', 'OK'],
    ['nothing', ''],
  ])('does not take %s for an empty bucket', async (_what, body) => {
    handler = () => ({ body, headers: { 'content-type': 'text/html' } })
    const d = make()
    await expect(d.listObjects(BUCKET)).rejects.toThrow(/not as an object store/)
    await expect(d.listObjectVersions!(BUCKET)).rejects.toThrow(/not as an object store/)
    await expect(d.listMultipartUploads!(BUCKET)).rejects.toThrow(/not as an object store/)
    expect((await d.getBucketGovernance(BUCKET)).unreadableSections).toEqual(
      expect.arrayContaining(['acl', 'cors', 'lifecycle', 'versioning', 'encryption', 'policy']),
    )
    expect(await d.testConnection()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not as an object store/),
    })
  })

  it('does not report a finished write as failed because of its answer', async () => {
    handler = () => ({ body: 'done' })
    await make().setObjectTags!(BUCKET, 'k', { a: '1' })
    handler = () => ({ body: '<!DOCTYPE html><html></html>' })
    await expect(make().setObjectTags!(BUCKET, 'k', { a: '1' })).rejects.toThrow(
      /not as an object store/,
    )
  })

  it('does not take an answer without an ETag for an object', async () => {
    handler = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html></html>')
      return undefined
    }
    const d = make()
    await expect(d.statObject(BUCKET, 'k')).rejects.toThrow(/not as an object store/)
    await expect(d.getObjectStream(BUCKET, 'k')).rejects.toThrow(/not as an object store/)
    await expect(d.putObject(BUCKET, 'k', Buffer.from('x'))).rejects.toThrow(
      /not as an object store/,
    )
  })

  it('lists a file named exactly like the prefix, but not the folder marker', async () => {
    const entry = (key: string, size: number) =>
      `<Contents><Key>${key}</Key><Size>${size}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"e"</ETag></Contents>`
    const keys = async (prefix: string, size: number) => {
      handler = () => ({ body: list(entry(prefix, size)) })
      return (await make().listObjects(BUCKET, { prefix })).objects.map((o) => o.key)
    }
    expect(await keys('logs/app', 0)).toEqual(['logs/app'])
    expect(await keys('logs/', 5)).toEqual(['logs/'])
    expect(await keys('logs/', 0)).toEqual([])
  })

  it('explains a failed HEAD request', async () => {
    handler = () => ({ status: 404 })
    const missing = await make()
      .statObject(BUCKET, 'k')
      .catch((e) => e)
    expect(missing.message).toMatch(/does not exist/)
    expect(classifyStorageError(missing)).toBe('not_found')
    handler = () => ({ status: 403 })
    const denied = await make()
      .statObject(BUCKET, 'k')
      .catch((e) => e)
    expect(denied.message).toMatch(/Access denied/)
    expect(classifyStorageError(denied)).toBe('forbidden')
  })

  it('says that an object is archived', async () => {
    handler = (r) =>
      r.method === 'HEAD'
        ? { headers: { 'x-oss-storage-class': 'Archive', 'content-length': '5' } }
        : fail(403, 'InvalidObjectState')
    const read = async () => {
      for await (const _ of (await make().getObjectStream(BUCKET, 'k')).stream) {
      }
    }
    const err = await read().catch((e) => e)
    expect(err.message).toMatch(/archived/)
    expect(classifyStorageError(err)).toBe('other')
  })

  it('names the sections it has no way to read', async () => {
    handler = () => fail(403, 'AccessDenied')
    const gov = await make().getBucketGovernance(BUCKET)
    const expected: Record<string, string[]> = {
      s3: ['referer'],
      oss: ['ownership', 'publicAccessBlock'],
      cos: ['logging', 'ownership', 'publicAccessBlock', 'referer'],
    }
    expect([...gov.unsupportedSections!].sort()).toEqual(expected[name])
    expect(gov.unreadableSections).not.toContain(expected[name]![0])
  })
})

describe('cos', () => {
  it('never runs a request for one bucket on another', async () => {
    const bound = cos()
    await expect(bound.deleteObjects('other-125', [{ key: 'k' }])).rejects.toThrow(/serves only/)
    await expect(bound.createBucket!('other-125')).rejects.toThrow(/serves only/)
    await expect(cos({ defaultBucket: undefined }).listBuckets()).rejects.toThrow(
      /address of one bucket/,
    )
    expect(log).toHaveLength(0)

    const named = cos({
      endpoint: 'https://shop-125.cos.ap-beijing.myqcloud.com',
      defaultBucket: undefined,
    })
    expect(new URL(await named.getPresignedUrl('other-125', 'k')).host).toBe(
      'other-125.cos.ap-beijing.myqcloud.com',
    )
    expect(await named.listBuckets()).toEqual([{ name: 'shop-125', region: 'ap-beijing' }])
  })

  it('offers only the buckets a regional endpoint can reach', async () => {
    const d = cos({ endpoint: 'https://cos.ap-beijing.myqcloud.com', defaultBucket: undefined })
    ;(d as any).cos = {
      getService: async () => ({
        Buckets: [
          { Name: 'near-1', Location: 'ap-beijing' },
          { Name: 'far-1', Location: 'ap-shanghai' },
        ],
      }),
    }
    expect((await d.listBuckets()).map((b) => b.name)).toEqual(['near-1'])
  })

  it('stops a download that is given up', async () => {
    const size = 200 * 1024 * 1024
    let sent = 0
    let closed = false
    handler = (r, res) => {
      if (r.method === 'HEAD') return { headers: { 'content-length': String(size) } }
      const chunk = Buffer.alloc(64 * 1024)
      const write = () => {
        while (!closed && sent < size) {
          sent += chunk.length
          if (!res.write(chunk)) return void res.once('drain', write)
        }
      }
      res.on('close', () => {
        closed = true
      })
      res.writeHead(200, { 'content-length': size, etag: '"e"' })
      write()
      return undefined
    }
    const { stream } = await cos().getObjectStream(BUCKET, 'k')
    await new Promise((r) => stream.once('data', r))
    stream.destroy()
    await vi.waitFor(() => expect(closed).toBe(true))
    expect(sent).toBeLessThan(size)
  })
})

describe('oss', () => {
  it('signs for the region of the endpoint', async () => {
    const d = oss({
      endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com',
      region: 'oss-cn-hangzhou',
    })
    const url = new URL(await d.getPresignedUrl('bkt', 'k'))
    expect(url.searchParams.get('x-oss-credential')).toContain('/cn-beijing/')
  })

  it('refuses names with dot folders, which the SDK rewrites', async () => {
    await expect(oss().statObject('bkt', 'a/../b')).rejects.toThrow(/not supported/)
    expect(log).toHaveLength(0)
  })

  it('reads bucket totals', async () => {
    handler = () => ({
      body: '<BucketStat><Storage>1600</Storage><ObjectCount>3</ObjectCount><LastModifiedTime>1767052800</LastModifiedTime><MultipartPartStorage>9</MultipartPartStorage><StandardStorage>600</StandardStorage><StandardObjectCount>1</StandardObjectCount><InfrequentAccessStorage>131072</InfrequentAccessStorage><InfrequentAccessRealStorage>1000</InfrequentAccessRealStorage><InfrequentAccessObjectCount>2</InfrequentAccessObjectCount><ArchiveStorage>0</ArchiveStorage><ArchiveObjectCount>0</ArchiveObjectCount></BucketStat>',
    })
    const driver = oss({ endpoint: undefined })
    vi.spyOn(driver as any, 'clientFor').mockResolvedValue((oss() as any).newClient('oss-x', 'bkt'))
    expect(await driver.getBucketTotals!('bkt')).toMatchObject({
      asOf: '2025-12-30T00:00:00.000Z',
      totalBytes: 1600,
      objectCount: 3,
      classes: [
        { storageClass: 'Standard', bytes: 600, objectCount: 1 },
        { storageClass: 'IA', bytes: 1000, objectCount: 2 },
      ],
      trend: [],
    })
    handler = () => fail(403, 'AccessDenied')
    await expect(driver.getBucketTotals!('bkt')).rejects.toThrow(/oss:GetBucketStat/)
  })
})

describe('s3', () => {
  it('ignores endpoints from the environment', async () => {
    vi.stubEnv('AWS_ENDPOINT_URL', endpoint)
    vi.stubEnv('AWS_ENDPOINT_URL_S3', endpoint)
    const d = s3('aws', { endpoint: undefined, defaultBucket: 'b', forcePathStyle: undefined })
    vi.spyOn((d as any).client, 'send').mockResolvedValue({})
    expect(new URL(await d.getPresignedUrl('my-bucket', 'k')).host).toBe(
      'my-bucket.s3.us-east-1.amazonaws.com',
    )
  })

  it('sends no default checksums to other stores', async () => {
    for (const provider of ['minio', 'bos', 'aws']) {
      log = []
      await s3(provider).putObject('b', 'k', Buffer.from('x'))
      await s3(provider).getObjectRange('b', 'k', 0, 1)
      expect(JSON.stringify(log.map((r) => r.headers))).not.toMatch(/checksum/)
    }
  })

  it('stores and reads names and metadata that are not ASCII', async () => {
    const text = '季度报告 – '.repeat(8)
    await s3().putObject('b', 'k', Buffer.from('x'), {
      contentDisposition: 'attachment; filename="报告 1.pdf"',
      metadata: { title: text, plain: 'a b' },
    })
    const sent = log[0]!.headers as Record<string, string>
    expect(sent['content-disposition']).toBe(
      `attachment; filename="_ 1.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%201.pdf`,
    )
    expect(sent['x-amz-meta-plain']).toBe('a b')
    for (const word of sent['x-amz-meta-title']!.split(' ')) {
      expect(word).toMatch(/^=\?UTF-8\?B\?.*\?=$/)
      expect(word.length).toBeLessThanOrEqual(75)
    }
    const stat = async (value: string) => {
      handler = () => ({ headers: { 'x-amz-meta-title': value } })
      return (await s3().statObject('b', 'k')).metadata!.title
    }
    expect(await stat(sent['x-amz-meta-title']!)).toBe(text)
    expect(await stat('=?UTF-8?Q?=E6=8A=A5_x?=')).toBe('报 x')
    // The answer to unencoded UTF-8 in the AWS documentation.
    expect(await stat('=?UTF-8?B?w4PChE3Dg8KEWsODwpXDg8KRIFMz?=')).toBe('ÄMÄZÕÑ S3')
  })

  it('does not call a bucket private that other accounts can read', async () => {
    const acl = async (id: string) => {
      handler = (r) =>
        r.query.has('acl')
          ? {
              body: `<AccessControlPolicy><Owner><ID>me</ID></Owner><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>${id}</ID></Grantee><Permission>READ</Permission></Grant></AccessControlList></AccessControlPolicy>`,
            }
          : fail(403, 'AccessDenied')
      return (await s3().getBucketGovernance('b')).acl
    }
    expect(await acl('me')).toBe('private')
    expect(await acl('someone')).toBe('custom')
  })

  it('tells a section the store does not have from one that could not be read', async () => {
    handler = (r) =>
      r.query.has('encryption') ? fail(501, 'NotImplemented') : fail(403, 'AccessDenied')
    const gov = await s3().getBucketGovernance('b')
    expect(gov.encryption).toBe('Unknown')
    expect(gov.unsupportedSections).toContain('encryption')
    expect(gov.unreadableSections).not.toContain('encryption')
  })
})

describe('bos', () => {
  it('uses the documented endpoints and only the documented features', async () => {
    const at = (region: string) => s3('bos', { endpoint: undefined, region })
    expect(at('gz').endpoint).toBe('https://s3.gz.bcebos.com')
    expect(at('hkg').endpoint).toBe('http://s3.hkg.bcebos.com')
    const url = new URL(await at('gz').getPresignedUrl('b', 'k'))
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/gz/s3/')

    const d = s3('bos', { region: 'bj' })
    for (const section of ['policy', 'encryption'] as const) {
      expect(canWriteSection(d, section), section).toBe(false)
    }
    handler = (r) =>
      r.query.has('uploads')
        ? { body: '<ListMultipartUploadsResult></ListMultipartUploadsResult>' }
        : r.query.has('lifecycle')
          ? { status: 404, body: '{"code":"NoLifecycleConfiguration","message":"none"}' }
          : r.query.has('cors')
            ? { status: 404, body: '{"code":"NoSuchCORSConfiguration","message":"none"}' }
            : r.query.has('acl') && !r.query.has('x-id')
              ? {
                  body: r.headers.authorization?.startsWith('bce-auth')
                    ? '{"owner":{"id":"o"},"accessControlList":[]}'
                    : '<Result></Result>',
                }
              : { body: '<Result></Result>' }
    const gov = await d.getBucketGovernance('b')
    expect(gov.unreadableSections).toBeUndefined()
    expect(gov).toMatchObject({
      encryption: 'Unknown',
      unsupportedSections: ['referer', 'publicAccessBlock', 'policy', 'encryption', 'ownership'],
    })
    expect(log.some((r) => r.query.has('policy') || r.query.has('encryption'))).toBe(false)
    log = []
    await d.putObject('b', 'k', Buffer.from('x'), { ifNoneMatch: '*', ifMatch: 'e' })
    expect(log[0]!.headers).not.toHaveProperty('if-none-match')
    expect(log[0]!.headers).not.toHaveProperty('if-match')
    expect(await s3('bos').testConnection()).toMatchObject({ hint: expect.stringMatching(/HTTP/) })
  })
})

describe('imports', () => {
  const home = () => homedir()
  const file = (path: string, text: string) => {
    mkdirSync(join(home(), path, '..'), { recursive: true })
    writeFileSync(join(home(), path), text)
  }
  const found = (source: string) => discoverAmbientConnections().filter((c) => c.source === source)

  it('takes region, session token and endpoint from the files of other tools', () => {
    file(
      '.config/rclone/rclone.conf',
      `[ali]\ntype = s3\nprovider = Alibaba\naccess_key_id = AK ; mine\nsecret_access_key = SK\nsession_token = T\nendpoint = oss-cn-beijing-internal.aliyuncs.com
[fast]\ntype = s3\nprovider = Alibaba\naccess_key_id = AK\nsecret_access_key = SK\nendpoint = oss-accelerate.aliyuncs.com
[tx]\ntype = s3\nprovider = TencentCOS\naccess_key_id = AK\nsecret_access_key = SK\nendpoint = cos.ap-beijing.myqcloud.com
[bd]\ntype = s3\nprovider = Other\naccess_key_id = AK\nsecret_access_key = SK\nendpoint = http://s3.fwh.bcebos.com\n`,
    )
    vi.stubEnv('RCLONE_CONFIG', '')
    const [ali, fast, tx, bd] = found('rclone')
    expect(ali).toMatchObject({
      region: 'oss-cn-beijing',
      endpoint: 'https://oss-cn-beijing-internal.aliyuncs.com',
      accessKeyId: 'AK',
      sessionToken: 'T',
    })
    expect(fast!.detail).toMatch(/names no region/)
    expect(tx).toMatchObject({ provider: 'cos', region: 'ap-beijing', endpoint: undefined })
    expect(bd).toMatchObject({ provider: 'bos', region: 'fwh' })

    file(
      '.ossutilconfig',
      '[Credentials]\nregion=cn-shanghai\naccessKeyID=AK\naccessKeySecret=SK\n',
    )
    expect(found('ossutil')[0]).toMatchObject({
      region: 'oss-cn-shanghai',
      detail: '~/.ossutilconfig',
    })
    file(
      '.cos.yaml',
      'cos:\n  base:\n    # secretid: OLD\n    secretid: ID\n    secretkey: KEY\n    sessiontoken: TOKEN\n  buckets:\n  - name: b-1\n    endpoint: cos.ap-nanjing.myqcloud.com\n',
    )
    expect(found('cos-cli')[0]).toMatchObject({
      accessKeyId: 'ID',
      sessionToken: 'TOKEN',
      region: 'ap-nanjing',
    })
    file(
      '.mc/config.json',
      JSON.stringify({
        aliases: { m: { url: 'http://m', accessKey: 'A', secretKey: 'S', sessionToken: 'T' } },
      }),
    )
    expect(found('minio-mc')[0]).toMatchObject({ sessionToken: 'T' })
  })

  it('prefers the S3 endpoint of the environment', () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AK')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'SK')
    vi.stubEnv('AWS_ENDPOINT_URL', 'http://all')
    vi.stubEnv('AWS_ENDPOINT_URL_S3', 'http://s3')
    expect(found('aws-env')[0]!.endpoint).toBe('http://s3')
  })
})

describe('explain-url', () => {
  const codes = (url: string) => explainPresignedUrl(url).issues.map((i) => i.code)

  it('finds what older signatures lack', () => {
    const later = Math.floor(Date.now() / 1000) + 600
    const old = `https://b.oss-cn-hangzhou.aliyuncs.com/k?OSSAccessKeyId=STS.abc&Expires=${later}`
    expect(codes(old)).toEqual(
      expect.arrayContaining(['MISSING_SIGNATURE', 'MISSING_STS_SECURITY_TOKEN']),
    )
    expect(explainPresignedUrl(`${old}&Signature=s&security-token=t`).valid).toBe(true)
    expect(codes(`https://b.s3.amazonaws.com/k?AWSAccessKeyId=AKIA1&Expires=${later}`)).toContain(
      'MISSING_SIGNATURE',
    )
  })

  it('survives malformed parts and knows more hosts', () => {
    expect(
      explainPresignedUrl('https://b.oss-cn-x.aliyuncs.com/50%?OSSAccessKeyId=a&Expires=1').key,
    ).toBe('50%')
    expect(
      codes('https://b.oss-cn-x.aliyuncs.com/k?OSSAccessKeyId=a&Expires=9999999999999999'),
    ).toContain('MISSING_EXPIRY')
    for (const host of ['b-1.cos.ap-beijing.tencentcos.cn', 'b-1.storage.googleapis.com']) {
      expect(explainPresignedUrl(`https://${host}/dir/k?q-sign-algorithm=sha1`)).toMatchObject({
        bucket: 'b-1',
        key: 'dir/k',
      })
    }
  })
})

describe('bucket totals', () => {
  const keys = { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' }
  const now = new Date('2026-12-30T12:00:00Z')
  const day = (n: number) => Date.parse(`2026-12-${n}T00:00:00Z`) / 1000
  const json = (value: unknown, status = 200): Reply => ({ status, body: JSON.stringify(value) })

  it('signs like the published examples', () => {
    expect(
      signAws(
        {
          accessKeyId: 'AKIDEXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
        },
        { region: 'us-east-1', service: 'service' },
        { method: 'GET', url: new URL('https://example.amazonaws.com/'), headers: {}, body: '' },
        new Date('2015-08-30T12:36:00Z'),
      ).authorization,
    ).toContain('5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31')
    expect(
      signTencent(
        {
          accessKeyId: 'AKIDEXAMPLE',
          secretAccessKey: 'Gu5t9xGARNpq86cd98joQYCN3EXAMPLE',
        },
        'cvm',
        {
          host: 'cvm.tencentcloudapi.com',
          contentType: 'application/json; charset=utf-8',
          body: '{"Limit": 1, "Filters": [{"Values": ["\\u672a\\u547d\\u540d"], "Name": "instance-name"}]}',
        },
        new Date(1551113065000),
      ),
    ).toContain('72e494ea809ad7a8c8f7a4507b9bddcbaa8e581f516e8da2f66e2c5a96525168')
    // Computed with the algorithm of the official Python SDK.
    const url = new URL('https://bcm.bj.baidubce.com/json-api/v1/metricdata/u1/BCE_BOS/M')
    url.search = 'dimensions=BucketId%3Ab&statistics%5B%5D=average'
    expect(
      signBaidu(
        { accessKeyId: 'AK', secretAccessKey: 'SK' },
        { url, headers: { 'x-bce-date': '2026-12-30T00:00:00Z' } },
        new Date('2026-12-30T00:00:00Z'),
      ),
    ).toContain('/host;x-bce-date/a1595e5c2df7fa697ad42a7e14cda1f97b61fb718017992a5ec14fcbb30153be')
  })

  it('reads CloudWatch in one call and leaves out a day that is not complete', async () => {
    handler = (r) => {
      const { MetricDataQueries } = JSON.parse(r.body)
      const values: Record<string, Array<[number, number]>> = {
        AllStorageTypes: [
          [day(29), 3],
          [day(28), 2],
        ],
        StandardStorage: [
          [day(30), 999],
          [day(29), 100],
          [day(28), 90],
        ],
        GlacierStorage: [[day(29), 40]],
        GlacierObjectOverhead: [[day(29), 2]],
      }
      return json({
        MetricDataResults: MetricDataQueries.map((q: any) => {
          const points = values[q.MetricStat.Metric.Dimensions[1].Value] ?? []
          return {
            Id: q.Id,
            StatusCode: 'Complete',
            Timestamps: points.map((p) => p[0]),
            Values: points.map((p) => p[1]),
          }
        }),
      })
    }
    const totals = await cloudWatchBucketTotals(keys, 'eu-west-1', 'b', { baseUrl: endpoint, now })
    expect(totals).toMatchObject({
      asOf: '2026-12-29T00:00:00.000Z',
      totalBytes: 142,
      objectCount: 3,
      classes: [
        { storageClass: 'STANDARD', bytes: 100 },
        { storageClass: 'GLACIER', bytes: 42 },
      ],
      trend: [
        { date: '2026-12-28', bytes: 90, objectCount: 2 },
        { date: '2026-12-29', bytes: 142, objectCount: 3 },
      ],
    })
    expect(log).toHaveLength(1)
    expect(log[0]!.headers).toMatchObject({
      'x-amz-target': 'GraniteServiceVersion20100801.GetMetricData',
      'x-amz-security-token': 'ST',
      authorization: expect.stringContaining('/eu-west-1/monitoring/aws4_request'),
    })
  })

  it('names the permission that is missing, and never reports "no data" as zero', async () => {
    const read = () => cloudWatchBucketTotals(keys, 'us-east-1', 'b', { baseUrl: endpoint, now })
    handler = () => json({ __type: 'com.amazon#AccessDeniedException', message: 'no' }, 400)
    await expect(read()).rejects.toThrow(/cloudwatch:GetMetricData/)
    handler = () => json({ MetricDataResults: [] })
    await expect(read()).rejects.toThrow(/has no storage numbers/)
    handler = () => json({ Response: { Error: { Code: 'UnauthorizedOperation', Message: 'no' } } })
    await expect(tencentBucketTotals(keys, 'b-1', { baseUrl: endpoint, now })).rejects.toThrow(
      /monitor:GetMonitorData/,
    )
    handler = () => json({ code: 'AccessDenied', message: 'no' }, 403)
    await expect(
      bosBucketTotals(keys, 'bj', 'u1', 'b', { baseUrl: endpoint, now }),
    ).rejects.toThrow(/BCM/)
  })

  it('stops when it is cancelled', async () => {
    const controller = new AbortController()
    handler = () => {
      controller.abort()
      return undefined
    }
    await expect(
      cloudWatchBucketTotals(keys, 'us-east-1', 'b', {
        baseUrl: endpoint,
        signal: controller.signal,
      }),
    ).rejects.toThrow()
  })

  it('reads Tencent Cloud Monitor', async () => {
    const midnight = Date.parse('2026-12-29T00:00:00+08:00') / 1000
    handler = (r) => {
      const { MetricName } = JSON.parse(r.body)
      const value = { StdStorage: 2, StdObjectNumber: 7, ArcStorage: 1 }[MetricName as string]
      return json({
        Response: {
          DataPoints: [
            value === undefined
              ? { Timestamps: [], Values: [] }
              : { Timestamps: [midnight], Values: [value] },
          ],
        },
      })
    }
    expect(await tencentBucketTotals(keys, 'b-1', { baseUrl: endpoint, now })).toMatchObject({
      totalBytes: 3 * 1024 ** 2,
      objectCount: 7,
      classes: [
        { storageClass: 'STANDARD', bytes: 2 * 1024 ** 2, objectCount: 7 },
        { storageClass: 'ARCHIVE', bytes: 1024 ** 2 },
      ],
      trend: [{ date: '2026-12-29' }],
    })
    expect(log[0]!.headers).toMatchObject({
      'x-tc-action': 'GetMonitorData',
      'x-tc-region': 'ap-guangzhou',
      'x-tc-token': 'ST',
    })
  })

  it('reads Baidu Cloud Monitor', async () => {
    handler = (r) =>
      json({
        code: 'OK',
        dataPoints: r.path.endsWith('/BucketSpaceUsedBytes')
          ? [{ average: 5, timestamp: '2026-12-29T00:00:00Z' }]
          : [],
      })
    const totals = await bosBucketTotals(keys, 'bj', 'u1', 'b', { baseUrl: endpoint, now })
    expect(totals).toMatchObject({
      totalBytes: 5,
      classes: [{ storageClass: 'STANDARD', bytes: 5 }],
    })
    expect(log[1]!.path).toMatch(/^\/json-api\/v1\/metricdata\/u1\/BCE_BOS\//)
    expect(log[1]!.query.get('dimensions')).toBe('BucketId:b')
  })

  const bosPoint = (average: number, timestamp = '2026-12-29T00:00:00Z') => ({ average, timestamp })

  it('says why Baidu refused, not just that a permission is missing', async () => {
    const ask = () => bosBucketTotals(keys, 'bj', 'u1', 'b', { baseUrl: endpoint, now })
    // This is what the real service answers for a key it does not know.
    handler = () =>
      json({ code: 'IamSignatureInvalid', message: 'Could not find credential.' }, 403)
    await expect(ask()).rejects.toThrow(/failed: IamSignatureInvalid: Could not find credential/)
    handler = () => json({ code: 'AccessDenied', message: 'user u2 may not read u1' }, 403)
    await expect(ask()).rejects.toThrow(/Allow reading Cloud Monitor.*user u2 may not read u1/)
  })

  it('keeps the classes Baidu answers for when it refuses one, and says so', async () => {
    handler = (r) =>
      r.path.includes('MAZ')
        ? json({ code: 'INVALID_PARAMETER_VALUE', message: 'no such metric' })
        : json({ code: 'OK', dataPoints: r.path.endsWith('UsedBytes') ? [bosPoint(5)] : [] })
    const totals = await bosBucketTotals(keys, 'bj', 'u1', 'b', { baseUrl: endpoint, now })
    expect(totals.totalBytes).toBe(15)
    expect(totals.notes.join()).toMatch(/Not included: MAZ_STANDARD\. .*no such metric/)
  })

  it('asks Baidu for hourly values when it has no daily ones, and counts a day once', async () => {
    handler = (r) =>
      json({
        code: 'OK',
        dataPoints:
          r.query.get('periodInSecond') === '3600' && r.path.endsWith('/BucketSpaceUsedBytes')
            ? [bosPoint(7, '2026-12-29T01:00:00Z'), bosPoint(9, '2026-12-29T02:00:00Z')]
            : [{ timestamp: '2026-12-29T00:00:00Z' }],
      })
    const totals = await bosBucketTotals(keys, 'bj', 'u1', 'b', { baseUrl: endpoint, now })
    expect(totals).toMatchObject({ totalBytes: 9, trend: [{ bytes: 9 }] })
  })

  it.each([
    ['s3-compatible', 'https://s3.bj.bcebos.com', 'https://s3.bj.bcebos.com', undefined],
    ['s3-compatible', 's3.gz.bcebos.com', 'https://s3.gz.bcebos.com', undefined],
    ['aws', 'https://s3.su.bcebos.com/', 'https://s3.su.bcebos.com', undefined],
    ['bos', 'https://bj.bcebos.com', 'https://s3.bj.bcebos.com', undefined],
    ['bos', 'https://logs.bj.bcebos.com', 'https://s3.bj.bcebos.com', 'logs'],
    ['bos', 'https://logs.s3.bj.bcebos.com', 'https://s3.bj.bcebos.com', 'logs'],
  ])('takes a %s connection to %s for BOS', (provider, address, expected, bucket) => {
    const saved = profile(provider, { endpoint: address, region: 'us-east-1' })
    const now = asBosProfile(saved)
    const region = expected.split('.')[1]
    expect(now).toMatchObject({ provider: 'bos', endpoint: expected, region })
    expect(now.defaultBucket).toBe(bucket)
    expect(createDriverFromProfile(saved).getBucketTotals).toBeDefined()
  })

  it('leaves other addresses alone', () => {
    for (const address of ['https://s3.bj.bcebos.com.evil.example', 'https://minio.local', '']) {
      const saved = profile('s3-compatible', { endpoint: address })
      expect(asBosProfile(saved)).toBe(saved)
    }
  })

  it('shows size and count of a BOS bucket through a connection saved before v62', async () => {
    const driver = createDriverFromProfile(
      profile('s3-compatible', { endpoint: 'https://s3.bj.bcebos.com', region: 'us-east-1' }),
    )
    // The key may list buckets, but not read the ACL.
    vi.spyOn((driver as any).client, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === 'GetBucketAclCommand') throw new Error('AccessDenied')
      return { Owner: { ID: 'acct1' }, Buckets: [{ Name: 'logs' }] }
    })
    const asked: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const { host, pathname } = new URL(String(url))
      asked.push(host + pathname)
      const value = pathname.endsWith('/BucketSpaceUsedBytes')
        ? 1e15
        : pathname.endsWith('/BucketObjectCount')
          ? 1e10
          : 0
      return Response.json({ code: 'OK', dataPoints: [bosPoint(value, new Date().toISOString())] })
    })
    const report = await readSpace(driver, 'logs')
    vi.restoreAllMocks()
    expect(report).toMatchObject({
      provider: 'bos',
      totals: { state: 'known', totals: { totalBytes: 1e15, objectCount: 1e10 } },
    })
    // The shared request, which this answer does not suit, and then one for each metric.
    expect(asked).toHaveLength(13)
    expect(asked[1]).toBe(
      'bcm.bj.baidubce.com/json-api/v1/metricdata/acct1/BCE_BOS/BucketSpaceUsedBytes',
    )
  })

  it('is offered only where the provider has monitoring', async () => {
    const real = { endpoint: undefined }
    expect(s3('aws', real).getBucketTotals).toBeDefined()
    expect(s3('bos', real).getBucketTotals).toBeDefined()
    expect(oss(real).getBucketTotals).toBeDefined()
    expect(cos(real).getBucketTotals).toBeDefined()
    for (const d of [s3('aws'), s3('minio'), s3('r2'), oss(), cos()]) {
      expect(d.getBucketTotals, d.provider).toBeUndefined()
    }
    const totals = await new SandboxStorageDriver().getBucketTotals('prod-datalake')
    expect(totals.totalBytes).toBe(totals.classes.reduce((n, c) => n + c.bytes, 0))
    expect(totals.totalBytes).toBeGreaterThan(0)
    expect(totals.trend).toHaveLength(90)
  })
})
