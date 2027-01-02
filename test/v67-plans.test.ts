/** A plan for many buckets: what it says before, what it does, and how it goes back. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyChange,
  changeView,
  proposeChange,
  proposeGoal,
  proposePlan,
  proposeUndo,
} from '../src/change/kernel.js'
import { getChange, saveChange } from '../src/change/store.js'
import { groupsOf, rangesText, removalText } from '../src/change/summary.js'
import type { Change, PlanStep } from '../src/change/types.js'
import { getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver, serializeS3LifecycleRule } from '../src/drivers/s3.js'
import type { BucketGovernance, LifecycleRuleView } from '../src/drivers/types.js'
import { parseGoal } from '../src/goals/input.js'
import { affected } from '../src/goals/overview.js'
import { listGoals } from '../src/goals/store.js'
import { getDb } from '../src/state/db.js'
import { upsertStorageProfile } from '../src/state/files.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { toolText } from '../src/tools/output.js'
import { changeForModel, propose } from '../src/tools/propose.js'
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
const old = (key: string, days: number, size = 1000) => ({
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
/** Several goals for bucket "a" in one plan. */
const both = (goals: Array<{ id: string }>) =>
  proposePlan({
    goal: 'Both',
    actor: 'human',
    steps: goals.map((g) => ({
      connectionId: 'prod',
      bucket: 'a',
      intent: { type: 'goal' as const, goal: g.id },
    })),
  })
const stepsOf = (c: Change): PlanStep[] => (c.op.kind === 'plan' ? c.op.steps : [])
const rulesOf = (b: string) => buckets.get(b)!.lifecycleRules

