/** Storage drivers in v68: regions, addresses, checksums, large uploads, time limits, AWS profiles. */
import { createHash } from 'node:crypto'
import dns from 'node:dns'
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AwsAccount } from '../src/drivers/account.js'
import { BosSettings } from '../src/drivers/bos.js'
import { CosStorageDriver } from '../src/drivers/cos.js'
import { asKnownCloud } from '../src/drivers/identify.js'
import { limitedAgents } from '../src/drivers/limits.js'
import { OssStorageDriver } from '../src/drivers/oss.js'
import {
  ambientConnection,
  connectionTarget,
  discoverAmbientConnections,
  getDriver,
  importDiscoveredConnection,
  listConnections,
  storeOf,
} from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import type { BucketGovernance, StorageDriver } from '../src/drivers/types.js'
import { runAudit } from '../src/engine/audit.js'
import { previewObject } from '../src/engine/preview.js'
import { readUserConfig, resolveStorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { storageClassesOf } from '../src/storage/classes.js'
import { startWebServer } from '../src/web/server.js'
import { freshHome } from './helpers/home.js'

interface Req {
  method: string
  host: string
  path: string
  query: URLSearchParams
  headers: http.IncomingHttpHeaders
  body: Buffer
}
type Reply = { status?: number; body?: string; headers?: Record<string, string> } | undefined
let handler: (r: Req, res: http.ServerResponse) => Reply = () => ({})
let log: Req[] = []
let endpoint = ''
let port = 0
const server = http.createServer(async (q, s) => {
  const chunks: Buffer[] = []
  try {
    for await (const c of q) chunks.push(c)
  } catch {
    return
  }
  const url = new URL(q.url || '/', 'http://x')
  const req: Req = {
    method: q.method!,
    host: String(q.headers['x-real-host'] ?? q.headers.host),
    path: decodeURIComponent(url.pathname),
    query: url.searchParams,
    headers: q.headers,
    body: Buffer.concat(chunks),
  }
  log.push(req)
  const reply = handler(req, s)
  if (!reply) return
  s.writeHead(reply.status ?? 200, { etag: '"e"', ...reply.headers })
  s.end(q.method === 'HEAD' ? undefined : reply.body)
})

let env: ReturnType<typeof freshHome>
const closers: Array<() => unknown> = []
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
  endpoint = `http://127.0.0.1:${port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})
beforeEach(() => {
  env = freshHome()
  log = []
  handler = () => ({})
})
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  env.cleanup()
})

const keys = { accessKeyId: 'AK', secretAccessKey: 'SK' }
const s3 = (provider: any, extra: object = {}) =>
  new S3StorageDriver({
    name: provider,
    provider,
    region: 'us-east-1',
    ...keys,
    ...extra,
  }) as S3StorageDriver & Record<string, any>

/** Sends what goes to a cloud to the local server, which still sees the host that was meant. */
function toLocal<T extends object>(driver: T): T & Record<string, any> {
  const d = driver as T & Record<string, any>
  const requestHandler = {
    metadata: { handlerProtocol: 'http/1.1' },
    destroy() {},
    handle: (r: any) =>
      new Promise((resolve, reject) => {
        const query = new URLSearchParams(r.query).toString()
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            method: r.method,
            path: encodeURI(decodeURI(r.path)) + (query && `?${query}`),
            headers: { ...r.headers, 'x-real-host': r.hostname },
          },
          (res) =>
            resolve({ response: { statusCode: res.statusCode, headers: res.headers, body: res } }),
        )
        request.on('error', reject)
        request.end(r.body)
      }),
  }
  const make = d.clientIn
  d.clientIn = (region: string) => {
    const client = make(region)
    client.config.requestHandler = requestHandler
    return client
  }
  d.client.config.requestHandler = requestHandler
  return d
}

const xmlError = (status: number, code: string, headers = {}): Reply => ({
  status,
  headers,
  body: `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
})

