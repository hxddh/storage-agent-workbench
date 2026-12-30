/** Baidu BOS over its own API, and the connection check. */

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  fullyDescribed,
  parseSection,
  readBucket,
  sectionVersion,
  writeSection,
} from '../src/change/config.js'
import { resolveIntent } from '../src/change/resolve.js'
import { parseBosAcl } from '../src/drivers/bos.js'
import { bosTotals } from '../src/drivers/monitoring.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { checkConnection } from '../src/engine/checkup.js'
import { registerRuntimeSecret } from '../src/safety/redact.js'

interface Seen {
  method: string
  path: string
  query: URLSearchParams
  auth: string
  body: string
}
let seen: Seen[] = []
let answer: (r: Seen) => { status?: number; body: unknown } = () => ({ body: {} })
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
      auth: q.headers.authorization ?? '',
      body,
    }
    seen.push(r)
    const a = answer(r)
    s.writeHead(a.status ?? 200)
    s.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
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
beforeEach(() => {
  seen = []
})

const keys = { accessKeyId: 'AK', secretAccessKey: 'SK-long-enough-secret' }
const bos = () =>
  new S3StorageDriver({ name: 'b', provider: 'bos', region: 'bj', endpoint: base, ...keys })

const expire = {
  id: 'logs',
  status: 'enabled',
  resource: ['bkt/logs/*'],
  condition: { time: { dateGreaterThan: '$(lastModified)+P90D' } },
  action: { name: 'DeleteObject' },
}
const special = {
  id: 'tagged',
  status: 'enabled',
  resource: ['bkt/a/*', 'bkt/b/*'],
  condition: { time: { dateGreaterThan: '$(lastAccessed)+P30D' }, tag: { k: 'v' } },
  action: { name: 'Transition', storageClass: 'COLD' },
  not: { resource: ['bkt/a/keep/*'] },
}

