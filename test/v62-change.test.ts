/** Receipts, refusals and undo messages that were wrong in v61. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readBucket } from '../src/change/config.js'
import { jobs } from '../src/change/jobs.js'
import { applyChange, proposeChange, proposeUndo } from '../src/change/kernel.js'
import { getChange } from '../src/change/store.js'
import type { Intent } from '../src/change/types.js'
import { getSandboxDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { probeCors } from '../src/engine/cors.js'
import { getDb } from '../src/state/db.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { toolText } from '../src/tools/output.js'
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

const driver = () => getSandboxDriver() as StorageDriver
const propose = (intent: Intent, bucket = LAKE) =>
  proposeChange({ connectionId: 'sandbox', bucket, intent, actor: 'human' })
const apply = (id: string) => applyChange(id, { confirmed: true })
const run = async (intent: Intent, bucket = LAKE) => apply((await propose(intent, bucket)).id)
const lost = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
/** The write happens, but its answer never arrives. */
function loseAnswer(method: 'putObject' | 'setObjectTags' | 'createBucket') {
  const d = driver() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
  const real = d[method]!.bind(d)
  vi.spyOn(d, method).mockImplementation(async (...args) => {
    await real(...args)
    throw lost()
  })
}

describe('lifecycle', () => {
  const rule = { id: 'r', status: 'Enabled' as const, prefix: 'tmp/', expirationDays: 5 }

  it('confirms and can undo the removal of the last rule although AWS had a size default', async () => {
    let state = { rules: [{ ...rule }], min: 'all_storage_classes_128K' as string | undefined }
    const gov = await driver().getBucketGovernance(LAKE)
    vi.spyOn(driver(), 'getBucketGovernance').mockImplementation(async () => ({
      ...gov,
      lifecycleRules: state.rules,
      lifecycleTransitionMinSize: state.min,
    }))
    vi.spyOn(driver(), 'putBucketLifecycle' as never).mockImplementation((async (
      _b: string,
      rules: (typeof state)['rules'],
    ) => {
      state = { rules, min: rules.length > 0 ? 'all_storage_classes_128K' : undefined }
    }) as never)
    const { versions } = await readBucket(driver(), LAKE)
    const done = await run({
      type: 'config',
      section: 'lifecycle',
      value: { rules: [] },
      baseVersion: versions.lifecycle!,
    })
    expect(done.receipt!.verified).toBe('verified')
    await apply((await proposeUndo(done.id, { actor: 'human' })).id)
    expect(state.rules).toHaveLength(1)
  })

  it('keeps an untouched rule with a date, and does not accept a new one without days', async () => {
    const dated = {
      id: 'old',
      status: 'Enabled' as const,
      prefix: 'a/',
      transitions: [{ storageClass: 'GLACIER' }],
      raw: { ID: 'old', Transitions: [{ Date: '2030-01-01', StorageClass: 'GLACIER' }] },
    }
    await driver().putBucketLifecycle!(LAKE, [dated])
    const { versions } = await readBucket(driver(), LAKE)
    const { raw: _raw, ...asRead } = dated
    const edit = (rules: unknown[]) =>
      propose({
        type: 'config',
        section: 'lifecycle',
        value: { rules },
        baseVersion: versions.lifecycle!,
      })
    const change = await edit([asRead, rule])
    expect(change.op).toMatchObject({ after: { rules: [dated, rule] } })
    await expect(edit([{ ...asRead, id: 'new' }])).rejects.toThrow(/needs days/)
  })

  it('says what a rule for the whole bucket would do before anyone approves it', async () => {
    const { versions } = await readBucket(driver(), LAKE)
    const transitions = [{ days: 1, storageClass: 'DEEP_ARCHIVE' }]
    const add = (prefix: string) =>
      propose({
        type: 'config',
        section: 'lifecycle',
        value: { rules: [{ id: 'x', status: 'Enabled', prefix, transitions }] },
        baseVersion: versions.lifecycle!,
      })
    expect((await add('')).risks.map((r) => r.code)).toContain('cost')
    expect((await add('no-such-folder/')).notes.join()).toMatch(/typo/)
  })
})

describe('when the answer to a write is lost', () => {
  it('keeps a versioned delete undoable', async () => {
    const d = driver()
    const real = d.deleteObjects.bind(d)
    vi.spyOn(d, 'deleteObjects').mockImplementationOnce(async (bucket, items) => {
      await real(bucket, items)
      return {
        deleted: 0,
        items: [],
        errors: items.map((i) => ({ key: i.key, message: 'socket hang up' })),
      }
    })
    const done = await run({ type: 'delete', items: [{ key: CSV }] })
    expect(done.status).toBe('applied')
    await apply((await proposeUndo(done.id, { actor: 'human' })).id)
    expect((await d.statObject(LAKE, CSV)).key).toBe(CSV)
  })

  it.each([
    ['putObject', { type: 'folder', prefix: 'new/' }],
    ['setObjectTags', { type: 'tags', key: CSV, tags: { a: '1' } }],
  ] as const)('looks before calling %s failed', async (method, intent) => {
    loseAnswer(method)
    expect((await run(intent as Intent)).status).toBe('applied')
  })

  it('counts an upload that is already gone as discarded', async () => {
    const change = await propose({ type: 'abort_multiparts', olderThanHours: 0 })
    vi.spyOn(driver(), 'abortMultipartUpload').mockRejectedValue(
      Object.assign(new Error('gone'), { name: 'NoSuchUpload' }),
    )
    expect((await apply(change.id)).status).toBe('applied')
  })
})