describe('AWS regions', () => {
  /** Bucket `eu-west-1--x` is in eu-west-1. Everything else about AWS is only as real as needed. */
  let homes: Record<string, string> = {}
  const aws = (r: Req): Reply => {
    const [, bucket, region] = /^(?:(.+)\.)?s3\.([a-z0-9-]+)\.amazonaws\.com$/.exec(r.host)!
    if (!bucket) {
      return {
        body: `<ListAllMyBucketsResult><Buckets>${Object.entries(homes)
          .map(([n, at]) => `<Bucket><Name>${n}</Name><BucketRegion>${at}</BucketRegion></Bucket>`)
          .join('')}</Buckets></ListAllMyBucketsResult>`,
      }
    }
    if (r.method === 'PUT' && r.path === '/' && r.query.size === 0) return {}
    const real = homes[bucket] ?? bucket.split('--')[0]!
    const told = { 'x-amz-bucket-region': real }
    const signed = /Credential=[^/]+\/\d+\/([^/]+)\//.exec(r.headers.authorization!)?.[1]
    if (region !== real) return xmlError(301, 'PermanentRedirect', told)
    if (signed !== real) return xmlError(400, 'AuthorizationHeaderMalformed', told)
    if (r.method === 'HEAD') return { headers: { ...told, 'content-length': '5' } }
    if (r.query.has('uploads') && r.method === 'POST') {
      return {
        body: '<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>',
      }
    }
    if (r.method === 'POST') {
      return {
        body: '<CompleteMultipartUploadResult><ETag>"m"</ETag></CompleteMultipartUploadResult>',
      }
    }
    if (r.headers['x-amz-copy-source']) {
      return { body: '<CopyObjectResult><ETag>"c"</ETag></CopyObjectResult>' }
    }
    if (r.query.has('list-type')) {
      return { body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' }
    }
    return r.method === 'GET' ? xmlError(404, 'NoSuchThing') : {}
  }
  const driver = () => {
    const d = toLocal(s3('aws'))
    d.account = undefined // see "the setting of the whole account"
    return d
  }
  beforeEach(() => {
    homes = {}
    handler = aws
  })
  const sent = () => log.filter((r) => r.method !== 'HEAD')

  it('creates a bucket in the region of the connection, whatever else is going on', async () => {
    const d = driver()
    for (let i = 0; i < 5; i++) {
      await Promise.all(
        ['ap-southeast-1--a', 'eu-west-1--b', 'us-west-2--c'].map((b) => d.listObjects(b)),
      )
      await d.createBucket(`us-east-1--new${i}`)
    }
    const made = log.filter((r) => r.method === 'PUT')
    expect(made).toHaveLength(5)
    for (const r of made) {
      expect(r.host).toMatch(/\.s3\.us-east-1\.amazonaws\.com$/)
      expect(r.body.toString()).not.toContain('LocationConstraint')
    }
  })

  it('asks for the region once and then sends every request once', async () => {
    const d = driver()
    const b = 'ap-southeast-1--a'
    await Promise.all([d.listObjects(b), d.listObjects(b), d.setObjectTags(b, 'k', { a: '1' })])
    await d.listObjects(b)
    expect(log.filter((r) => r.method === 'HEAD')).toHaveLength(1)
    expect(sent()).toHaveLength(4)
    expect(sent().every((r) => r.host === `${b}.s3.ap-southeast-1.amazonaws.com`)).toBe(true)
    expect((await d.getBucketGovernance(b)).region).toBe('ap-southeast-1')
  })

  it('takes the regions from the list of buckets', async () => {
    homes = { one: 'eu-central-1', two: 'us-east-1' }
    const d = driver()
    expect((await d.listBuckets()).map((b) => b.region)).toEqual(['eu-central-1', 'us-east-1'])
    await d.listObjects('one')
    expect(log.map((r) => r.host)).toEqual([
      's3.us-east-1.amazonaws.com',
      'one.s3.eu-central-1.amazonaws.com',
    ])
    expect(new URL(await d.getPresignedUrl('one', 'k')).host).toBe(
      'one.s3.eu-central-1.amazonaws.com',
    )
    expect(log).toHaveLength(2)
  })

  it('finds a bucket that was made again in another region', async () => {
    homes = { moved: 'eu-west-1' }
    const d = driver()
    await d.listObjects('moved')
    homes = { moved: 'us-west-2' }
    await d.listObjects('moved')
    await d.listObjects('moved')
    expect(sent().map((r) => r.host.split('.')[2])).toEqual([
      'eu-west-1',
      'eu-west-1',
      'us-west-2',
      'us-west-2',
    ])
  })

  it('copies from one region to another, and uploads in parts to another one', async () => {
    const d = driver()
    await d.copyObject('eu-west-1--from', 'k', 'us-west-2--to', 'k')
    const copy = log.find((r) => r.headers['x-amz-copy-source'])!
    expect(copy.host).toBe('us-west-2--to.s3.us-west-2.amazonaws.com')
    log = []
    const parts = await d.putObject('ap-south-1--x', 'big', Buffer.alloc(20 * 1024 * 1024))
    expect(parts.etag).toBe('m')
    expect(sent()).toHaveLength(5) // begin, three parts, end
    expect(new Set(log.map((r) => r.host.split('.')[2]))).toEqual(
      new Set(['us-east-1', 'ap-south-1']),
    )
  })

  it('says the real region of the default bucket', async () => {
    const d = toLocal(s3('aws', { defaultBucket: 'eu-west-1--only' }))
    expect(await d.listBuckets()).toEqual([{ name: 'eu-west-1--only', region: 'eu-west-1' }])
    expect(await d.testConnection()).toMatchObject({
      ok: true,
      buckets: [{ region: 'eu-west-1' }],
    })
  })
})

describe('the setting of the whole account', () => {
  const caller = (r: Req) =>
    r.method === 'POST' && {
      body: '<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>',
    }
  const account = () =>
    new AwsAccount({ name: 'a', provider: 'aws', region: 'us-east-1', ...keys }, 'us-east-1', {
      sts: endpoint,
      control: (id) => `${endpoint}/${id}`,
    })

  const mine = async () => {}

  it('is read with two signed requests, and kept', async () => {
    handler = (r) =>
      caller(r) || {
        body: '<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>false</BlockPublicPolicy><RestrictPublicBuckets>TRUE</RestrictPublicBuckets></PublicAccessBlockConfiguration>',
      }
    const a = account()
    const want = {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: false,
      restrictPublicBuckets: true,
    }
    expect(await a.publicAccessBlock(mine)).toEqual(want)
    expect(await a.publicAccessBlock(mine)).toEqual(want)
    expect(log).toHaveLength(2)
    expect(log[0]!.body.toString()).toContain('Action=GetCallerIdentity')
    expect(log[0]!.headers.authorization).toContain('/us-east-1/sts/aws4_request')
    expect(log[1]!.path).toBe('/123456789012/v20180820/configuration/publicAccessBlock')
    expect(log[1]!.headers['x-amz-account-id']).toBe('123456789012')
    expect(log[1]!.headers.authorization).toMatch(
      /\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-account-id;x-amz-content-sha256;x-amz-date/,
    )
  })

  it('tells none from not readable', async () => {
    handler = (r) => caller(r) || xmlError(404, 'NoSuchPublicAccessBlockConfiguration')
    expect(await account().publicAccessBlock(mine)).toBeNull()
    handler = (r) => caller(r) || xmlError(403, 'AccessDenied')
    expect(await account().publicAccessBlock(mine)).toBeUndefined()
    handler = () => xmlError(403, 'InvalidClientTokenId')
    expect(await account().publicAccessBlock(mine)).toBeUndefined()
  })

  it('is asked for again after a failure', async () => {
    const a = account()
    handler = () => xmlError(503, 'ServiceUnavailable')
    expect(await a.publicAccessBlock(mine)).toBeUndefined()
    handler = (r) => caller(r) || xmlError(404, 'NoSuchPublicAccessBlockConfiguration')
    expect(await a.publicAccessBlock(mine)).toBeNull()
  })

  it('says nothing about a bucket of another account', async () => {
    handler = (r) =>
      caller(r) || {
        body: '<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls></PublicAccessBlockConfiguration>',
      }
    const owns = vi.fn(async () => {
      throw new Error('403')
    })
    expect(await account().publicAccessBlock(owns)).toBeUndefined()
    expect(owns).toHaveBeenCalledWith('123456789012')
  })

  it('is asked only of AWS itself', () => {
    expect(s3('aws').account).toBeDefined()
    expect(
      s3('aws', { endpoint: 'https://s3.dualstack.us-east-1.amazonaws.com' }).account,
    ).toBeDefined()
    expect(s3('aws', { endpoint }).account).toBeUndefined()
    expect(s3('minio', { endpoint }).account).toBeUndefined()
  })
})

describe('addresses', () => {
  const known = (provider: string, region: string, address?: string) => {
    const {
      provider: p,
      region: r,
      endpoint: e,
    } = asKnownCloud({
      name: 'x',
      provider: provider as 'aws',
      region,
      endpoint: address,
      ...keys,
    })
    return [p, r, e]
  }

  it.each([
    ['aws', 'https://s3.us-east-1.amazonaws.com', 'us-east-1'],
    ['aws', 'https://s3.eu-west-1.amazonaws.com/', 'eu-west-1'],
    ['aws', 's3.ap-southeast-1.amazonaws.com', 'ap-southeast-1'],
    ['aws', 'https://s3-us-west-2.amazonaws.com', 'us-west-2'],
    ['aws', 'https://s3.cn-north-1.amazonaws.com.cn', 'cn-north-1'],
    ['aws', 'https://s3.amazonaws.com', 'typed'],
    ['s3-compatible', 'https://s3.us-gov-west-1.amazonaws.com', 'us-gov-west-1'],
    ['oss', 'https://oss-cn-hangzhou.aliyuncs.com', 'oss-cn-hangzhou'],
    ['oss', 'oss-cn-beijing.aliyuncs.com/', 'oss-cn-beijing'],
    ['cos', 'https://cos.ap-guangzhou.myqcloud.com', 'ap-guangzhou'],
  ])('%s at %s is the cloud without an address', (provider, address, region) => {
    const cloud = provider === 's3-compatible' ? 'aws' : provider
    expect(known(provider, 'typed', address)).toEqual([cloud, region, undefined])
  })

  it.each([
    ['aws', 'http://s3.us-east-1.amazonaws.com'],
    ['aws', 'https://s3.dualstack.us-east-1.amazonaws.com'],
    ['aws', 'https://s3-accelerate.amazonaws.com'],
    ['aws', 'https://s3-fips.us-east-1.amazonaws.com'],
    ['aws', 'https://b.s3.us-east-1.amazonaws.com'],
    ['aws', 'https://bucket.vpce-0a-b.s3.us-east-1.vpce.amazonaws.com'],
    ['oss', 'https://oss-cn-hangzhou-internal.aliyuncs.com'],
    ['oss', 'https://oss-accelerate.aliyuncs.com'],
    ['oss', 'https://files.example.com'],
    ['cos', 'https://cos-internal.ap-guangzhou.myqcloud.com'],
    ['cos', 'https://cos.accelerate.myqcloud.com'],
    ['minio', 'https://minio.example.com:9000'],
  ])('%s keeps %s', (provider, address) => {
    expect(known(provider, 'us-east-1', address)[2]).toBe(address)
  })

  it('completes an address without a scheme', () => {
    expect(known('minio', 'us-east-1', '127.0.0.1:9000')[2]).toBe('http://127.0.0.1:9000')
    expect(known('minio', 'us-east-1', 'nas:9000')[2]).toBe('http://nas:9000')
    expect(known('minio', 'us-east-1', 'minio.example.com')[2]).toBe('https://minio.example.com')
  })

  it('leaves the name under which old changes are kept', () => {
    const save = (name: string, address?: string) =>
      upsertStorageProfile({
        name,
        provider: 'aws',
        region: 'us-east-1',
        endpoint: address,
        ...keys,
      })
    save('typed', 'https://s3.us-east-1.amazonaws.com')
    save('empty')
    expect(connectionTarget('typed').place).toBe('aws https://s3.us-east-1.amazonaws.com')
    expect(storeOf('typed')).toBe(storeOf('empty'))
    expect(getDriver('typed').endpoint).toBeUndefined()
  })
})

describe('OSS', () => {
  const at = `files.example.com`
  const oss = (extra: object = {}) =>
    new OssStorageDriver({
      name: 'o',
      provider: 'oss',
      region: 'oss-cn-hangzhou',
      endpoint: `http://${at}:${port}`,
      defaultBucket: 'bkt',
      ...keys,
      ...extra,
    })
  beforeEach(() => {
    const real = dns.lookup
    vi.spyOn(dns, 'lookup').mockImplementation(((host: string, options: any, done: any) =>
      real(host === at ? '127.0.0.1' : host, options, done)) as never)
  })

  it('uses a domain of its own for one bucket', async () => {
    handler = (r) =>
      r.query.has('list-type')
        ? { body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' }
        : { headers: { 'content-length': '0' } }
    const d = oss()
    await d.listObjects('bkt', { prefix: 'a/' })
    await d.putObject('bkt', 'dir/ä.txt', Buffer.from('x'))
    expect(log.map((r) => [r.host, r.path])).toEqual([
      [`${at}:${port}`, '/'],
      [`${at}:${port}`, '/dir/ä.txt'],
    ])
    const link = new URL(await d.getPresignedUrl('bkt', 'dir/k'))
    expect([link.host, link.pathname]).toEqual([`${at}:${port}`, '/dir/k'])
    expect(await d.listBuckets()).toEqual([{ name: 'bkt', region: 'oss-cn-hangzhou' }])

    log = []
    await expect(d.listObjects('other')).rejects.toThrow(/serves only the bucket "bkt"/)
    await expect(d.copyObject('other', 'k', 'bkt', 'k')).rejects.toThrow(/serves only/)
    await expect(d.createBucket('other')).rejects.toThrow(/serves only/)
    await expect(oss({ defaultBucket: undefined }).listBuckets()).rejects.toThrow(/default bucket/)
    expect(log).toHaveLength(0)
  })

  it('explains that the public address is closed for an account', async () => {
    const body =
      '<Error><Code>PublicEndpointForbidden</Code><Message>forbidden</Message><EC>0048-00000401</EC></Error>'
    handler = (r) => ({
      status: 400,
      body,
      headers: r.method === 'HEAD' ? { 'x-oss-err': Buffer.from(body).toString('base64') } : {},
    })
    const d = oss({ endpoint })
    const words = /Bind a domain of your own/
    await expect(d.listObjects('bkt')).rejects.toThrow(words)
    await expect(d.putObject('bkt', 'k', Buffer.from('x'))).rejects.toThrow(words)
    await expect(d.statObject('bkt', 'k')).rejects.toThrow(words)
    await expect(d.getObjectStream('bkt', 'k')).rejects.toThrow(words)
  })
})

describe('BOS', () => {
  it('names the bucket in the host, except where no certificate or server would know it', async () => {
    handler = () => ({
      body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
    })
    const seen = async (bucket: string, extra: object = {}) => {
      log = []
      await toLocal(s3('bos', { region: 'bj', ...extra })).listObjects(bucket)
      return log[0]!.host + log[0]!.path
    }
    expect(await seen('data')).toBe('data.s3.bj.bcebos.com/')
    // Older versions saved this for every BOS connection.
    expect(await seen('data', { forcePathStyle: true })).toBe('data.s3.bj.bcebos.com/')
    expect(await seen('my.data')).toBe('s3.bj.bcebos.com/my.data/')
    expect(await seen('data', { endpoint })).toBe('127.0.0.1/data/')
    const link = await s3('bos', { region: 'gz' }).getPresignedUrl('data', 'k')
    expect(new URL(link).host).toBe('data.s3.gz.bcebos.com')
  })

  it('does the same in its own API, and signs that host', async () => {
    const urls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: URL) => {
      urls.push(String(url))
      return new Response('{"corsConfiguration":[]}')
    }) as never)
    const settings = (address: string) =>
      new BosSettings({ name: 'b', provider: 'bos', region: 'bj', ...keys }, address)
    await settings('https://s3.bj.bcebos.com').getCors('data')
    await settings('https://s3.bj.bcebos.com').getCors('my.data')
    await settings('http://10.0.0.5:8080').getCors('data')
    expect(urls).toEqual([
      'https://data.bj.bcebos.com/?cors=',
      'https://bj.bcebos.com/my.data?cors=',
      'http://10.0.0.5:8080/data?cors=',
    ])
  })

  it('reads where its buckets are instead of assuming it', async () => {
    handler = (r) =>
      r.path === '/'
        ? {
            body: '<ListAllMyBucketsResult><Buckets><Bucket><Name>a</Name></Bucket><Bucket><Name>b</Name></Bucket></Buckets></ListAllMyBucketsResult>',
          }
        : xmlError(403, 'AccessDenied')
    let told: () => Response = () =>
      Response.json({ buckets: [{ name: 'a', location: 'gz' }, { name: 'b' }] })
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => told())
    const d = toLocal(s3('bos', { region: 'bj' }))
    const regions = async () => (await d.listBuckets()).map((b) => b.region)
    expect(await regions()).toEqual(['gz', undefined])
    expect(String(fetched.mock.calls[0]![0])).toBe('https://bj.bcebos.com/')
    told = () => Response.json({ locationConstraint: 'su' })
    expect((await d.getBucketGovernance('b')).region).toBe('su')
    told = () => new Response('{"code":"AccessDenied"}', { status: 403 })
    const denied = toLocal(s3('bos', { region: 'bj' }))
    expect((await denied.listBuckets()).map((b) => b.region)).toEqual([undefined, undefined])
  })
})

