import type { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readBucket } from '../src/change/config.js'
import { applyChange, changeView, proposePlan, proposeUndo } from '../src/change/kernel.js'
import type { StepRequest } from '../src/change/plan.js'
import { getChange, listChanges } from '../src/change/store.js'
import type { Change, PlanStep } from '../src/change/types.js'
import { getDriver, getSandboxDriver } from '../src/drivers/registry.js'
import { runAudit } from '../src/engine/audit.js'
import { getDb } from '../src/state/db.js'
import { upsertStorageProfile } from '../src/state/files.js'
import { changeForModel } from '../src/tools/propose.js'
import { freshHome } from './helpers/home.js'

const LAKE = 'prod-datalake' // versioned
const CDN = 'media-cdn-assets' // keeps no versions
const CSV = 'reports/storage-cost-summary.csv'

let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
})
afterEach(() => {
  vi.restoreAllMocks()
  env.cleanup()
})

const driver = () => getSandboxDriver()
const plan = (
  steps: Array<Omit<StepRequest, 'connectionId'>>,
  actor: 'human' | 'agent' = 'agent',
) =>
  proposePlan({
    goal: 'Make it safe',
    reason: 'The audit found problems.',
    steps: steps.map((s) => ({ ...s, connectionId: 'sandbox' })),
    actor,
  })
const stepsOf = (c: Change): PlanStep[] => (c.op.kind === 'plan' ? c.op.steps : [])
const states = (c: Change) => stepsOf(c).map((s) => s.status)
const apply = (id: string, drop?: number[]) => applyChange(id, { confirmed: true, drop })
const exists = (key: string, bucket = LAKE) =>
  driver()
    .statObject(bucket, key)
    .then(
      () => true,
      () => false,
    )
const folder = (prefix: string, bucket = LAKE) => ({
  bucket,
  intent: { type: 'folder' as const, prefix },
})
const remove = (key: string, bucket = LAKE) => ({
  bucket,
  intent: { type: 'delete' as const, items: [{ key }] },
})

describe('one goal, one approval', () => {
  it('fixes all five problems of a bucket with one approval and proves it', async () => {
    const d = driver()
    await d.putBucketPublicAccessBlock!(LAKE, null)
    await d.putBucketEncryption!(LAKE, null)
    await d.putBucketLifecycle!(LAKE, [])
    await d.putBucketPolicy!(LAKE, {
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: `arn:aws:s3:::${LAKE}/*`,
        },
      ],
    })
    const findings = (await runAudit(d, { bucket: LAKE })).buckets[0]!.findings.filter((f) => f.fix)
    expect(new Set(findings.map((f) => f.fix)).size).toBe(5)
    const change = await plan(
      findings.map((f) => ({
        bucket: LAKE,
        intent: { type: 'fix' as const, fix: f.fix! },
        solves: [f.code],
      })),
    )
    expect(change).toMatchObject({ needsConfirm: true, goal: 'Make it safe' })
    const done = await apply(change.id)
    expect(done.status).toBe('applied')
    expect(done.receipt!.checks!.map((c) => [c.code, c.result])).toEqual(
      expect.arrayContaining(
        findings.map((f) => [
          f.code,
          // The rule exists, but it only acts in some days: the uploads are still there now.
          f.code === 'INCOMPLETE_MULTIPARTS' ? 'open' : 'solved',
        ]),
      ),
    )
  })

  it('stays an ordinary change with a single step', async () => {
    const change = await plan([folder('x/')], 'human')
    expect(change).toMatchObject({ op: { kind: 'folder' }, needsConfirm: false, bucket: LAKE })
  })

  it('merges fixes of one bucket section, which would otherwise conflict', async () => {
    const change = await plan([
      { bucket: CDN, intent: { type: 'fix', fix: 'add_abort_multipart_rule', days: 3 } },
      { bucket: CDN, intent: { type: 'fix', fix: 'add_noncurrent_expiration_rule', days: 9 } },
      folder('x/'),
    ])
    expect(stepsOf(change)).toHaveLength(2)
    expect((await apply(change.id)).status).toBe('applied')
    const ids = (await readBucket(driver(), CDN)).lifecycleRules.map((r) => r.id)
    expect(ids).toEqual(
      expect.arrayContaining(['abort-incomplete-multipart-3d', 'expire-noncurrent-9d']),
    )
  })

  it('leaves out a step that is already true, and refuses the whole plan for a wrong one', async () => {
    await driver().putBucketPublicAccessBlock!(LAKE, {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    })
    const change = await plan([
      { bucket: LAKE, intent: { type: 'fix', fix: 'enable_bpa' } },
      folder('x/'),
      folder('y/'),
    ])
    expect(stepsOf(change)).toHaveLength(2)
    expect(change.notes[0]).toMatch(/^Left out for "prod-datalake": /)
    await expect(plan([folder('z/'), remove('nope')])).rejects.toThrow(/^Step 2: None of these/)
    await expect(plan(Array(21).fill(folder('z/')))).rejects.toThrow(/20 steps/)
  })

  it('does not promise to check a finding that is not there', async () => {
    const change = await plan([{ ...folder('x/'), solves: ['MADE_UP'] }, folder('y/')])
    expect(change.notes.join()).toMatch(/does not show MADE_UP/)
    expect((await apply(change.id)).receipt!.checks).toBeUndefined()
  })

  it('reports a finding that is still there as open', async () => {
    await driver().putBucketEncryption!(CDN, null)
    const code = 'NO_DEFAULT_ENCRYPTION'
    const change = await plan([{ ...folder('x/', CDN), solves: [code] }, folder('y/', CDN)])
    const done = await apply(change.id)
    expect(done.receipt!.checks).toMatchObject([{ code, result: 'open' }])
  })
})

