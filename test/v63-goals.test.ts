/** Goals: how a bucket is judged, what is stopped, and what a fix changes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readBucket, sectionFrom } from '../src/change/config.js'
import {
  applyChange,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
} from '../src/change/kernel.js'
import { parseBosLifecycleRule } from '../src/drivers/bos.js'
import { getDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView, StorageDriver } from '../src/drivers/types.js'
import { runAudit } from '../src/engine/audit.js'
import { type BucketFacts, evaluate, growthOf } from '../src/goals/evaluate.js'
import { goalInput, parseGoal } from '../src/goals/input.js'
import { overview, refreshOverview, rereadBuckets } from '../src/goals/overview.js'
import { remedy } from '../src/goals/remedy.js'
import { covers, goalText } from '../src/goals/scope.js'
import { dismiss, listGoals } from '../src/goals/store.js'
import { getDb } from '../src/state/db.js'
import { removeStorageProfile, upsertStorageProfile } from '../src/state/files.js'

const settings = (g: Partial<BucketGovernance>): BucketGovernance => ({
  bucket: 'b',
  provider: 'aws',
  region: 'x',
  versioning: 'Disabled',
  encryption: 'AES256',
  lifecycleRules: [],
  corsRules: [],
  incompleteMultiparts: [],
  ...g,
})
const facts = (g: Partial<BucketGovernance>, f: Partial<BucketFacts> = {}): BucketFacts => ({
  connection: 'c',
  bucket: 'b',
  provider: 'aws',
  settings: settings(g),
  ...f,
})
const BLOCKED = {
  blockPublicAcls: true,
  ignorePublicAcls: true,
  blockPublicPolicy: true,
  restrictPublicBuckets: true,
}
const status = (goal: object, f: BucketFacts) => evaluate(parseGoal(goal), f).status
const rule = (r: Partial<LifecycleRuleView>): LifecycleRuleView => ({
  id: 'r',
  status: 'Enabled',
  prefix: '',
  ...r,
})
const allow = (resource: string) => ({
  Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: resource }],
})

beforeEach(() => {
  resetSandboxDriver()
  getDb().exec('DELETE FROM goal; DELETE FROM dismissal; DELETE FROM bucket_total')
})

describe('not public', () => {
  const goal = { kind: 'private' }
  it.each([
    ['fully blocked', { publicAccessBlock: BLOCKED, policy: allow('arn:aws:s3:::b/*') }, 'met'],
    [
      'a public policy',
      { ownership: 'BucketOwnerEnforced', policy: allow('arn:aws:s3:::b/*') },
      'unmet',
    ],
    ['a public ACL', { ownership: 'BucketOwnerPreferred', acl: 'public-read' }, 'unmet'],
    ['ACLs off and no policy', { ownership: 'BucketOwnerEnforced', acl: 'private' }, 'met'],
    ['ACLs on and nothing blocked', { ownership: 'ObjectWriter', acl: 'private' }, 'unmet'],
    [
      'an unread policy',
      { ownership: 'BucketOwnerEnforced', unreadableSections: ['policy'] },
      'unknown',
    ],
    [
      'a block that could not be read',
      { ownership: 'ObjectWriter', unreadableSections: ['publicAccessBlock'] },
      'unknown',
    ],
  ] as const)('AWS: %s is %s', (_name, g, want) => {
    expect(status(goal, facts(g as Partial<BucketGovernance>))).toBe(want)
  })
  it('never calls R2, or a store that shows neither ACL nor policy, private', () => {
    expect(status(goal, facts({}, { provider: 'r2' }))).toBe('unknown')
    const silent = facts({ unsupportedSections: ['acl', 'policy'] }, { provider: 'minio' })
    expect(status(goal, silent)).toBe('unknown')
  })
  it('allows one folder to be public, and nothing else', () => {
    const except = { ...goal, exceptions: [{ bucket: 'b', prefix: 'site/', reason: 'website' }] }
    const open = (r: string, ownership = 'BucketOwnerEnforced') =>
      facts({ ownership, policy: allow(r) })
    expect(status(except, open('arn:aws:s3:::b/site/*'))).toBe('met')
    expect(status(except, open('arn:aws:s3:::b/*'))).toBe('unmet')
    expect(status(except, open('arn:aws:s3:::b/s*'))).toBe('unmet')
    // The bucket name again, inside a key.
    expect(status(except, open('arn:aws:s3:::b/internal/b/site/*'))).toBe('unmet')
    // Objects can have ACLs of their own.
    expect(status(except, open('arn:aws:s3:::b/site/*', 'ObjectWriter'))).toBe('unknown')
  })
})

describe('retention', () => {
  it.each([
    ['no rule', [], 'unmet'],
    ['in time', [rule({ expirationDays: 30 })], 'met'],
    ['too late', [rule({ expirationDays: 31 })], 'unmet'],
    ['switched off', [rule({ expirationDays: 30, status: 'Disabled' })], 'unmet'],
    ['only another folder', [rule({ expirationDays: 30, prefix: 'tmp/' })], 'unmet'],
    ['only large objects', [rule({ expirationDays: 30, minObjectSizeBytes: 5 })], 'unknown'],
  ])('deleted after 30 days: %s is %s', (_name, lifecycleRules, want) => {
    expect(status({ kind: 'retention', deleteAfterDays: 30 }, facts({ lifecycleRules }))).toBe(want)
  })
  it('looks at old versions too', () => {
    const goal = { kind: 'retention', deleteAfterDays: 30 }
    const one = [rule({ expirationDays: 30 })]
    expect(status(goal, facts({ versioning: 'Enabled', lifecycleRules: one }))).toBe('unmet')
    expect(status(goal, facts({ versioning: 'Unknown', lifecycleRules: one }))).toBe('unknown')
    const both = [...one, rule({ id: 'v', noncurrentExpirationDays: 7 })]
    expect(status(goal, facts({ versioning: 'Enabled', lifecycleRules: both }))).toBe('met')
  })
  it('does not trust a rule with a tag', () => {
    const raw = { ID: 'r', Filter: { Tag: { Key: 'a', Value: 'b' } }, Expiration: { Days: 30 } }
    const f = facts({ lifecycleRules: [rule({ expirationDays: 30, raw })] })
    expect(status({ kind: 'retention', deleteAfterDays: 30 }, f)).toBe('unknown')
    // It still deletes some objects too early.
    expect(status({ kind: 'retention', keepDays: 90 }, f)).toBe('unmet')
  })
  it('kept for 90 days: any earlier rule breaks it, a dated one is not known', () => {
    const goal = { kind: 'retention', keepDays: 90 }
    expect(status(goal, facts({}))).toBe('met')
    expect(status(goal, facts({ lifecycleRules: [rule({ expirationDays: 90 })] }))).toBe('met')
    expect(
      status(goal, facts({ lifecycleRules: [rule({ prefix: 'x/', expirationDays: 1 })] })),
    ).toBe('unmet')
    const raw = {
      ID: 'r',
      Filter: { Prefix: '' },
      Status: 'Enabled',
      Expiration: { Date: '2020-01-01' },
    }
    expect(status(goal, facts({ lifecycleRules: [rule({ raw })] }))).toBe('unknown')
    const other = { ...goal, prefixes: ['logs/'] }
    expect(
      status(other, facts({ lifecycleRules: [rule({ prefix: 'x/', expirationDays: 1 })] })),
    ).toBe('met')
  })
})

describe('rules that say more than their prefix', () => {
  it('BOS: every place of a rule counts, and a pattern is only some objects', () => {
    const bos = (days: number, ...resource: string[]) =>
      facts({
        lifecycleRules: [
          parseBosLifecycleRule(
            {
              id: 'r',
              status: 'enabled',
              resource,
              condition: { time: { dateGreaterThan: `$(lastModified)+P${days}D` } },
              action: { name: 'DeleteObject' },
            },
            'b',
          ),
        ],
      })
    const keep = { kind: 'retention', keepDays: 365, prefixes: ['contracts/'] }
    expect(status(keep, bos(1, 'b/tmp/*', 'b/contracts/*'))).toBe('unmet')
    expect(status(keep, bos(1, 'b/*.pdf'))).toBe('unmet')
    expect(status(keep, bos(1, 'b/tmp/*', 'b/logs/*'))).toBe('met')
    const gone = { kind: 'retention', deleteAfterDays: 30, prefixes: ['logs/'] }
    expect(status(gone, bos(30, 'b/tmp/*', 'b/logs/*'))).toBe('met')
    expect(status(gone, bos(30, 'b/logs/*.gz'))).toBe('unknown')
  })
  it('a condition that is not known here is never "met"', () => {
    const raw = {
      ID: 'r',
      Prefix: '',
      Status: 'Enabled',
      Transition: { Days: 30, StorageClass: 'IA', IsAccessTime: 'true' },
    }
    const f = facts({
      lifecycleRules: [rule({ raw, transitions: [{ days: 30, storageClass: 'IA' }] })],
    })
    expect(status({ kind: 'tiering', afterDays: 30, to: 'infrequent' }, f)).toBe('unknown')
  })
  it('a store without versioning keeps no old versions', () => {
    const f = facts({
      unsupportedSections: ['versioning'],
      lifecycleRules: [rule({ expirationDays: 30 })],
    })
    expect(status({ kind: 'retention', deleteAfterDays: 30 }, f)).toBe('met')
  })
})

it('judges moves by how cold the class is', () => {
  const goal = { kind: 'tiering', afterDays: 60, to: 'infrequent' }
  const moved = (storageClass: string, days: number) =>
    facts({ lifecycleRules: [rule({ transitions: [{ days, storageClass }] })] })
  expect(status(goal, moved('STANDARD_IA', 30))).toBe('met')
  expect(status(goal, moved('DEEP_ARCHIVE', 60))).toBe('met')
  expect(status(goal, moved('STANDARD_IA', 90))).toBe('unmet')
  expect(status(goal, moved('MY_TIER', 30))).toBe('unknown')
  expect(status({ ...goal, to: 'archive' }, moved('STANDARD_IA', 30))).toBe('unmet')
  expect(status(goal, facts({ lifecycleRules: [rule({ expirationDays: 50 })] }))).toBe('met')
})

it('judges size and growth from monitoring, and says when it does not know', () => {
  const start = Date.now() - 40 * 86_400_000
  const day = (n: number) => new Date(start + n * 86_400_000).toISOString()
  const totals = (days: number, step: number) => ({
    source: 's',
    asOf: day(40),
    totalBytes: days * step,
    classes: [],
    notes: [],
    trend: Array.from({ length: days }, (_, i) => ({ date: day(i + 1), bytes: (i + 1) * step })),
  })
  const at = (t: BucketFacts['totals']) => facts({}, { totals: t })
  expect(growthOf(totals(40, 10).trend)).toEqual({ bytes: 300, days: 30 })
  expect(status({ kind: 'capacity', maxBytes: 100 }, at(totals(10, 10)))).toBe('met')
  expect(status({ kind: 'capacity', maxBytes: 99 }, at(totals(10, 10)))).toBe('unmet')
  const old = { ...totals(10, 10), asOf: day(30) }
  expect(status({ kind: 'capacity', maxBytes: 100 }, at(old))).toBe('unknown')
  expect(status({ kind: 'capacity', maxBytes: 99 }, at(old))).toBe('unmet')
  const failed = { ...at(totals(10, 10)), totalsError: 'AccessDenied' }
  expect(status({ kind: 'capacity', maxBytes: 100 }, failed)).toBe('unknown')
  expect(status({ kind: 'capacity', maxBytes: 99 }, at({ error: 'no' }))).toBe('unknown')
  expect(status({ kind: 'capacity', maxGrowthBytes: 200 }, at(totals(40, 10)))).toBe('unmet')
  expect(status({ kind: 'capacity', maxGrowthBytes: 200 }, at(totals(5, 10)))).toBe('unknown')
  expect(status({ kind: 'capacity', maxGrowthBytes: 20 }, at(totals(5, 10)))).toBe('unmet')
})

it('reads a goal strictly and writes it back the same', () => {
  const input = {
    kind: 'retention' as const,
    keepDays: 90,
    buckets: ['logs-*'],
    exceptions: [{ bucket: 'logs-x', reason: 'test data' }],
  }
  const goal = parseGoal(input)
  expect(goalInput(goal)).toEqual(input)
  expect(goalText(goal)).toBe('Kept for at least 90 days: logs-*, except logs-x (test data)')
  expect(covers(goal, 'c', 'logs-1')).toBe(true)
  expect(covers(goal, 'c', 'my-logs-1')).toBe(false)
  expect(covers(goal, 'sandbox', 'logs-1')).toBe(false)
  for (const bad of [
    { kind: 'retention' },
    { kind: 'retention', keepDays: 90, deleteAfterDays: 30 },
    { kind: 'private', keepDays: 1 },
    { kind: 'tiering', afterDays: 3 },
    { kind: 'capacity', maxBytes: 1, prefixes: ['a/'] },
    { kind: 'cleanup', uploadsDays: 1, exceptions: [{ bucket: 'b', prefix: 'a/', reason: 'r' }] },
    { kind: 'encrypted' },
    { kind: 'private', prefixes: ['a*b/'] },
  ]) {
    expect(() => parseGoal(bad)).toThrow()
  }
  expect(parseGoal({ kind: 'private', prefixes: ['logs/*'] }).scope.prefixes).toEqual(['logs/'])
  // Two different goals never read the same.
  const size = (maxBytes: number) => goalText(parseGoal({ kind: 'capacity', maxBytes }))
  expect(size(5 * 1024 ** 4)).toBe('At most 5 TiB: all buckets')
  expect(size(5 * 1024 ** 4 + 4 * 1024 ** 3)).toBe('At most 5124 GiB: all buckets')
  expect(size(Math.round(13.301 * 1024 ** 4))).toBe('At most 13.301 TiB: all buckets')
})

describe('what a fix writes', () => {
  const at = { connection: 'c', bucket: 'b', provider: 'aws' as const }
  const fixed = (goal: object, rules: LifecycleRuleView[], versioned = false) => {
    const spec = parseGoal(goal)
    const { value } = remedy(spec, at, 'lifecycle', { rules }, versioned)
    const after = (value as { rules: LifecycleRuleView[] }).rules
    const versioning = versioned ? 'Enabled' : 'Disabled'
    expect(evaluate(spec, facts({ lifecycleRules: after, versioning })).status).toBe('met')
    return after
  }
  it('shortens the rule there is, or adds one, and keeps the others', () => {
    const other = rule({
      id: 'other',
      prefix: 'x/',
      transitions: [{ days: 30, storageClass: 'GLACIER' }],
    })
    const goal = { kind: 'retention', deleteAfterDays: 30 }
    expect(fixed(goal, [other, rule({ expirationDays: 90 })])).toEqual([
      other,
      { ...rule({ expirationDays: 30 }), raw: undefined },
    ])
    expect(fixed(goal, [other], true)).toHaveLength(3)
  })
  it('leaves a later move to a colder class alone', () => {
    const deep = rule({ transitions: [{ days: 365, storageClass: 'DEEP_ARCHIVE' }] })
    const after = fixed({ kind: 'tiering', afterDays: 30, to: 'infrequent' }, [deep])
    expect(after[0]).toEqual(deep)
    expect(after[1]!.transitions).toEqual([{ days: 30, storageClass: 'STANDARD_IA' }])
  })
  it('keeps the part of a policy that is public on purpose', () => {
    const spec = parseGoal({
      kind: 'private',
      exceptions: [{ bucket: 'b', prefix: 'site/', reason: 'website' }],
    })
    const statement = { ...allow('').Statement[0]!, Resource: ['x:b/site/*', 'x:b/docs/*'] }
    const { value } = remedy(spec, at, 'policy', { Statement: [statement] }, false)
    expect(value).toEqual({ Statement: [{ ...statement, Resource: ['x:b/site/*'] }] })
  })
  it('makes a rule that deletes too early wait', () => {
    const after = fixed({ kind: 'retention', keepDays: 90 }, [rule({ expirationDays: 30 })])
    expect(after[0]!.expirationDays).toBe(90)
  })
  it.each([
    { kind: 'cleanup', uploadsDays: 7, oldVersionsDays: 30 },
    { kind: 'tiering', afterDays: 30, to: 'infrequent', prefixes: ['a/', 'b/'] },
    { kind: 'tiering', afterDays: 1, to: 'archive' },
  ])('meets %o', (goal) => {
    fixed(goal, [], true)
  })
})

const BUCKET = 'prod-datalake'
const here = { connections: ['sandbox'], buckets: [BUCKET] }
async function setGoal(input: object) {
  const change = proposeGoal({ spec: parseGoal({ ...here, ...input }), actor: 'human' })
  expect((await applyChange(change.id, { confirmed: false })).status).toBe('applied')
  return listGoals().at(-1)!
}
const propose = (intent: Parameters<typeof proposeChange>[0]['intent'], actor = 'human' as const) =>
  proposeChange({ connectionId: 'sandbox', bucket: BUCKET, intent, actor })

describe('a goal in the kernel', () => {
  it('takes effect only when a person confirms it, and can be undone', async () => {
    const change = proposeGoal({ spec: parseGoal({ kind: 'private', ...here }), actor: 'agent' })
    expect(change.needsConfirm).toBe(true)
    await expect(applyChange(change.id, { confirmed: false })).rejects.toThrow(/person/)
    expect(listGoals()).toHaveLength(0)
    await applyChange(change.id, { confirmed: true })
    expect(listGoals()).toHaveLength(1)
    const undo = await proposeUndo(change.id, { actor: 'human' })
    // Loosening is never silent, not even for a person.
    expect(undo.needsConfirm).toBe(true)
    await applyChange(undo.id, { confirmed: true })
    expect(listGoals()).toHaveLength(0)
  })

  it('refuses a goal that contradicts another', async () => {
    await setGoal({ kind: 'retention', keepDays: 90 })
    expect(() =>
      proposeGoal({
        spec: parseGoal({ kind: 'retention', deleteAfterDays: 30, ...here }),
        actor: 'human',
      }),
    ).toThrow(/same time/)
  })

  it('stops whoever opens the bucket, and lets a change through that improves it', async () => {
    await setGoal({ kind: 'private' })
    const policy = allow(`arn:aws:s3:::${BUCKET}/*`)
    const { versions } = await readBucket(getDriver('sandbox'), BUCKET)
    await expect(
      propose({ type: 'config', section: 'policy', value: policy, baseVersion: versions.policy! }),
    ).rejects.toMatchObject({ code: 'goal' })
    expect((await propose({ type: 'fix', fix: 'enable_bpa' })).status).toBe('pending')
  })

  it('checks again when a change is applied', async () => {
    const { objects } = await getDriver('sandbox').listObjects(BUCKET, { delimiter: '' })
    const change = await propose({ type: 'delete', items: [{ key: objects[0]!.key }] })
    await setGoal({ kind: 'retention', keepDays: 36_000 })
    await expect(applyChange(change.id, { confirmed: true })).rejects.toMatchObject({
      code: 'goal',
    })
    await expect(propose({ type: 'delete', items: [{ key: objects[0]!.key }] })).rejects.toThrow(
      /younger than 36000 days/,
    )
    expect(await getDriver('sandbox').statObject(BUCKET, objects[0]!.key)).toBeTruthy()
  })

  it('fixes a goal in one plan and checks it again', async () => {
    const access = await setGoal({ kind: 'private' })
    const clean = await setGoal({ kind: 'cleanup', oldVersionsDays: 30, uploadsDays: 3 })
    await refreshOverview({ force: true })
    expect(overview().goals.map((g) => g.counts.unmet)).toEqual([1, 1])
    const plan = await proposePlan({
      goal: 'both',
      actor: 'human',
      steps: [access, clean].map((g) => ({
        connectionId: 'sandbox',
        bucket: BUCKET,
        intent: { type: 'goal', goal: g.id },
      })),
    })
    const done = await applyChange(plan.id, { confirmed: true })
    expect(done.receipt?.checks?.map((c) => c.result)).toEqual(['solved', 'solved'])
    expect(overview().goals.map((g) => g.counts.met)).toEqual([1, 1])
    // Undoing would open the bucket again.
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toMatchObject({ code: 'goal' })
  })
})

describe('ways around a goal', () => {
  const sandbox = () => getDriver('sandbox') as Required<StorageDriver>
  const versions = async () => (await readBucket(sandbox(), BUCKET)).versions
  const config = async (section: 'publicAccessBlock' | 'policy' | 'lifecycle', value: unknown) =>
    propose({ type: 'config', section, value, baseVersion: (await versions())[section]! })

  it('looks at the policy when Block Public Access is loosened, and only then', async () => {
    await sandbox().putBucketPublicAccessBlock(BUCKET, BLOCKED)
    const half = { ...BLOCKED, blockPublicPolicy: false, restrictPublicBuckets: false }
    await setGoal({ kind: 'private' })
    await expect(config('publicAccessBlock', half)).rejects.toMatchObject({ code: 'goal' })
    await sandbox().putBucketPolicy(BUCKET, null)
    expect((await config('publicAccessBlock', half)).status).toBe('pending')
  })

  it('lets a public policy become narrower, not wider', async () => {
    await sandbox().putBucketPublicAccessBlock(BUCKET, null)
    await sandbox().putBucketPolicy(BUCKET, allow(`arn:aws:s3:::${BUCKET}/a/*`))
    await setGoal({ kind: 'private' })
    const to = (path: string) => config('policy', allow(`arn:aws:s3:::${BUCKET}/${path}`))
    expect((await to('a/b/*')).status).toBe('pending')
    await expect(to('*')).rejects.toMatchObject({ code: 'goal' })
  })

  it('does not lose an object through its old version', async () => {
    const { objects } = await sandbox().listObjects(BUCKET, { delimiter: '' })
    await setGoal({ kind: 'retention', keepDays: 36_000 })
    const put = () => propose({ type: 'put', key: objects[0]!.key, size: 1 })
    expect((await put()).op.kind).toBe('put')
    await sandbox().putBucketLifecycle(BUCKET, [rule({ noncurrentExpirationDays: 1 })])
    await expect(put()).rejects.toThrow(/younger than/)
  })

  it('counts what every step adds, and an empty bucket too', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    expect((await propose({ type: 'put', key: 'new', size: 1000 })).status).toBe('pending')
    await expect(propose({ type: 'put', key: 'new', size: 1001 })).rejects.toThrow(/larger/)
  })

  it('measures an upload by what arrives, not by what was said', async () => {
    await setGoal({ kind: 'capacity', maxBytes: 1000 })
    const data = Buffer.alloc(2000)
    for (const size of [undefined, 10]) {
      const change = await propose({ type: 'put', key: 'new', size })
      const apply = applyChange(change.id, { confirmed: true, body: { data, maxBytes: 5000 } })
      await expect(apply).rejects.toMatchObject({ code: 'goal' })
    }
  })

  it('refuses a rule that removes the old version of a kept object, unless it makes it better', async () => {
    await sandbox().putBucketLifecycle(BUCKET, [])
    await setGoal({ kind: 'retention', keepDays: 90 })
    const to = (days: number) =>
      config('lifecycle', { rules: [rule({ noncurrentExpirationDays: days })] })
    await expect(to(1)).rejects.toThrow(/removes old versions after 1 day/)
    expect((await to(90)).status).toBe('pending')
    await sandbox().putBucketLifecycle(BUCKET, [rule({ noncurrentExpirationDays: 1 })])
    expect((await to(30)).status).toBe('pending')
  })

  it('does not see a contradiction where an exception keeps two goals apart', async () => {
    const reason = 'test data'
    await setGoal({
      kind: 'retention',
      keepDays: 90,
      exceptions: [{ bucket: BUCKET, prefix: 'tmp/', reason }],
    })
    const gone = (prefixes: string[]) =>
      proposeGoal({
        spec: parseGoal({ kind: 'retention', deleteAfterDays: 30, ...here, prefixes }),
        actor: 'human',
      })
    expect(gone(['tmp/']).op.kind).toBe('goal')
    expect(() => gone(['logs/'])).toThrow(/same time/)
  })

  it('refuses to drop grants that a standard ACL does not have', () => {
    const gov = settings({ acl: 'public-read', aclHasMore: true })
    expect(() => sectionFrom(gov, 'acl')).toThrow(/would be lost/)
  })

  it('notices that a goal was changed since the form was opened', async () => {
    const { id } = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const spec = (uploadsDays: number) => parseGoal({ kind: 'cleanup', uploadsDays, ...here })
    expect(() => proposeGoal({ id, spec: spec(6), from: spec(8), actor: 'human' })).toThrow(
      /in the meantime/,
    )
    expect(proposeGoal({ id, spec: spec(6), from: spec(7), actor: 'human' }).status).toBe('pending')
  })

  it('a named bucket that is not there is unknown', async () => {
    await setGoal({ kind: 'cleanup', uploadsDays: 7, buckets: ['no-such'] })
    await refreshOverview()
    expect(overview().goals[0]!.counts).toMatchObject({ unknown: 1, met: 0 })
  })
})

describe('two connections to one account', () => {
  const profile = (name: string) => ({
    name,
    provider: 'aws' as const,
    region: 'us-east-1',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  })
  let block: typeof BLOCKED | null = null
  beforeEach(() => {
    block = null
    for (const name of ['prod', 'second']) upsertStorageProfile(profile(name))
    vi.spyOn(S3StorageDriver.prototype, 'listBuckets').mockResolvedValue([{ name: 'b' }])
    for (const name of ['prod', 'second']) {
      getDriver(name).getBucketTotals = async () => Promise.reject(new Error('no'))
    }
    vi.spyOn(S3StorageDriver.prototype, 'getBucketGovernance').mockImplementation(async () =>
      settings({ ownership: 'ObjectWriter', acl: 'private', publicAccessBlock: block }),
    )
    vi.spyOn(S3StorageDriver.prototype, 'putBucketPublicAccessBlock').mockImplementation(
      async (_b, next) => {
        block = next as typeof BLOCKED | null
      },
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
    for (const name of ['prod', 'second']) removeStorageProfile(name)
  })
  const goal = async () => {
    const spec = parseGoal({ kind: 'private', connections: ['prod'] })
    await applyChange(proposeGoal({ spec, actor: 'human' }).id, { confirmed: true })
    return listGoals()[0]!.id
  }

  it('are one bucket: it is fixed once, and checked through either', async () => {
    await applyChange(proposeGoal({ spec: parseGoal({ kind: 'private' }), actor: 'human' }).id, {
      confirmed: true,
    })
    await refreshOverview({ force: true })
    expect(overview().buckets).toHaveLength(1)
    expect(overview().goals[0]!.counts.unmet).toBe(1)
    const plan = await proposePlan({
      goal: 'g',
      actor: 'human',
      steps: ['second', 'prod'].map((connectionId) => ({
        connectionId,
        bucket: 'b',
        intent: { type: 'goal', goal: listGoals()[0]!.id },
      })),
    })
    const done = await applyChange(plan.id, { confirmed: true })
    expect(done.status).toBe('applied')
    expect(done.receipt?.checks?.map((c) => c.result)).toEqual(['solved'])
  })

  it('are both held to a goal that names one of them', async () => {
    await goal()
    block = BLOCKED
    const driver = getDriver('second')
    const { versions } = await readBucket(driver, 'b')
    await expect(
      proposeChange({
        connectionId: 'second',
        bucket: 'b',
        intent: {
          type: 'config',
          section: 'publicAccessBlock',
          value: null,
          baseVersion: versions.publicAccessBlock!,
        },
        actor: 'human',
      }),
    ).rejects.toMatchObject({ code: 'goal' })
  })

  it('are one bucket within a plan too', async () => {
    await goal()
    const real = { block: BLOCKED as typeof BLOCKED | null }
    vi.spyOn(S3StorageDriver.prototype, 'getBucketGovernance').mockImplementation(async () =>
      settings({ ownership: 'BucketOwnerEnforced', publicAccessBlock: real.block, policy: null }),
    )
    const { versions } = await readBucket(getDriver('prod'), 'b')
    const step = (
      connectionId: string,
      section: 'publicAccessBlock' | 'policy',
      value: unknown,
    ) => ({
      connectionId,
      bucket: 'b',
      intent: { type: 'config' as const, section, value, baseVersion: versions[section]! },
    })
    await expect(
      proposePlan({
        goal: 'g',
        actor: 'human',
        steps: [
          step('prod', 'publicAccessBlock', null),
          step('second', 'policy', allow('arn:aws:s3:::b/*')),
        ],
      }),
    ).rejects.toMatchObject({ code: 'goal' })
  })

  it('keep newer settings when an older reading ends later', async () => {
    await goal()
    let end = () => {}
    const late = new Promise<never>((_r, fail) => {
      end = () => fail(new Error('late'))
    })
    for (const name of ['prod', 'second']) getDriver(name).getBucketTotals = () => late
    const running = refreshOverview({ force: true })
    await vi.waitFor(() => expect(overview().goals[0]!.counts.unmet).toBe(1))
    block = BLOCKED
    await rereadBuckets([{ connection: 'prod', bucket: 'b' }])
    end()
    await running
    expect(overview().goals[0]!.counts.met).toBe(1)
  })
})

it('marks what a goal judges in the audit, and does not count what a person dismissed', async () => {
  const before = await runAudit(getDriver('sandbox'), { bucket: BUCKET })
  await setGoal({ kind: 'private' })
  const code = before.buckets[0]!.findings.find((f) => f.category === 'cost')!.code
  dismiss({ place: 'sandbox', bucket: BUCKET, code }, true)
  const after = await runAudit(getDriver('sandbox'), { bucket: BUCKET })
  const { findings } = after.buckets[0]!
  expect(findings.find((f) => f.code.startsWith('BPA_'))?.goal).toBe('Not public')
  expect(findings.find((f) => f.code === code)?.dismissed).toBe(true)
  const sum = (r: typeof after) => Object.values(r.summary).reduce((a, b) => a + b)
  expect(sum(after)).toBe(sum(before) - 1)
})
