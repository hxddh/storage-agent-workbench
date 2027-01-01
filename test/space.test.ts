/** What a bucket holds: the provider's totals, one folder read by listing, and lifecycle impact. */
import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { BucketTotals, ObjectVersion, StorageDriver } from '../src/drivers/types.js'
import { lifecycleImpact } from '../src/engine/rule-impact.js'
import { readSpace, UsageTotals } from '../src/engine/space.js'
import type { FolderReport } from '../src/engine/space-types.js'
import { bucketOf, type Files } from './helpers/bucket.js'

const GIB = 1024 ** 3

/** 9 folders with 3 objects each, and 2 objects at the root. */
const files: Files = { 'root-a.txt': Buffer.alloc(250), 'root-b.txt': Buffer.alloc(350) }
for (let f = 0; f < 9; f++) {
  for (let k = 0; k < 3; k++) files[`folder-${f}/${k}.bin`] = Buffer.alloc((f + 1) * 100 + k * 10)
}
const totalBytes = Object.values(files).reduce((sum, b) => sum + b.length, 0)

const folderOf = async (driver: StorageDriver, requestBudget?: number, prefix = '') =>
  (await readSpace(driver, 'b', { folder: true, prefix, requestBudget })).folder as FolderReport
const sum = (list: object[], key: string) =>
  list.reduce((s, x) => s + ((x as Record<string, number>)[key] ?? 0), 0)

/** Counts every request to a listing. */
function counted(driver: StorageDriver) {
  const calls = { n: 0 }
  for (const name of ['listObjects', 'listObjectVersions', 'listMultipartUploads'] as const) {
    const real = driver[name].bind(driver) as (...a: unknown[]) => unknown
    ;(driver as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      calls.n++
      return real(...args)
    }
  }
  return { driver, calls }
}

const totals = (over: Partial<BucketTotals> = {}): Partial<StorageDriver> => ({
  getBucketTotals: async () => ({
    source: 'Amazon CloudWatch',
    asOf: '2026-12-29',
    totalBytes: 100 * GIB,
    objectCount: 5_000_000,
    classes: [{ storageClass: 'STANDARD', bytes: 100 * GIB }],
    trend: [],
    notes: [],
    ...over,
  }),
})

describe('whole-bucket totals', () => {
  it('come from the provider without listing anything', async () => {
    const { driver, calls } = counted(bucketOf(files, { over: totals() }))
    const report = await readSpace(driver, 'b')
    expect(report).toMatchObject({
      totals: { state: 'known', monthlyUsd: 2.3, totals: { objectCount: 5_000_000 } },
    })
    expect(report.folder).toBeUndefined()
    expect(calls.n).toBe(0)
  })

  it('are unknown with a reason, never sampled', async () => {
    const denied = { getBucketTotals: () => Promise.reject(new Error('needs cloudwatch:Get')) }
    expect((await readSpace(bucketOf(files, { over: denied }), 'b')).totals).toEqual({
      state: 'unknown',
      reason: 'needs cloudwatch:Get',
    })
    expect((await readSpace(bucketOf(files), 'b')).totals.state).toBe('unknown')
  })

  it('have no price when a class has none', async () => {
    const classes = [
      { storageClass: 'STANDARD', bytes: GIB },
      { storageClass: 'ARCHIVE', bytes: GIB },
    ]
    const over = { provider: 'bos' as const, ...totals({ classes }) }
    const report = await readSpace(bucketOf(files, { over }), 'b')
    expect(JSON.stringify(report)).not.toContain('monthlyUsd')
  })
})