describe('other S3 stores', () => {
  it('get an MD5 where S3 wants a checksum, and no CRC32', async () => {
    handler = (r) =>
      r.method === 'POST'
        ? { body: '<DeleteResult><Deleted><Key>k</Key></Deleted></DeleteResult>' }
        : r.method === 'GET'
          ? xmlError(404, 'NoSuchLifecycleConfiguration')
          : {}
    const d = s3('minio', { endpoint })
    await d.deleteObjects('b', [{ key: 'k' }])
    await d.setObjectTags('b', 'k', { a: 'ä' })
    await d.putBucketCors('b', [{ allowedOrigins: ['*'], allowedMethods: ['GET'] }])
    await d.putBucketPolicy('b', { Statement: [] })
    await d.putBucketLifecycle('b', [
      { id: 'r', status: 'Enabled', prefix: '', expirationDays: 3, transitions: [] },
    ])
    const writes = log.filter((r) => r.method !== 'GET')
    expect(writes).toHaveLength(5)
    for (const r of writes) {
      expect(r.headers['content-md5']).toBe(createHash('md5').update(r.body).digest('base64'))
      expect(Object.keys(r.headers).join()).not.toMatch(/checksum/)
      expect(r.headers.authorization).toContain('content-md5')
    }
  })

  it('are not AWS when the address is missing', async () => {
    const d = s3('minio')
    await expect(d.listBuckets()).rejects.toThrow(/no server address/)
    await expect(d.createBucket('b')).rejects.toThrow(/no server address/)
    await expect(d.getPresignedUrl('b', 'k')).rejects.toThrow(/no server address/)
  })

  it('offer only storage classes that exist', () => {
    expect(storageClassesOf('minio')).toEqual(['STANDARD'])
    expect(storageClassesOf('s3-compatible')).toEqual(['STANDARD'])
    expect(storageClassesOf('r2')).not.toContain('GLACIER_IR')
    expect(storageClassesOf('aws')).toContain('GLACIER_IR')
  })

  it('remember that the server has no keys to encrypt with', async () => {
    let status = 404
    handler = (r) =>
      r.query.has('encryption')
        ? r.method === 'GET'
          ? xmlError(404, 'ServerSideEncryptionConfigurationNotFoundError')
          : status === 200
            ? {}
            : {
                status: 501,
                body: '<Error><Code>NotImplemented</Code><Message>Server side encryption specified but KMS is not configured</Message></Error>',
              }
        : r.query.has('list-type')
          ? { body: '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' }
          : xmlError(404, 'NoSuchThing')
    const finding = async () =>
      (await runAudit(s3('minio', { endpoint }), { bucket: 'b' })).buckets[0]!.findings.find(
        (f) => f.code === 'NO_DEFAULT_ENCRYPTION',
      )
    expect(await finding()).toMatchObject({ severity: 'info', fix: 'enable_encryption' })
    const write = () => s3('minio', { endpoint }).putBucketEncryption('b', { algorithm: 'AES256' })
    await expect(write()).rejects.toThrow(/KMS/)
    expect(s3('minio', { endpoint }).lacksKms).toBe(true)
    expect(s3('minio', { endpoint: 'http://10.0.0.9:9000' }).lacksKms).toBe(false)
    expect((await finding())!.fix).toBeUndefined()
    status = 200
    await write()
    expect((await finding())!.fix).toBe('enable_encryption')
  })
})

