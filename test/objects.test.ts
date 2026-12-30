/** Finding objects: search, deleted objects, and whether a browser page may fetch them. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { BucketGovernance } from '../src/drivers/types.js'
import { probeCors } from '../src/engine/cors.js'
import { scanDeletedObjects } from '../src/engine/deleted.js'
import { searchBucketObjects } from '../src/engine/search.js'
import { bucketOf } from './helpers/bucket.js'

describe('search', () => {
  const files = { 'logs/a.txt': 'x', 'logs/b.txt': 'x', 'logs/c.txt': 'x', 'n/Only-Match.csv': 'x' }

  it.each([1, 2, 5])(
    'is truncated only when another match exists, page size %i',
    async (pageSize) => {
      const search = async (query: string, limit: number) => {
        const res = await searchBucketObjects(bucketOf(files, { pageSize }), 'b', { query, limit })
        return [res.objects.length, res.truncated]
      }
      expect(await search('only-match', 1)).toEqual([1, false])
      expect(await search('logs/', 2)).toEqual([2, true])
      expect(await search('logs/', 3)).toEqual([3, false])
      expect(await search('nothing', 1)).toEqual([0, false])
    },
  )

  it('says when it stopped before the end of the bucket', async () => {
    const early = await searchBucketObjects(bucketOf(files, { pageSize: 1 }), 'b', {
      query: 'only-match',
      maxPages: 2,
    })
    expect(early).toMatchObject({ objects: [], scanned: 2, truncated: true, complete: false })
    expect(early.searchedTo).toBe('logs/b.txt')
    expect(early.coverage).toMatch(/Not found in the part that was searched: 2 objects/)
    const capped = await searchBucketObjects(bucketOf(files), 'b', { query: 'only', maxScan: 2 })
    expect(capped).toMatchObject({ objects: [], truncated: true })
    const all = await searchBucketObjects(bucketOf(files), 'b', { query: 'nothing' })
    expect(all).toMatchObject({
      complete: true,
      coverage: 'All 4 objects in the bucket were searched.',
    })
  })
})

describe('deleted objects', () => {
  it('are found with the version a restore would bring back', async () => {
    const sandbox = new SandboxStorageDriver()
    const { deleted, truncated } = await scanDeletedObjects(sandbox, 'prod-datalake')
    expect(truncated).toBe(false)
    expect(deleted.map((d) => d.key).sort()).toEqual([
      'finance/2026-Q4-revenue-ledger.csv',
      'finance/2026-Q4-tax-export.json',
    ])
    for (const d of deleted) {
      expect(d.previousVersionId).toBeTruthy()
      expect(d.previousSize).toBeGreaterThan(0)
    }
    expect((await scanDeletedObjects(sandbox, 'prod-datalake', 'logs/')).deleted).toEqual([])
  })
})

describe('CORS probe', () => {
  const app = 'https://app.example.com'
  const withRules = (governance: Partial<BucketGovernance>) =>
    bucketOf({}, { over: { getBucketGovernance: async () => governance as BucketGovernance } })
  const driver = withRules({
    corsRules: [
      {
        id: 'uploads',
        allowedOrigins: ['https://*.example.com'],
        allowedMethods: ['GET', 'PUT'],
        allowedHeaders: ['content-*'],
      },
    ],
  })
  const probe = (origin: string, method: string, requestHeaders: string[] = []) =>
    probeCors(driver, 'b', { origin, method, requestHeaders })

  it('decides from the rules of the bucket', async () => {
    expect(await probe(app, 'put', ['Content-Type'])).toMatchObject({
      allowed: true,
      mode: 'rule-simulation',
    })
    for (const denied of [
      await probe(app, 'DELETE'),
      await probe('https://example.org', 'GET'),
      await probe('https://app.example.com.evil.org', 'GET'),
      await probe(app, 'GET', ['Authorization']),
    ]) {
      expect(denied.allowed).toBe(false)
      expect(denied.diagnosis).toMatch(/^Blocked/)
    }
  })

  it('suggests a rule for exactly this request', async () => {
    const { suggestedRule } = await probe('https://example.org', 'PUT', ['x-id'])
    expect(suggestedRule).toMatchObject({
      allowedOrigins: ['https://example.org'],
      allowedMethods: ['GET', 'HEAD', 'PUT'],
      allowedHeaders: ['x-id'],
    })
  })

  it('concludes nothing from rules it could not read', async () => {
    const unread = withRules({ corsRules: [], unreadableSections: ['cors'] })
    await expect(probeCors(unread, 'b', { origin: app })).rejects.toThrow(/could not be read/)
  })

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'file:///etc/passwd',
  ])('never contacts %s', async (url) => {
    await expect(probeCors(driver, 'b', { url, origin: app })).rejects.toThrow(/Blocked/)
  })

  it('sends a real preflight and does not follow redirects', async () => {
    const seen: Array<string | undefined> = []
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers['access-control-request-method']}`)
      if (req.url === '/moved') res.writeHead(302, { location: '/ok' })
      else {
        res.writeHead(204, {
          'access-control-allow-origin': app,
          'access-control-allow-methods': 'GET, PUT',
        })
      }
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const ok = await probeCors(driver, 'b', { url: `${base}/ok`, origin: app, method: 'PUT' })
      expect(ok).toMatchObject({ mode: 'live-http', status: 204, allowed: true })
      const moved = await probeCors(driver, 'b', { url: `${base}/moved`, origin: app })
      expect(moved).toMatchObject({ status: 302, allowed: false })
      expect(seen).toEqual(['OPTIONS /ok PUT', 'OPTIONS /moved GET'])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
