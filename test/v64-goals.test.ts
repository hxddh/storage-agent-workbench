/** Ways around a goal that v63 left open. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, proposeChange, proposeGoal, proposePlan } from '../src/change/kernel.js'
import { getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { parseGoal } from '../src/goals/input.js'
import { contradiction } from '../src/goals/scope.js'
import { recordTotals, saveFacts, storeOf } from '../src/goals/store.js'
import { assertAllowed, loadDenyRules } from '../src/safety/policy.js'
import { type StorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { freshHome } from './helpers/home.js'
import { type S3Server, startS3Server } from './helpers/s3-server.js'

const connect = (name: string, more: Partial<StorageProfile> = {}) =>
  upsertStorageProfile({
    name,
    provider: 'aws',
    region: 'us-east-1',
    accessKeyId: `AK-${name}`,
    secretAccessKey: 'SK',
    ...more,
  })
const setGoal = async (goal: object) => {
  const change = proposeGoal({ spec: parseGoal(goal), actor: 'human' })
  await applyChange(change.id, { confirmed: true })
  return change
}

let home: ReturnType<typeof freshHome>
beforeEach(() => {
  home = freshHome()
})
afterEach(() => {
  vi.restoreAllMocks()
  home.cleanup()
})

describe('a size limit', () => {
  let server: S3Server
  beforeEach(async () => {
    server = await startS3Server()
    server.buckets.set('b', new Map())
    connect('own', { provider: 's3-compatible', endpoint: server.endpoint, forcePathStyle: true })
  })
  afterEach(() => server.close())
  const upload = async (key: string, size: number) => {
    const change = await proposeChange({
      connectionId: 'own',
      bucket: 'b',
      intent: { type: 'put', key, size },
      actor: 'human',
    })
    const data = Buffer.alloc(size)
    return applyChange(change.id, { confirmed: true, body: { data, length: size, maxBytes: 1e6 } })
  }

  it('counts what was uploaded since the provider measured the bucket', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    const first = await upload('one', 900)
    expect(first.status).toBe('applied')
    expect(first.notes.join()).toContain('is not known')
    await expect(upload('two', 900)).rejects.toMatchObject({ code: 'goal' })
    expect((await upload('two', 90)).status).toBe('applied')
    await expect(upload('three', 90)).rejects.toMatchObject({ code: 'goal' })
  })

  it('starts again from a newer measurement', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    await upload('one', 900)
    const driver = getDriver('own')
    const asOf = new Date(Date.now() + 1000).toISOString()
    const totals = { source: 't', asOf, totalBytes: 100, classes: [], trend: [], notes: [] }
    const { placeOf, keyOf } = await import('../src/goals/store.js')
    recordTotals(placeOf('own'), 'b', totals)
    saveFacts({
      place: keyOf('own'),
      connection: 'own',
      bucket: 'b',
      provider: driver.provider,
      totals,
    })
    const next = await upload('two', 800)
    expect(next.status).toBe('applied')
    expect(next.notes).toEqual([])
  })

  it('gives back only what was really deleted, also when most of a batch failed', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    await upload('one', 900)
    const keys = Array.from({ length: 250 }, (_, i) => `old-${i}`)
    for (const key of keys) server.buckets.get('b')!.set(key, Buffer.alloc(10))
    const gone = await proposeChange({
      connectionId: 'own',
      bucket: 'b',
      intent: { type: 'delete', items: keys.map((key) => ({ key })) },
      actor: 'human',
    })
    vi.spyOn(S3StorageDriver.prototype, 'deleteObjects').mockResolvedValue({
      deleted: 1,
      items: [{ key: keys[0]! }],
      errors: keys.slice(1).map((key) => ({ key, message: 'denied' })),
    } as never)
    const change = await applyChange(gone.id, { confirmed: true })
    expect(change).toMatchObject({ status: 'partial', receipt: { problemsTotal: 249 } })
    await expect(upload('more', 500)).rejects.toMatchObject({ code: 'goal' })
    await expect(upload('small', 110)).resolves.toBeDefined()
  })

  it('gives back what a permanent delete freed', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    await upload('one', 900)
    const gone = await proposeChange({
      connectionId: 'own',
      bucket: 'b',
      intent: { type: 'delete', items: [{ key: 'one' }] },
      actor: 'human',
    })
    // The small server has no delete, so only the plan is checked: delete first, then copy.
    expect(gone.op).toMatchObject({ kind: 'delete', items: [{ size: 900 }] })
    server.buckets.set('from', new Map([['x', Buffer.alloc(800)]]))
    const steps = [
      { connectionId: 'own', bucket: 'b', intent: { type: 'delete', items: [{ key: 'one' }] } },
      {
        connectionId: 'own',
        bucket: 'from',
        intent: { type: 'copy', keys: ['x'], destBucket: 'b' },
      },
    ] as const
    await expect(
      proposePlan({ goal: 'swap', actor: 'human', steps: structuredClone(steps) as never }),
    ).resolves.toMatchObject({ status: 'pending' })
    await expect(
      proposePlan({ goal: 'swap', actor: 'human', steps: [structuredClone(steps[1])] as never }),
    ).rejects.toMatchObject({ code: 'goal' })
  })
})

describe('another connection to the same store', () => {
  const young = () => {
    vi.spyOn(S3StorageDriver.prototype, 'statObject').mockResolvedValue({
      key: 'k',
      size: 1,
      etag: 'e',
      lastModified: new Date().toISOString(),
      metadata: {},
    } as never)
    vi.spyOn(S3StorageDriver.prototype, 'getBucketGovernance').mockResolvedValue({
      bucket: 'prod-1',
      provider: 'aws',
      region: 'us-east-1',
      versioning: 'Disabled',
      lifecycleRules: [],
      corsRules: [],
      incompleteMultiparts: [],
    } as never)
  }
  const del = () =>
    proposeChange({
      connectionId: 'second',
      bucket: 'prod-1',
      intent: { type: 'delete', items: [{ key: 'k' }] },
      actor: 'human',
    })

  it.each([[['prod-*']], [[]]])('is held to a goal about buckets %j', async (buckets) => {
    connect('prod')
    connect('second')
    young()
    await setGoal({ kind: 'retention', keepDays: 30, connections: ['prod'], buckets })
    await expect(del()).rejects.toMatchObject({ code: 'goal' })
  })

  it('is free when the bucket is known not to belong to the named connection', async () => {
    connect('prod')
    connect('second')
    young()
    const { keyOf } = await import('../src/goals/store.js')
    saveFacts({ place: keyOf('prod'), connection: 'prod', bucket: 'other', provider: 'aws' })
    await setGoal({ kind: 'retention', keepDays: 30, connections: ['prod'] })
    await expect(del()).resolves.toMatchObject({ status: 'pending' })
  })

  it('is free when the named connection was listed and has no bucket', async () => {
    connect('prod')
    connect('second')
    young()
    const { keepFacts, keyOf } = await import('../src/goals/store.js')
    keepFacts(keyOf('prod'), [])
    await setGoal({ kind: 'retention', keepDays: 30, connections: ['prod'] })
    await expect(del()).resolves.toMatchObject({ status: 'pending' })
  })

  it('that was never listed excuses nobody else', async () => {
    connect('unlisted')
    connect('second')
    young()
    await setGoal({
      kind: 'retention',
      keepDays: 30,
      exceptions: [{ connection: 'unlisted', bucket: '*', reason: 'r' }],
    })
    await expect(del()).rejects.toMatchObject({ code: 'goal' })
  })
})

describe('which connections share bucket names', () => {
  const store = (more: Partial<StorageProfile>) => {
    connect('x', more)
    return storeOf('x')
  }
  it('keeps the clouds of AWS and other hosts apart', () => {
    const aws = store({})
    expect(store({ region: 'eu-west-1' })).toBe(aws)
    expect(store({ endpoint: 'https://s3.eu-west-1.amazonaws.com' })).toBe(aws)
    const others = [
      store({ region: 'cn-north-1' }),
      store({ region: 'us-gov-west-1' }),
      store({ endpoint: 'https://s3.corp.example' }),
      store({ endpoint: 'https://amazonaws.com.evil.example' }),
    ]
    expect(new Set([aws, ...others]).size).toBe(5)
    expect(
      store({ region: 'cn-north-1', endpoint: 'https://s3.cn-north-1.amazonaws.com.cn' }),
    ).toBe(others[0])
  })
  it('is one store for every region of OSS', () => {
    const a = store({ provider: 'oss', region: 'oss-cn-hangzhou' })
    const endpoint = 'https://oss-cn-beijing-internal.aliyuncs.com'
    expect(store({ provider: 'oss', region: 'oss-cn-beijing', endpoint })).toBe(a)
  })
})

describe('goals that contradict each other before any bucket is known', () => {
  const keep = (more: object = {}) => parseGoal({ kind: 'retention', keepDays: 365, ...more })
  const gone = (more: object = {}) => parseGoal({ kind: 'retention', deleteAfterDays: 7, ...more })
  const except = (bucket: string, more: object = {}) => ({
    exceptions: [{ bucket, reason: 'r', ...more }],
  })
  it.each([
    ['all and a pattern', keep(), gone({ buckets: ['logs-*'] }), true],
    ['a pattern and a name', keep({ buckets: ['logs-*'] }), gone({ buckets: ['LOGS-a'] }), true],
    ['two names', keep({ buckets: ['a'] }), gone({ buckets: ['b'] }), false],
    ['patterns that only cross', keep({ buckets: ['a*'] }), gone({ buckets: ['*b'] }), false],
    ['two connections', keep({ connections: ['x'] }), gone({ connections: ['y'] }), false],
    ['one connection', keep({ connections: ['x'] }), gone({ connections: ['X'] }), true],
    ['the demo is not "all"', keep(), gone({ connections: ['sandbox'] }), false],
    ['other folders', keep({ prefixes: ['a/'] }), gone({ prefixes: ['b/'] }), false],
    ['an exception', keep(except('logs-*')), gone({ buckets: ['logs-*'] }), false],
    ['an exception for less', keep(except('logs-1')), gone({ buckets: ['logs-*'] }), true],
    [
      'an exception for one connection',
      keep(except('logs-*', { connection: 'x' })),
      gone({ buckets: ['logs-*'] }),
      true,
    ],
    [
      'one exception for each connection',
      keep({
        connections: ['x', 'y'],
        exceptions: ['x', 'y'].map((connection) => ({ connection, bucket: 'logs', reason: 'r' })),
      }),
      gone({ connections: ['x', 'y'], buckets: ['logs'] }),
      false,
    ],
    [
      'an exception for the folder',
      keep(except('*', { prefix: 'tmp/' })),
      gone({ prefixes: ['tmp/'] }),
      false,
    ],
  ])('%s', (_name, a, b, want) => {
    expect(contradiction(a, b)).toBe(want)
    expect(contradiction(b, a)).toBe(want)
  })
  it('refuses the second one', async () => {
    await setGoal({ kind: 'retention', keepDays: 365 })
    expect(() =>
      proposeGoal({
        spec: parseGoal({ kind: 'retention', deleteAfterDays: 7, buckets: ['logs-*'] }),
        actor: 'human',
      }),
    ).toThrow(/at the same time/)
  })
})

describe('policy.json and goals', () => {
  const allowed = (rule: string, input: unknown) => {
    writeFileSync(join(home.home, 'policy.json'), JSON.stringify({ deny: [rule] }))
    try {
      assertAllowed(loadDenyRules(), 'propose_goal', input)
      return true
    } catch {
      return false
    }
  }
  it('sees which connection and buckets a goal is about, also when only its id is given', async () => {
    connect('prod')
    connect('test')
    const { op } = await setGoal({ kind: 'private', connections: ['prod'], buckets: ['pay'] })
    const goalId = op.kind === 'goal' ? op.after!.id : ''
    for (const rule of ['"connection":"prod"', 'propose_goal.*"pay"']) {
      expect(allowed(rule, { goalId, remove: true }), rule).toBe(false)
      expect(allowed(rule, { goalId, kind: 'private', buckets: ['x'] }), rule).toBe(false)
    }
    // No connection named: all of them.
    expect(allowed('"connection":"prod"', { kind: 'private' })).toBe(false)
    expect(allowed('"connection":"prod"', { kind: 'private', connections: ['PROD'] })).toBe(false)
    expect(allowed('"connection":"prod"', { kind: 'private', connections: ['test'] })).toBe(true)
  })
})
