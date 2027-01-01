/** What a goal leaves behind when it changes, and what it follows when a connection does. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readBucket } from '../src/change/config.js'
import {
  applyChange,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
} from '../src/change/kernel.js'
import type { Change, PlanStep } from '../src/change/types.js'
import { getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver, serializeS3LifecycleRule } from '../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView } from '../src/drivers/types.js'
import { parseGoal } from '../src/goals/input.js'
import { affected, judge, refreshOverview, storedFacts } from '../src/goals/overview.js'
import { listGoals, placeOf, recordTotals } from '../src/goals/store.js'
import { removeStorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { freshHome } from './helpers/home.js'

const DAY = 86_400_000
const proto = S3StorageDriver.prototype
let home: ReturnType<typeof freshHome>
let buckets: Map<string, BucketGovernance>
let objects: Map<string, Array<{ key: string; size: number; lastModified: string }>>

const rule = (r: Partial<LifecycleRuleView>): LifecycleRuleView => {
  const full = { id: 'r', status: 'Enabled' as const, prefix: '', ...r }
  return { ...full, raw: serializeS3LifecycleRule(full) }
}
const add = (name: string, g: Partial<BucketGovernance> = {}) =>
  buckets.set(name, {
    bucket: name,
    provider: 'aws',
    region: 'us-east-1',
    versioning: 'Disabled',
    encryption: 'AES256',
    ownership: 'ObjectWriter',
    acl: 'private',
    policy: null,
    publicAccessBlock: null,
    lifecycleRules: [],
    corsRules: [],
    incompleteMultiparts: [],
    ...g,
  })
const openTo = (name: string, what = '*') => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: '*',
      Action: 's3:GetObject',
      Resource: `arn:aws:s3:::${name}/${what}`,
    },
  ],
})
const _old = (key: string, days: number, size = 1000) => ({
  key,
  size,
  lastModified: new Date(Date.now() - days * DAY).toISOString(),
})

beforeEach(() => {
  home = freshHome()
  buckets = new Map()
  objects = new Map()
  upsertStorageProfile({
    name: 'prod',
    provider: 'aws',
    region: 'us-east-1',
    accessKeyId: 'AKIAAAAAAAAAAAAAAAAA',
    secretAccessKey: 's',
  })
  // There is no monitoring to ask.
  Object.assign(getDriver('prod'), { getBucketTotals: undefined })
  vi.spyOn(proto, 'listBuckets').mockImplementation(async () =>
    [...buckets.keys()].map((name) => ({ name })),
  )
  vi.spyOn(proto, 'getBucketGovernance').mockImplementation(async (b) =>
    structuredClone(buckets.get(b)!),
  )
  vi.spyOn(proto, 'putBucketLifecycle').mockImplementation(async (b, rules) => {
    buckets.get(b)!.lifecycleRules = rules.map((r) => rule({ ...r, raw: undefined }))
  })
  vi.spyOn(proto, 'putBucketPublicAccessBlock').mockImplementation(async (b, v) => {
    buckets.get(b)!.publicAccessBlock = v
  })
  vi.spyOn(proto, 'putBucketPolicy').mockImplementation(async (b, v) => {
    buckets.get(b)!.policy = v
  })
  vi.spyOn(proto, 'putBucketAcl').mockImplementation(async (b, v) => {
    buckets.get(b)!.acl = v
  })
  vi.spyOn(proto, 'listObjects').mockImplementation(async (b, o = {}) => ({
    bucket: b,
    prefix: o.prefix ?? '',
    folders: [],
    objects: (objects.get(b) ?? [])
      .filter((x) => x.key.startsWith(o.prefix ?? ''))
      .map((x) => ({ ...x, name: x.key, isFolder: false })),
    truncated: false,
  }))
})
afterEach(() => {
  vi.restoreAllMocks()
  home.cleanup()
})

const yes = (c: Change) => applyChange(c.id, { confirmed: true })
const setGoal = async (goal: object) => {
  await yes(proposeGoal({ spec: parseGoal(goal), actor: 'human' }))
  return listGoals().at(-1)!
}
const meet = (goal: string, ...names: string[]) =>
  proposePlan({
    goal: 'Meet it',
    actor: 'human',
    steps: (names.length > 0 ? names : ['']).map((bucket) => ({
      connectionId: bucket ? 'prod' : undefined,
      bucket,
      intent: { type: 'goal' as const, goal },
    })),
  })
const stepsOf = (c: Change): PlanStep[] => (c.op.kind === 'plan' ? c.op.steps : [])
const rulesOf = (b: string) => buckets.get(b)!.lifecycleRules
const change = (id: string, goal: object | null) =>
  proposeGoal({ id, spec: goal && parseGoal(goal), actor: 'human' })
const tidy = (c: Change) =>
  proposePlan({
    goal: 'Tidy up',
    actor: 'human',
    steps: [{ bucket: '', intent: { type: 'goal_leftovers', change: c.id } }],
  })
const logs = (days: number) => ({
  kind: 'retention',
  deleteAfterDays: days,
  prefixes: ['logs/'],
})
const second = (name: string) => {
  upsertStorageProfile({
    name,
    provider: 'aws',
    region: 'us-east-1',
    accessKeyId: 'AKIABBBBBBBBBBBBBBBB',
    secretAccessKey: 's2',
  })
  Object.assign(getDriver(name), { getBucketTotals: undefined })
}

describe('a goal that is loosened or removed', () => {
  it('says what goes on deleting, and sets it right in one go', async () => {
    add('a')
    add('b')
    const goal = await setGoal(logs(30))
    await yes(await meet(goal.id))
    const edit = change(goal.id, logs(90))
    expect(edit.op).toMatchObject({ kind: 'goal', leftovers: 2 })
    expect(edit.notes.join()).toContain('In 2 bucket(s) a rule')
    await yes(edit)
    expect(affected(listGoals()[0]!)).toMatchObject([{ status: 'met' }, { status: 'met' }])
    const plan = await yes(await tidy(edit))
    expect(plan.status).toBe('applied')
    expect(rulesOf('a')).toMatchObject([{ prefix: 'logs/', expirationDays: 90 }])
    expect(rulesOf('b')).toHaveLength(1)
  })

  it('removes the rules of a removed goal and no others', async () => {
    add('a', { lifecycleRules: [rule({ id: 'mine', prefix: 'tmp/', expirationDays: 30 })] })
    const goal = await setGoal(logs(30))
    await yes(await meet(goal.id))
    expect(rulesOf('a')).toHaveLength(2)
    const gone = await yes(change(goal.id, null))
    await yes(await tidy(gone))
    expect(rulesOf('a').map((r) => r.id)).toEqual(['mine'])
    await expect(tidy(gone)).rejects.toThrow(/left no rules/)
  })

  it('keeps what another goal still needs', async () => {
    add('a')
    const goal = await setGoal(logs(30))
    await yes(await meet(goal.id))
    await setGoal(logs(60))
    await yes(await tidy(await yes(change(goal.id, null))))
    expect(rulesOf('a')).toMatchObject([{ prefix: 'logs/', expirationDays: 60 }])
  })

  it('has nothing to tidy when it became stricter', async () => {
    add('a')
    const goal = await setGoal(logs(30))
    await yes(await meet(goal.id))
    expect(change(goal.id, logs(7)).op).not.toHaveProperty('leftovers')
  })
})

describe('going back', () => {
  it('undoes its own rule although other rules came later', async () => {
    for (const b of ['a', 'b']) add(b)
    const first = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const plan = await yes(await meet(first.id))
    const next = await setGoal(logs(30))
    await yes(await meet(next.id))
    const undo = await yes(await proposeUndo(plan.id, { actor: 'human', removeGoals: true }))
    expect(undo.status).toBe('applied')
    expect(rulesOf('a')).toMatchObject([{ prefix: 'logs/', expirationDays: 30 }])
    expect(listGoals().map((g) => g.id)).toEqual([next.id])
  })

  it('leaves out a bucket that is gone, in a plan and in its undo', async () => {
    for (const b of ['a', 'b', 'c']) add(b)
    const lose = () =>
      vi.mocked(proto.getBucketGovernance).mockImplementation(async (b) => {
        if (b === 'b') {
          throw Object.assign(new Error('The specified bucket does not exist'), {
            name: 'NoSuchBucket',
          })
        }
        return structuredClone(buckets.get(b)!)
      })
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const first = await yes(await meet(goal.id))
    lose()
    const undo = await proposeUndo(first.id, { actor: 'human', removeGoals: true })
    expect(stepsOf(undo)).toHaveLength(2)
    expect(undo.notes.join()).toContain('Not undone')
    vi.mocked(proto.getBucketGovernance).mockImplementation(async (b) =>
      structuredClone(buckets.get(b)!),
    )
    for (const b of ['a', 'b', 'c']) buckets.get(b)!.lifecycleRules = []
    await refreshOverview({ force: true })
    const again = await meet(goal.id)
    lose()
    const done = await yes(again)
    expect(stepsOf(done).map((s) => s.status)).toEqual(['applied', 'failed', 'applied'])
  })

  it('saves an exception only once the bucket went back', async () => {
    add('a')
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const plan = await yes(await meet(goal.id))
    const undo = await proposeUndo(plan.id, { actor: 'human', exception: 'legacy' })
    let during = -1
    vi.mocked(proto.putBucketLifecycle).mockImplementation(async (b, rules) => {
      during = listGoals()[0]!.exceptions.length
      buckets.get(b)!.lifecycleRules = rules.map((r) => rule({ ...r, raw: undefined }))
    })
    await yes(undo)
    expect([during, listGoals()[0]!.exceptions.length]).toEqual([0, 1])
  })
})

describe('a goal follows the bucket, not the name of the connection', () => {
  const on = {
    blockPublicAcls: true,
    ignorePublicAcls: true,
    blockPublicPolicy: true,
    restrictPublicBuckets: true,
  }
  const open = async (connectionId: string) => {
    const { versions } = await readBucket(getDriver(connectionId), 'a')
    return proposeChange({
      connectionId,
      bucket: 'a',
      actor: 'human',
      intent: {
        type: 'config',
        section: 'publicAccessBlock',
        value: {
          blockPublicAcls: false,
          ignorePublicAcls: false,
          blockPublicPolicy: false,
          restrictPublicBuckets: false,
        },
        baseVersion: versions.publicAccessBlock!,
      },
    })
  }

  it('guards a bucket through the connection that took the place of another', async () => {
    add('a', { publicAccessBlock: on })
    await setGoal({ kind: 'private', connections: ['prod'] })
    await refreshOverview({ force: true })
    second('prod-2027')
    removeStorageProfile('prod')
    await expect(open('prod-2027')).rejects.toMatchObject({ code: 'goal' })
    await refreshOverview({ force: true })
    expect(affected(listGoals()[0]!)).toMatchObject([{ bucket: 'a', status: 'met' }])
  })

  it('keeps an exception for a bucket through every connection to it', async () => {
    add('site', { policy: openTo('site') })
    const goal = await setGoal({
      kind: 'private',
      exceptions: [{ connection: 'prod', bucket: 'site', reason: 'website' }],
    })
    second('ci')
    removeStorageProfile('prod')
    await refreshOverview({ force: true })
    expect(judge(goal, storedFacts([goal])).map((x) => x.status)).toEqual(['exempt'])
  })

  it('never turns to the buckets of another account', async () => {
    add('a')
    const goal = await setGoal({ ...logs(30), prefixes: [], connections: ['prod'] })
    await refreshOverview({ force: true })
    second('personal')
    removeStorageProfile('prod')
    buckets.clear()
    add('photos')
    await refreshOverview({ force: true })
    expect(affected(goal).map((b) => b.bucket)).toEqual([])
    await expect(meet(goal.id)).rejects.toMatchObject({ code: 'noop' })
  })

  it('says so when the connection that took its place cannot be read', async () => {
    add('a')
    const goal = await setGoal({ ...logs(30), connections: ['prod'] })
    await refreshOverview({ force: true })
    second('prod-new')
    removeStorageProfile('prod')
    vi.mocked(proto.listBuckets).mockRejectedValue(new Error('denied'))
    await expect(meet(goal.id)).rejects.toThrow(/"prod-new" could not be read/)
  })

  it('does not follow a name to another store', async () => {
    add('a')
    await setGoal({ kind: 'private', connections: ['prod'] })
    upsertStorageProfile({
      name: 'other',
      provider: 's3-compatible',
      endpoint: 'https://s3.example.com',
      region: 'us-east-1',
      accessKeyId: 'AKIACCCCCCCCCCCCCCCC',
      secretAccessKey: 's',
    })
    removeStorageProfile('prod')
    await expect(open('other')).resolves.toMatchObject({ status: 'pending' })
  })
})

describe('a goal to keep objects', () => {
  it('says that a wider rule changes too, and keeps what another goal needs', async () => {
    add('a', { lifecycleRules: [rule({ id: 'all30', expirationDays: 30 })] })
    const keep = await setGoal({ kind: 'retention', keepDays: 365, prefixes: ['contracts/'] })
    await setGoal(logs(30))
    const plan = await meet(keep.id, 'a')
    expect(plan.notes.join()).toContain('is about more than this goal')
    await yes(plan)
    expect(rulesOf('a').map((r) => [r.prefix, r.expirationDays])).toEqual([
      ['', 365],
      ['logs/', 30],
    ])
  })
})

describe('a bucket in an account that blocks public access', () => {
  const ON = {
    blockPublicAcls: true,
    ignorePublicAcls: true,
    blockPublicPolicy: true,
    restrictPublicBuckets: true,
  }
  const status = async (g: Partial<BucketGovernance>) => {
    add('open', { policy: openTo('open'), ...g })
    const goal = await setGoal({ kind: 'private' })
    await refreshOverview()
    return judge(goal, storedFacts([goal]))[0]?.status
  }

  it('is private when the account blocks everything', async () => {
    expect(await status({ accountPublicAccessBlock: ON })).toBe('met')
  })

  it('is private when both together block everything', async () => {
    const off = { ...ON, blockPublicAcls: false, ignorePublicAcls: false, blockPublicPolicy: false }
    const own = { ...ON, restrictPublicBuckets: false }
    expect(await status({ publicAccessBlock: own, accountPublicAccessBlock: off })).toBe('met')
  })

  it('is public when neither does', async () => {
    expect(await status({ publicAccessBlock: null, accountPublicAccessBlock: null })).toBe('unmet')
  })
})

it('points at a rule of a person that the goal may have shortened', async () => {
  add('a', { lifecycleRules: [rule({ id: 'mine', prefix: 'logs/', expirationDays: 365 })] })
  const goal = await setGoal(logs(30))
  await yes(await meet(goal.id))
  expect(rulesOf('a').find((r) => r.id === 'mine')?.expirationDays).toBe(30)
  await refreshOverview({ force: true })
  expect(change(goal.id, null).notes.join()).toContain('a rule of your own does exactly')
})

it('leaves no rule behind that another goal asks for', async () => {
  add('a')
  const goal = await setGoal(logs(30))
  await setGoal({ ...logs(30), buckets: ['a'] })
  await yes(await meet(goal.id))
  await refreshOverview({ force: true })
  expect(change(goal.id, null).notes.join()).not.toContain('The next step is to remove it')
})

it('warns about the size of the place that gets the objects', async () => {
  add('src')
  add('dst')
  objects.set('src', [_old('big/x', 1, 50)])
  vi.spyOn(proto, 'statObject').mockImplementation(async (b, key) => {
    const o = (objects.get(b) ?? []).find((x) => x.key === key)
    if (!o) throw Object.assign(new Error('none'), { name: 'NotFound' })
    return { ...o, metadata: {}, tags: {} } as never
  })
  vi.spyOn(proto, 'getVersioning').mockResolvedValue('Disabled')
  await setGoal({ kind: 'capacity', maxBytes: 100 })
  for (const b of ['src', 'dst']) {
    recordTotals(placeOf('prod'), b, {
      totalBytes: 80,
      objectCount: 1,
      asOf: new Date().toISOString(),
      trend: [],
    } as never)
  }
  const move = (destBucket: string) =>
    proposeChange({
      connectionId: 'prod',
      bucket: 'src',
      actor: 'human',
      intent: { type: 'move', prefixes: ['big/'], destBucket, destPrefix: 'new/' },
    })
  expect((await move('dst')).notes.join()).toContain('After this, "dst" no longer meets')
  expect((await move('src')).notes.join()).not.toContain('no longer meets')
})
