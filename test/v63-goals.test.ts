/** Goals: how a bucket is judged, what is stopped, and what a fix changes. */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyChange,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
} from '../src/change/kernel.js'
import { getDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import type { BucketGovernance, LifecycleRuleView } from '../src/drivers/types.js'
import { runAudit } from '../src/engine/audit.js'
import { type BucketFacts, evaluate, growthOf } from '../src/goals/evaluate.js'
import { goalInput, parseGoal } from '../src/goals/input.js'
import { overview, refreshOverview } from '../src/goals/overview.js'
import { remedy } from '../src/goals/remedy.js'
import { covers, goalText } from '../src/goals/scope.js'
import { dismiss, listGoals } from '../src/goals/store.js'
import { getDb } from '../src/state/db.js'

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
    const open = (r: string) => facts({ ownership: 'ObjectWriter', policy: allow(r) })
    expect(status(except, open('arn:aws:s3:::b/site/*'))).toBe('met')
    expect(status(except, open('arn:aws:s3:::b/*'))).toBe('unmet')
    expect(status(except, open('arn:aws:s3:::b/s*'))).toBe('unmet')
  })
})

describe('retention', () => {
  it.each([
    ['no rule', [], 'unmet'],
    ['in time', [rule({ expirationDays: 30 })], 'met'],
    ['too late', [rule({ expirationDays: 31 })], 'unmet'],
    ['switched off', [rule({ expirationDays: 30, status: 'Disabled' })], 'unmet'],
    ['only another folder', [rule({ expirationDays: 30, prefix: 'tmp/' })], 'unknown'],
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
  const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString()
  const totals = (days: number, step: number) => ({
    source: 's',
    asOf: day(days),
    totalBytes: days * step,
    classes: [],
    notes: [],
    trend: Array.from({ length: days }, (_, i) => ({ date: day(i + 1), bytes: (i + 1) * step })),
  })
  const at = (t: BucketFacts['totals']) => facts({}, { totals: t })
  expect(growthOf(totals(40, 10).trend)).toEqual({ bytes: 300, days: 30 })
  expect(status({ kind: 'capacity', maxBytes: 100 }, at(totals(10, 10)))).toBe('met')
  expect(status({ kind: 'capacity', maxBytes: 99 }, at(totals(10, 10)))).toBe('unmet')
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
  ]) {
    expect(() => parseGoal(bad)).toThrow()
  }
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
    const undo = await proposeUndo(change.id, 'human')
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
    const { versions } = await (await import('../src/change/config.js')).readBucket(
      getDriver('sandbox'),
      BUCKET,
    )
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
    await expect(proposeUndo(done.id, 'human')).rejects.toMatchObject({ code: 'goal' })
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