describe('folder report', () => {
  it.each([1, 2, 3, 7])('is complete and adds up, page size %i', async (pageSize) => {
    const report = await folderOf(bucketOf(files, { pageSize }))
    expect(report).toMatchObject({ state: 'complete', objectCount: 29, bytes: totalBytes })
    expect(report.reason).toBeUndefined()
    for (const list of [report.classes, report.sizes, report.folders]) {
      expect(sum(list, 'bytes')).toBe(totalBytes)
    }
    expect(report.folders).toHaveLength(10)
    expect(report.folders.every((f) => f.state === 'complete')).toBe(true)
    expect(report.oldVersions).toMatchObject({ state: 'complete', count: 0 })
    expect(report.largest[0]!.size).toBe(920)
  })

  it.each([1, 2, 3, 5, 20, 40])('never sends more than %i requests', async (budget) => {
    const { driver, calls } = counted(bucketOf(files, { pageSize: 1 }))
    const report = await folderOf(driver, budget)
    expect(calls.n).toBeLessThanOrEqual(budget)
    expect(report).toMatchObject({ state: 'stopped', requests: calls.n, requestBudget: budget })
    expect(report.reason).toMatch(/requests/)
    expect(report.objectCount).toBeLessThan(29)
  })

  it('names every folder when it stops, and still completes the small ones', async () => {
    const big: Files = { 'z/one': 'x', 'y/one': 'x' }
    for (let i = 0; i < 40; i++) big[`a_logs/${String(i).padStart(3, '0')}`] = '{}'
    const report = await folderOf(bucketOf(big, { pageSize: 2 }), 20)
    const states = Object.fromEntries(report.folders.map((f) => [f.name, f.state]))
    expect(states).toEqual({ a_logs: 'stopped', y: 'complete', z: 'complete' })
  })

  it('reads in key order when there are more folders than requests', async () => {
    const many: Files = {}
    for (let i = 0; i < 50; i++) many[`f${String(i).padStart(2, '0')}/x`] = 'x'
    expect(await folderOf(bucketOf(many), 20)).toMatchObject({ state: 'complete', objectCount: 50 })
    const cut = await folderOf(bucketOf(many, { pageSize: 5 }), 20)
    const done = cut.folders.filter((f) => f.state === 'complete')
    expect(cut.state).toBe('stopped')
    expect(cut.folders).toHaveLength(50)
    expect(done.length).toBeGreaterThan(5)
    expect(done.every((f) => f.objectCount === 1)).toBe(true)
  })

  it('says what could not be read', async () => {
    const denied = () => Promise.reject(new Error('AccessDenied'))
    const over = { listObjectVersions: denied, listMultipartUploads: denied }
    expect(await folderOf(bucketOf(files, { over }))).toMatchObject({
      state: 'complete',
      oldVersions: { state: 'unreadable' },
      unfinishedUploads: { state: 'unreadable' },
    })
    const none = await folderOf(bucketOf(files, { over: { listObjects: denied } }))
    expect(none).toMatchObject({ state: 'unreadable', reason: 'AccessDenied' })
    const driver = bucketOf(files)
    const real = driver.listObjects.bind(driver)
    driver.listObjects = (b, o) => (o?.prefix === 'folder-3/' ? denied() : real(b, o))
    const partly = await folderOf(driver)
    expect(partly.state).toBe('stopped')
    expect(partly.reason).toMatch(/1 of 9 folders.*AccessDenied/)
    expect(partly.folders.find((f) => f.name === 'folder-3')?.state).toBe('unreadable')
  })

  it('is not complete when the server loses the cursor', async () => {
    const report = await folderOf(bucketOf(files, { pageSize: 5, loseCursor: true }))
    expect(report.state).toBe('stopped')
    expect(report.reason).toMatch(/not how to continue/)
  })

  it('counts old versions, and says when it saw only some', async () => {
    const listObjectVersions = async (_b: string, o?: { cursor?: string }) => {
      const start = Number(o?.cursor ?? 0)
      const versions = Array.from(
        { length: 1000 },
        (_, i) =>
          ({ key: 'a', versionId: `${start + i}`, isLatest: false, size: GIB }) as ObjectVersion,
      )
      const truncated = start + 1000 < 5000
      return { versions, truncated, nextCursor: truncated ? String(start + 1000) : undefined }
    }
    const driver = () => bucketOf({ a: 'x' }, { over: { listObjectVersions } })
    expect((await folderOf(driver())).oldVersions).toMatchObject({
      state: 'complete',
      count: 5000,
      monthlyUsd: 115,
    })
    expect((await folderOf(driver(), 4)).oldVersions.state).toBe('stopped')
  })

  it('stops on abort', async () => {
    const signal = AbortSignal.abort()
    await expect(readSpace(bucketOf(files), 'b', { folder: true, signal })).rejects.toThrow(/abort/)
  })

  it('finds the problems of the demo bucket', async () => {
    const report = (await readSpace(new SandboxStorageDriver(), 'prod-datalake', { folder: true }))
      .folder!
    expect(report.state).toBe('complete')
    expect(report.smallUnder128KiB).toBeGreaterThanOrEqual(36)
    expect(report.minimumSizeExtraBytes).toBeGreaterThan(0)
    expect(report.folders.map((f) => f.name)).toContain('raw-iot-tiny')
    expect(report.oldVersions.count).toBeGreaterThanOrEqual(2)
    expect(report.unfinishedUploads).toEqual({ state: 'complete', count: 2 })
  })
})