describe('the audit and the setting of the AWS account', () => {
  const on = {
    blockPublicAcls: true,
    ignorePublicAcls: true,
    blockPublicPolicy: true,
    restrictPublicBuckets: true,
  }
  const codes = async (facts: Partial<BucketGovernance>) => {
    const d = s3('aws') as unknown as StorageDriver
    Object.assign(d, {
      listBuckets: async () => [{ name: 'b' }],
      listObjects: async () => ({
        bucket: 'b',
        prefix: '',
        folders: [],
        objects: [],
        truncated: false,
      }),
      getBucketGovernance: async () => ({
        bucket: 'b',
        provider: 'aws',
        versioning: 'Disabled',
        encryption: 'AES256',
        ownership: 'BucketOwnerEnforced',
        acl: 'public-read',
        policy: { Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject' }] },
        publicAccessBlock: null,
        lifecycleRules: [],
        corsRules: [],
        incompleteMultiparts: [],
        ...facts,
      }),
    })
    const { findings } = (await runAudit(d)).buckets[0]!
    return new Map(findings.map((f) => [f.code, f]))
  }

  it('does not call a bucket public that the account closes', async () => {
    const closed = await codes({ accountPublicAccessBlock: on })
    for (const code of ['BPA_MISSING', 'PUBLIC_BUCKET_ACL', 'PUBLIC_BUCKET_POLICY']) {
      expect(closed.has(code), code).toBe(false)
    }
    for (const code of ['BPA_FROM_ACCOUNT', 'PUBLIC_ACL_IGNORED', 'PUBLIC_POLICY_BLOCKED']) {
      expect(closed.get(code)?.severity, code).toBe('info')
    }
  })

  it('still does when the account does not close it, or only in part', async () => {
    for (const accountPublicAccessBlock of [null, undefined]) {
      const open = await codes({ accountPublicAccessBlock })
      expect(open.get('BPA_MISSING')?.severity).toBe('critical')
      expect(open.get('BPA_MISSING')?.detail.includes('not visible')).toBe(
        accountPublicAccessBlock === undefined,
      )
      expect(open.has('PUBLIC_BUCKET_POLICY')).toBe(true)
    }
    const half = await codes({
      accountPublicAccessBlock: { ...on, blockPublicPolicy: false, restrictPublicBuckets: false },
    })
    expect(half.get('BPA_MISSING')?.detail).toMatch(/^2 of 4/)
    expect(half.has('PUBLIC_BUCKET_POLICY')).toBe(true)
    expect(half.has('PUBLIC_BUCKET_ACL')).toBe(false)
  })
})

describe('COS uploads', () => {
  const MB = 1024 * 1024
  const cos = () =>
    new CosStorageDriver({
      name: 'c',
      provider: 'cos',
      region: 'ap-guangzhou',
      endpoint,
      defaultBucket: 'b-125',
      ...keys,
    })
  let end: () => Reply
  beforeEach(() => {
    end = () => ({
      body: '<CompleteMultipartUploadResult><ETag>"m-3"</ETag></CompleteMultipartUploadResult>',
    })
    handler = (r) =>
      r.query.has('uploads')
        ? {
            body: '<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>',
          }
        : r.method === 'POST'
          ? end()
          : {}
  })
  const steps = () =>
    log.map((r) => `${r.method} ${r.query.get('partNumber') ?? [...r.query.keys()].join()}`).sort()

  it('go in parts when they are large, from memory or from a stream', async () => {
    const data = Buffer.alloc(20 * MB, 'abcdefg')
    for (const body of [data, Readable.from([data.subarray(0, 9 * MB), data.subarray(9 * MB)])]) {
      log = []
      const moved: number[] = []
      const done = await cos().putObject('b-125', 'k', body, {
        contentLength: data.length,
        contentType: 'text/plain',
        ifNoneMatch: '*',
        onProgress: (n) => moved.push(n),
        signal: new AbortController().signal,
      })
      expect(done.etag).toBe('m-3')
      expect(steps()).toEqual(['POST uploadId', 'POST uploads', 'PUT 1', 'PUT 2', 'PUT 3'])
      const part = (n: number) => log.find((r) => r.query.get('partNumber') === String(n))!.body
      expect(Buffer.concat([part(1), part(2), part(3)]).equals(data)).toBe(true)
      expect(moved.at(-1)).toBe(data.length)
      const begin = log.find((r) => r.query.has('uploads'))!
      expect(begin.headers).toMatchObject({
        'content-type': 'text/plain',
        'x-cos-forbid-overwrite': 'true',
      })
      expect(log.at(-1)!.headers['x-cos-forbid-overwrite']).toBe('true')
    }
  })

  it('stay one request when they are small', async () => {
    await cos().putObject('b-125', 'k', Buffer.from('x'))
    await cos().putObject('b-125', 'empty', Buffer.alloc(0))
    await cos().putObject('b-125', 'k', Readable.from([Buffer.from('xy')]))
    expect(log.map((r) => [r.method, r.body.toString()])).toEqual([
      ['PUT', 'x'],
      ['PUT', ''],
      ['PUT', 'xy'],
    ])
  })

  it('leave no parts behind when they fail, are stopped or would replace something', async () => {
    end = () => xmlError(409, 'FileAlreadyExists')
    await expect(
      cos().putObject('b-125', 'k', Buffer.alloc(9 * MB), { ifNoneMatch: '*' }),
    ).rejects.toThrow(/FileAlreadyExists/)
    expect(log.at(-1)).toMatchObject({ method: 'DELETE' })

    log = []
    const stop = new AbortController()
    const started = handler
    handler = (r, res) => {
      if (r.query.get('partNumber') !== '2') return started(r, res)
      stop.abort(new Error('stopped'))
      return undefined
    }
    await expect(
      cos().putObject('b-125', 'k', Buffer.alloc(9 * MB), { signal: stop.signal }),
    ).rejects.toThrow('stopped')
    await vi.waitFor(() => expect(log.at(-1)).toMatchObject({ method: 'DELETE' }))
    expect(log.some((r) => r.method === 'POST' && r.query.has('uploadId'))).toBe(false)
    handler = started

    log = []
    await expect(
      cos().putObject('b-125', 'k', Readable.from([Buffer.alloc(17 * MB)]), {
        contentLength: 18 * MB,
      }),
    ).rejects.toThrow(/not the announced/)
    expect(log.at(-1)).toMatchObject({ method: 'DELETE' })
  })
})

describe('time limits', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const agents = (more = {}) => limitedAgents({ connect: 300, idle: 200, serverWork: 900, ...more })
  const ask = (
    agent: http.Agent,
    { to = port, body, ...options }: http.RequestOptions & { to?: number; body?: Buffer } = {},
    read = async (res: http.IncomingMessage) => {
      let n = 0
      for await (const c of res) n += c.length
      return n
    },
  ) =>
    new Promise<number>((resolve, reject) => {
      const request = http.request({ agent, host: '127.0.0.1', port: to, ...options }, (res) =>
        read(res).then(resolve, reject),
      )
      request.on('error', reject)
      request.end(body)
    })

  it('ends what is silent', async () => {
    handler = () => undefined
    await expect(ask(agents().httpAgent)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    handler = (_r, res) => {
      res.writeHead(200, { 'content-length': '9' })
      res.write('x')
      return undefined
    }
    await expect(ask(agents().httpAgent)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    // TLS that nobody answers is no connection yet.
    const mute = net.createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise((r) => mute.once('listening', r))
    closers.push(() => mute.close())
    const { httpsAgent } = agents({ idle: 5_000 })
    const secure = ask(httpsAgent, {
      protocol: 'https:',
      to: (mute.address() as AddressInfo).port,
    })
    await expect(secure).rejects.toThrow(/does not answer/)
  })

  it('lets what moves slowly go on, and what waits for this side', async () => {
    handler = (_r, res) => {
      res.writeHead(200)
      void (async () => {
        for (let i = 0; i < 6; i++) {
          await sleep(100)
          res.write('x')
        }
        res.end()
      })()
      return undefined
    }
    expect(await ask(agents().httpAgent)).toBe(6)

    handler = () => ({ body: 'x'.repeat(4_000_000) })
    const late = async (res: http.IncomingMessage) => {
      let n = 0
      for await (const c of res) {
        if (n === 0) await sleep(700)
        n += c.length
      }
      return n
    }
    expect(await ask(agents().httpAgent, {}, late)).toBe(4_000_000)
  })

  it('gives work on the server and large uploads more time, but not for ever', async () => {
    handler = (_r, res) => {
      setTimeout(() => res.end('ok'), 500)
      return undefined
    }
    const copy = { method: 'PUT', headers: { 'x-amz-copy-source': 'a/b' } }
    expect(await ask(agents().httpAgent, copy)).toBe(2)
    const body = Buffer.alloc(1000)
    const upload = { method: 'PUT', body, headers: { 'content-length': body.length } }
    expect(await ask(agents({ slowestUpload: 1000 }).httpAgent, upload)).toBe(2)
    handler = () => undefined
    await expect(ask(agents().httpAgent, copy)).rejects.toMatchObject({ code: 'ETIMEDOUT' })
  })

  it('are those of the S3 and COS clients', async () => {
    const config = await s3('minio', { endpoint }).client.config.requestHandler.configProvider
    expect((await config.httpAgentProvider()).options.timeout).toBe(60_000)
    const d = new CosStorageDriver({
      name: 'c',
      provider: 'cos',
      region: 'ap-guangzhou',
      endpoint,
      defaultBucket: 'b-125',
      ...keys,
    }) as any
    const used: any[] = []
    d.cos.on('before-send', (r: any) => used.push(r.agent))
    await d.putObject('b-125', 'k', Buffer.from('x'))
    expect(used[0].options.timeout).toBe(60_000)
  })
})

describe('AWS credentials on this computer', () => {
  const aws = (name: string, text: string) => {
    mkdirSync(join(homedir(), '.aws'), { recursive: true })
    writeFileSync(join(homedir(), '.aws', name), text)
  }
  const boot = async () => {
    const srv = await startWebServer({ cwd: env.home, mode: 'default', port: 0, token: 't' })
    closers.push(srv.close)
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(srv.url + path, {
        method,
        headers: { authorization: 'Bearer t' },
        body: body && JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as any }
    }
  }

  it('are offered by the workbench, which uses them only when a person says so', async () => {
    aws('credentials', '[default]\naws_access_key_id = AKREAL\naws_secret_access_key = SKREAL\n')
    aws('config', '[default]\nregion = eu-west-1\n')
    expect(getDriver().id).toBe('aws:default') // the commands
    const call = await boot()
    expect(getDriver().id).toBe('sandbox')
    expect(getDriver('aws:default').id).toBe('aws:default')
    const { body } = await call('GET', '/api/state')
    expect(body.ambient).toEqual({
      suggestedName: 'aws-default',
      profile: 'default',
      provider: 'aws',
      region: 'eu-west-1',
    })
    expect(JSON.stringify(body)).not.toMatch(/AKREAL|SKREAL/)
    expect((await call('GET', '/api/buckets')).body.connectionId).toBe('sandbox')

    const { suggestedName } = body.ambient
    expect((await call('POST', '/api/connections/import', { suggestedName })).status).toBe(200)
    const after = (await call('GET', '/api/state')).body
    expect(after.ambient).toBeUndefined()
    expect(after.connections[0]).toMatchObject({
      id: 'aws-default',
      isDefault: true,
      credentialsFrom: 'aws:default',
    })
    expect(getDriver().id).toBe('aws-default')
    for (const close of closers.splice(0)) await close()
  })

  it('are referred to and not copied, so they can be renewed', async () => {
    const write = (n: number) =>
      aws(
        'credentials',
        `[work]\naws_access_key_id = AK${n}\naws_secret_access_key = SK${n}\naws_session_token = T${n}\n`,
      )
    write(1)
    importDiscoveredConnection(
      discoverAmbientConnections().find((c) => c.suggestedName === 'aws-work')!,
    )
    expect(JSON.stringify(readUserConfig().storageProfiles)).not.toMatch(/AK1|SK1|T1/)
    const driver = getDriver('aws-work') as any
    const now = async () => (await driver.client.config.credentials()).accessKeyId
    expect(await now()).toBe('AK1')
    const target = connectionTarget('aws-work')
    write(2)
    vi.useFakeTimers({ now: Date.now() + 2 * 60_000, toFake: ['Date'] })
    try {
      expect(await now()).toBe('AK2')
    } finally {
      vi.useRealTimers()
    }
    expect(getDriver('aws-work')).toBe(driver)
    expect(connectionTarget('aws-work')).toEqual(target)
    expect(resolveStorageProfile('aws-work').sessionToken).toBe('T2')
    // Nothing to sign with any more: the list still opens, and a request says what to do.
    aws('credentials', '')
    expect(listConnections()[0]).toMatchObject({ id: 'aws-work' })
    expect(connectionTarget('aws-work').account).toBe(target.account)
    expect(() => resolveStorageProfile('aws-work').accessKeyId).toThrow(/aws sso login/)
  })

  it('are found when a program gives them, without running it', () => {
    aws(
      'config',
      '[profile sso]\nsso_session = s\nsso_account_id = 1\nregion = us-west-2\n[sso-session s]\nsso_start_url = x\n[profile plain]\nregion = eu-west-1\n[profile own]\ncredential_process = x\nendpoint_url = http://127.0.0.1:9000\n',
    )
    expect(
      discoverAmbientConnections().map((c) => [
        c.suggestedName,
        c.provider,
        c.region,
        c.credentialsFrom,
      ]),
    ).toEqual([
      ['aws-sso', 'aws', 'us-west-2', 'aws:sso'],
      ['aws-own', 's3-compatible', 'us-east-1', 'aws:own'],
    ])
    expect(ambientConnection()).toBeUndefined()
    vi.stubEnv('AWS_PROFILE', 'sso')
    expect(ambientConnection()).toMatchObject({ profile: 'sso' })
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKENV')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'SKENV')
    expect(ambientConnection()).toEqual({
      suggestedName: 'aws-env',
      provider: 'aws',
      region: 'us-east-1',
      endpoint: undefined,
    })
  })

  it('the form asks for what is missing and takes an address without a scheme', async () => {
    const call = await boot()
    const form = { name: 'm', region: '', ...keys }
    for (const path of ['/api/connections/test', '/api/connections']) {
      for (const provider of ['minio', 'r2', 's3-compatible']) {
        const { status, body } = await call('POST', path, { ...form, provider })
        expect([status, body.error]).toEqual([400, expect.stringMatching(/address of the server/)])
      }
      const own = { ...form, provider: 'oss', endpoint: 'files.example.com' }
      const { status, body } = await call('POST', path, own)
      expect([status, body.error]).toEqual([400, expect.stringMatching(/default bucket/)])
    }
    handler = () => ({
      body: '<ListAllMyBucketsResult><Buckets><Bucket><Name>a</Name></Bucket></Buckets></ListAllMyBucketsResult>',
    })
    const typed = { ...form, provider: 'minio', endpoint: `127.0.0.1:${port}` }
    expect((await call('POST', '/api/connections/test', typed)).body).toMatchObject({ ok: true })
    expect((await call('POST', '/api/connections', typed)).status).toBe(200)
    expect((await call('GET', '/api/buckets?conn=m')).body.buckets).toMatchObject([{ name: 'a' }])
  })
})

describe('the start of an object', () => {
  beforeEach(() => {
    const real = dns.lookup
    vi.spyOn(dns, 'lookup').mockImplementation(((host: string, options: any, done: any) =>
      real(host === 'files.example.com' ? '127.0.0.1' : host, options, done)) as never)
  })
  const text = 'hello, world'
  const on = { defaultBucket: 'b-125', ...keys }
  const drivers = (): StorageDriver[] => [
    s3('minio', { endpoint }),
    new OssStorageDriver({
      name: 'o',
      provider: 'oss',
      ...on,
      region: 'cn-hangzhou',
      endpoint: `http://files.example.com:${port}`,
    }),
    new CosStorageDriver({ name: 'c', provider: 'cos', ...on, region: 'ap-guangzhou', endpoint }),
  ]

  it('comes with its size and etag in one request', async () => {
    handler = () => ({
      status: 206,
      body: text,
      headers: { 'content-range': 'bytes 0-11/12', 'content-type': 'text/plain', etag: '"v1"' },
    })
    for (const d of drivers()) {
      log = []
      const start = await d.getObjectStart!('b-125', 'a.txt', 12)
      expect(start).toMatchObject({ size: 12, etag: 'v1', contentType: 'text/plain' })
      expect(Buffer.from(start!.bytes).toString()).toBe(text)
      expect(log).toHaveLength(1)
      expect(log[0]!.headers.range).toBe('bytes=0-11')
      log = []
      const shown = await previewObject(d, 'b-125', 'a.txt')
      expect(shown).toMatchObject({ size: 12 })
      expect(log.map((r) => r.method)).toEqual(['GET'])
    }
  })

  it('of an empty object is asked for again without a range', async () => {
    handler = (r) =>
      r.method === 'HEAD'
        ? { headers: { 'content-length': '0', 'content-type': 'text/plain' } }
        : xmlError(416, 'InvalidRange')
    for (const d of drivers()) {
      expect(await d.getObjectStart!('b-125', 'empty.txt', 10)).toBeNull()
      expect(await previewObject(d, 'b-125', 'empty.txt')).toMatchObject({ size: 0 })
    }
  })
})
