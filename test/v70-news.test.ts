/** What happened to the buckets since the person last looked, and what can be done about it. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChange, proposeChange, proposeGoal, proposePlan } from '../src/change/kernel.js'
import { saveChange } from '../src/change/store.js'
import type { Change, ConfigSection } from '../src/change/types.js'
import { clearDriverCache, getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver, serializeS3LifecycleRule } from '../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView } from '../src/drivers/types.js'
import { parseGoal } from '../src/goals/input.js'
import { acceptNews, effectsOf, news } from '../src/goals/news.js'
import { overview, refreshOverview } from '../src/goals/overview.js'
import { factsOf, keyOf, placeOf, recordTotals, saveFacts } from '../src/goals/store.js'
import { PermissionGate } from '../src/safety/policy.js'
import { getDb } from '../src/state/db.js'
import { removeStorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { freshHome } from './helpers/home.js'

const DAY = 86_400_000
const GIB = 1024 ** 3
const proto = S3StorageDriver.prototype
let home: ReturnType<typeof freshHome>
let buckets: Map<string, BucketGovernance>
let sizes: Map<string, { bytes: number; asOf: string }>

const rule = (r: Partial<LifecycleRuleView>): LifecycleRuleView => {
  const full = { id: 'r', status: 'Enabled' as const, prefix: '', ...r }
  return { ...full, raw: serializeS3LifecycleRule(full) }
}
const closed = {
  blockPublicAcls: true,
  ignorePublicAcls: true,
  blockPublicPolicy: true,
  restrictPublicBuckets: true,
}
const add = (name: string, g: Partial<BucketGovernance> = {}) =>
  buckets.set(name, {
    bucket: name,
    provider: 'aws',
    region: 'us-east-1',
    versioning: 'Enabled',
    encryption: 'AES256',
    ownership: 'BucketOwnerEnforced',
    acl: 'private',
    policy: null,
    publicAccessBlock: closed,
    accountPublicAccessBlock: null,
    lifecycleRules: [],
    corsRules: [],
    incompleteMultiparts: [],
    ...g,
  })
const openTo = (name: string) => ({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: '*',
      Action: 's3:GetObject',
      Resource: `arn:aws:s3:::${name}/*`,
    },
  ],
})
const connect = (name: string, accessKeyId: string) => {
  upsertStorageProfile({
    name,
    provider: 'aws',
    region: 'us-east-1',
    accessKeyId,
    secretAccessKey: 's',
  })
  Object.assign(getDriver(name), {
    getBucketTotals: async (b: string) => {
      const s = sizes.get(b)
      if (!s) throw new Error('no monitoring')
      return {
        totalBytes: s.bytes,
        objectCount: 1,
        classes: [{ storageClass: 'STANDARD', bytes: s.bytes }],
        trend: [],
        asOf: s.asOf,
        source: 'test',
      }
    },
  })
}

beforeEach(() => {
  home = freshHome()
  buckets = new Map()
  sizes = new Map()
  connect('prod', 'AKIAAAAAAAAAAAAAAAAA')
  vi.spyOn(proto, 'listBuckets').mockImplementation(async () =>
    [...buckets.keys()].map((name) => ({ name })),
  )
  vi.spyOn(proto, 'getBucketGovernance').mockImplementation(async (b) =>
    structuredClone(buckets.get(b)!),
  )
  vi.spyOn(proto, 'getVersioning').mockResolvedValue('Enabled')
  vi.spyOn(proto, 'putBucketLifecycle').mockImplementation(async (b, rules) => {
    buckets.get(b)!.lifecycleRules = rules.map((r) => rule({ ...r, raw: undefined }))
  })
  vi.spyOn(proto, 'putBucketPublicAccessBlock').mockImplementation(async (b, v) => {
    buckets.get(b)!.publicAccessBlock = v
  })
  vi.spyOn(proto, 'putBucketPolicy').mockImplementation(async (b, v) => {
    buckets.get(b)!.policy = v
  })
  vi.spyOn(proto, 'listObjects').mockImplementation(async (b, o = {}) => ({
    bucket: b,
    prefix: o.prefix ?? '',
    folders: [],
    objects: [],
    truncated: false,
  }))
})
afterEach(() => {
  vi.restoreAllMocks()
  home.cleanup()
})

const look = async () => {
  await refreshOverview({ force: true, everything: true })
  return news()
}
const texts = (list = news()) =>
  list.map((n) => `${n.bucket}: ${n.items.map((i) => i.text).join(' ')}`)
const yes = (c: Change) => applyChange(c.id, { confirmed: true })
const putBack = (bucket: string, ...sections: ConfigSection[]) =>
  proposePlan({
    goal: 'As it was',
    actor: 'human',
    steps: sections.map((section) => ({
      connectionId: 'prod',
      bucket,
      intent: { type: 'put_back' as const, section },
    })),
  })
const addRule = (bucket: string, r: Partial<LifecycleRuleView>) =>
  proposeChange({
    connectionId: 'prod',
    bucket,
    actor: 'human',
    intent: {
      type: 'fix',
      fix: 'add_noncurrent_expiration_rule',
      days: r.noncurrentExpirationDays,
    },
  })

describe('settings that were changed somewhere else', () => {
  it('says that everything will be deleted, without any goal, and puts it back', async () => {
    add('a', { lifecycleRules: [rule({ id: 'old', prefix: 'tmp/', expirationDays: 30 })] })
    add('b')
    expect(await look()).toEqual([])
    const before = structuredClone(buckets.get('a')!.lifecycleRules)
    buckets.get('a')!.lifecycleRules.push(rule({ id: 'wipe', expirationDays: 1 }))

    const [n, ...more] = await look()
    expect(more).toEqual([])
    expect(n).toMatchObject({ bucket: 'a', urgent: true, back: ['lifecycle'] })
    expect(texts()[0]).toContain('WHOLE bucket expire after 1 days')

    const back = await putBack('a', 'lifecycle')
    expect((await yes(back)).status).toBe('applied')
    expect(buckets.get('a')!.lifecycleRules).toEqual(before)
    expect(news()).toEqual([])
    expect(await look()).toEqual([])
  })

  it('goes away by itself when somebody else puts it back', async () => {
    add('a')
    await look()
    buckets.get('a')!.publicAccessBlock = null
    expect(await look()).toHaveLength(1)
    buckets.get('a')!.publicAccessBlock = closed
    expect(await look()).toEqual([])
  })

  it('tells public from almost public', async () => {
    add('a')
    add('b')
    await look()
    buckets.get('a')!.policy = openTo('a')
    Object.assign(buckets.get('b')!, { policy: openTo('b'), publicAccessBlock: null })
    const found = await look()
    expect(found.map((n) => [n.bucket, n.publicNow, n.urgent])).toEqual([
      ['b', true, true],
      ['a', undefined, false],
    ])
    expect(found[0]!.back.sort()).toEqual(['policy', 'publicAccessBlock'])
    expect(texts(found)[0]).toContain('Anyone can read something in this bucket now.')
    expect(texts(found)[1]).toContain('Block Public Access stops it')
    await yes(await putBack('b', 'publicAccessBlock', 'policy'))
    expect(buckets.get('b')).toMatchObject({ policy: null, publicAccessBlock: closed })
    expect((await look()).map((n) => n.bucket)).toEqual(['a'])
  })

  it('takes a setting that could not be read for no change', async () => {
    add('a', { publicAccessBlock: null, accountPublicAccessBlock: closed, policy: openTo('a') })
    await look()
    const own = buckets.get('a')!
    buckets.set('a', {
      ...own,
      policy: null,
      accountPublicAccessBlock: undefined,
      unreadableSections: ['policy', 'lifecycle'],
    })
    expect(await look()).toEqual([])
    buckets.set('a', { ...own, accountPublicAccessBlock: null })
    expect((await look())[0]).toMatchObject({ publicNow: true, back: [] })
  })

  it('notices that versioning is off, a rule is gone, or data goes later', async () => {
    add('a', { lifecycleRules: [rule({ id: 'x', expirationDays: 30 })] })
    add('b', { lifecycleRules: [rule({ id: 'x', expirationDays: 30 })] })
    add('c')
    await look()
    buckets.get('a')!.lifecycleRules = []
    buckets.get('b')!.lifecycleRules = [rule({ id: 'x', expirationDays: 90 })]
    buckets.get('c')!.versioning = 'Suspended'
    const found = await look()
    expect(texts(found)).toEqual([
      'c: Versioning is off now, so what is overwritten or deleted cannot be restored.',
      'a: The lifecycle rule "x" is gone or turned off.',
      'b: The lifecycle rules were changed.',
    ])
    expect(found[0]!.back).toEqual([])
  })

  it('accepts only what the person saw', async () => {
    add('a')
    await look()
    buckets.get('a')!.publicAccessBlock = null
    const [seen] = await look()
    buckets.get('a')!.versioning = 'Suspended'
    await look()
    acceptNews([seen!])
    expect(news()).toHaveLength(1)
    acceptNews(news())
    expect(await look()).toEqual([])
  })
})

describe('what must not get lost', () => {
  it('another connection to the bucket does not take a warning away', async () => {
    add('a')
    await look()
    Object.assign(buckets.get('a')!, { policy: openTo('a'), publicAccessBlock: null })
    add('fresh')
    expect(await look()).toHaveLength(2)
    connect('two', 'AKIAFFFFFFFFFFFFFFFF')
    const found = await look()
    expect(found.map((n) => [n.bucket, n.urgent])).toEqual([
      ['a', true],
      ['fresh', false],
    ])
    acceptNews(found)
    expect(await look()).toEqual([])
  })

  it('accepting holds for a connection that was read before the change', async () => {
    add('a')
    connect('two', 'AKIAGGGGGGGGGGGGGGGG')
    await look()
    buckets.get('a')!.publicAccessBlock = null
    const place = keyOf('two')
    const before = factsOf(place, 'a')!
    await look()
    // As if this connection had not been read again yet.
    saveFacts(before)
    acceptNews(news())
    expect(news()).toEqual([])
    expect(await look()).toEqual([])
  })

  it('what got better is the new state, so that losing it is news', async () => {
    add('v', { versioning: 'Disabled' })
    add('p', { policy: openTo('p'), publicAccessBlock: null })
    await look()
    buckets.get('v')!.versioning = 'Enabled'
    buckets.get('p')!.accountPublicAccessBlock = closed
    expect(await look()).toEqual([])
    buckets.get('v')!.versioning = 'Suspended'
    buckets.get('p')!.accountPublicAccessBlock = null
    expect((await look()).map((n) => [n.bucket, n.urgent])).toEqual([
      ['p', true],
      ['v', true],
    ])
  })

  it('the same words about another policy are not accepted', async () => {
    const shared = (account: string) => ({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: `arn:aws:iam::${account}:root` },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::a/*',
        },
      ],
    })
    add('a')
    await look()
    buckets.get('a')!.policy = shared('111111111111')
    const first = await look()
    buckets.get('a')!.policy = shared('999999999999')
    const second = await look()
    expect(texts(second)).toEqual(texts(first))
    acceptNews(first)
    expect(news()).toHaveLength(1)
  })

  it('grants to others and ACLs that count again are told', async () => {
    add('a', { ownership: 'ObjectWriter' })
    add('b')
    await look()
    buckets.get('a')!.aclHasMore = true
    buckets.get('b')!.ownership = 'ObjectWriter'
    const found = await look()
    expect(texts(found)).toEqual([
      'a: The bucket ACL was changed.',
      'b: ACLs count in this bucket again.',
    ])
    expect(found.flatMap((n) => n.back)).toEqual([])
  })
})

describe('what is done here', () => {
  it('puts back first, and then adds what else was asked', async () => {
    add('a')
    await look()
    buckets.get('a')!.lifecycleRules = [rule({ id: 'wipe', expirationDays: 1 })]
    await look()
    const at = { connectionId: 'prod', bucket: 'a' }
    const c = await proposePlan({
      goal: 'x',
      actor: 'agent',
      steps: [
        { ...at, intent: { type: 'fix', fix: 'add_noncurrent_expiration_rule', days: 9 } as never },
        { ...at, intent: { type: 'put_back', section: 'lifecycle' } },
      ],
    })
    await yes(c)
    const rules = buckets.get('a')!.lifecycleRules
    expect(rules).toHaveLength(1)
    expect(rules[0]!.noncurrentExpirationDays).toBeGreaterThan(0)
    expect(await look()).toEqual([])
  })

  it('opens the block before the policy it would refuse', async () => {
    add('site', { policy: openTo('site'), publicAccessBlock: null })
    await look()
    Object.assign(buckets.get('site')!, { policy: null, publicAccessBlock: closed })
    vi.mocked(proto.putBucketPolicy).mockImplementation(async (b, v) => {
      if (v && buckets.get(b)!.publicAccessBlock) throw new Error('AccessDenied')
      buckets.get(b)!.policy = v
    })
    const [n] = await look()
    expect((await yes(await putBack('site', ...n!.back))).status).toBe('applied')
    expect(buckets.get('site')).toMatchObject({ policy: openTo('site'), publicAccessBlock: null })
  })

  it('is no news after the first change that follows an upgrade', async () => {
    add('a')
    await look()
    const place = keyOf('prod')
    const { seen: _none, ...old } = factsOf(place, 'a')!
    saveFacts(old)
    await yes(await addRule('a', { noncurrentExpirationDays: 9 }))
    expect(await look()).toEqual([])
  })

  it('is no news when the change was interrupted after it wrote', async () => {
    add('a')
    await look()
    const c = await addRule('a', { noncurrentExpirationDays: 9 })
    if (c.op.kind !== 'config') throw new Error('not a single change')
    buckets.get('a')!.lifecycleRules = (c.op.after as { rules: LifecycleRuleView[] }).rules.map(
      (r) => rule({ ...r, raw: undefined }),
    )
    getDb().prepare("UPDATE change SET status = 'applying', owner = '1:x' WHERE id = ?").run(c.id)
    expect(await look()).toEqual([])
  })

  it('a cleanup that worked is not an alarm', async () => {
    add('a')
    sizes.set('a', { bytes: 100 * GIB, asOf: new Date(Date.now() - 2 * DAY).toISOString() })
    await look()
    const c = await yes(await addRule('a', { noncurrentExpirationDays: 9 }))
    sizes.set('a', { bytes: 40 * GIB, asOf: new Date().toISOString() })
    const [n] = await look()
    expect(n).toMatchObject({ urgent: false, items: [{ kind: 'size', change: c.id }] })
    expect(n!.items[0]!.text).toContain('can be why')
  })

  it('is no news, and putting back something else keeps it', async () => {
    add('a')
    await look()
    buckets.get('a')!.lifecycleRules = [rule({ id: 'wipe', expirationDays: 1 })]
    await look()
    expect((await yes(await addRule('a', { noncurrentExpirationDays: 9 }))).status).toBe('applied')
    const [n] = await look()
    expect(n!.items.map((i) => i.text).join()).toContain('"wipe"')
    expect(n!.items.map((i) => i.text).join()).not.toContain('9 days')
    await yes(await putBack('a', 'lifecycle'))
    expect(buckets.get('a')!.lifecycleRules.map((r) => r.noncurrentExpirationDays)).toEqual([9])
    expect(await look()).toEqual([])
  })

  it('does not go around a goal', async () => {
    add('a', { policy: openTo('a'), publicAccessBlock: null })
    await look()
    Object.assign(buckets.get('a')!, { policy: null, publicAccessBlock: closed })
    await look()
    await yes(proposeGoal({ spec: parseGoal({ kind: 'private' }), actor: 'human' }))
    const back = await putBack('a', 'policy', 'publicAccessBlock')
    expect(back.op).toMatchObject({ kind: 'config', section: 'publicAccessBlock' })
    expect(back.notes.join()).toMatch(/Left out for "a": This breaks the goal/)
    await yes(back)
    // Either of them alone keeps the bucket private, so only the second is left out.
    expect(buckets.get('a')).toMatchObject({ policy: null, publicAccessBlock: null })
  })
})

describe('buckets and sizes', () => {
  it('knows new buckets and missing ones, but not on the first look', async () => {
    add('a')
    add('gone')
    sizes.set('gone', { bytes: 3 * GIB, asOf: new Date().toISOString() })
    expect(await look()).toEqual([])
    buckets.delete('gone')
    add('fresh', { policy: openTo('fresh'), publicAccessBlock: null })
    const found = await look()
    expect(texts(found)).toEqual([
      'fresh: This bucket is new. Anyone can read something in this bucket now.',
      'gone: This bucket is not in the list of buckets any more. It held 3 GiB.',
    ])
    acceptNews(found)
    expect(await look()).toEqual([])
  })

  it('does not call a bucket new that another connection showed before', async () => {
    add('a')
    await look()
    connect('two', 'AKIABBBBBBBBBBBBBBBB')
    expect(await look()).toEqual([])
    add('b')
    expect((await look()).map((n) => n.bucket)).toEqual(['b'])
    acceptNews(news())
    expect(await look()).toEqual([])
    removeStorageProfile('two')
    expect(await look()).toEqual([])
  })

  it('reports a jump or a fall, not ordinary growth', async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY).toISOString()
    for (const b of ['jump', 'fall', 'slow', 'small']) add(b)
    const set = (day: number, ...n: number[]) =>
      ['jump', 'fall', 'slow', 'small'].forEach((b, i) => {
        sizes.set(b, { bytes: n[i]! * GIB, asOf: at(day) })
      })
    set(3, 100, 100, 100, 1)
    await look()
    set(0, 200, 20, 120, 5)
    const found = await look()
    expect(found.map((n) => [n.bucket, n.urgent])).toEqual([
      ['fall', true],
      ['jump', false],
    ])
    acceptNews(found)
    expect(await look()).toEqual([])
  })
})

describe('whether a rule worked', () => {
  const day = (n: number) => new Date(Date.now() - n * DAY).toISOString()
  const made = async (daysAgo: number, now: number) => {
    add('a', { versioning: 'Disabled' })
    await look()
    const c = await yes(await addRule('a', { noncurrentExpirationDays: 9 }))
    // The same record as if the rule had been about objects that were counted.
    if (c.op.kind !== 'config') throw new Error('not a single change')
    const before = { rules: [] }
    const after = { rules: [rule({ id: 'mine', expirationDays: 5 })] }
    // S3 is read back with this field, which was not written.
    buckets.get('a')!.lifecycleRules = after.rules.map((r) => ({ ...r, transitions: [] }))
    const done = saveChange({
      ...c,
      op: { ...c.op, before, after },
      impact: { removes: { objects: 1, bytes: 50 * GIB, bound: 'exact' } },
      receipt: { ...c.receipt!, finishedAt: day(daysAgo) },
    })
    for (const [n, bytes] of [
      [daysAgo + 1, 100],
      [0, now],
    ] as const) {
      recordTotals(placeOf('prod'), 'a', {
        totalBytes: bytes * GIB,
        classes: [],
        trend: [],
        asOf: day(n),
        source: 't',
      } as never)
    }
    await look()
    acceptNews(news().filter((n) => n.items.every((i) => i.kind !== 'effect')))
    return done
  }

  it('says so when the size did not fall, until the person knows', async () => {
    const c = await made(10, 98)
    expect(effectsOf(c)[0]).toMatchObject({ result: 'unseen', expected: { bytes: 50 * GIB } })
    const found = news().flatMap((n) => n.items.filter((i) => i.kind === 'effect'))
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toMatch(/50 GiB.*from 100 GiB to 98 GiB/)
    expect(
      await inspectStorage({ operation: 'changes', changeId: c.id } as never, { cwd: '/' }),
    ).toMatchObject({ sizes: [{ result: 'unseen' }] })
    acceptNews(news())
    expect(news()).toEqual([])
  })

  it('waits a week, and is silent when it worked', async () => {
    expect(effectsOf(await made(3, 98))[0]!.result).toBe('waiting')
    expect(
      news()
        .flatMap((n) => n.items)
        .filter((i) => i.kind === 'effect'),
    ).toEqual([])
  })

  it('sees that it worked', async () => {
    expect(effectsOf(await made(10, 55))[0]!.result).toBe('seen')
    expect(
      news()
        .flatMap((n) => n.items)
        .filter((i) => i.kind === 'effect'),
    ).toEqual([])
  })
})

it('the agent reads it, also for buckets without a goal', async () => {
  add('a')
  await look()
  buckets.get('a')!.lifecycleRules = [rule({ id: 'wipe', expirationDays: 1 })]
  const ask = () =>
    inspectStorage(
      {
        operation: 'query',
        sql: 'SELECT bucket, urgent, setting, can_put_back FROM news',
      } as never,
      { cwd: '/' },
    )
  // What was read within the hour is not read again.
  expect(await ask()).toMatchObject({ total: 0, rows: [] })
  await look()
  expect(await ask()).toMatchObject({
    total: 1,
    rows: [['a', 1, 'lifecycle', 1]],
  })
})

it('the first page knows what a bucket costs, and when the price was not checked', async () => {
  add('a')
  sizes.set('a', { bytes: 1000 * GIB, asOf: new Date().toISOString() })
  await look()
  expect(overview().buckets[0]).toMatchObject({ monthlyUsd: 23 })
  expect(overview().buckets[0]!.roughCost).toBeUndefined()
})

describe('a deny rule about an AWS connection', () => {
  const gate = () => {
    writeFileSync(join(home.home, 'policy.json'), JSON.stringify({ deny: ['"connection":"prod"'] }))
    return new PermissionGate('default')
  }
  const other = { operation: 'list', connection: 'two', bucket: 'b' }
  const accounts = (two: string | undefined) => {
    connect('two', 'AKIACCCCCCCCCCCCCCCC')
    Object.assign(getDriver('prod'), { accountId: async () => '111111111111' })
    Object.assign(getDriver('two'), { accountId: async () => two })
  }
  it('also holds for another key of the same account', async () => {
    accounts('111111111111')
    const g = gate()
    await g.learnAccounts()
    expect(() => g.assertAllowed('inspect_storage', other)).toThrow()
  })
  it('not for another account', async () => {
    clearDriverCache()
    upsertStorageProfile({
      name: 'prod',
      provider: 'aws',
      region: 'us-east-1',
      accessKeyId: 'AKIADDDDDDDDDDDDDDDD',
      secretAccessKey: 's',
    })
    connect('two', 'AKIAEEEEEEEEEEEEEEEE')
    Object.assign(getDriver('prod'), { accountId: async () => '111111111111' })
    Object.assign(getDriver('two'), { accountId: async () => '222222222222' })
    const g = gate()
    await g.learnAccounts()
    expect(() => g.assertAllowed('inspect_storage', other)).not.toThrow()
  })
})
