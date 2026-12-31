/** Answers of real clouds that were read wrong: totals, access logs, lifecycle rules, links. */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { explainError } from '../src/drivers/errors.js'
import { bosTotals, tencentTotals } from '../src/drivers/monitoring.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { checkConnection } from '../src/engine/checkup.js'
import { recordTotals } from '../src/goals/store.js'
import { simulateStorageTransition } from '../src/storage/cost.js'
import { explainPresignedUrl, isLikelyPresignedUrl } from '../src/storage/presigned.js'
import { freshHome } from './helpers/home.js'

interface Seen {
  method: string
  path: string
  query: URLSearchParams
  body: string
  native: boolean
}
type Answer = { status?: number; body?: unknown }
let seen: Seen[] = []
let answer: (r: Seen) => Answer = () => ({})
let base = ''
const server = http.createServer((q, s) => {
  let body = ''
  q.on('data', (c) => {
    body += c
  })
  q.on('end', () => {
    const url = new URL(q.url!, 'http://x')
    const r = {
      method: q.method!,
      path: url.pathname,
      query: url.searchParams,
      body,
      native: /^bce-auth/.test(q.headers.authorization ?? ''),
    }
    seen.push(r)
    const a = answer(r)
    s.writeHead(a.status ?? 200)
    s.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}))
  })
})
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})
let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
  seen = []
})
afterEach(() => env.cleanup())

const keys = { accessKeyId: 'AK', secretAccessKey: 'SK' }
const now = new Date('2026-12-30T10:00:00Z')

describe('Tencent Cloud Monitor', () => {
  const midnight = Date.parse('2026-12-29T00:00:00+08:00') / 1000
  const names = Array.from({ length: 76 }, (_, i) => `b${i}-125`)
  const asked = (r: Seen) =>
    JSON.parse(r.body).Instances.map((i: any) => i.Dimensions[0].Value) as string[]
  const data = (r: Seen): Answer => {
    const metric = JSON.parse(r.body).MetricName
    return {
      body: {
        Response: {
          // Not in the order that was asked for.
          DataPoints: asked(r)
            .reverse()
            .map((b) => ({
              Dimensions: [
                { Name: 'appid', Value: '125' },
                { Name: 'bucket', Value: b },
              ],
              ...(metric === 'StdStorage' && b !== 'b3-125'
                ? { Timestamps: [midnight], Values: [Number(b.slice(1, -4)) + 0.3] }
                : { Timestamps: [], Values: [] }),
            })),
        },
      },
    }
  }
  const limited: Answer = {
    body: { Response: { Error: { Code: 'RequestLimitExceeded', Message: 'slow down' } } },
  }

  it('reads 76 buckets with 56 requests, in whole bytes that can be stored', async () => {
    answer = data
    const all = await tencentTotals(keys, names, { baseUrl: base, now })
    expect(seen).toHaveLength(56)
    expect(Math.max(...seen.map((r) => asked(r).length))).toBe(50)
    expect(all.get('b75-125')).toMatchObject({ totalBytes: Math.round(75.3 * 1024 ** 2) })
    expect(all.get('b3-125')).toBeInstanceOf(Error)
    const one = all.get('b0-125')
    if (!one || one instanceof Error) throw new Error('no totals')
    expect(() => recordTotals('sandbox', 'b', one)).not.toThrow()
  })

  it('waits when it is told to slow down', async () => {
    let refused = 0
    answer = (r) => (refused++ < 3 ? limited : data(r))
    const all = await tencentTotals(keys, ['b1-125'], { baseUrl: base, now })
    expect(all.get('b1-125')).toMatchObject({ totalBytes: Math.round(1.3 * 1024 ** 2) })
  })

  it('one bucket that is not accepted does not hide the others', async () => {
    answer = (r) =>
      asked(r).includes('b2-125')
        ? { body: { Response: { Error: { Code: 'InvalidParameterValue', Message: 'b2' } } } }
        : data(r)
    const all = await tencentTotals(keys, ['b1-125', 'b2-125'], { baseUrl: base, now })
    expect(all.get('b1-125')).toMatchObject({ totalBytes: Math.round(1.3 * 1024 ** 2) })
    expect(all.get('b2-125')).toBeInstanceOf(Error)
  })

  it('a part that fails does not hide the parts that did not', async () => {
    const down = { body: { Response: { Error: { Code: 'InternalError', Message: 'x' } } } }
    answer = (r) => (asked(r).includes('b55-125') ? down : data(r))
    const all = await tencentTotals(keys, names, { baseUrl: base, now })
    expect(all.get('b1-125')).toMatchObject({ totalBytes: Math.round(1.3 * 1024 ** 2) })
    expect(all.get('b55-125')).toBeInstanceOf(Error)
    expect(all.get('b60-125')).toBeInstanceOf(Error)
    answer = () => down
    await expect(tencentTotals(keys, names, { baseUrl: base, now })).rejects.toThrow()
  })
})

