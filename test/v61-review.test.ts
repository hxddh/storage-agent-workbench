/** Problems found by the independent review of v61. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAgentTurn } from '../src/agent/loop.js'
import { parseIntent } from '../src/change/intent.js'
import { applyChange, changeView, proposeChange, proposeUndo } from '../src/change/kernel.js'
import * as store from '../src/change/store.js'
import type { Intent } from '../src/change/types.js'
import { getDriver, getSandboxDriver } from '../src/drivers/registry.js'
import { SpaceAggregator } from '../src/engine/analytics.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../src/engine/inventory.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'
import { parseJsonExact, toJsonText } from '../src/engine/tabular.js'
import { loadDenyRules, PermissionGate } from '../src/safety/policy.js'
import { createSession, loadMemory, upsertStorageProfile } from '../src/state/files.js'
import { discoverSkills } from '../src/state/skills.js'
import { simulateStorageTransition } from '../src/storage/cost.js'
import { explainPresignedUrl } from '../src/storage/presigned.js'
import { freshHome } from './helpers/home.js'
import { scriptedModel } from './helpers/model.js'

const LAKE = 'prod-datalake' // versioned
const CDN = 'media-cdn-assets' // keeps no versions

let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  env.cleanup()
})

const driver = () => getSandboxDriver()
const propose = (intent: Intent, bucket = LAKE) =>
  proposeChange({ connectionId: 'sandbox', bucket, intent, actor: 'human' })
const run = async (intent: Intent, bucket = LAKE) =>
  applyChange((await propose(intent, bucket)).id, { confirmed: true })
const put = (key: string, body = 'x', bucket = LAKE, opts = {}) =>
  driver().putObject(bucket, key, Buffer.from(body), opts)
const exists = (key: string, bucket = LAKE) =>
  driver()
    .statObject(bucket, key)
    .then(
      () => true,
      () => false,
    )
const lost = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })

describe('undo', () => {
  it('is not offered when the written settings read back differently', async () => {
    const real = driver().getBucketGovernance.bind(driver())
    const change = await propose({ type: 'fix', fix: 'add_abort_multipart_rule' })
    let reads = 0
    vi.spyOn(driver(), 'getBucketGovernance').mockImplementation(async (b) => {
      const gov = await real(b)
      // Someone else replaces the rules between our write and our read.
      return ++reads === 1 ? gov : { ...gov, lifecycleRules: [] }
    })
    const done = await applyChange(change.id, { confirmed: true })
    expect(done.receipt?.verified).toBe('mismatch')
    expect(changeView(done).undoable).toBe(false)
  })

  it('leaves a later delete by someone else alone, and can be repeated after a partial undo', async () => {
    for (const k of ['a', 'b']) await put(k)
    const del = await run({ type: 'delete', items: [{ key: 'a' }, { key: 'b' }] })
    await put('a', 'newer')
    await driver().deleteObjects(LAKE, [{ key: 'a' }])
    const undo = await proposeUndo(del.id, 'human')
    expect(undo.op).toMatchObject({ items: [{ key: 'b' }] })
    expect(undo.notes[0]).toMatch(/deleted again/)
    expect((await applyChange(undo.id, { confirmed: true })).status).toBe('applied')
    expect(await exists('b')).toBe(true)
    expect(await exists('a')).toBe(false)
  })

  it('is not offered for a delete while versioning is suspended', async () => {
    await put('s')
    vi.spyOn(driver(), 'deleteObjects').mockResolvedValue({
      deleted: 1,
      items: [{ key: 's', deleteMarkerVersionId: 'null' }],
      errors: [],
    })
    const done = await run({ type: 'delete', items: [{ key: 's' }] })
    expect(changeView(done).undoable).toBe(false)
  })
})

describe('a write whose answer is lost', () => {
  const upload = async (key: string) => {
    const change = await propose(parseIntent({ type: 'put', key, size: 3 }), CDN)
    return applyChange(change.id, {
      confirmed: true,
      body: { data: Buffer.from('abc'), length: 3, maxBytes: 100 },
    })
  }

  it('is done when the stored object is provably ours', async () => {
    const real = driver().putObject.bind(driver())
    vi.spyOn(driver(), 'putObject').mockImplementation(async (...args) => {
      await real(...args)
      throw Object.assign(new Error('retried'), { code: 'PreconditionFailed', statusCode: 412 })
    })
    expect((await upload('new.txt')).status).toBe('applied')
  })

  it('fails when nothing was stored, and is unknown when something else is there', async () => {
    const real = driver().putObject.bind(driver())
    const spy = vi.spyOn(driver(), 'putObject').mockRejectedValue(lost())
    expect(await upload('n1')).toMatchObject({
      status: 'failed',
      receipt: { error: 'socket hang up' },
    })
    spy.mockImplementation(async (b, k) => {
      await real(b, k, Buffer.from('someone else'))
      throw lost()
    })
    const done = await upload('n2')
    expect(done.status).toBe('failed')
    expect(done.receipt?.error).toMatch(/unknown whether/)
  })

  it('counts a delete that did happen', async () => {
    await put('d', 'x', CDN)
    const real = driver().deleteObjects.bind(driver())
    vi.spyOn(driver(), 'deleteObjects').mockImplementation(async (...args) => {
      await real(...args)
      return { deleted: 0, items: [], errors: [{ key: 'd', message: 'socket hang up' }] }
    })
    expect((await run({ type: 'delete', items: [{ key: 'd' }] }, CDN)).status).toBe('applied')
  })
})

it('says what happened when the result cannot be saved', async () => {
  const change = await propose({ type: 'folder', prefix: 'f/' })
  vi.spyOn(store, 'saveChange').mockImplementation(() => {
    throw new Error('disk full')
  })
  await expect(applyChange(change.id, { confirmed: true, background: true })).rejects.toThrow(
    /applied, 1 of 1 written.*disk full/,
  )
})

it('does not apply a change after its connection was pointed elsewhere', async () => {
  const profile = {
    name: 'c',
    provider: 'minio' as const,
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:1',
    accessKeyId: 'one',
    secretAccessKey: 'secret-one',
  }
  upsertStorageProfile(profile)
  vi.spyOn(getDriver('c'), 'statObject').mockRejectedValue(
    Object.assign(new Error('none'), { code: 'NoSuchKey' }),
  )
  const change = await proposeChange({
    connectionId: 'c',
    bucket: 'b',
    intent: { type: 'folder', prefix: 'x/' },
    actor: 'human',
  })
  upsertStorageProfile({ ...profile, accessKeyId: 'two' })
  const done = await applyChange(change.id, { confirmed: true })
  expect(done).toMatchObject({ status: 'conflict', receipt: { itemsDone: 0 } })
  expect(done.receipt?.error).toMatch(/different account/)
})

describe('what the approver reads', () => {
  it('cannot be forged by a key', async () => {
    const key = 'a\n+ harmless\u202e.txt'
    await put(key)
    const change = await propose({ type: 'delete', items: [{ key }] })
    expect(change.diff).toBe('- a\\u{a}+ harmless\\u{202e}.txt')
  })

  it('names the storage class and lists replaced objects first', async () => {
    for (const k of ['a', 'b']) await put(k, k, CDN)
    await put('t/b', 'old', CDN)
    const change = await propose(
      {
        type: 'copy',
        keys: ['a', 'b'],
        destBucket: CDN,
        destPrefix: 't/',
        storageClass: 'GLACIER_IR',
      },
      CDN,
    )
    expect(change.diff).toBe('~ t/b\n+ t/a')
    expect(change.notes).toContain('The copies are stored as GLACIER_IR.')
  })
})

describe('copy, sync and storage class', () => {
  it('stops when the source is replaced before it is read for another connection', async () => {
    await put('a.txt', 'old!')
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
    let written = ''
    const write = vi.spyOn(dest, 'putObject').mockImplementation(async (_b, _k, body) => {
      for await (const chunk of body as Readable) written += chunk
      return {}
    })
    const copy = async () => {
      const change = await propose({
        type: 'copy',
        keys: ['a.txt'],
        destBucket: 'b',
        destConnectionId: 'other',
      })
      return applyChange(change.id, { confirmed: true })
    }
    expect(await copy()).toMatchObject({ status: 'applied' })
    expect(written).toBe('old!')

    write.mockClear()
    const open = driver().getObjectStream.bind(driver())
    vi.spyOn(driver(), 'getObjectStream').mockImplementation(async (b, k) => {
      await put('a.txt', 'new!') // the same size, after the check
      return open(b, k)
    })
    const done = await copy()
    expect(done).toMatchObject({ status: 'conflict', receipt: { itemsDone: 0 } })
    expect(done.receipt?.problems[0]?.message).toMatch(/source object changed/)
    expect(write).not.toHaveBeenCalled()
  })

  it('keeps the storage class unless told otherwise', async () => {
    await put('ia', 'x', CDN, { storageClass: 'STANDARD_IA' })
    await run({ type: 'copy', keys: ['ia'], destBucket: CDN, destPrefix: 'c/' }, CDN)
    expect((await driver().statObject(CDN, 'c/ia')).storageClass).toBe('STANDARD_IA')
  })

  it('does not strip a leading slash from the source', async () => {
    await put('/x/1')
    await put('x/2')
    const change = await propose({ type: 'sync', prefix: '/x', destBucket: CDN, destPrefix: '/y' })
    expect(change.op).toMatchObject({ items: [{ key: '/x/1', destKey: 'y/1' }] })
  })

  it('repeats the ACL of a rewritten object, or refuses', async () => {
    await put('p', 'x', CDN)
    const acl = vi.spyOn(driver(), 'getObjectAcl')
    const copy = vi.spyOn(driver(), 'copyObject')
    const move = (storageClass: string) =>
      run({ type: 'storage_class', keys: ['p'], storageClass }, CDN)
    acl.mockResolvedValue('public-read' as never)
    expect((await move('STANDARD_IA')).status).toBe('applied')
    expect(copy.mock.calls[0]![4]).toMatchObject({ acl: 'public-read' })
    acl.mockResolvedValue('custom' as never)
    expect(await move('GLACIER_IR')).toMatchObject({ status: 'failed' })
    acl.mockRejectedValue(new Error('denied'))
    expect((await move('GLACIER_IR')).receipt?.warnings?.[0]).toMatch(/ACL/)
    expect(copy).toHaveBeenCalledTimes(2)
  })
})

it('creates a bucket only when it certainly does not exist', async () => {
  const create = (bucket: string) => propose({ type: 'create_bucket' }, bucket)
  await expect(create(CDN)).rejects.toMatchObject({ code: 'conflict' })
  const list = vi.spyOn(driver(), 'listObjects')
  list.mockRejectedValue(Object.assign(new Error('denied'), { code: 'AccessDenied' }))
  await expect(create('someone-elses')).rejects.toMatchObject({ code: 'conflict' })
  list.mockRejectedValue(lost())
  await expect(create('who-knows')).rejects.toThrow('socket hang up')
})

describe('the agent', () => {
  it('gets no project file that links outside the project', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-project-'))
    const project = join(dir, 'project')
    const secret = join(dir, 'secret.md')
    writeFileSync(secret, 'TOP SECRET')
    for (const s of ['linked', 'own']) {
      mkdirSync(join(project, '.sagent/skills', s), { recursive: true })
    }
    symlinkSync(secret, join(project, '.sagent/skills/linked/SKILL.md'))
    writeFileSync(join(project, '.sagent/skills/own/SKILL.md'), `key sk-ant-${'a'.repeat(24)}`)
    symlinkSync(secret, join(project, 'STORAGE.md'))
    const skills = discoverSkills(project)
    expect(skills.has('linked')).toBe(false)
    expect(skills.get('own')?.body).toBe('key [REDACTED_API_KEY]')
    expect(loadMemory(project).projectContext).toBe('')
    rmSync(join(project, 'STORAGE.md'))
    writeFileSync(join(project, 'STORAGE.md'), 'notes')
    expect(loadMemory(project).projectContext).toBe('notes')
    rmSync(dir, { recursive: true })
  })

  it('cannot step around a deny rule by leaving the connection out or padding it', () => {
    writeFileSync(join(env.home, 'policy.json'), '{"deny":["\\"connection\\":\\"sandbox\\""]}')
    const gate = new PermissionGate('default')
    for (const connection of [undefined, '', ' sandbox ', 'sandbox']) {
      expect(() =>
        gate.assertAllowed('propose_change', { type: 'x', connection, bucket: 'b' }),
      ).toThrow(/deny rule/)
    }
    const copy = { bucket: 'b', destBucket: 'c' }
    writeFileSync(join(env.home, 'policy.json'), '{"deny":["\\"destConnection\\":\\"sandbox\\""]}')
    expect(() => new PermissionGate('default').assertAllowed('propose_change', copy)).toThrow(
      /deny/,
    )
  })

  it('stays off when the deny rules are null or a dangling link', () => {
    writeFileSync(join(env.home, 'policy.json'), '{"deny":null}')
    expect(() => loadDenyRules()).toThrow(/must be a list/)
    const other = freshHome()
    symlinkSync(join(other.home, 'gone'), join(other.home, 'policy.json'))
    expect(() => loadDenyRules()).toThrow(/not valid/)
    other.cleanup()
  })

  it('does not call an abnormal end complete', async () => {
    const { model } = scriptedModel([{ text: 'half', finish: 'other' }])
    const res = await runAgentTurn({
      session: createSession(env.home),
      prompt: 'go',
      cwd: env.home,
      mode: 'default',
      model,
      gate: new PermissionGate('default'),
    } as never)
    expect(res.stopReason).toBe('interrupted')
  })
})

describe('analysis', () => {
  it('refuses the inventory of another bucket and finds the newest one', async () => {
    const manifest = { sourceBucket: 'other', fileFormat: 'CSV', fileSchema: 'Bucket,Key,Size' }
    await put(
      'inventory/manifest.json',
      JSON.stringify({ ...manifest, files: [{ key: 'x' }] }),
      CDN,
    )
    await expect(analyzeBucketInventory(driver(), CDN, 'inventory/manifest.json')).rejects.toThrow(
      /describes the bucket "other"/,
    )
    // The newest is the last one written, also when the clock of this machine is set back meanwhile.
    const start = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    for (let i = 100; i < 1200; i++) {
      vi.setSystemTime(start + i)
      await put(`inventory/other/daily/${i}/manifest.json`, '{}', CDN)
    }
    const found = await discoverBucketInventories(driver(), CDN)
    expect(found.map((f) => f.manifestKey)).toContain('inventory/other/daily/1199/manifest.json')
  })

  it('warns when SQL would misread cells or the text is not UTF-8', async () => {
    const sql = async (body: Buffer | string, query: string) => {
      await driver().putObject(CDN, 't.csv', Buffer.from(body as string))
      return queryCloudObjectSql(driver(), CDN, 't.csv', query)
    }
    const amounts = await sql('amt\n"1,234.50"\n2000\n', 'SELECT amt FROM data')
    expect(amounts.notes.join()).toMatch(/first digits only/)
    const powers = await sql('v\n1e3\n2e2\n', 'SELECT MAX(v) AS top FROM data WHERE v > 500')
    expect(powers.rows).toEqual([{ top: 1000 }])
    const distinct = async (...values: string[]) =>
      (
        await sql(
          `v\n${values.join('\n')}\n`,
          'SELECT COUNT(DISTINCT v) AS n, typeof(MAX(v)) AS type FROM data',
        )
      ).rows[0]
    const text = { n: 2, type: 'text' }
    expect(await distinct('9007199254740992e0', '9007199254740993e0')).toEqual(text)
    expect(await distinct('9007199254740992.0', '9007199254740993.0')).toEqual(text)
    expect(await distinct('0.30000000000000004', '0.10000000000000001')).toEqual({
      n: 2,
      type: 'real',
    })
    const gbk = await sql(
      Buffer.from([...Buffer.from('city\n'), 0xb1, 0xb1, 0xbe, 0xa9, 0x0a]),
      'SELECT * FROM data',
    )
    expect(gbk.notes.join()).toMatch(/not valid UTF-8/)
  })

  it('keeps every digit wherever the decimal point is', () => {
    const text = '{"n":123456789.12345678901}'
    expect(toJsonText(parseJsonExact(text))).toBe(text)
  })

  it('bills small objects in archive classes as the providers do', () => {
    const billed = (provider: 'aws' | 'oss', storageClass: string) => {
      const a = new SpaceAggregator('b', '', provider)
      a.addObject('k', 10 * 1024, storageClass)
      return a.totalBillableBytes / 1024
    }
    expect(billed('aws', 'GLACIER_IR')).toBe(128)
    expect(billed('aws', 'DEEP_ARCHIVE')).toBe(50)
    expect(billed('oss', 'Archive')).toBe(64)
  })

  it('does not recommend a move that never pays back in time', () => {
    const sim = simulateStorageTransition({
      objectCount: 1_000_000,
      avgObjectBytes: 190 * 1024,
      toTier: 'STANDARD_IA',
      expectedRetentionDays: 40,
    })
    expect(sim.breakevenMonths! * 30).toBeGreaterThan(40)
    expect(sim.verdict).toBe('LONG_PAYBACK')
  })

  it('reads the bucket from dotted, dual-stack and China hosts, and accepts acceleration', () => {
    const q =
      '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=A%2F20260101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20260101T000000Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host&X-Amz-Signature=x'
    for (const [host, bucket] of [
      ['my.site.s3.us-east-1.amazonaws.com', 'my.site'],
      ['b.s3.dualstack.us-east-1.amazonaws.com', 'b'],
      ['b.s3.cn-north-1.amazonaws.com.cn', 'b'],
    ]) {
      expect(explainPresignedUrl(`https://${host}/a/b.txt${q}`)).toMatchObject({
        bucket,
        key: 'a/b.txt',
      })
    }
    const oss = explainPresignedUrl(
      'https://b.oss-accelerate.aliyuncs.com/k?x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-credential=A%2F20260101%2Fcn-hangzhou%2Foss%2Faliyun_v4_request&x-oss-date=20260101T000000Z&x-oss-expires=600&x-oss-signature=x',
      new Date('2026-01-01T00:01:00Z'),
    )
    expect(oss).toMatchObject({ valid: true, issues: [] })
  })
})