describe('running', () => {
  it('stops at the first failure, runs nothing after it, and can undo what was done', async () => {
    await driver().putBucketEncryption!(CDN, null)
    const change = await plan([
      { bucket: CDN, intent: { type: 'fix', fix: 'enable_encryption' } },
      remove(CSV),
      folder('late/'),
    ])
    await driver().putObject(LAKE, CSV, Buffer.from('changed meanwhile'))
    const done = await apply(change.id)
    expect(done.status).toBe('partial')
    expect(states(done)).toEqual(['applied', 'conflict', 'skipped'])
    expect(done.receipt!.error).toMatch(/^Stopped at step 2/)
    expect(await exists('late/')).toBe(false)

    const undo = await proposeUndo(done.id, { actor: 'human' })
    expect((await apply(undo.id)).status).toBe('applied')
    expect((await readBucket(driver(), CDN)).encryption).toBe('None')
    expect(getChange(done.id)!.undoneBy).toBe(undo.id)
  })

  it('deletes nothing in a move when part of the copy failed', async () => {
    const other = 'reports/other.csv'
    await driver().putObject(LAKE, other, Buffer.from('x'))
    const change = await plan([
      { bucket: LAKE, intent: { type: 'copy', keys: [CSV, other], destBucket: CDN } },
      { bucket: LAKE, intent: { type: 'delete', items: [{ key: CSV }, { key: other }] } },
    ])
    const real = driver().copyObject.bind(driver())
    vi.spyOn(driver(), 'copyObject')
      .mockImplementationOnce((...args) => real(...args))
      .mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDenied' }))
    const done = await apply(change.id)
    expect(states(done)).toEqual(['partial', 'skipped'])
    expect(await exists(CSV)).toBe(true)
    expect(await exists(other)).toBe(true)
  })

  it('does not run a step the person took out', async () => {
    const change = await plan([folder('a/'), remove(CSV), folder('b/')])
    await expect(apply(change.id, [0, 1, 2])).rejects.toThrow(/at least one/)
    await expect(apply(change.id, [7])).rejects.toMatchObject({ code: 'invalid' })
    const done = await apply(change.id, [1])
    expect(done.status).toBe('applied')
    expect(states(done)).toEqual(['applied', 'dropped', 'applied'])
    expect(await exists(CSV)).toBe(true)
  })

  it('says after a crash which step was running, never "not applied"', async () => {
    const change = await plan([folder('a/'), folder('b/')])
    getDb()
      .prepare("UPDATE change SET status = 'applying', owner = '999999999:gone:1' WHERE id = ?")
      .run(change.id)
    const now = changeView(getChange(change.id)!)
    expect(now.status).toBe('interrupted')
    expect(now.undoBlocker).toMatch(/not known what was written/)
  })

  it('undoes several steps, last first, and names what cannot be undone', async () => {
    const change = await plan([
      remove(CSV),
      { bucket: LAKE, intent: { type: 'fix', fix: 'add_abort_multipart_rule', days: 2 } },
      folder('a/'),
    ])
    await apply(change.id)
    const undo = await proposeUndo(change.id, { actor: 'human' })
    expect(stepsOf(undo).map((s) => s.op.kind)).toEqual(['config', 'undelete'])
    expect(undo.notes.join()).toMatch(/Not undone: Create folder/)
    await apply(undo.id)
    expect(await exists(CSV)).toBe(true)
  })

  it('is found by any bucket it touches', async () => {
    const change = await plan([folder('a/', CDN), folder('a/')])
    for (const bucket of [LAKE, CDN]) {
      expect(listChanges({ connectionId: undefined, bucket }).map((c) => c.id)).toEqual([change.id])
    }
  })
})

