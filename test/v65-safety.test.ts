/** What v64 got wrong about data, limits and what may be read. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, proposeChange, proposeGoal, proposePlan } from '../src/change/kernel.js'
import { resolveIntent } from '../src/change/resolve.js'
import { parseBosAcl } from '../src/drivers/bos.js'
import { proxyFetch } from '../src/drivers/proxy.js'
import { getDriver } from '../src/drivers/registry.js'
import { probeCors } from '../src/engine/cors.js'
import { searchBucketObjects } from '../src/engine/search.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { assertGoalsKept } from '../src/goals/guard.js'
import { parseGoal } from '../src/goals/input.js'
import { keepFacts, keyOf, placeOf, recordTotals, saveFacts } from '../src/goals/store.js'
import { PermissionGate } from '../src/safety/policy.js'
import { redactSecrets, registerRuntimeSecret } from '../src/safety/redact.js'
import { getDb } from '../src/state/db.js'
import {
  appendSessionMessage,
  createSession,
  getSessionsDir,
  loadSession,
  type StorageProfile,
  upsertStorageProfile,
} from '../src/state/files.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { bucketOf } from './helpers/bucket.js'
import { freshHome } from './helpers/home.js'
import { type S3Server, startS3Server } from './helpers/s3-server.js'

let home: ReturnType<typeof freshHome>
let work = ''
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sagent-work-'))
  home = freshHome()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  home.cleanup()
  rmSync(work, { recursive: true, force: true })
})

const connect = (name: string, more: Partial<StorageProfile> = {}) =>
  upsertStorageProfile({
    name,
    provider: 's3-compatible',
    region: 'us-east-1',
    accessKeyId: `AK-${name}`,
    secretAccessKey: 'SK',
    forcePathStyle: true,
    ...more,
  })
const setGoal = async (goal: object) => {
  const change = proposeGoal({ spec: parseGoal(goal), actor: 'human' })
  await applyChange(change.id, { confirmed: true })
}

describe('through two connections', () => {
  let server: S3Server
  let far: S3Server
  beforeEach(async () => {
    server = await startS3Server()
    far = await startS3Server()
    connect('one', { endpoint: server.endpoint })
    connect('two', { endpoint: server.endpoint })
    // The same server under a name that does not show it.
    connect('alias', { endpoint: server.endpoint.replace('127.0.0.1', 'localhost') })
    connect('far', { endpoint: far.endpoint })
    server.buckets.set('b', new Map([['a.txt', Buffer.from('only copy')]]))
    far.buckets.set('b', new Map())
  })
  afterEach(() => {
    server.close()
    far.close()
  })
  const move = (dest: string, copy: object = { type: 'copy', keys: ['a.txt'] }) =>
    proposePlan({
      goal: 'move',
      actor: 'human',
      steps: [
        {
          connectionId: 'one',
          bucket: 'b',
          intent: { ...copy, destConnectionId: dest, destBucket: 'b' } as never,
        },
        { connectionId: 'one', bucket: 'b', intent: { type: 'delete', items: [{ key: 'a.txt' }] } },
      ],
    })

  it.each(['two', 'alias'])('never moves an object onto itself (%s)', async (dest) => {
    await expect(move(dest)).rejects.toThrow(/the only copy/)
    await expect(move(dest, { type: 'sync', prefix: '' })).rejects.toThrow(/only copy|overlap/)
    expect(server.buckets.get('b')!.has('a.txt')).toBe(true)
  })

  it('moves to another store, without a warning about what is not there', async () => {
    const plan = await move('far')
    const done = await applyChange(plan.id, { confirmed: true })
    expect(done).toMatchObject({ status: 'applied' })
    expect(server.buckets.get('b')!.has('a.txt')).toBe(false)
    expect(far.buckets.get('b')!.get('a.txt')?.toString()).toBe('only copy')
  })

  const measure = (name: string, asOf: string, totalBytes = 500) => {
    const totals = { source: 't', asOf, totalBytes, classes: [], trend: [], notes: [] }
    recordTotals(placeOf(name), 'b', totals)
    const provider = getDriver(name).provider
    saveFacts({ place: keyOf(name), connection: name, bucket: 'b', provider, totals })
  }
  const upload = async (connectionId: string, key: string) => {
    const intent = { type: 'put' as const, key, size: 400 }
    const change = await proposeChange({ connectionId, bucket: 'b', intent, actor: 'human' })
    const data = Buffer.alloc(400)
    return applyChange(change.id, { confirmed: true, body: { data, length: 400, maxBytes: 1e6 } })
  }

  it('counts against the size that another connection measured', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000, connections: ['one'] })
    measure('one', new Date(Date.now() - 60_000).toISOString())
    expect((await upload('two', 'x')).status).toBe('applied')
    await expect(upload('two', 'y')).rejects.toMatchObject({ code: 'goal' })
    await expect(upload('one', 'z')).rejects.toMatchObject({ code: 'goal' })
  })

  it('takes size and time from the same measurement', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000, connections: ['o1'] })
    // Two addresses of one region: the same buckets, each with a history of its own.
    for (const [name, host] of [
      ['o1', 'oss-cn-hangzhou'],
      ['o2', 'oss-cn-hangzhou-internal'],
    ] as const) {
      const endpoint = `https://${host}.aliyuncs.com`
      connect(name, { provider: 'oss', region: 'oss-cn-hangzhou', endpoint })
    }
    const day = new Date().toISOString().slice(0, 10)
    measure('o1', `${day}T00:10:00.000Z`, 100)
    measure('o2', `${day}T00:40:00.000Z`, 950)
    const step = (connectionId: string) => ({
      connectionId,
      bucket: 'b',
      provider: 'oss' as const,
      risks: [],
      op: { kind: 'put', key: 'k', size: 200, destEtag: null },
    })
    for (const id of ['o1', 'o2']) {
      await expect(assertGoalsKept([step(id)] as never)).rejects.toMatchObject({ code: 'goal' })
    }
  })

  it('fills up a replica that holds some of the objects already', async () => {
    const object = (key: string) => ({
      key,
      name: key,
      size: 3,
      etag: key,
      lastModified: '2026-01-01T00:00:00.000Z',
      isFolder: false,
    })
    const fake = (id: string, keys: string[]) =>
      ({
        id,
        provider: 's3-compatible',
        listObjects: async () => ({ folders: [], objects: keys.map(object), truncated: false }),
        getVersioning: async () => 'Enabled',
      }) as never
    const sync = (destBucket: string, there: string[]) =>
      resolveIntent(
        { type: 'sync', prefix: '', destPrefix: '', destConnectionId: 'far', destBucket },
        {
          driver: fake('one', ['old', 'new']),
          bucket: 'b',
          connect: () => fake('far', there),
        } as never,
      )
    for (const dest of ['b', 'replica']) {
      const { op } = await sync(dest, ['new'])
      expect(op).toMatchObject({ items: [{ key: 'old' }] })
    }
    await expect(sync('b', ['old', 'new'])).rejects.toThrow(/only copy/)
    await expect(sync('b-abc-s3alias', ['old', 'new'])).rejects.toThrow(/only copy/)
  })

  it('finds a new bucket of another connection before a goal is judged', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 300, connections: ['one'], buckets: ['b*'] })
    vi.useFakeTimers({ toFake: ['Date'] })
    keepFacts(keyOf('one'), ['old'])
    vi.setSystemTime(Date.now() + 120_000)
    await expect(upload('two', 'x')).rejects.toMatchObject({ code: 'goal' })
  })
})

it('stops a delete that can no longer be undone', async () => {
  const driver = getDriver('sandbox')
  const { objects } = await driver.listObjects('prod-datalake', { delimiter: '', maxKeys: 1 })
  const { key } = objects[0]!
  const change = await proposeChange({
    connectionId: 'sandbox',
    bucket: 'prod-datalake',
    intent: { type: 'delete', items: [{ key }] },
    actor: 'human',
  })
  vi.spyOn(driver, 'getVersioning').mockResolvedValue('Suspended')
  const done = await applyChange(change.id, { confirmed: true }).catch((e) => e)
  expect(JSON.stringify([done.status ?? done.code, done.receipt?.error ?? done.message])).toMatch(
    /conflict.*no longer keeps versions/,
  )
  expect(await driver.statObject('prod-datalake', key)).toMatchObject({ key })
})

describe('a local table', () => {
  const read = (cwd: string, path: string, askRead?: never) =>
    inspectStorage({ operation: 'inspect_local_table', format: 'delta', path } as never, {
      cwd,
      askRead,
    })
  it('is read only where the agent may read', async () => {
    const cwd = join(work, 'project')
    const outside = join(work, 'outside')
    for (const d of [cwd, join(cwd, 't'), outside]) mkdirSync(d, { recursive: true })
    await expect(read(cwd, 't')).resolves.toBeDefined()
    await expect(read(cwd, '../outside')).rejects.toThrow(/outside the folder/)
    await expect(read(cwd, process.env.SAGENT_HOME!)).rejects.toThrow(/private state/)
    const asked = vi.fn(async () => {})
    await read(cwd, '../outside', asked as never)
    expect(asked).toHaveBeenCalledOnce()
  })

  it('is covered by a rule for its full path, however the path is written', () => {
    const cwd = join(work, 'project')
    mkdirSync(join(work, 'restricted'), { recursive: true })
    mkdirSync(cwd)
    const rule = join(work, 'restricted').replace(/[\\.]/g, '\\$&')
    writeFileSync(join(process.env.SAGENT_HOME!, 'policy.json'), JSON.stringify({ deny: [rule] }))
    const gate = new PermissionGate('default')
    for (const path of ['../restricted', './../restricted/', join(work, 'restricted', 'x')]) {
      expect(() => gate.assertAllowed('read_file', { path }, cwd), path).toThrow(/deny rule/)
    }
    expect(() => gate.assertAllowed('read_file', { path: 'ok' }, cwd)).not.toThrow()
  })
})

it('hides what makes a temporary link of any cloud work', () => {
  const links = [
    'https://b.oss-cn-x.aliyuncs.com/k?x-oss-security-token=TOKTOKTOK&x-oss-signature=SIGSIGSIG',
    'https://b.oss-cn-x.aliyuncs.com/k?OSSAccessKeyId=id&security-token=TOKTOKTOK&Signature=SIGSIGSIG',
    'https://b.cos.x.myqcloud.com/k?q-ak=id&q-signature=SIGSIGSIG&x-cos-security-token=TOKTOKTOK',
    'https://bj.bcebos.com/b/k?authorization=SIGSIGSIG&x-bce-security-token=TOKTOKTOK',
  ]
  for (const link of links) {
    expect(redactSecrets(link), link).not.toMatch(/SIGSIG|TOKTOK/)
    expect(redactSecrets(link)).toContain('/k?')
  }
  registerRuntimeSecret('ab/cd+ef=ghij')
  expect(redactSecrets(`x=${encodeURIComponent('ab/cd+ef=ghij')}`)).not.toContain('cd%2Bef')
  expect(redactSecrets('via http://user:hunter22@proxy:3128 failed')).toBe(
    'via http://user:[REDACTED]@proxy:3128 failed',
  )
  expect(redactSecrets('s3://bucket/a:b and me@example.com')).toBe(
    's3://bucket/a:b and me@example.com',
  )
})

describe('SQL on CSV', () => {
  const ask = (text: string, sql: string) =>
    queryCloudObjectSql(bucketOf({ 'a.csv': text }), 'b', 'a.csv', sql)
  it('compares numbers as numbers next to words for "no value"', async () => {
    const csv = 'id,n\n1,99\n2,1000\n3,NULL\n4,N/A\n'
    const r = await ask(csv, 'SELECT MAX(n) m, AVG(n) a, COUNT(n) c FROM data')
    expect(r.rows).toEqual([{ m: 1000, a: 549.5, c: 2 }])
    expect(r.notes.join()).toContain('2 times "NULL"')
    expect((await ask(csv, 'SELECT id FROM data WHERE n > 100')).rows).toEqual([{ id: 2 }])
  })
  it('does not take the space of a separator for a part of the value', async () => {
    const csv = 'n, m, name\n1, 99, Al\n2, 1000, Bob\n'
    const r = await ask(csv, "SELECT MAX(m) m, SUM(name = 'Bob') b FROM data")
    expect(r.rows).toEqual([{ m: 1000, b: 1 }])
  })
  it('leaves words alone', async () => {
    const r = await ask('c\nNA\nEU\n', 'SELECT c FROM data')
    expect(r.rows).toEqual([{ c: 'NA' }, { c: 'EU' }])
    expect(r.notes).toEqual([])
  })
})

it('continues a conversation whose last tool result was lost', () => {
  const { meta } = createSession('/', 'x')
  const call = (id: string) => ({
    type: 'tool-call' as const,
    toolCallId: id,
    toolName: 't',
    input: {},
  })
  const said: ModelMessage[] = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [call('1'), call('2')] },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: '1',
          toolName: 't',
          output: { type: 'text', value: 'x' },
        },
      ],
    },
    { role: 'assistant', content: [call('3')] },
  ]
  for (const m of said) appendSessionMessage(meta.id, m)
  const { messages } = loadSession(meta.id)!
  expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool'])
  const ids = messages.flatMap((m) =>
    m.role === 'tool' ? m.content.map((p) => 'toolCallId' in p && p.toolCallId) : [],
  )
  expect(ids).toEqual(['1', '2', '3'])
})

it('finds a name however its accents are stored', async () => {
  const driver = bucketOf({ ['café.txt'.normalize('NFD')]: 'x' })
  const found = await searchBucketObjects(driver, 'b', { query: 'café'.normalize('NFC') })
  expect(found.objects).toHaveLength(1)
})

it('says which part of a CORS answer does not fit', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(null, {
      headers: {
        'access-control-allow-origin': 'https://x.com',
        'access-control-allow-methods': 'GET',
      },
    }),
  )
  connect('real')
  const r = await probeCors(getDriver('real'), 'b', {
    url: 'https://example.com/a',
    origin: 'https://x.com',
    method: 'PUT',
  })
  expect(r).toMatchObject({ allowed: false })
  expect(r.diagnosis).toContain('method PUT is not allowed, only GET')
})

it('reads the ACL of BOS from its name when there is no list', () => {
  expect(parseBosAcl({ canned: 'public-read' })).toEqual({ acl: 'public-read', hasMore: false })
  expect(parseBosAcl({ canned: 'private' })).toEqual({ acl: 'private', hasMore: false })
  expect(() => parseBosAcl({})).toThrow(/unknown form/)
})

it('sends requests to monitoring through the proxy, and names an IPv6 host correctly', async () => {
  const seen: string[] = []
  const proxy = createServer()
  proxy.on('connect', (req, socket) => {
    seen.push(req.url!)
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)
  try {
    await expect(proxyFetch('https://monitor.example/')).rejects.toThrow(/refused/)
    await expect(proxyFetch('https://[2001:db8::1]/')).rejects.toThrow(/refused/)
    expect(seen).toEqual(['monitor.example:443', '[2001:db8::1]:443'])
  } finally {
    vi.unstubAllEnvs()
    proxy.close()
  }
})

it.skipIf(process.platform === 'win32')('keeps its own folders private', () => {
  expect(statSync(getSessionsDir()).mode & 0o777).toBe(0o700)
  const own = join(work, 'h')
  mkdirSync(join(own, '.storage-agent'), { recursive: true })
  chmodSync(join(own, '.storage-agent'), 0o755)
  vi.stubEnv('SAGENT_HOME', '')
  vi.stubEnv('HOME', own)
  try {
    getDb()
    expect(statSync(join(own, '.storage-agent')).mode & 0o777).toBe(0o700)
  } finally {
    vi.unstubAllEnvs()
    getDb()
  }
})
