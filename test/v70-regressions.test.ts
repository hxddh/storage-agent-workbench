/** What v69 broke: each of these worked in v68. */
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, proposeChange, proposeUndo } from '../src/change/kernel.js'
import { claimChange, getChange, keepAlive } from '../src/change/store.js'
import type { Change, Intent } from '../src/change/types.js'
import { tencentTotals } from '../src/drivers/monitoring.js'
import { clearDriverCache } from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView } from '../src/drivers/types.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { ExactNumber, parseJsonExact } from '../src/engine/tabular.js'
import { parseGoal } from '../src/goals/input.js'
import { judge, refreshOverview, rereadBuckets, storedFacts } from '../src/goals/overview.js'
import { PermissionGate } from '../src/safety/policy.js'
import { redactSecrets } from '../src/safety/redact.js'
import { type StorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { ScanCache } from '../src/web/scan-cache.js'
import { bucketOf } from './helpers/bucket.js'
import { freshHome } from './helpers/home.js'
import { type S3Server, startS3Server } from './helpers/s3-server.js'

const proto = S3StorageDriver.prototype
let home: ReturnType<typeof freshHome>
let server: S3Server
const connect = (name: string, more: Partial<StorageProfile> = {}) =>
  upsertStorageProfile({
    name,
    provider: 's3-compatible',
    region: 'us-east-1',
    accessKeyId: `AK-${name}`,
    secretAccessKey: 'SK',
    forcePathStyle: true,
    endpoint: server.endpoint,
    ...more,
  })
beforeEach(async () => {
  home = freshHome()
  server = await startS3Server()
  connect('one')
  server.buckets.set('b', new Map([['a.txt', Buffer.from('a')]]))
  server.buckets.set('other', new Map())
  vi.spyOn(proto, 'getObjectAcl').mockResolvedValue(null)
})
afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  home.cleanup()
})

const ask = (intent: Intent) =>
  proposeChange({ connectionId: 'one', bucket: 'b', actor: 'human', intent })
const yes = (c: Change) => applyChange(c.id, { confirmed: true })
const keys = () => [...server.buckets.get('b')!.keys()].sort()
const rename: Intent = { type: 'move', keys: ['a.txt'], destBucket: 'b', destKey: 'n.txt' }
const copyTo = (destPrefix: string): Intent => ({
  type: 'copy',
  keys: ['a.txt'],
  destBucket: 'other',
  destPrefix,
})
/** The object may go, and then the answer says that it was refused. */
const refuseDelete = (message: string, gone: boolean) => {
  const real = proto.deleteObjects
  vi.spyOn(proto, 'deleteObjects').mockImplementation(async function (
    this: S3StorageDriver,
    bucket,
    items,
  ) {
    if (gone)
      await real.call(
        this,
        bucket,
        items.map(({ key }) => ({ key })),
      )
    return { deleted: 0, items: [], errors: items.map(({ key }) => ({ key, message })) }
  })
}

describe('changes', () => {
  it('can be undone after the access key was renewed', async () => {
    const done = await yes(await ask(rename))
    connect('one', { accessKeyId: 'AK-NEW' })
    clearDriverCache()
    const undo = await yes(await proposeUndo(done.id, { actor: 'human' }))
    expect(undo.status).toBe('applied')
    expect(keys()).toEqual(['a.txt'])
  })

  it('look at the object when a delete was refused, because its first answer can be lost', async () => {
    refuseDelete('PreconditionFailed: changed', true)
    const done = await yes(await ask(rename))
    expect(done).toMatchObject({ status: 'applied', receipt: { moved: [{ key: 'n.txt' }] } })
    expect(keys()).toEqual(['n.txt'])
    const gone = await yes(await ask({ type: 'delete', items: [{ key: 'n.txt' }] }))
    expect(gone.status).toBe('applied')
  })

  it('still say so when a delete was really refused', async () => {
    refuseDelete('AccessDenied: no', false)
    const done = await yes(await ask(rename))
    expect(done.status).toBe('failed')
    expect(done.receipt?.problems[0]?.message).toContain('both are there')
    expect(keys()).toEqual(['a.txt', 'n.txt'])
  })

  it('copy one object to two places at once', async () => {
    const [a, b] = [await ask(copyTo('x/')), await ask(copyTo('y/'))]
    const again = await ask(copyTo('x/'))
    const real = proto.copyObject
    let go = () => {}
    const held = new Promise<void>((resolve) => {
      go = resolve
    })
    vi.spyOn(proto, 'copyObject').mockImplementation(async function (
      this: S3StorageDriver,
      ...args
    ) {
      await held
      return real.apply(this, args)
    })
    const both = [yes(a), yes(b)]
    await vi.waitFor(() => expect(getChange(b.id)!.status).toBe('applying'))
    await expect(yes(again)).rejects.toThrow(/right now/)
    go()
    for (const c of await Promise.all(both)) expect(c.status).toBe('applied')
  })

  it('go on after the computer slept', async () => {
    const c = await ask(copyTo('x/'))
    claimChange(c.id)
    const stop = keepAlive(c.id)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20 * 60_000)
    expect(getChange(c.id)!.status).toBe('applying')
    stop()
    expect(getChange(c.id)!.status).toBe('interrupted')
  })
})