/** A bucket that stores what is written to it. */
function store(rules: unknown[]) {
  const state: Record<string, unknown> = { lifecycle: rules.length ? { rule: rules } : undefined }
  answer = (r) => {
    const part = ['lifecycle', 'cors'].find((k) => r.query.has(k))
    if (!part) return { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' }
    if (r.method === 'PUT') state[part] = JSON.parse(r.body)
    if (r.method === 'DELETE') state[part] = undefined
    if (r.method !== 'GET') return { body: '' }
    const none = part === 'cors' ? 'NoSuchCORSConfiguration' : 'NoLifecycleConfiguration'
    return state[part] ? { body: state[part] } : { status: 404, body: { code: none } }
  }
  return state
}

describe('BOS settings', () => {
  it('keeps rules it does not fully understand exactly as they were', async () => {
    const state = store([expire, special])
    const driver = bos()
    const view = await readBucket(driver, 'bkt')
    expect(view.lifecycleRules).toMatchObject([
      { id: 'logs', prefix: 'logs/', expirationDays: 90 },
      { id: 'tagged', prefix: 'a/, b/', transitions: [{ storageClass: 'COLD' }] },
    ])
    expect(view.lifecycleRules.map(fullyDescribed)).toEqual([true, false])

    const current = { rules: view.lifecycleRules }
    const fields = view.lifecycleRules.map(({ raw: _raw, ...r }) => JSON.parse(JSON.stringify(r)))
    fields[0].expirationDays = 30
    const next = parseSection('lifecycle', { rules: fields }, current)
    await writeSection(driver, 'bkt', 'lifecycle', next)
    expect(state.lifecycle).toEqual({
      rule: [
        { ...expire, condition: { time: { dateGreaterThan: '$(lastModified)+P30D' } } },
        special,
      ],
    })
    fields[1].prefix = 'a/'
    expect(() => parseSection('lifecycle', { rules: fields }, current)).toThrow(/would be lost/)
    expect(
      seen.every((r) => r.auth.startsWith('bce-auth-v1/AK/') || !r.query.has('lifecycle')),
    ).toBe(true)
  })

  it('refuses a rule BOS cannot hold when it is proposed, not when it is applied', async () => {
    store([])
    const propose = (rule: object) =>
      resolveIntent(
        {
          type: 'config',
          baseVersion: sectionVersion('lifecycle', { rules: [] }),
          section: 'lifecycle',
          value: { rules: [{ status: 'Enabled', ...rule }] },
        } as never,
        { driver: bos(), bucket: 'bkt' } as never,
      )
    await expect(
      propose({ id: 'two', prefix: 'x/', expirationDays: 9, abortIncompleteMultipartDays: 7 }),
    ).rejects.toThrow(/exactly one thing/)
    expect(seen.some((r) => r.method === 'PUT')).toBe(false)
  })

  it('writes and removes CORS rules, and does not touch ones with unknown fields', async () => {
    const state = store([])
    const driver = bos()
    const rule = { allowedOrigins: ['https://a'], allowedMethods: ['GET'], exposeHeaders: ['ETag'] }
    await writeSection(driver, 'bkt', 'cors', [rule])
    expect(state.cors).toEqual({
      corsConfiguration: [
        { allowedOrigins: ['https://a'], allowedMethods: ['GET'], allowedExposeHeaders: ['ETag'] },
      ],
    })
    expect((await readBucket(driver, 'bkt')).corsRules).toMatchObject([rule])
    state.cors = { corsConfiguration: [{ allowedOrigins: ['*'], allowedMethods: ['GET'], new: 1 }] }
    const view = await readBucket(driver, 'bkt')
    expect(view.unreadableSections).toContain('cors')
    expect(view.versions.cors).toBeUndefined()
    await writeSection(driver, 'bkt', 'cors', [])
    expect(state.cors).toBeUndefined()
  })
})

describe('BOS totals', () => {
  const now = new Date('2026-12-30T12:00:00Z')
  const point = (average: number) => ({ average, timestamp: '2026-12-29T00:00:00Z' })
  const ask = (names: string[]) => bosTotals(keys, 'bj', 'acct', names, { baseUrl: base, now })

  it('asks for 100 buckets at once', async () => {
    const names = Array.from({ length: 150 }, (_, i) => `b${i}`)
    answer = (r) => {
      const { dimensions } = JSON.parse(r.body)
      return {
        body: {
          metrics: dimensions.flatMap((d: any) => [
            { metricName: 'BucketSpaceUsedBytes', dimensions: d, dataPoints: [point(8)] },
            { metricName: 'BucketObjectCount', dimensions: d, dataPoints: [point(2)] },
          ]),
        },
      }
    }
    const all = await ask(names)
    expect(seen).toHaveLength(2)
    expect(all.size).toBe(150)
    expect(all.get('b149')).toMatchObject({ totalBytes: 8, objectCount: 2 })
  })

  it.each([
    ['refuses the shared request', () => ({ status: 404, body: { code: 'NotFound' } })],
    ['answers it without values', () => ({ body: { metrics: [] } })],
  ])('asks one by one when Baidu %s', async (_name, batch) => {
    answer = (r) => {
      if (r.method === 'POST') return batch()
      if (r.query.get('dimensions') === 'BucketId:bad') return { status: 403, body: { code: 'X' } }
      return { body: { dataPoints: r.path.endsWith('/BucketSpaceUsedBytes') ? [point(5)] : [] } }
    }
    const all = await ask(['good', 'bad'])
    expect(all.get('good')).toMatchObject({ totalBytes: 5 })
    expect(String(all.get('bad'))).toMatch(/Baidu Cloud Monitor failed: X/)
  })
})

describe('connection check', () => {
  it('finds nothing broken in the sandbox', async () => {
    const report = await checkConnection(new SandboxStorageDriver() as StorageDriver)
    expect(report.items.filter((i) => i.result === 'failed')).toEqual([])
    expect(report.items.length).toBeGreaterThan(10)
  })

  it('shows what the provider said, without keys and names', async () => {
    answer = (r) => {
      if (r.path === '/') {
        return {
          body: '<ListAllMyBucketsResult><Owner><ID>o</ID></Owner><Buckets><Bucket><Name>secret-project</Name></Bucket></Buckets></ListAllMyBucketsResult>',
        }
      }
      if (r.query.has('lifecycle')) {
        return {
          status: 403,
          body: { code: 'AccessDenied', message: 'secret-project: no, SK-long-enough-secret' },
        }
      }
      return {
        status: 403,
        body: '<Error><Code>AccessDenied</Code><Message>Access Denied.</Message></Error>',
      }
    }
    registerRuntimeSecret(keys.secretAccessKey)
    const report = await checkConnection(bos())
    const item = (what: string) => report.items.find((i) => i.what === what)
    expect(item('List buckets')).toMatchObject({ result: 'ok', detail: '1 found' })
    expect(item('Lifecycle rules')).toMatchObject({ result: 'failed' })
    expect(item('Lifecycle rules')!.detail).toMatch(/HTTP 403 · AccessDenied · <bucket>: no/)
    expect(item('Bucket policy')).toMatchObject({ result: 'unsupported' })
    expect(JSON.stringify(report)).not.toMatch(/secret-project|SK-long-enough-secret/)
  })
})

describe('ACL', () => {
  const owner = { id: 'o' }
  const acl = (...accessControlList: unknown[]) => parseBosAcl({ owner, accessControlList })
  const mine = { grantee: [{ id: 'o' }], permission: ['FULL_CONTROL'] }
  it('sees custom rules that are open to everyone', () => {
    expect(acl(mine)).toEqual({ acl: 'private', hasMore: false })
    const all = [{ id: '*' }]
    expect(acl(mine, { grantee: all, permission: ['READ'] }).acl).toBe('public-read')
    expect(acl(mine, { grantee: all, permission: ['PutObject'] }).acl).toBe('public-read-write')
    const part = { grantee: all, permission: ['GetObject'], resource: ['b/site/*'] }
    expect(acl(mine, part)).toEqual({ acl: 'public-read', hasMore: true })
    expect(acl(mine, { ...part, effect: 'Deny' })).toEqual({ acl: 'custom', hasMore: true })
    expect(acl({ grantee: [{ id: 'x' }], permission: ['READ'] }).acl).toBe('custom')
  })
  it('does not guess when the answer looks different', () => {
    expect(() => parseBosAcl({ owner })).toThrow(/unknown form/)
    expect(() => acl({ grantee: 'x', permission: ['READ'] })).toThrow(/unknown form/)
  })
})
