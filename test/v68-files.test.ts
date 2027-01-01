/** Moving, renaming and deleting folders: what goes wrong in the middle must lose nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as jobs from '../src/change/jobs.js'
import { applyChange, proposeChange, proposeGoal, proposeUndo } from '../src/change/kernel.js'
import type { Change, Intent } from '../src/change/types.js'
import { getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { parseGoal } from '../src/goals/input.js'
import { type StorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { freshHome } from './helpers/home.js'
import { type S3Server, startS3Server } from './helpers/s3-server.js'

const proto = S3StorageDriver.prototype
let home: ReturnType<typeof freshHome>
let server: S3Server
let far: S3Server
const connect = (name: string, more: Partial<StorageProfile>) =>
  upsertStorageProfile({
    name,
    provider: 's3-compatible',
    region: 'us-east-1',
    accessKeyId: `AK-${name}`,
    secretAccessKey: 'SK',
    forcePathStyle: true,
    ...more,
  })
beforeEach(async () => {
  home = freshHome()
  server = await startS3Server()
  far = await startS3Server()
  connect('one', { endpoint: server.endpoint })
  connect('far', { endpoint: far.endpoint })
  server.buckets.set(
    'b',
    new Map(
      ['logs/', 'logs/a.txt', 'logs/b.txt', 'logs/deep/c.txt', 'logs-old/x', 'top.txt'].map((k) => [
        k,
        Buffer.from(k.endsWith('/') ? '' : `content of ${k}`),
      ]),
    ),
  )
  server.buckets.set('other', new Map())
  far.buckets.set('b', new Map())
  vi.spyOn(proto, 'getObjectAcl').mockResolvedValue(null)
})
afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  far.close()
  home.cleanup()
})

const ask = (intent: Intent, bucket = 'b') =>
  proposeChange({ connectionId: 'one', bucket, actor: 'human', intent })
const yes = (c: Change) => applyChange(c.id, { confirmed: true })
const keys = (bucket = 'b', at = server) => [...at.buckets.get(bucket)!.keys()].sort()
const text = (key: string, bucket = 'b', at = server) =>
  at.buckets.get(bucket)!.get(key)?.toString()
const logsTo = (
  destPrefix: string,
  more: Partial<Extract<Intent, { type: 'move' }>> = {},
): Intent => ({
  type: 'move',
  prefixes: ['logs/'],
  destBucket: 'b',
  destPrefix,
  ...more,
})

describe('a move', () => {
  it('renames one object without a question, and back', async () => {
    const change = await ask({
      type: 'move',
      keys: ['top.txt'],
      destBucket: 'b',
      destKey: 'new.txt',
    })
    expect(change).toMatchObject({ needsConfirm: false })
    expect(change.title).toContain('top.txt')
    const done = await applyChange(change.id, {})
    expect(done).toMatchObject({ status: 'applied', receipt: { moved: [{ key: 'new.txt' }] } })
    expect(text('new.txt')).toBe('content of top.txt')
    expect(keys()).not.toContain('top.txt')
    await yes(await proposeUndo(done.id, { actor: 'human' }))
    expect(text('top.txt')).toBe('content of top.txt')
    expect(keys()).not.toContain('new.txt')
  })

  it('renames a folder with everything in it, and asks first', async () => {
    const change = await ask(logsTo('archive/', { base: 'logs/' }))
    expect(change).toMatchObject({ needsConfirm: true, op: { kind: 'move' } })
    expect((await yes(change)).status).toBe('applied')
    expect(keys()).toEqual([
      'archive/',
      'archive/a.txt',
      'archive/b.txt',
      'archive/deep/c.txt',
      'logs-old/x',
      'top.txt',
    ])
  })

  it('moves to another connection', async () => {
    const done = await yes(await ask(logsTo('in/', { destConnectionId: 'far' })))
    expect(done.status).toBe('applied')
    expect(text('in/logs/a.txt', 'b', far)).toBe('content of logs/a.txt')
    expect(keys()).toEqual(['logs-old/x', 'top.txt'])
    const back = await yes(await proposeUndo(done.id, { actor: 'human' }))
    expect(back.status).toBe('applied')
    expect(text('logs/deep/c.txt')).toBe('content of logs/deep/c.txt')
    expect(keys('b', far)).toEqual([])
  })

  it('replaces nothing, neither what was there nor what came meanwhile', async () => {
    server.buckets.get('other')!.set('a.txt', Buffer.from('theirs'))
    const change = await ask(logsTo('', { destBucket: 'other', base: 'logs/' }))
    expect(change.notes.join()).toContain('1 object(s) stay where they are')
    server.buckets.get('other')!.set('b.txt', Buffer.from('later'))
    const done = await yes(change)
    expect(done.status).toBe('partial')
    expect(text('a.txt', 'other')).toBe('theirs')
    expect(text('b.txt', 'other')).toBe('later')
    expect(text('logs/a.txt')).toBe('content of logs/a.txt')
    expect(text('logs/b.txt')).toBe('content of logs/b.txt')
  })

  it.each([
    ['the copy fails', () => vi.spyOn(proto, 'copyObject').mockRejectedValue(new Error('denied'))],
    [
      'the copy is cut short',
      () =>
        vi.spyOn(proto, 'copyObject').mockImplementation(async (_b, _k, b, k) => {
          server.buckets.get(b)!.set(k, Buffer.from('x'))
          return {}
        }),
    ],
    ['the copy is nowhere', () => vi.spyOn(proto, 'copyObject').mockResolvedValue({})],
    [
      'the original changes while it is copied',
      () => {
        const real = proto.copyObject
        vi.spyOn(proto, 'copyObject').mockImplementation(async function (
          this: S3StorageDriver,
          ...a
        ) {
          const res = await real.apply(this, a)
          server.buckets.get(a[0])!.set(a[1], Buffer.from('written meanwhile'))
          return res
        })
      },
    ],
    [
      'the delete fails',
      () =>
        vi.spyOn(proto, 'deleteObjects').mockResolvedValue({
          deleted: 0,
          items: [],
          errors: [{ key: 'top.txt', message: 'AccessDenied' }],
        }),
    ],
    [
      'the access settings are its own',
      () => vi.mocked(proto.getObjectAcl).mockResolvedValue('custom'),
    ],
  ])('keeps the original when %s', async (_name, breakIt) => {
    const change = await ask({ type: 'move', keys: ['top.txt'], destBucket: 'b', destKey: 'n.txt' })
    breakIt()
    const done = await yes(change)
    expect(done.status).not.toBe('applied')
    expect(done.receipt!.moved ?? []).toEqual([])
    expect(keys()).toContain('top.txt')
  })

  it('never runs beside another change that writes the same place', async () => {
    server.buckets.get('b')!.set('in/a.txt', Buffer.from('CONTENT OF LOGS/A'))
    const first = await ask(logsTo('out/', { base: 'logs/' }))
    const second = await ask({
      type: 'move',
      keys: ['in/a.txt'],
      base: 'in/',
      destBucket: 'b',
      destPrefix: 'out/',
    })
    const results = await Promise.allSettled([yes(first), yes(second)])
    const refused = results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []))
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatch(/Another change is writing the object "out\/a.txt"/)
    const all = keys().map((k) => text(k))
    expect(all).toContain('content of logs/a.txt')
    expect(all).toContain('CONTENT OF LOGS/A')
  })

  it('keeps the original when the copy is somebody else’s', async () => {
    const copy = proto.copyObject
    vi.spyOn(proto, 'copyObject').mockImplementation(async function (this: any, ...args) {
      const done = await copy.apply(this, args)
      server.buckets.get('b')!.set('new.txt', Buffer.from('CONTENT OF TOP.TXT'))
      return done
    })
    const done = await yes(
      await ask({ type: 'move', keys: ['top.txt'], destBucket: 'b', destKey: 'new.txt' }),
    )
    expect(done.status).toBe('failed')
    expect(JSON.stringify(done.receipt)).toContain('does not look like the original')
    expect(text('top.txt')).toBe('content of top.txt')
  })

  it('stops where it is cancelled, and can go back from there', async () => {
    const files = server.buckets.get('b')!
    for (let i = 0; i < 300; i++) files.set(`many/${i}`, Buffer.from(String(i)))
    const change = await ask({
      type: 'move',
      prefixes: ['many/'],
      base: 'many/',
      destBucket: 'b',
      destPrefix: 'moved/',
    })
    const real = proto.copyObject
    let n = 0
    vi.spyOn(proto, 'copyObject').mockImplementation(async function (this: S3StorageDriver, ...a) {
      if (++n === 50) jobs.cancelJob(jobs.listJobs().find((j) => j.kind === 'move')!.id)
      return real.apply(this, a)
    })
    const done = await yes(change)
    const moved = done.receipt!.moved!.length
    expect(done.status).toBe('partial')
    expect(moved).toBeGreaterThan(0)
    expect(moved).toBeLessThan(300)
    // Every object is in one place, and only there.
    const all = keys().filter((k) => k.startsWith('many/') || k.startsWith('moved/'))
    expect(new Set(all.map((k) => k.split('/')[1])).size).toBe(300)
    vi.mocked(proto.copyObject).mockRestore()
    await yes(await proposeUndo(done.id, { actor: 'human' }))
    expect(keys().filter((k) => k.startsWith('many/'))).toHaveLength(300)
    expect(keys().some((k) => k.startsWith('moved/'))).toBe(false)
  })

  it('does not take back what was changed since', async () => {
    const done = await yes(await ask(logsTo('new/')))
    server.buckets.get('b')!.set('new/logs/a.txt', Buffer.from('edited'))
    const undo = await proposeUndo(done.id, { actor: 'human' })
    expect(undo.notes.join()).toContain('1 of the moved objects')
    await yes(undo)
    expect(text('new/logs/a.txt')).toBe('edited')
    expect(keys()).toContain('logs/b.txt')
  })

  it('refuses what makes no sense', async () => {
    await expect(ask(logsTo('logs/in/'))).rejects.toThrow(/into itself/)
    await expect(ask(logsTo(''))).rejects.toThrow(/the same/)
    await expect(ask(logsTo('x/', { prefixes: ['logs'] }))).rejects.toThrow(/end with/)
    await expect(ask(logsTo('x/', { prefixes: ['none/'] }))).rejects.toThrow(
      /nothing in this folder/,
    )
    await expect(
      ask({ type: 'move', keys: ['top.txt', 'logs/a.txt'], destBucket: 'b', destKey: 'x' }),
    ).rejects.toThrow(/names one object/)
  })

  it('takes nothing out of a goal that keeps it', async () => {
    await yes(
      proposeGoal({
        spec: parseGoal({ kind: 'retention', keepDays: 3650, prefixes: ['logs/'] }),
        actor: 'human',
      }),
    )
    await expect(ask(logsTo('gone/', { base: 'logs/' }))).rejects.toMatchObject({ code: 'goal' })
    await expect(
      ask({ type: 'move', keys: ['logs/a.txt'], destBucket: 'b', destKey: 'logs/z.txt' }),
    ).resolves.toMatchObject({ status: 'pending' })
  })
})

describe('deleting a folder', () => {
  it('shows how much it is, takes its marker along and nothing that only looks alike', async () => {
    const change = await ask({ type: 'delete', prefixes: ['logs/'] })
    expect(change.title).toMatch(/^Delete folder logs\/ with 4 objects \(.+\) in b$/)
    expect(change.needsConfirm).toBe(true)
    await yes(change)
    expect(keys()).toEqual(['logs-old/x', 'top.txt'])
  })

  it('refuses more than one change can hold', async () => {
    const page = (n: number) => ({
      bucket: 'b',
      prefix: 'big/',
      folders: [],
      objects: Array.from({ length: 1000 }, (_, i) => ({
        key: `big/${n}-${i}`,
        name: '',
        isFolder: false,
        size: 1,
        etag: 'e',
      })),
      truncated: true,
      nextCursor: String(n + 1),
    })
    vi.spyOn(proto, 'listObjects').mockImplementation(async (_b, o) => page(Number(o?.cursor ?? 0)))
    await expect(ask({ type: 'delete', prefixes: ['big/'] })).rejects.toThrow(/lifecycle rule/)
    expect(vi.mocked(proto.listObjects).mock.calls.length).toBeLessThan(23)
  })

  it('deletes thousands in batches and leaves what changed meanwhile', async () => {
    const files = server.buckets.get('b')!
    for (let i = 0; i < 2500; i++) files.set(`many/${i}`, Buffer.from('x'))
    const change = await ask({ type: 'delete', prefixes: ['many/'] })
    files.set('many/7', Buffer.from('new'))
    const calls = vi.spyOn(proto, 'deleteObjects')
    const done = await yes(change)
    expect(done.status).toBe('partial')
    expect(calls.mock.calls.length).toBe(3)
    expect(keys().filter((k) => k.startsWith('many/'))).toEqual(['many/7'])
  })

  it('can be taken back where versions are kept', async () => {
    const driver = getDriver('sandbox')
    const { folders } = await driver.listObjects('prod-datalake')
    const prefix = folders[0]!.key
    const count = async () =>
      (await driver.listObjects('prod-datalake', { prefix, delimiter: '', maxKeys: 1000 })).objects
        .length
    const before = await count()
    const done = await yes(
      await proposeChange({
        connectionId: 'sandbox',
        bucket: 'prod-datalake',
        actor: 'human',
        intent: { type: 'delete', prefixes: [prefix] },
      }),
    )
    expect(await count()).toBe(0)
    await yes(await proposeUndo(done.id, { actor: 'human' }))
    expect(await count()).toBe(before)
  })
})

it('looks up many keys with a few listings', async () => {
  const files = server.buckets.get('b')!
  for (let i = 0; i < 1500; i++) files.set(`many/${i}`, Buffer.from('x'))
  const stat = vi.spyOn(proto, 'statObject')
  const items = Array.from({ length: 1500 }, (_, i) => ({ key: `many/${i}` }))
  const change = await ask({ type: 'delete', items })
  expect(change.op).toMatchObject({ kind: 'delete' })
  expect(stat.mock.calls.length).toBe(0)
})