it.each(['one', 'two'])('a bucket fixed through "%s" meets its goal', async (via) => {
  connect('two')
  let lifecycleRules: LifecycleRuleView[] = []
  vi.spyOn(proto, 'getBucketGovernance').mockImplementation(
    async (bucket) =>
      ({ bucket, policy: null, corsRules: [], lifecycleRules }) as unknown as BucketGovernance,
  )
  const goal = parseGoal({ kind: 'cleanup', uploadsDays: 7, buckets: ['b'] })
  const status = () => judge(goal, storedFacts([goal])).map((r) => r.status)
  await refreshOverview({ force: true, goals: [goal] })
  expect(status()).toEqual(['unmet'])
  const reread = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await rereadBuckets([{ connection: via, bucket: 'b' }])
  }
  lifecycleRules = [{ id: 'r', status: 'Enabled', prefix: '', abortIncompleteMultipartDays: 7 }]
  await reread()
  expect(status()).toEqual(['met'])
  lifecycleRules = []
  await reread()
  expect(status()).toEqual(['unmet'])
})

it('a deny rule follows another name of the same account, not another account', () => {
  const aws = { provider: 'aws', endpoint: undefined, forcePathStyle: undefined } as const
  connect('prod', { ...aws, accessKeyId: 'AKPROD' })
  connect('same', { ...aws, accessKeyId: 'AKPROD', region: 'eu-west-1' })
  connect('dev', { ...aws, accessKeyId: 'AKDEV' })
  writeFileSync(
    join(home.home, 'policy.json'),
    JSON.stringify({ deny: ['propose_change .*"connection":"prod"'] }),
  )
  const gate = new PermissionGate('default')
  const change = (connection: string) => () =>
    gate.assertAllowed('propose_change', { steps: [{ connection, bucket: 'x', type: 'delete' }] })
  expect(change('prod')).toThrow(/deny rule/)
  expect(change('same')).toThrow(/deny rule/)
  expect(change('dev')).not.toThrow()
})

it('a running scan goes on when something else changes, and nobody new joins it', async () => {
  const cache = new ScanCache()
  const ends: Array<(n: number) => void> = []
  const read = () =>
    cache.get(
      'k',
      { force: false, res: new EventEmitter() as never },
      (signal) =>
        new Promise<number>((resolve, reject) => {
          ends.push(resolve)
          signal.addEventListener('abort', () => reject(signal.reason))
        }),
    )
  const first = read()
  cache.clear()
  const second = read()
  expect(ends).toHaveLength(2)
  ends[0]!(1)
  ends[1]!(2)
  expect((await first).value).toBe(1)
  expect((await second).value).toBe(2)
})

describe('numbers in JSON', () => {
  it('are ordinary when a program wrote a double in full', async () => {
    const text = '{"v":0.1234567890123456}\n{"v":31.230416123456788}\n{"v":0.10000000000000001}'
    const res = await queryCloudObjectSql(
      bucketOf({ 'f.jsonl': text }),
      'b',
      'f.jsonl',
      'SELECT * FROM data',
    )
    expect(res.columns).toEqual(['v'])
    expect(res.notes).toEqual([])
    for (const t of [
      '0.0',
      '-0.0',
      '1.5e3',
      '1.7976931348623157e308',
      '5e-324',
      '1.0000000000000000',
    ])
      expect(parseJsonExact(`[${t},1234567890.12345]`), t).toEqual([Number(t), 1234567890.12345])
  })

  it('stay exact when a double would round them', () => {
    for (const t of ['0.12345678901234567', '1234567890123456.78', '9007199254740993', '1e400'])
      expect(parseJsonExact(`[${t}]`), t).toEqual([new ExactNumber(t)])
  })
})

it('hides secrets in settings, and leaves code and prose alone', () => {
  const plain = [
    'function f(token: string) {}',
    'password: required field',
    'token: string',
    'password: required',
    'Continuation token: 1ueGcxLPRx1Tr',
    'max_token: 4096000',
    'secret: rotate every 90 days',
    'const token = getToken2()',
  ]
  for (const line of plain) expect(redactSecrets(line)).toBe(line)
  for (const line of [
    'db_password: hunter22xyz',
    '  api_key: "abcd1234efgh"',
    'export token=abcd1234efgh # note',
    'DB_PASSWORD=hunter-two',
    '- client_secret: ab12cd34ef56',
    'PASSWORD: hunter-two',
    'dsn: Server=db;Password=hunter22xyz;Port=1',
  ])
    expect(redactSecrets(`a: 1\n${line}\nb: 2`), line).toMatch(/^a: 1\n.*\[REDACTED\].*\nb: 2$/)
})

it('takes no longer than it should to look for secrets in a long text', () => {
  const started = performance.now()
  for (const part of [
    'token',
    'token=',
    'token=a1',
    'token=abcd1234(',
    'a1=',
    'token: a1#',
    ' token=',
  ])
    for (const end of ['', '(', '\n']) redactSecrets(part.repeat(40_000) + end)
  expect(performance.now() - started).toBeLessThan(3000)
})

it('Tencent Cloud: one storage class that cannot be read is an error, not a smaller total', async () => {
  const seconds = Math.floor(Date.now() / 86_400_000) * 86_400 - 86_400
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { MetricName, Instances } = JSON.parse(String(init!.body))
    const Response_ = /^Arc/i.test(MetricName)
      ? { Error: { Code: 'InternalError', Message: 'busy' } }
      : {
          DataPoints: Instances.map((i: { Dimensions: unknown }) => ({
            Dimensions: i.Dimensions,
            Timestamps: [seconds],
            Values: [100],
          })),
        }
    return new Response(JSON.stringify({ Response: Response_ }))
  })
  const asked = tencentTotals({ accessKeyId: 'a', secretAccessKey: 'b' }, ['b-125'])
  await expect(asked).rejects.toThrow(/busy/)
})
