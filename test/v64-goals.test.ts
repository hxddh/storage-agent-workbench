/** Ways around a goal that v63 left open. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, proposeChange, proposeGoal } from '../src/change/kernel.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { parseGoal } from '../src/goals/input.js'
import { contradiction } from '../src/goals/scope.js'
import { saveFacts, storeOf } from '../src/goals/store.js'
import { assertAllowed, loadDenyRules } from '../src/safety/policy.js'
import { type StorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { freshHome } from './helpers/home.js'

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