describe('exact versions', () => {
  it('leaves out versions that do not exist, counts each once, and names delete markers', async () => {
    await driver().deleteObjects(LAKE, [{ key: CSV }])
    const { versions } = await driver().listObjectVersions(LAKE, { prefix: CSV })
    const marker = versions.find((v) => v.isDeleteMarker)!
    const item = { key: CSV, versionId: marker.versionId }
    const change = await propose({
      type: 'delete',
      items: [item, item, { key: CSV, versionId: 'nope' }],
    })
    expect(change.op).toMatchObject({ items: [item] })
    expect(change.notes.join()).toMatch(/1 version no longer exist.*delete marker/s)
    await expect(
      propose({ type: 'delete', items: [{ key: 'none', versionId: 'v' }] }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('does not walk everything under a short key to restore it', async () => {
    const d = driver()
    const list = vi.spyOn(d, 'listObjectVersions').mockResolvedValue({
      versions: [{ key: 'logs/1', versionId: 'v', isLatest: true } as never],
      truncated: true,
      nextCursor: 'more',
    })
    await expect(propose({ type: 'undelete', keys: ['logs/'] })).rejects.toThrow(/is not deleted/)
    expect(list).toHaveBeenCalledTimes(1)
  })
})

it('names empty folder markers that a sync leaves out', async () => {
  await driver().putObject(LAKE, 'src/empty/', Buffer.alloc(0))
  await driver().putObject(LAKE, 'src/a', Buffer.from('a'))
  const change = await propose({ type: 'sync', prefix: 'src/', destBucket: CDN, destPrefix: 'd' })
  expect(change.notes.join()).toMatch(/1 empty folder marker/)
})

it('shows a line break in a key as a code, so it cannot add a line to the diff', async () => {
  const key = 'a.txt\n+ GET link for harmless.txt'
  await driver().putObject(LAKE, key, Buffer.from('x'))
  const change = await propose({ type: 'share', key, expiresInSec: 60 })
  expect(change.diff.split('\n')).toHaveLength(1)
})

it('calls a copy finished when the cancel came after the last object', async () => {
  const change = await propose({ type: 'copy', keys: [CSV], destBucket: CDN })
  const d = driver()
  const real = d.copyObject.bind(d)
  vi.spyOn(d, 'copyObject').mockImplementation(async (...args) => {
    const res = await real(...args)
    jobs.cancel(jobs.list(1)[0]!.id)
    return res
  })
  const done = await apply(change.id)
  expect(done).toMatchObject({ status: 'applied' })
  expect(done.receipt!.error).toBeUndefined()
  expect(jobs.get(done.jobId!)?.status).toBe('completed')
})

it('does not believe a pid that another program uses now', async () => {
  const change = await propose({ type: 'folder', prefix: 'x/' })
  const old = Date.now() - 3600_000
  getDb()
    .prepare("UPDATE change SET status = 'applying', owner = ? WHERE id = ?")
    .run(`1:someone:${old}`, change.id)
  expect(getChange(change.id)!.status).toBe('interrupted')
})

it('refuses to apply a demo change in another program, where it would change nothing', async () => {
  const change = await propose({ type: 'folder', prefix: 'x/' })
  const body = JSON.stringify(change).replace(/demo data of [\w-]+/, 'demo data of another program')
  getDb().prepare('UPDATE change SET body = ? WHERE id = ?').run(body, change.id)
  const done = await apply(change.id)
  expect(done.status).toBe('conflict')
  expect(done.receipt!.error).toMatch(/only inside the program/)
})

it('pages a long listing without losing an entry between two answers', async () => {
  resetSandboxDriver()
  const names = Array.from({ length: 900 }, (_, i) => `many/${'x'.repeat(40)}-${1000 + i}`)
  for (const name of names) await driver().putObject(LAKE, name, Buffer.from('x'))
  const seen: string[] = []
  let cursor: string | undefined
  do {
    const text = toolText(
      await inspectStorage(
        {
          operation: 'list',
          connection: 'sandbox',
          bucket: LAKE,
          prefix: 'many/',
          limit: 1000,
          cursor,
        },
        { cwd: env.home },
      ),
    )
    expect(text).not.toContain('outputCut')
    const page = JSON.parse(text)
    seen.push(...page.objects.map((o: { key: string }) => o.key))
    cursor = page.nextCursor
  } while (cursor)
  expect(seen).toEqual(names)
})

it('shows the biggest folders of a wide bucket and says how many it left out', async () => {
  for (let i = 0; i < 70; i++) await driver().putObject(CDN, `wide/${i}/a`, Buffer.from('x'))
  const input = { operation: 'space' as const, connection: 'sandbox', bucket: CDN, prefix: 'wide/' }
  const text = toolText(await inspectStorage(input, { cwd: env.home }))
  expect(text).not.toContain('outputCut')
  expect(JSON.parse(text).folder).toMatchObject({
    state: 'complete',
    objectCount: 70,
    foldersNotShown: 20,
  })
})

it('does not take a setting the storage does not offer for an empty one', async () => {
  const gov = await driver().getBucketGovernance(LAKE)
  vi.spyOn(driver(), 'getBucketGovernance').mockResolvedValue({
    ...gov,
    corsRules: [],
    unsupportedSections: ['cors'],
  })
  expect((await readBucket(driver(), LAKE)).versions.cors).toBeUndefined()
  await expect(
    propose({ type: 'fix', fix: 'add_cors_rule', origins: ['https://a.example'] } as Intent),
  ).rejects.toMatchObject({ code: 'unsupported' })
  await expect(probeCors(driver(), LAKE, { origin: 'https://a.example' })).rejects.toThrow(
    /does not report CORS/,
  )
})