describe('Baidu BOS', () => {
  const bos = () =>
    new S3StorageDriver({ name: 'bos', provider: 'bos', region: 'bj', endpoint: base, ...keys })

  it('rounds the averages of a day and says that they are averages', async () => {
    answer = (r) => {
      const point = (average: number) => [{ average, timestamp: '2026-12-29T00:00:00Z' }]
      const of = (metric: string) =>
        metric === 'BucketSpaceUsedBytes'
          ? point(21665.049)
          : /ObjectCount$/.test(metric)
            ? point(7.0007)
            : []
      const { metricNames = [] } = r.body ? JSON.parse(r.body) : {}
      return {
        body: {
          success: true,
          code: 'OK',
          metrics: metricNames.map((metricName: string) => ({
            metricName,
            dimensions: [{ name: 'BucketId', value: 'b' }],
            dataPoints: of(metricName),
          })),
          dataPoints: of(r.path.split('/').at(-1)!),
        },
      }
    }
    const totals = (await bosTotals(keys, 'bj', 'u1', ['b'], { baseUrl: base, now })).get('b')
    if (!totals || totals instanceof Error) throw totals ?? new Error('no totals')
    expect(totals.totalBytes).toBe(21665)
    expect(Number.isInteger(totals.objectCount ?? 0)).toBe(true)
    expect(totals.notes?.join()).toMatch(/averages of the day/)
    expect(() => recordTotals('sandbox', 'b', totals)).not.toThrow()
  })

  const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>${body}`
  const missing = (code: string): Answer => ({
    status: 404,
    body: xml(`<Error><Code>${code}</Code></Error>`),
  })
  /** Everything but the section under test answers as an empty bucket does. */
  const governance = async (section: string, reply: (r: Seen) => Answer) => {
    answer = (r) => {
      if (r.query.has(section)) return reply(r)
      if (r.native) return { body: r.query.has('cors') ? { corsConfiguration: [] } : {} }
      return missing('NoSuchThing')
    }
    return bos().getBucketGovernance('b')
  }

  it.each([
    ['nothing at all', '', false],
    ['only a prolog', xml(''), false],
    ['its own JSON, off', { status: 'disabled' }, false],
    ['its own JSON, on', { status: 'enabled', targetBucket: 'logs', targetPrefix: 'x/' }, true],
    ['XML', xml('<BucketLoggingStatus/>'), false],
  ])('understands an access log answer of %s', async (_, body, on) => {
    const gov = await governance('logging', () => ({ body }))
    expect(gov.sectionErrors ?? {}).not.toHaveProperty('logging')
    expect(gov.loggingEnabled).toBe(on)
  })

  it('does not take a web page or an unknown answer for "no access log"', async () => {
    for (const body of ['<html>login</html>', { hello: 1 }]) {
      const gov = await governance('logging', () => ({ body }))
      expect(JSON.stringify(gov.unreadableSections)).toContain('logging')
    }
  })

  const refused: Answer = { status: 403, body: { code: 'AccessDenied', message: 'no' } }

  it('asks for lifecycle rules over S3 when its own API refuses', async () => {
    const none = await governance('lifecycle', (r) =>
      r.native ? refused : missing('NoSuchLifecycleConfiguration'),
    )
    expect(none.lifecycleRules).toEqual([])
    expect(JSON.stringify(none.unreadableSections ?? [])).not.toContain('lifecycle')
    const some = await governance('lifecycle', (r) =>
      r.native
        ? refused
        : {
            body: xml(
              '<LifecycleConfiguration><Rule><ID>r</ID><Status>Enabled</Status><Filter><Prefix>logs/</Prefix></Filter><Expiration><Days>30</Days></Expiration></Rule></LifecycleConfiguration>',
            ),
          },
    )
    expect(some.lifecycleRules).toMatchObject([
      { id: 'r', prefix: 'logs/', expirationDays: 30, status: 'Enabled' },
    ])
    // BOS has rules S3 cannot say, so what was read this way is never written back.
    await expect(bos().putBucketLifecycle!('b', some.lifecycleRules!)).rejects.toThrow(
      /only over S3/,
    )
    expect(seen.some((r) => r.method === 'PUT')).toBe(false)
  })

  it('stays unknown when both refuse', async () => {
    const gov = await governance('lifecycle', (r) =>
      r.native ? refused : { status: 403, body: xml('<Error><Code>AccessDenied</Code></Error>') },
    )
    expect(JSON.stringify(gov.unreadableSections)).toContain('lifecycle')
  })

  it('a checkup skips old versions only when none are kept', async () => {
    const check = async (versioning: string) => {
      answer = (r) => {
        if (r.query.has('versions')) {
          return { status: 400, body: xml('<Error><Code>InvalidRequest</Code></Error>') }
        }
        if (r.query.has('versioning')) {
          return { body: xml(`<VersioningConfiguration>${versioning}</VersioningConfiguration>`) }
        }
        return { body: xml('<ListBucketResult/>') }
      }
      const { items } = await checkConnection(bos(), 'b')
      return items.find((i) => i.what === 'List old versions')
    }
    expect(await check('')).toMatchObject({ result: 'skipped' })
    expect(await check('<Status>Enabled</Status>')).toMatchObject({ result: 'failed' })
  })
})

describe('links of Baidu BOS', () => {
  const link = (host: string, path: string, period: number | string, extra = '') =>
    `https://${host}/${path}?authorization=bce-auth-v1/ALTAKabcdefgh1234/2026-12-30T09:00:00Z/${period}/host/abcdef0123456789${extra}`

  it('finds bucket, region and time in every form of the address', () => {
    for (const url of [
      link('logs.bj.bcebos.com', 'a/b.txt', 7200),
      link('logs.s3.bj.bcebos.com', 'a/b.txt', 7200),
      link('bj.bcebos.com', 'logs/a/b.txt', 7200),
      link('s3.bj.bcebos.com', 'logs/a/b.txt', 7200),
      link('logs.bj.bcebos.com', 'a/b.txt', 7200).replace(
        /authorization=(.*)$/,
        (_, v) => `authorization=${encodeURIComponent(v)}`,
      ),
    ]) {
      expect(isLikelyPresignedUrl(url)).toBe(true)
      expect(explainPresignedUrl(url, now)).toMatchObject({
        valid: true,
        scheme: 'bos',
        bucket: 'logs',
        key: 'a/b.txt',
        region: 'bj',
        status: 'active',
        expiresAt: '2026-12-30T11:00:00.000Z',
        accessKeyPrefix: 'ALTA...1234',
      })
    }
  })

  it('tells an expired link from one that never expires', () => {
    const codes = (url: string) => explainPresignedUrl(url, now).issues.map((i) => i.code)
    expect(codes(link('b.bj.bcebos.com', 'k', 60))).toEqual(['URL_EXPIRED'])
    expect(codes(link('b.bj.bcebos.com', 'k', -1))).toEqual(['NEVER_EXPIRES'])
    expect(codes(link('b.bj.bcebos.com', 'k', 'x'))).toEqual(['MISSING_EXPIRY'])
    expect(codes('https://b.bj.bcebos.com/k?authorization=bce-auth-v1/AK')).toContain(
      'MISSING_SIGNATURE',
    )
  })
})

it('writes half a KiB as half a KiB', () => {
  const { warnings } = simulateStorageTransition({
    objectCount: 1000,
    avgObjectBytes: 512,
    fromTier: 'STANDARD',
    toTier: 'STANDARD_IA',
  })
  expect(warnings.join()).toContain('avg object (0.5 KiB)')
})

it('leaves the sockets of the OSS client out of its errors', () => {
  const raw =
    'connect ECONNREFUSED 127.0.0.1:1, GET http://127.0.0.1:1/?max-keys=1000 -1 (connected: false, keepalive socket: false, agent status: {"createSocketCount":1}, socketHandledRequests: 1, socketHandledResponses: 0)\nheaders: {}'
  expect((explainError(new Error(raw)) as Error).message).toBe('connect ECONNREFUSED 127.0.0.1:1')
})