describe('adding up', () => {
  it('never drops a folder', () => {
    const usage = new UsageTotals('', 'aws')
    for (let i = 0; i < 25_000; i++) usage.addObject(`p${String(i).padStart(6, '0')}/x`, 10)
    usage.addObject('zz-last/huge', 1024 * GIB)
    const report = usage.report('complete', 'complete')
    expect(report.folders[0]!.name).toBe('zz-last')
    expect(report.folders.at(-1)!).toMatchObject({ name: '(other)', state: 'complete' })
    expect(sum(report.folders, 'bytes')).toBe(report.bytes)
    expect(sum(report.folders, 'objectCount')).toBe(25_001)
  })

  it('uses the price and the minimum size of each class', () => {
    const cost = (provider: 'aws' | 'oss' | 'r2' | 'minio', storageClass: string, size = GIB) => {
      const usage = new UsageTotals('', provider)
      usage.addObject('k', size, storageClass)
      return usage.report('complete', 'complete')
    }
    expect(cost('aws', 'ONEZONE_IA').monthlyUsd).toBe(0.01)
    expect(cost('aws', 'GLACIER').monthlyUsd).toBe(0.0036)
    expect(cost('aws', 'DEEP_ARCHIVE').monthlyUsd).toBe(0.001)
    expect(cost('r2', 'STANDARD_IA').monthlyUsd).toBe(0.01)
    expect(cost('minio', 'STANDARD').monthlyUsd).toBeUndefined()
    expect(cost('oss', 'ColdArchive').monthlyUsd).toBeUndefined()
    const KIB = 1024
    expect(cost('aws', 'GLACIER_IR', 10 * KIB).minimumSizeExtraBytes).toBe(118 * KIB)
    expect(cost('oss', 'Archive', 10 * KIB).minimumSizeExtraBytes).toBe(54 * KIB)
  })
})