describe('a goal in many buckets', () => {
  it('covers every bucket that does not meet it, far more than 100, as one entry', async () => {
    for (let i = 0; i < 230; i++) add(`b${i}`)
    add('fine', { lifecycleRules: [rule({ abortIncompleteMultipartDays: 3 })] })
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const { change: view } = await propose(
      { goal: 'Clean up', steps: [{ type: 'goal', goalId: goal.id }] } as never,
      'agent',
      { allow: () => {} },
    )
    const plan = getChange(view.id)!
    expect(stepsOf(plan)).toHaveLength(230)
    expect(groupsOf(stepsOf(plan))).toHaveLength(1)
    expect(plan.diff.match(/^# /gm)).toHaveLength(1)
    const shown = changeForModel(view) as never as Record<string, any>
    expect(shown.stepGroups).toMatchObject([{ steps: '1-230', count: 230, bucketsNotShown: 210 }])
    expect(toolText(shown).length).toBeLessThan(10_000)
    const done = await yes(plan)
    expect(done.status).toBe('applied')
    expect(affected(goal).every((b) => b.status === 'met')).toBe(true)
    await expect(meet(goal.id)).rejects.toMatchObject({ code: 'noop' })
  })

  it('leaves the other steps alone when one fails, and says the reason once', async () => {
    for (const b of ['a', 'b', 'c', 'd']) add(b)
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const plan = await meet(goal.id)
    const put = vi.mocked(proto.putBucketLifecycle)
    const real = put.getMockImplementation()!
    put.mockImplementation(async (b, rules, o) => {
      if (b === 'b' || b === 'c') throw Object.assign(new Error('No'), { name: 'AccessDenied' })
      return real(b, rules, o)
    })
    const done = await yes(plan)
    expect(done.status).toBe('partial')
    expect(stepsOf(done).map((s) => s.status)).toEqual(['applied', 'failed', 'failed', 'applied'])
    expect(done.receipt!.error).toMatch(/^Step 2-3: /)
  })

  it('a step without a bucket is only for goals', async () => {
    await expect(
      propose({ goal: 'x', steps: [{ type: 'create_bucket' }] } as never, 'agent', {
        allow: () => {},
      }),
    ).rejects.toThrow(/needs a bucket/)
  })
})

describe('what it does to the data', () => {
  it('counts what is too old already, names the largest, and the buckets without the folder', async () => {
    add('big')
    add('small')
    add('none')
    objects.set('big', [old('logs/a', 100, 5000), old('logs/b', 40, 7000), old('logs/c', 1)])
    objects.set('small', [old('logs/a', 31, 10), old('data/x', 900)])
    objects.set('none', [old('data/x', 900)])
    const goal = await setGoal({ kind: 'retention', deleteAfterDays: 30, prefixes: ['logs/'] })
    const plan = await meet(goal.id)
    const impact = Object.fromEntries(stepsOf(plan).map((s) => [s.bucket, s.impact]))
    expect(impact).toEqual({
      big: { removes: { objects: 2, bytes: 12_000, bound: 'exact' } },
      small: { removes: { objects: 1, bytes: 10, bound: 'exact' } },
      none: { noFolder: ['logs/'] },
    })
    expect(removalText(stepsOf(plan))).toEqual([
      '3 objects (11.7 KiB) are already old enough to be deleted. Most of it: big (11.7 KiB), small (10 B).',
    ])
    expect(plan.risks.filter((r) => r.code === 'data_loss')).toHaveLength(1)
  })

  it('knows only a total for a large bucket, and does not call it old', async () => {
    add('huge')
    const totals = async () => ({
      source: 't',
      asOf: new Date().toISOString(),
      totalBytes: 2 ** 40,
      objectCount: 5_000_000,
      classes: [],
      trend: [],
      notes: [],
    })
    Object.assign(getDriver('prod'), { getBucketTotals: totals })
    const goal = await setGoal({ kind: 'retention', deleteAfterDays: 365 })
    const change = await meet(goal.id)
    expect(change.impact).toEqual({
      removes: { objects: 5_000_000, bytes: 2 ** 40, bound: 'atMost' },
    })
    expect(removalText([change])[0]).toMatch(/only an upper limit is known/)
  })

  it('says "at least" when a bucket could not be counted', async () => {
    add('big')
    add('dark')
    objects.set('big', [old('logs/a', 100, 5000)])
    const list = vi.mocked(proto.listObjects).getMockImplementation()!
    vi.mocked(proto.listObjects).mockImplementation(async (b, o) => {
      if (b === 'dark') throw new Error('Access Denied')
      return list(b, o)
    })
    const goal = await setGoal({ kind: 'retention', deleteAfterDays: 30, prefixes: ['logs/'] })
    const said = removalText(stepsOf(await meet(goal.id))).join(' ')
    expect(said).toContain('At least 1 objects')
    expect(said).toContain('In 1 bucket(s) it could not be counted')
  })

  it('counts an object once that two rules delete', async () => {
    add('a')
    objects.set('a', [old('logs/a', 900, 5000), old('x', 1)])
    const change = await both([
      await setGoal({ kind: 'retention', deleteAfterDays: 30, prefixes: ['logs/'] }),
      await setGoal({ kind: 'retention', deleteAfterDays: 365 }),
    ])
    expect(change.impact?.removes).toEqual({ objects: 1, bytes: 5000, bound: 'exact' })
  })

  it('says that old versions go too, and are not counted', async () => {
    add('a', { versioning: 'Enabled' })
    const goal = await setGoal({ kind: 'cleanup', oldVersionsDays: 30 })
    expect(removalText([await meet(goal.id)]).join()).toContain('Old versions are deleted too')
  })

  it('puts what is public now first', async () => {
    add('a')
    add('b', { policy: openTo('b') })
    const goal = await setGoal({ kind: 'private' })
    expect(affected(goal)).toEqual([])
    const plan = await meet(goal.id)
    expect(stepsOf(plan).map((s) => [s.bucket, s.impact?.publicNow])).toEqual([
      ['b', true],
      ['a', undefined],
    ])
    expect(affected(goal).map((b) => [b.bucket, b.publicNow])).toEqual([
      ['b', true],
      ['a', undefined],
    ])
  })
})

describe('going back', () => {
  const made = async (...names: string[]) => {
    for (const b of names) add(b)
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    return { goal, done: await yes(await meet(goal.id)) }
  }

  it('is refused at once while the goal stands, without reading a bucket', async () => {
    const { done } = await made('a', 'b')
    const read = vi.mocked(proto.getBucketGovernance)
    read.mockClear()
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toMatchObject({ code: 'goal' })
    expect(read).not.toHaveBeenCalled()
    expect(changeView(done).behind).toHaveLength(1)
  })

  it('takes back one bucket and leaves it out of the goal, in one decision', async () => {
    const { done } = await made('a', 'b', 'c')
    const undo = await proposeUndo(done.id, { actor: 'human', steps: [1], exception: 'Legal hold' })
    expect(listGoals()[0]!.exceptions).toEqual([])
    expect(undo.needsConfirm).toBe(true)
    expect(undo.risks).toMatchObject([{ code: 'goal' }])
    expect(undo.diff).toContain('except b on prod (Legal hold)')
    await expect(applyChange(undo.id, { confirmed: true, drop: [0] })).rejects.toThrow()
    expect((await yes(undo)).status).toBe('applied')
    expect(rulesOf('b')).toEqual([])
    expect(rulesOf('a')).toHaveLength(1)
    expect(listGoals()[0]!.exceptions).toEqual([
      { connection: 'prod', bucket: 'b', reason: 'Legal hold' },
    ])
    expect(Object.fromEntries(affected(listGoals()[0]!).map((b) => [b.bucket, b.status]))).toEqual({
      a: 'met',
      b: 'exempt',
      c: 'met',
    })
    // The others can still go back, and only they.
    const now = changeView(getChange(done.id)!)
    expect(now.undoable).toBe(true)
    await yes(await proposeUndo(done.id, { actor: 'human', removeGoals: true }))
    expect(listGoals()).toEqual([])
    expect([...buckets.keys()].flatMap(rulesOf)).toEqual([])
    expect(changeView(getChange(done.id)!).undoable).toBe(false)
  })

  it('takes back everything and the goal with it', async () => {
    const { done } = await made('a', 'b')
    const undo = await proposeUndo(done.id, { actor: 'human', removeGoals: true })
    expect(stepsOf(undo)).toHaveLength(2)
    expect((await yes(undo)).status).toBe('applied')
    expect(listGoals()).toEqual([])
    expect(rulesOf('a')).toEqual([])
  })

  it('changes no goal when that goal was edited in between', async () => {
    const { goal, done } = await made('a', 'b')
    const undo = await proposeUndo(done.id, { actor: 'human', removeGoals: true })
    await yes(
      proposeGoal({
        id: goal.id,
        spec: parseGoal({ kind: 'cleanup', uploadsDays: 9 }),
        actor: 'human',
      }),
    )
    expect((await yes(undo)).status).toBe('conflict')
    expect(rulesOf('a')).toHaveLength(1)
  })

  it('gives no exception to a bucket that cannot go back', async () => {
    const { done } = await made('a', 'b')
    // The very rule that would go back. Another rule is none of its business.
    const b = buckets.get('b')!
    b.lifecycleRules = b.lifecycleRules.map((r) => ({ ...r, status: 'Disabled' }))
    const undo = await proposeUndo(done.id, { actor: 'human', exception: 'Test' })
    expect(undo.notes.join()).toContain('was changed again')
    await yes(undo)
    expect(listGoals()[0]!.exceptions.map((e) => e.bucket)).toEqual(['a'])
  })

  it('keeps guarding the goal when nothing was undone', async () => {
    const { done } = await made('a', 'b')
    const before = listGoals()
    for (const opts of [{ removeGoals: true }, { exception: 'Test' }]) {
      const undo = await proposeUndo(done.id, { actor: 'human', steps: [0], ...opts })
      buckets.get('a')!.lifecycleRules.push(rule({ id: 'new', expirationDays: 900 }))
      const failed = await yes(undo)
      expect(failed.status).not.toBe('applied')
      expect(failed.receipt!.warnings!.join()).toContain('The goal was not changed')
      expect(listGoals()).toEqual(before)
      buckets.get('a')!.lifecycleRules.pop()
    }
  })

  it('makes an exception only of the buckets that did go back', async () => {
    const { done } = await made('a', 'b')
    const undo = await proposeUndo(done.id, { actor: 'human', exception: 'Test' })
    buckets.get('a')!.lifecycleRules.push(rule({ id: 'new', expirationDays: 900 }))
    const half = await yes(undo)
    expect(half.receipt!.warnings!.join()).toContain('No exception was added for a')
    expect(listGoals()[0]!.exceptions.map((e) => e.bucket)).toEqual(['b'])
  })

  it('adds one exception for a bucket that needed two steps', async () => {
    add('a', { policy: openTo('a', 'internal/*'), acl: 'public-read' })
    const goal = await setGoal({ kind: 'private', prefixes: ['internal/'] })
    const plan = await yes(await meet(goal.id))
    expect(stepsOf(plan)).toHaveLength(2)
    expect(plan.receipt!.checks).toHaveLength(1)
    await yes(await proposeUndo(plan.id, { actor: 'human', exception: 'Site' }))
    expect(listGoals()[0]!.exceptions).toHaveLength(1)
  })

  it('an undo that is undone leaves the goals as they are, and says so', async () => {
    const { done } = await made('a', 'b')
    const undo = await yes(
      await proposeUndo(done.id, { actor: 'human', steps: [0], exception: 'Test' }),
    )
    const again = await proposeUndo(undo.id, { actor: 'human' })
    expect(again.notes.join()).toContain('The goals stay as they are now')
    await yes(again)
    expect(changeView(getChange(undo.id)!).undoable).toBe(false)
    expect(rulesOf('a')).toHaveLength(1)
    expect(listGoals()[0]!.exceptions).toHaveLength(1)
  })

  it('a single change is taken back with its goal too', async () => {
    const { done } = await made('a')
    expect(done.op.kind).toBe('config')
    const undo = await proposeUndo(done.id, { actor: 'human', exception: 'Not here' })
    await yes(undo)
    expect(rulesOf('a')).toEqual([])
    expect(listGoals()[0]!.exceptions).toHaveLength(1)
    expect(getChange(done.id)!.undoneBy).toBe(undo.id)
  })

  it('takes back the finished steps of a run that was cut off', async () => {
    const { done } = await made('a', 'b', 'c')
    const op = done.op as Extract<Change['op'], { kind: 'plan' }>
    const steps = op.steps.map((s, i) =>
      i === 0 ? s : { ...s, status: i === 1 ? ('applying' as const) : ('pending' as const) },
    )
    saveChange({ ...done, status: 'applying', receipt: undefined, op: { ...op, steps } })
    getDb().prepare("UPDATE change SET owner = '1:x:0' WHERE id = ?").run(done.id)
    expect(getChange(done.id)!.status).toBe('interrupted')
    const undo = await proposeUndo(done.id, { actor: 'human', removeGoals: true })
    expect(undo.notes.join()).toContain('not known what was written')
    await yes(undo)
    expect(rulesOf('a')).toEqual([])
    expect(rulesOf('b')).toHaveLength(1)
  })
})

describe('two at once', () => {
  it('a second change of the same setting waits until the first has ended', async () => {
    add('a')
    add('b')
    const change = (bucket: string, days: number) =>
      proposeChange({
        connectionId: 'prod',
        bucket,
        intent: { type: 'fix', fix: 'add_abort_multipart_rule', days },
        actor: 'human',
      })
    const [one, two, other] = [await change('a', 3), await change('a', 5), await change('b', 5)]
    let go = () => {}
    const held = new Promise<void>((r) => {
      go = r
    })
    const put = vi.mocked(proto.putBucketLifecycle)
    const real = put.getMockImplementation()!
    put.mockImplementationOnce(async (...args) => {
      await held
      return real(...args)
    })
    const first = yes(one)
    await vi.waitFor(() => expect(getChange(one.id)!.status).toBe('applying'))
    await expect(yes(two)).rejects.toMatchObject({ code: 'state' })
    expect(getChange(two.id)!.status).toBe('pending')
    expect((await yes(other)).status).toBe('applied')
    go()
    expect((await first).status).toBe('applied')
    expect((await yes(two)).status).toBe('conflict')
  })
})

describe('judging', () => {
  it('a rule for one folder does not hide that the rest has none, and both can be met', async () => {
    add('a')
    const logs = await setGoal({ kind: 'retention', deleteAfterDays: 30, prefixes: ['logs/'] })
    const all = await setGoal({ kind: 'retention', deleteAfterDays: 365 })
    const plan = await proposePlan({
      goal: 'Both',
      actor: 'human',
      steps: [logs, all].map((g) => ({
        connectionId: 'prod',
        bucket: 'a',
        intent: { type: 'goal' as const, goal: g.id },
      })),
    })
    const done = await yes(plan)
    expect(rulesOf('a').map((r) => [r.prefix, r.expirationDays])).toEqual([
      ['logs/', 30],
      ['', 365],
    ])
    expect(done.receipt!.checks!.map((c) => c.result)).toEqual(['solved', 'solved'])
  })

  it('a goal for one folder never closes the whole bucket', async () => {
    add('a', { ownership: 'BucketOwnerEnforced', policy: openTo('a', 'site/*') })
    add('b', { ownership: 'BucketOwnerEnforced', policy: openTo('b', 'internal/*') })
    add('c', { ownership: 'BucketOwnerEnforced', policy: openTo('c') })
    add('d')
    const goal = await setGoal({ kind: 'private', prefixes: ['internal/'] })
    await expect(meet(goal.id, 'a')).rejects.toMatchObject({ code: 'noop' })
    await expect(meet(goal.id, 'd')).rejects.toThrow(/can still be public/)
    const b = await meet(goal.id, 'b')
    expect(b.op).toMatchObject({ section: 'policy', after: null })
    expect(b.risks).toEqual([])
    expect((await meet(goal.id, 'c')).risks).toMatchObject([{ code: 'closes_more' }])
  })

  it('still says that more is closed when two folders share a statement', async () => {
    add('a', { ownership: 'BucketOwnerEnforced', policy: openTo('a') })
    const change = await both([
      await setGoal({ kind: 'private', prefixes: ['internal/'] }),
      await setGoal({ kind: 'private', prefixes: ['secret/'] }),
    ])
    expect(change.risks).toMatchObject([{ code: 'closes_more' }])
    expect(change.impact?.publicNow).toBe(true)
  })

  it('does not say that nothing is needed when the buckets could not be read', async () => {
    const goal = await setGoal({ kind: 'private' })
    vi.mocked(proto.listBuckets).mockRejectedValue(new Error('Access Denied'))
    const said = await meet(goal.id).catch((e: Error) => e.message)
    expect(said).toContain('"prod" could not be read')
    expect(said).not.toContain('No bucket needs anything')
  })

  it('covers the buckets of a second connection to the same account', async () => {
    add('a')
    upsertStorageProfile({
      name: 'prod2',
      provider: 'aws',
      region: 'us-east-1',
      accessKeyId: 'AKIAAAAAAAAAAAAAAAAA',
      secretAccessKey: 's',
    })
    Object.assign(getDriver('prod2'), { getBucketTotals: undefined })
    const goal = await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    const change = await proposePlan({
      goal: 'Meet it',
      actor: 'human',
      steps: [{ connectionId: 'prod2', bucket: '', intent: { type: 'goal', goal: goal.id } }],
    })
    expect(change).toMatchObject({ connectionId: 'prod2', bucket: 'a' })
  })

  it('says when two goals do not go together, and still does the part that can be done', async () => {
    add('a', { versioning: 'Enabled' })
    await setGoal({ kind: 'retention', keepDays: 365, prefixes: ['contracts/'] })
    const spec = parseGoal({ kind: 'cleanup', uploadsDays: 7, oldVersionsDays: 30 })
    const change = proposeGoal({ spec, actor: 'human' })
    expect(change.notes.join()).toContain('does not go with this one')
    await yes(change)
    const plan = await meet(listGoals()[1]!.id, 'a')
    expect(plan.notes.join()).toContain('No rule for old versions is added')
    await yes(plan)
    expect(rulesOf('a')).toMatchObject([{ abortIncompleteMultipartDays: 7 }])
    expect(rulesOf('a')[0]!.noncurrentExpirationDays).toBeUndefined()
  })
})

describe('what the agent reads', () => {
  it('shows every goal with its reasons, however many buckets there are', async () => {
    for (let i = 0; i < 150; i++) add(`team-service-${i}-production-logs`)
    for (let i = 1; i <= 8; i++) await setGoal({ kind: 'cleanup', uploadsDays: i })
    const result = await inspectStorage(
      {
        operation: 'query',
        sql: 'SELECT goal_id, status, why, count(*) AS n FROM goal_status GROUP BY 1, 2, 3',
      } as never,
      { cwd: home.home },
    )
    const out = JSON.parse(toolText(result))
    expect(out.outputCut).toBeUndefined()
    expect(out.rows).toHaveLength(8)
    expect(out.rows[0].slice(1)).toEqual(['unmet', 'No rule removes unfinished uploads.', 150])
  })

  it('audits every bucket and names each finding once', async () => {
    for (let i = 0; i < 130; i++) add(`b${i}`)
    const out = JSON.parse(
      toolText(
        await inspectStorage({ operation: 'audit', connection: 'prod' } as never, {
          cwd: home.home,
        }),
      ),
    )
    expect(out).toMatchObject({ bucketsTotal: 130, bucketsScanned: 130 })
    expect(out.findings.find((f: any) => f.code === 'BPA_MISSING').count).toBe(130)
  })
})

it('writes step numbers as ranges', () => {
  expect(rangesText([1, 2, 3, 7, 9, 10])).toBe('1-3, 7, 9-10')
})

describe('when an answer was lost', () => {
  const version = (versionId: string, isDeleteMarker: boolean, at: string, isLatest = false) => ({
    key: 'k',
    versionId,
    isDeleteMarker,
    isLatest,
    size: 1,
    lastModified: at,
  })
  const undoDelete = async (second: string, between: Array<ReturnType<typeof version>> = []) => {
    add('a', { versioning: 'Enabled' })
    vi.spyOn(proto, 'statObject').mockResolvedValue({ key: 'k', size: 1, etag: 'e' } as never)
    vi.spyOn(proto, 'deleteObjects').mockResolvedValue({
      deleted: 1,
      items: [{ key: 'k', deleteMarkerVersionId: 'm1' }],
      errors: [],
    })
    vi.spyOn(proto, 'getVersioning').mockResolvedValue('Enabled')
    const list = vi.spyOn(proto, 'listObjectVersions')
    list.mockResolvedValue({
      versions: [version('v1', false, '2026-01-01T00:00:00Z', true)],
      truncated: false,
    })
    const done = await yes(
      await proposeChange({
        connectionId: 'prod',
        bucket: 'a',
        intent: { type: 'delete', items: [{ key: 'k' }] },
        actor: 'human',
      }),
    )
    expect(done.status).toBe('applied')
    list.mockResolvedValue({
      versions: [
        version('m2', true, second, true),
        ...between,
        version('m1', true, '2026-01-02T00:00:00Z'),
        version('v1', false, '2026-01-01T00:00:00Z'),
      ],
      truncated: false,
    })
    return proposeUndo(done.id, { actor: 'human' })
  }

  it('a delete that was sent twice is taken back with both markers', async () => {
    const undo = await undoDelete('2026-01-02T00:00:03Z')
    expect(undo.op).toMatchObject({ items: [{ key: 'k', markerVersionIds: ['m1', 'm2'] }] })
  })

  it('nor when somebody wrote and deleted a new version in the same second', async () => {
    const at = '2026-01-02T00:00:00Z'
    await expect(undoDelete(at, [version('v2', false, at)])).rejects.toThrow(/deleted again since/)
  })

  it('a later delete by somebody else is not', async () => {
    await expect(undoDelete('2026-01-03T00:00:00Z')).rejects.toThrow(/deleted again since/)
  })
})
