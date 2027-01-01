import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readBucket } from '../src/change/config.js'
import { parseIntent } from '../src/change/intent.js'
import { jobs } from '../src/change/jobs.js'
import {
  applyChange,
  changeView,
  proposeChange,
  proposeUndo,
  rejectChange,
} from '../src/change/kernel.js'
import { getChange, listChanges } from '../src/change/store.js'
import type { Actor, Intent } from '../src/change/types.js'
import { getSandboxDriver } from '../src/drivers/registry.js'
import { getDb } from '../src/state/db.js'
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
const propose = (intent: Intent, bucket = LAKE, actor: Actor = 'human') =>
  proposeChange({ connectionId: 'sandbox', bucket, intent, actor })
const apply = (id: string) => applyChange(id, { confirmed: true })
const run = async (intent: Intent, bucket = LAKE) => apply((await propose(intent, bucket)).id)
const put = (key: string, body: string, bucket = LAKE) =>
  driver().putObject(bucket, key, Buffer.from(body))
const read = async (key: string, bucket = LAKE) => {
  const { stream } = await driver().getObjectStream(bucket, key)
  const parts: Buffer[] = []
  for await (const p of stream) parts.push(Buffer.from(p))
  return Buffer.concat(parts).toString()
}
const exists = (key: string, bucket = LAKE) =>
  driver()
    .statObject(bucket, key)
    .then(
      () => true,
      () => false,
    )
const codes = (c: { risks: Array<{ code: string }> }) => c.risks.map((r) => r.code)
const version = async (section: 'policy' | 'cors' | 'lifecycle' | 'publicAccessBlock') =>
  (await readBucket(driver(), LAKE)).versions[section]!