describe('impact of a lifecycle rule', () => {
  const data = { 'archive/1': 'x', 'archive/2': 'x', 'abc.txt': 'x', 'logs/1': 'x' }
  const rule = (over: object) => ({ id: 'r', status: 'Enabled' as const, ...over })
  const impact = (over: object, driver = bucketOf(data)) =>
    lifecycleImpact(driver, 'b', [rule(over)])

  it('says what the prefix matches', async () => {
    const plain = await impact({ prefix: 'a', expirationDays: 1 })
    expect(plain.notes[0]).toMatch(/plain text, not a folder.*"abc\.txt", "archive\/"/)
    expect(plain.notes[1]).toMatch(/applies to 3 objects under "a"/)
    const folder = await impact({ prefix: 'archive/', expirationDays: 1 })
    expect(folder.notes).toEqual([
      expect.stringMatching(/applies to 2 objects/),
      expect.stringMatching(/deletes 2 of them .* soon/),
    ])
    const typo = await impact({ prefix: 'log/', expirationDays: 1 })
    expect(typo.notes).toEqual([expect.stringMatching(/typo/)])
    expect(typo.risks).toEqual([])
  })

  it('says "at least" when there is more than a few requests can count', async () => {
    const { driver, calls } = counted(bucketOf(files, { pageSize: 1 }))
    const { notes } = await impact({ prefix: 'folder-', expirationDays: 1 }, driver)
    expect(notes[1]).toMatch(/at least 19 objects/)
    expect(calls.n).toBeLessThanOrEqual(20)
  })

  it('gives the fee and the catches of a move', async () => {
    const move = (storageClass: string, prefix?: string) => ({
      ...(prefix ? { prefix } : {}),
      transitions: [{ days: 30, storageClass }],
    })
    const small = await impact(move('STANDARD_IA', 'logs/'))
    expect(small.risks).toEqual([])
    expect(small.notes[1]).toMatch(/at most \$0 .*at least 30 days.*under 128 KiB/)

    const archive = await impact(move('DEEP_ARCHIVE'))
    expect(archive.risks).toEqual([
      { code: 'cost', message: expect.stringMatching(/180 days.*restored.*whole bucket/) },
    ])

    const monitored = bucketOf(data, { over: totals() })
    const large = await impact(move('STANDARD_IA'), monitored)
    expect(large.notes[0]).toMatch(/5,000,000 objects.*CloudWatch/)
    expect(large.risks[0]).toMatchObject({ code: 'cost', message: expect.stringMatching(/\$50 /) })

    const bos = await impact(move('ARCHIVE'), bucketOf(data, { over: { provider: 'bos' } }))
    expect(bos.risks[0]!.message).toMatch(/not known here.*180 days/)
    expect(bos.risks[0]!.message).not.toContain('$')
  })

  it('warns when objects are deleted before the minimum storage time', async () => {
    const { notes } = await impact({
      prefix: 'logs/',
      transitions: [{ days: 30, storageClass: 'GLACIER' }],
      expirationDays: 60,
    })
    expect(notes.join()).toMatch(/deletes objects 30 days after.*90 days are billed/)
  })

  it('turns a failed read into a note, and an abort into an error', async () => {
    const over = { listObjects: () => Promise.reject(new Error('AccessDenied')) }
    const { notes } = await impact({ prefix: 'a/', expirationDays: 1 }, bucketOf(data, { over }))
    expect(notes).toEqual([expect.stringMatching(/could not be checked: AccessDenied/)])
    await expect(
      lifecycleImpact(bucketOf(data), 'b', [rule({ expirationDays: 1 })], AbortSignal.abort()),
    ).rejects.toThrow(/abort/)
  })

  it('ignores rules that are off', async () => {
    const off = { ...rule({ expirationDays: 1 }), status: 'Disabled' as const }
    expect(await lifecycleImpact(bucketOf(data), 'b', [off])).toEqual({
      notes: [],
      risks: [],
      impact: {},
    })
  })
})

it('stops at the time limit with what it has read', async () => {
  const driver = bucketOf(
    Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`a/${i}`, 'x'])),
    { pageSize: 1 },
  )
  const list = driver.listObjects.bind(driver)
  driver.listObjects = async (...args) => {
    await new Promise((r) => setTimeout(r, 20))
    return list(...args)
  }
  const { folder } = await readSpace(driver, 'b', { prefix: 'a/', folder: true, timeLimitMs: 600 })
  expect(folder).toMatchObject({ state: 'stopped', reason: expect.stringMatching(/0.6 seconds/) })
  expect(folder!.objectCount).toBeGreaterThan(0)
  expect(folder!.objectCount).toBeLessThan(200)
})