describe('found in review', () => {
  const config = (section: 'publicAccessBlock' | 'policy' | 'encryption') =>
    ({
      publicAccessBlock: { type: 'fix', fix: 'enable_bpa' },
      policy: { type: 'fix', fix: 'remove_public_policy' },
      encryption: { type: 'fix', fix: 'enable_encryption' },
    })[section] as StepRequest['intent']
  const openPolicy = {
    Statement: [
      {
        Effect: 'Allow',
        Principal: '*',
        Action: 's3:GetObject',
        Resource: `arn:aws:s3:::${LAKE}/*`,
      },
    ],
  }

  it('does not call a problem solved when the place it was found in cannot be read', async () => {
    const intent = { type: 'fix' as const, fix: 'add_abort_multipart_rule' as const }
    const change = await plan([
      { bucket: LAKE, intent, solves: ['INCOMPLETE_MULTIPARTS'] },
      folder('x/'),
    ])
    expect(stepsOf(change)[0]!.solves).toEqual(['INCOMPLETE_MULTIPARTS'])
    const real = driver().getBucketGovernance.bind(driver())
    vi.spyOn(driver(), 'getBucketGovernance').mockImplementation(async (bucket) => ({
      ...(await real(bucket)),
      incompleteMultiparts: 0,
      unreadableSections: ['multiparts'],
    }))
    vi.spyOn(driver(), 'listMultipartUploads').mockRejectedValue(new Error('denied'))
    expect((await apply(change.id)).receipt!.checks).toMatchObject([{ result: 'unknown' }])
  })

  it('deletes nothing in a move when the copy lost something', async () => {
    upsertStorageProfile({
      name: 'other',
      provider: 'aws',
      region: 'us-east-1',
      accessKeyId: 'one',
      secretAccessKey: 'secret-one',
    })
    const dest = getDriver('other')
    vi.spyOn(dest, 'statObject').mockRejectedValue(
      Object.assign(new Error('none'), { code: 'NoSuchKey' }),
    )
    vi.spyOn(dest, 'putObject').mockImplementation(async (_b, _k, body) => {
      for await (const _ of body as Readable);
      return {}
    })
    const stat = driver().statObject.bind(driver())
    vi.spyOn(driver(), 'statObject').mockImplementation(async (...args) => ({
      ...(await stat(...args)),
      tags: {},
      tagsUnreadable: true,
    }))
    const change = await plan([
      {
        bucket: LAKE,
        intent: { type: 'copy', keys: [CSV], destBucket: 'b', destConnectionId: 'other' },
      },
      remove(CSV),
    ])
    const done = await apply(change.id)
    expect(states(done)).toEqual(['applied', 'skipped'])
    expect(done.receipt!.error).toMatch(/tags could not be read/)
    expect(await exists(CSV)).toBe(true)
  })

  it('leaves the rest of a plan undoable after only one step of it was undone', async () => {
    await driver().putBucketEncryption!(LAKE, null)
    const change = await plan([
      { bucket: LAKE, intent: { type: 'delete', items: [{ key: CSV }, { key: 'reports/2.csv' }] } },
      { bucket: LAKE, intent: config('encryption') },
    ])
    await apply(change.id)
    const wrote = (await readBucket(driver(), LAKE)).encryption
    await driver().putBucketEncryption!(LAKE, null)
    const undo = await proposeUndo(change.id, { actor: 'human' })
    expect(undo.op.kind).toBe('undelete')
    await apply(undo.id)
    expect(getChange(change.id)!.undoneBy).toBeUndefined()
    await driver().putBucketEncryption!(LAKE, { algorithm: wrote as 'AES256' })
    await apply((await proposeUndo(change.id, { actor: 'human' })).id)
    expect((await readBucket(driver(), LAKE)).encryption).toBe('None')
  })

  it('lifts Block Public Access before it puts a public policy back, as AWS demands', async () => {
    const d = driver()
    await d.putBucketPublicAccessBlock!(LAKE, null)
    await d.putBucketPolicy!(LAKE, openPolicy)
    const change = await plan([
      { bucket: LAKE, intent: config('publicAccessBlock') },
      { bucket: LAKE, intent: config('policy') },
    ])
    await apply(change.id)
    const undo = await proposeUndo(change.id, { actor: 'human' })
    expect(stepsOf(undo).map((s) => s.op.kind === 'config' && s.op.section)).toEqual([
      'publicAccessBlock',
      'policy',
    ])
  })

  it('is found by each connection, together with a bucket of that connection only', async () => {
    const change = await plan([folder('a/', CDN), folder('a/')])
    const body = JSON.parse(JSON.stringify(getChange(change.id)))
    body.op.steps[0].connectionId = 'Other'
    body.connectionId = 'Other, sandbox'
    getDb().prepare('UPDATE change SET body = ? WHERE id = ?').run(JSON.stringify(body), change.id)
    const found = (connectionId: string, bucket?: string) =>
      listChanges({ connectionId, bucket }).length
    expect([found('other'), found('sandbox'), found('none')]).toEqual([1, 1, 0])
    expect([found('other', CDN), found('other', LAKE)]).toEqual([1, 0])
  })

  it('tells the model what a step leaves out', async () => {
    const change = await plan([
      { bucket: LAKE, intent: { type: 'delete', items: [{ key: CSV }, { key: 'nope' }] } },
      folder('x/'),
    ])
    expect(JSON.stringify(changeForModel(changeView(change)))).toMatch(/do not exist/)
  })

  it('keeps the original when the copy lost who may read it', async () => {
    vi.spyOn(driver(), 'getObjectAcl').mockResolvedValue('public-read' as never)
    const change = await plan([
      { bucket: LAKE, intent: { type: 'copy', keys: [CSV], destBucket: CDN } },
      remove(CSV),
    ])
    const done = await apply(change.id)
    expect(states(done)).toEqual(['applied', 'skipped'])
    expect(done.receipt!.error).toMatch(/access settings \(ACL\) of their own/)
  })
})