describe('who has to confirm', () => {
  it('writes nothing when a change is only proposed', async () => {
    await propose({ type: 'delete', items: [{ key: CSV }] })
    await propose({ type: 'folder', prefix: 'new/' })
    expect(await exists(CSV)).toBe(true)
    expect(await exists('new/')).toBe(false)
  })

  it.each(['agent', 'mcp'] as const)('every %s change needs a person', async (actor) => {
    const change = await propose({ type: 'folder', prefix: 'x/' }, LAKE, actor)
    expect(change).toMatchObject({ needsConfirm: true, risks: [] })
    await expect(applyChange(change.id, { confirmed: false })).rejects.toMatchObject({
      code: 'confirm_required',
    })
    expect(getChange(change.id)?.status).toBe('pending')
    expect(await exists('x/')).toBe(false)
  })

  it('a person needs no second step for a change without risk', async () => {
    const change = await propose({ type: 'folder', prefix: 'x/' })
    expect(change.needsConfirm).toBe(false)
    expect((await applyChange(change.id, { confirmed: false })).status).toBe('applied')
  })

  it.each<[string, Intent, string, string]>([
    ['delete', { type: 'delete', items: [{ key: CSV }] }, LAKE, 'data_loss'],
    ['abort uploads', { type: 'abort_multiparts' }, LAKE, 'data_loss'],
    [
      'old version expiry',
      { type: 'fix', fix: 'add_noncurrent_expiration_rule' },
      LAKE,
      'data_loss',
    ],
    [
      'upload link',
      { type: 'share', key: 'in/x', expiresInSec: 600, method: 'PUT' },
      LAKE,
      'public_access',
    ],
  ])('%s is a risk', async (_name, intent, bucket, code) => {
    const change = await propose(intent, bucket)
    expect(codes(change)).toContain(code)
    expect(change.needsConfirm).toBe(true)
  })

  it('flags a public policy, a lost Deny, an admin lockout and protection turned off', async () => {
    const policy = (Statement: unknown[]) => ({ Version: '2012-10-17', Statement })
    const allow = { Effect: 'Allow', Principal: '*', Action: 's3:*', Resource: '*' }
    const denyAll = { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*' }
    const set = async (value: unknown) =>
      propose({ type: 'config', section: 'policy', value, baseVersion: await version('policy') })

    expect(codes(await set(policy([allow])))).toContain('public_access')
    expect(codes(await set(policy([denyAll])))).toContain('lockout')
    await driver().putBucketPolicy(LAKE, policy([{ ...denyAll, Action: 's3:PutObject' }]))
    expect(codes(await set(null))).toContain('public_access')

    await driver().putBucketPublicAccessBlock(LAKE, {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    })
    const off = await propose({
      type: 'config',
      section: 'publicAccessBlock',
      value: null,
      baseVersion: await version('publicAccessBlock'),
    })
    expect(codes(off)).toContain('public_access')
  })

  it('flags an overwrite only where no old version is kept, even without an ETag', async () => {
    await put('a.txt', 'one', CDN)
    await put('a.txt', 'one')
    expect(codes(await propose({ type: 'put', key: 'a.txt' }, CDN))).toEqual(['overwrite'])
    expect(codes(await propose({ type: 'put', key: 'a.txt' }))).toEqual([])
    const stat = await driver().statObject(CDN, 'a.txt')
    vi.spyOn(driver(), 'statObject').mockResolvedValue({ ...stat, etag: undefined })
    const copy = await propose({ type: 'copy', keys: ['a.txt'], destBucket: CDN, destPrefix: 'z' })
    expect(codes(copy)).toEqual(['overwrite'])
  })

  it('refuses unknown fields in an intent instead of ignoring them', () => {
    expect(() => parseIntent({ type: 'delete', items: [{ key: 'a' }], force: true })).toThrow()
    expect(() => parseIntent({ type: 'delete', items: [{ key: 'a', version: '1' }] })).toThrow()
    expect(() => parseIntent({ type: 'nope' })).toThrow()
  })
})

describe('configuration', () => {
  it('reads back what was written and can undo it', async () => {
    const before = await version('publicAccessBlock')
    const done = await run({ type: 'fix', fix: 'enable_bpa' })
    expect(done).toMatchObject({ status: 'applied', receipt: { verified: 'verified' } })
    const undo = await proposeUndo(done.id, { actor: 'human' })
    expect(undo.undoOf).toBe(done.id)
    expect(undo.needsConfirm).toBe(true) // turning protection off again is a risk
    expect((await apply(undo.id)).status).toBe('applied')
    expect(await version('publicAccessBlock')).toBe(before)
    expect(changeView(getChange(done.id)!)).toMatchObject({ undoneBy: undo.id, undoable: false })
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toMatchObject({ code: 'state' })
  })

  it('refuses a stale base version', async () => {
    const baseVersion = await version('cors')
    await driver().putBucketCors(LAKE, [])
    await expect(
      propose({
        type: 'config',
        section: 'cors',
        value: [{ allowedOrigins: ['https://a.example'], allowedMethods: ['GET'] }],
        baseVersion,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
  })

  it('writes nothing when the section changed between approval and apply', async () => {
    const change = await propose({ type: 'fix', fix: 'remove_public_policy' })
    const other = {
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: '111122223333' },
          Action: 's3:GetObject',
          Resource: '*',
        },
      ],
    }
    await driver().putBucketPolicy(LAKE, other)
    const write = vi.spyOn(driver(), 'putBucketPolicy')
    expect((await apply(change.id)).status).toBe('conflict')
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses to undo over a later edit', async () => {
    const done = await run({ type: 'fix', fix: 'enable_bpa' })
    await driver().putBucketPublicAccessBlock(LAKE, null)
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it('refuses to change a section it cannot read', async () => {
    const gov = await driver().getBucketGovernance(LAKE)
    vi.spyOn(driver(), 'getBucketGovernance').mockResolvedValue({
      ...gov,
      unreadableSections: ['lifecycle'],
      lifecycleRules: [],
    })
    await expect(propose({ type: 'fix', fix: 'add_abort_multipart_rule' })).rejects.toMatchObject({
      code: 'unreadable',
    })
    expect((await readBucket(driver(), LAKE)).versions.lifecycle).toBeUndefined()
  })

  it('keeps every existing rule when a fix adds one', async () => {
    const before = (await driver().getBucketGovernance(LAKE)).lifecycleRules
    await run({ type: 'fix', fix: 'add_abort_multipart_rule' })
    const after = (await driver().getBucketGovernance(LAKE)).lifecycleRules
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after).toHaveLength(before.length + 1)
    expect(after.at(-1)?.abortIncompleteMultipartDays).toBe(7)
  })

  it('refuses to edit a lifecycle rule that holds settings we cannot show', async () => {
    await driver().putBucketLifecycle(LAKE, [
      {
        id: 'tagged',
        status: 'Enabled',
        prefix: 'a/',
        expirationDays: 5,
        raw: {
          ID: 'tagged',
          Status: 'Enabled',
          Filter: { Tag: { Key: 'tmp', Value: '1' } },
          Expiration: { Days: 5 },
        },
      } as never,
    ])
    const edit = async (rules: unknown[]) =>
      propose({
        type: 'config',
        section: 'lifecycle',
        value: { rules },
        baseVersion: await version('lifecycle'),
      })
    const same = { id: 'tagged', status: 'Enabled', prefix: 'a/', expirationDays: 5 }
    await expect(edit([{ ...same, expirationDays: 9 }])).rejects.toMatchObject({
      code: 'unsupported',
    })
    await expect(edit([{ id: 'n', status: 'Enabled', expirationDays: 1 }])).rejects.toMatchObject({
      code: 'invalid',
    })
    // Repeating it unchanged keeps the original, tag filter included.
    const added = await edit([
      same,
      { id: 'n', status: 'Enabled', prefix: 'b/', abortIncompleteMultipartDays: 3 },
    ])
    await apply(added.id)
    const [first] = (await driver().getBucketGovernance(LAKE)).lifecycleRules
    expect(first?.raw).toMatchObject({ Filter: { Tag: { Key: 'tmp' } } })
  })

  it('says so when the outcome is unknown or differs', async () => {
    const boom = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    vi.spyOn(driver(), 'putBucketPublicAccessBlock').mockRejectedValue(boom)
    const failed = await run({ type: 'fix', fix: 'enable_bpa' })
    expect(failed.status).toBe('failed')
    vi.restoreAllMocks()

    // The connection broke, but the write had arrived.
    const real = driver().putBucketPublicAccessBlock.bind(driver())
    vi.spyOn(driver(), 'putBucketPublicAccessBlock').mockImplementation(async (b, v) => {
      await real(b, v)
      throw boom
    })
    expect(await run({ type: 'fix', fix: 'enable_bpa' })).toMatchObject({
      status: 'applied',
      receipt: { verified: 'verified' },
    })
    vi.restoreAllMocks()

    vi.spyOn(driver(), 'putBucketPolicy').mockResolvedValue()
    const ignored = await run({ type: 'fix', fix: 'remove_public_policy' })
    expect(ignored.receipt).toMatchObject({ verified: 'mismatch' })
    expect(ignored.receipt?.warnings?.[0]).toMatch(/something different/)
  }, 20_000)
})

describe('what can go wrong with a decision', () => {
  it('applies and undoes a change once each', async () => {
    const done = await run({ type: 'tags', key: CSV, tags: { a: '1' } })
    await expect(apply(done.id)).rejects.toMatchObject({ code: 'state' })
    const undo = await proposeUndo(done.id, { actor: 'human' })
    expect((await apply(undo.id)).status).toBe('applied')
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toThrow(/already been undone/)
    await expect(apply(done.id)).rejects.toMatchObject({ code: 'state' })
  })

  it('refuses a connection it does not know instead of using the default', async () => {
    await expect(
      proposeChange({
        connectionId: 'nope',
        bucket: LAKE,
        intent: { type: 'folder', prefix: 'x/' },
        actor: 'human',
      }),
    ).rejects.toThrow(/nope/)
  })

  it('takes only real booleans for Block Public Access', async () => {
    const baseVersion = await version('publicAccessBlock')
    for (const bad of ['false', 0, null]) {
      const value = {
        blockPublicAcls: bad,
        ignorePublicAcls: true,
        blockPublicPolicy: true,
        restrictPublicBuckets: true,
      }
      await expect(
        propose({ type: 'config', section: 'publicAccessBlock', value, baseVersion }),
      ).rejects.toMatchObject({ code: 'invalid' })
    }
  })

  it('gives every copied key its own destination', async () => {
    for (const key of ['/same.txt', 'same.txt', 'dir/same.txt']) await put(key, key)
    const change = await propose({
      type: 'copy',
      keys: ['/same.txt', 'same.txt', 'dir/same.txt'],
      destBucket: CDN,
      destPrefix: 'in/',
    }).catch((err: Error) => err)
    // Either all three land apart, or the copy is refused. Never two onto one key.
    if (change instanceof Error) return expect(change.message).toMatch(/same/)
    if (change.op.kind !== 'copy') throw new Error('not a copy')
    expect(new Set(change.op.items.map((i) => i.destKey)).size).toBe(3)
  })

  it('refuses to restore a version that is not a delete marker', async () => {
    await expect(propose({ type: 'undelete', keys: [CSV] })).rejects.toThrow()
    expect(await exists(CSV)).toBe(true)
  })

  it('says that discarded uploads cannot come back', async () => {
    const done = await run({ type: 'abort_multiparts', olderThanHours: 0 })
    expect(codes(done)).toContain('data_loss')
    await expect(proposeUndo(done.id, { actor: 'human' })).rejects.toThrow()
  })
})

describe('objects', () => {
  it('leaves alone what changed after the delete was proposed', async () => {
    await put('d/one', '1')
    await put('d/two', '2')
    const change = await propose({ type: 'delete', items: [{ key: 'd/one' }, { key: 'd/two' }] })
    await put('d/two', 'edited by someone else')
    const done = await apply(change.id)
    expect(done).toMatchObject({ status: 'partial', receipt: { itemsDone: 1, problemsTotal: 1 } })
    expect(done.receipt?.problems[0]).toMatchObject({ key: 'd/two', reason: 'conflict' })
    expect(await exists('d/one')).toBe(false)
    expect(await read('d/two')).toBe('edited by someone else')
  })

  it('undoes a delete in a versioned bucket, and says why it cannot elsewhere', async () => {
    const done = await run({ type: 'delete', items: [{ key: CSV }] })
    expect(await exists(CSV)).toBe(false)
    expect((await apply((await proposeUndo(done.id, { actor: 'human' })).id)).status).toBe(
      'applied',
    )
    expect(await exists(CSV)).toBe(true)

    await put('gone', 'x', CDN)
    const gone = await run({ type: 'delete', items: [{ key: 'gone' }] }, CDN)
    expect(changeView(getChange(gone.id)!)).toMatchObject({
      undoable: false,
      undoBlocker: expect.stringContaining('permanently'),
    })
  })

  it('restores only that key, never one that merely starts with it', async () => {
    for (const key of ['r/a', 'r/ab']) {
      await put(key, key)
      await driver().deleteObjects(LAKE, [{ key }])
    }
    expect((await run({ type: 'undelete', keys: ['r/a'] })).status).toBe('applied')
    expect(await exists('r/a')).toBe(true)
    expect(await exists('r/ab')).toBe(false)
    await expect(propose({ type: 'undelete', keys: ['r/a'] })).rejects.toMatchObject({
      code: 'noop',
    })
  })

  it('saves an edit only over the version that was opened, and keeps its tags and headers', async () => {
    await driver().putObject(LAKE, 'e.json', Buffer.from('{"a":1}'), {
      contentType: 'application/json',
      cacheControl: 'max-age=9',
      metadata: { owner: 'x' },
      tags: { team: 'data' },
    })
    const { etag } = await driver().statObject(LAKE, 'e.json')
    const body = (s: string) => ({ data: Buffer.from(s), length: s.length, maxBytes: 1000 })
    const save = await propose({ type: 'put', key: 'e.json', baseEtag: etag })
    expect((await applyChange(save.id, { confirmed: true, body: body('{"a":2}') })).status).toBe(
      'applied',
    )
    expect(await driver().statObject(LAKE, 'e.json')).toMatchObject({
      contentType: 'application/json',
      cacheControl: 'max-age=9',
      metadata: { owner: 'x' },
      tags: { team: 'data' },
    })
    await expect(propose({ type: 'put', key: 'e.json', baseEtag: etag })).rejects.toMatchObject({
      code: 'conflict',
    })

    const now = (await driver().statObject(LAKE, 'e.json')).etag
    const late = await propose({ type: 'put', key: 'e.json', baseEtag: now })
    await put('e.json', 'theirs')
    expect((await applyChange(late.id, { confirmed: true, body: body('mine') })).status).toBe(
      'conflict',
    )
    expect(await read('e.json')).toBe('theirs')
  })

  it('does not store a cut-off or oversized upload', async () => {
    const upload = async (data: string, length: number | undefined, maxBytes: number) => {
      const c = await propose({ type: 'put', key: 'big' })
      return applyChange(c.id, {
        confirmed: true,
        body: { data: Readable.from([Buffer.from(data)]), length, maxBytes },
      })
    }
    expect((await upload('12345', 10, 100)).status).toBe('failed')
    expect((await upload('1234567890', undefined, 5)).status).toBe('failed')
    expect(await exists('big')).toBe(false)
    expect(jobs.list().every((j) => j.status !== 'running')).toBe(true)
  })

  it('syncs by whole folder names, skips what is there, and never deletes', async () => {
    await put('src/a', 'A')
    await put('src/b', 'B')
    await put('src2/c', 'C')
    await put('dst/a', 'A', CDN)
    await put('dst/old', 'old', CDN)
    const change = await propose({
      type: 'sync',
      prefix: 'src',
      destBucket: CDN,
      destPrefix: 'dst',
    })
    expect(change.op).toMatchObject({ kind: 'copy', skipped: 1 })
    expect((await apply(change.id)).status).toBe('applied')
    expect(await read('dst/b', CDN)).toBe('B')
    expect(await exists('dst/old', CDN)).toBe(true)
    const all = await driver().listObjects(CDN, { prefix: 'dst', delimiter: '' })
    expect(all.objects.map((o) => o.key)).toEqual(['dst/a', 'dst/b', 'dst/old'])
    await expect(
      propose({ type: 'sync', prefix: 'src', destBucket: LAKE, destPrefix: 'src/copy' }),
    ).rejects.toMatchObject({ code: 'invalid' })
  })

  it('copies over nothing that appeared after the proposal', async () => {
    await put('c/a', 'mine')
    const change = await propose({ type: 'copy', keys: ['c/a'], destBucket: CDN, destPrefix: 'to' })
    await put('to/c/a', 'theirs', CDN)
    expect((await apply(change.id)).status).toBe('conflict')
    expect(await read('to/c/a', CDN)).toBe('theirs')
  })

  it('stops a cancelled copy and reports how far it got', async () => {
    const keys = Array.from({ length: 30 }, (_, i) => `many/${i}`)
    for (const k of keys) await put(k, k)
    const change = await propose({ type: 'copy', keys, destBucket: CDN })
    const real = driver().copyObject.bind(driver())
    let n = 0
    vi.spyOn(driver(), 'copyObject').mockImplementation(async (...args) => {
      if (++n === 8) jobs.cancel(jobs.list()[0]!.id)
      return real(...args)
    })
    const done = await apply(change.id)
    expect(done.status).toBe('partial')
    expect(done.receipt?.itemsDone).toBeLessThan(30)
    expect(done.receipt?.error).toMatch(/^Cancelled: \d+ of 30/)
    expect(jobs.get(done.jobId!)?.status).toBe('cancelled')
  })

  it('refuses a tag write over tags someone else changed', async () => {
    await put('t', 'x')
    const change = await propose({ type: 'tags', key: 't', tags: { a: '1' }, baseTags: {} })
    await driver().setObjectTags(LAKE, 't', { theirs: '1' })
    expect((await apply(change.id)).status).toBe('conflict')
    expect((await driver().statObject(LAKE, 't')).tags).toEqual({ theirs: '1' })
  })

  it('creates only sane folders', async () => {
    for (const prefix of ['a', '/a/', 'a//b/', '../x/', 'a\\b/', 'a\u0000/']) {
      await expect(propose({ type: 'folder', prefix })).rejects.toMatchObject({ code: 'invalid' })
    }
  })
})

describe('the queue', () => {
  it('lets only one caller apply a change', async () => {
    const change = await propose({ type: 'folder', prefix: 'once/' })
    const results = await Promise.allSettled([apply(change.id), apply(change.id), apply(change.id)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    await expect(apply(change.id)).rejects.toMatchObject({ code: 'state' })
  })

  it('never applies a rejected or day-old change', async () => {
    const a = await propose({ type: 'folder', prefix: 'a/' })
    rejectChange(a.id)
    await expect(apply(a.id)).rejects.toMatchObject({ code: 'state' })

    const b = await propose({ type: 'folder', prefix: 'b/' })
    const old = { ...b, createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() }
    getDb().prepare('UPDATE change SET body = ? WHERE id = ?').run(JSON.stringify(old), b.id)
    expect(getChange(b.id)?.status).toBe('expired')
    await expect(apply(b.id)).rejects.toThrow(/24 hours/)
  })

  it('shows a change whose process died as interrupted, and does not run it again', async () => {
    const change = await propose({ type: 'folder', prefix: 'dead/' })
    getDb()
      .prepare("UPDATE change SET status = 'applying', owner = '4194000:gone' WHERE id = ?")
      .run(change.id)
    expect(getChange(change.id)?.status).toBe('interrupted')
    await expect(apply(change.id)).rejects.toThrow(/interrupted/)
  })

  it('hands out a share link once and never stores it', async () => {
    const done = await run({ type: 'share', key: CSV, expiresInSec: 3600 })
    expect(done.receipt?.shareUrl).toBeTruthy()
    expect(getChange(done.id)?.receipt?.shareUrl).toBeUndefined()
    getDb().exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(readFileSync(join(env.home, 'state.db')).includes(done.receipt!.shareUrl!)).toBe(false)
  })

  it('cuts long lists only in the short view', async () => {
    const keys = Array.from({ length: 60 }, (_, i) => `l/${i}`)
    for (const k of keys) await put(k, k)
    const change = await propose({ type: 'delete', items: keys.map((key) => ({ key })) })
    expect((changeView(change).op as { items: unknown[] }).items).toHaveLength(50)
    expect(changeView(change).itemsTotal).toBe(60)
    expect((changeView(change, true).op as { items: unknown[] }).items).toHaveLength(60)
    expect(listChanges({ bucket: CDN })).toEqual([])
  })
})
