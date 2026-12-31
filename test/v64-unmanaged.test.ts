/** Folders that pile up without a rule: found with few requests, judged, turned into goals. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkModel } from '../src/agent/model-check.js'
import { applyChange, proposeGoal, proposePlan } from '../src/change/kernel.js'
import { getDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { dateIn, findDatedFolders, MAX_DATED_REQUESTS } from '../src/engine/dated-folders.js'
import { parseGoal } from '../src/goals/input.js'
import { rereadBuckets } from '../src/goals/overview.js'
import { dismiss, listGoals, placeOf } from '../src/goals/store.js'
import { dismissCode, findUnmanaged, unmanaged } from '../src/goals/unmanaged.js'
import { getDb } from '../src/state/db.js'
import { removeStorageProfile, upsertStorageProfile } from '../src/state/files.js'
import { inspectStorage } from '../src/tools/inspect.js'
import { bucketOf } from './helpers/bucket.js'
import { type Step, scriptedModel } from './helpers/model.js'

const NOW = new Date('2026-12-30T00:00:00Z')
const DAY = 864e5
const days = (from: string, to: string) => {
  const out: string[] = []
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}
const look = async (keys: string[], managed: string[] = [], over: Partial<StorageDriver> = {}) => {
  const driver = bucketOf(Object.fromEntries(keys.map((k) => [k, 'x'])), { over })
  return findDatedFolders(driver, 'b', {
    managed: (p) => managed.some((m) => p.startsWith(m)),
    now: NOW,
  })
}

describe('a date in a name', () => {
  it.each([
    ['dt=2023-12-27', '2023-12-27'],
    ['20231227', '2023-12-27'],
    ['app.2023_12_27.log.gz', '2023-12-27'],
    ['2023-12', '2023-12'],
    ['month=202312', '2023-12'],
    ['year=2023', '2023'],
    ['2023', '2023'],
    ['v2023', undefined],
    ['order-202312271234567', undefined],
    ['invoice-202312', undefined],
    ['2023-13-01', undefined],
    ['1920x2023', undefined],
    ['part-00012023', undefined],
  ])('%s: %s', (name, want) => {
    expect(dateIn(name)).toBe(want)
  })
})

describe('dated folders', () => {
  it('are found with the oldest and newest date', async () => {
    const { folders, undated, requests } = await look([
      ...days('2026-01-01', '2026-12-29').map((d) => `logs/dt=${d}/a.gz`),
      ...['2019-01-01', '2020-05-01'].map((d) => `old/${d}/a`),
      'images/a.png',
    ])
    expect(folders).toMatchObject([
      { prefix: 'old/', since: '2019-01-01', until: '2020-05-01' },
      { prefix: 'logs/', since: '2026-01-01', until: '2026-12-29' },
    ])
    expect(undated).toBe(1)
    expect(requests).toBe(4)
  })

  it('with more names than a page still show the newest date', async () => {
    const { folders } = await look(days('2023-01-01', '2026-12-29').map((d) => `logs/dt=${d}/a`))
    expect(folders).toEqual([{ prefix: 'logs/dt=20', since: '2023-01-01', until: '2026-12-29' }])
  })

  it('split in years, months and days are followed to the oldest day', async () => {
    const keys = days('2024-11-20', '2026-12-29').map((d) => `logs/${d.replaceAll('-', '/')}/a`)
    expect((await look(keys)).folders).toEqual([
      { prefix: 'logs/', start: 'logs/20', since: '2024-11-20', until: '2026' },
    ])
    const hive = days('2026-02-03', '2026-12-29').map((d) => {
      const [y, m, x] = d.split('-')
      return `t/year=${y}/month=${Number(m)}/day=${Number(x)}/a`
    })
    expect((await look(hive)).folders).toMatchObject([
      { prefix: 't/', since: '2026-02-03', until: '2026-12' },
    ])
  })

  it('next to other names mean only the dated ones', async () => {
    const dates = ['2024-01-01', '2026-12-01']
    expect((await look([...dates.map((d) => `logs/gw-${d}.gz`), 'logs/README'])).folders).toEqual([
      expect.objectContaining({ prefix: 'logs/gw-20' }),
    ])
    expect((await look([...dates.map((d) => `logs/${d}.gz`), 'logs/keep/a'])).folders).toEqual([
      expect.objectContaining({ prefix: 'logs/20' }),
    ])
    expect((await look([...dates.map((d) => `${d}/a`), 'images/a'])).folders).toEqual([
      expect.objectContaining({ prefix: '20' }),
    ])
    expect((await look([...dates.map((d) => `x/${d}.gz`), 'x/2024-plan'])).folders).toEqual([
      expect.objectContaining({ prefix: 'x/20', mixed: true }),
    ])
    expect((await look(dates.map((d) => `${d}/a`))).folders).toEqual([
      expect.objectContaining({ prefix: '' }),
    ])
  })

  it('one level down are named one by one, or as one when all are dated', async () => {
    const dates = ['2024-01-01', '2026-12-01']
    const all = ['a', 'b'].flatMap((app) => dates.map((d) => `logs/${app}/${d}/x`))
    expect((await look(all)).folders).toEqual([
      { prefix: 'logs/', since: '2024-01-01', until: '2026-12-01' },
    ])
    const names = async (keys: string[], managed: string[] = []) =>
      (await look(keys, managed)).folders.map((f) => f.prefix)
    expect(await names([...all, 'logs/conf/x'])).toEqual(['logs/a/', 'logs/b/'])
    expect(await names(all, ['logs/b/'])).toEqual(['logs/a/'])
  })

  it('that somebody looks after, or that are young, are left out', async () => {
    const keys = ['2024-01-01', '2026-12-01'].map((d) => `logs/${d}/x`)
    expect((await look(keys, ['logs/'])).folders).toEqual([])
    expect((await look(keys, [''])).requests).toBe(1)
    const young = days('2026-12-10', '2026-12-29').map((d) => `logs/${d}/x`)
    expect((await look(young)).folders).toEqual([])
    expect((await look(['reports/2024-01-01.pdf'])).folders).toEqual([])
  })

  it('never reach what was not seen', async () => {
    const many = days('2023-01-01', '2026-12-29')
    const prefixes = async (keys: string[]) => (await look(keys)).folders.map((f) => f.prefix)
    expect(await prefixes([...many.map((d) => `logs/${d}/a`), 'logs/users.db'])).toEqual([
      'logs/20',
    ])
    expect(await prefixes([...many.map((d) => `${d}/a`), 'customers/a'])).toEqual(['20'])
    expect(await prefixes([...many.map((d) => `l/app-${d}`), 'l/app-users.db'])).toEqual([
      'l/app-20',
    ])
    expect(await prefixes(Array.from({ length: 26 }, (_, i) => `users/${2001 + i}/photo`))).toEqual(
      [],
    )
  })

  it('are not hidden by other names, and depth that was not read is said', async () => {
    const dates = ['2024-01-01', '2026-12-01']
    const below = dates.map((d) => `logs/app/${d}/x`)
    expect((await look([...below, 'logs/README-2024-01-01.txt'])).folders).toEqual([
      expect.objectContaining({ prefix: 'logs/app/' }),
    ])
    const deep = await look(dates.map((d) => `a/b/c/${d}/x`))
    expect(deep).toMatchObject({ folders: [], undated: 0, notRead: 1 })
    expect(
      (await look([...dates, '2026-12-31', '2027-05-01'].map((d) => `l/${d}/x`))).folders,
    ).toEqual([{ prefix: 'l/', start: 'l/20', since: '2024-01-01', until: '2026-12-31' }])
    const own = dates.map((d) => `logs/dt=${d}/x`)
    expect((await look(own, ['logs/dt='])).folders).toEqual([])
    const each = ['a', 'b'].flatMap((n) => dates.map((d) => `logs/${n}/${d}/x`))
    expect(await look(each, ['logs/a/', 'logs/b/'])).toMatchObject({ folders: [], undated: 0 })
  })

  it('with a newest month of many names tell only the month', async () => {
    const files = days('2026-12-01', '2026-12-29').flatMap((d) =>
      Array.from({ length: 60 }, (_, i) => `logs/${d}-${100 + i}`),
    )
    const old = days('2024-01-01', '2026-11-30').map((d) => `logs/${d}-1`)
    expect((await look([...old, ...files])).folders[0]).toMatchObject({ until: '2026-12' })
  })

  it('cost the same few requests however many folders there are', async () => {
    const keys = Array.from({ length: 300 }, (_, i) => [
      `t${String(i).padStart(3, '0')}/2024-01-01/x`,
      `t${String(i).padStart(3, '0')}/2026-12-01/x`,
    ]).flat()
    const r = await look(keys)
    expect(r.requests).toBe(MAX_DATED_REQUESTS)
    expect(r.folders.length).toBe(MAX_DATED_REQUESTS - 1)
    expect(r.notRead).toBe(300 - r.folders.length)
  })

  it('that may not be listed do not hide the others', async () => {
    const files = Object.fromEntries(
      ['a', 'b'].flatMap((f) => ['2024-01-01', '2026-12-01'].map((d) => [`${f}/${d}/x`, 'x'])),
    )
    const plain = bucketOf(files)
    const r = await findDatedFolders(
      {
        listObjects: async (b, o) => {
          if (o?.prefix === 'a/') throw new Error('AccessDenied')
          return plain.listObjects(b, o)
        },
      },
      'b',
      { managed: () => false, now: NOW },
    )
    expect(r.folders.map((f) => f.prefix)).toEqual(['b/'])
    expect(r.notRead).toBe(1)
  })
})

describe('data without a rule', () => {
  const lake = { connection: 'sandbox', bucket: 'prod-datalake' }
  const found = () => unmanaged().folders.map((f) => `${f.bucket}/${f.prefix}`)
  const setGoal = (goal: object) => {
    const change = proposeGoal({ spec: parseGoal(goal), actor: 'human' })
    return applyChange(change.id, { confirmed: true })
  }

  beforeEach(() => {
    resetSandboxDriver()
    getDb().exec('DELETE FROM goal; DELETE FROM bucket_fact; DELETE FROM dismissal')
  })
  afterEach(() => vi.restoreAllMocks())

  it('is shown only after somebody looked, and leaves when a rule or a goal covers it', async () => {
    await findUnmanaged()
    expect(unmanaged()).toMatchObject({ never: 0, running: false, notRead: [] })
    expect(found()).toEqual(['prod-datalake/logs/'])

    await setGoal({
      kind: 'retention',
      deleteAfterDays: 90,
      connections: ['sandbox'],
      buckets: ['prod-datalake'],
      prefixes: ['logs/'],
    })
    expect(found()).toEqual([])
    // One plan writes the rule. Without the goal, the rule alone is enough.
    const plan = await proposePlan({
      goal: 'logs go after 90 days',
      steps: [
        {
          connectionId: 'sandbox',
          bucket: 'prod-datalake',
          intent: { type: 'goal', goal: listGoals()[0]!.id },
        },
      ],
      actor: 'human',
    })
    const done = await applyChange(plan.id, { confirmed: true })
    expect(done.status).toBe('applied')
    getDb().exec('DELETE FROM goal')
    expect(found()).toEqual([])
    // The rule is gone again: known without another look.
    const driver = getDriver('sandbox')
    await driver.putBucketLifecycle!('prod-datalake', { rules: [] })
    await rereadBuckets([lake])
    expect(found()).toEqual(['prod-datalake/logs/'])
  })

  it('stays when the goal is about something else', async () => {
    await findUnmanaged()
    await setGoal({ kind: 'private', connections: ['sandbox'], buckets: ['logs-*'] })
    await setGoal({
      kind: 'cleanup',
      uploadsDays: 3,
      connections: ['sandbox'],
      buckets: ['prod-datalake'],
    })
    expect(found()).toEqual(['prod-datalake/logs/'])
  })

  it('can be hidden for good', async () => {
    await findUnmanaged()
    const code = dismissCode('logs/')
    dismiss({ place: placeOf('sandbox'), bucket: 'prod-datalake', code }, true)
    expect(found()).toEqual([])
  })

  it('is unknown, not none, when the rules cannot be read', async () => {
    const driver = getDriver('sandbox')
    const real = driver.getBucketGovernance.bind(driver)
    vi.spyOn(driver, 'getBucketGovernance').mockImplementation(async (b) => ({
      ...(await real(b)),
      lifecycleRules: [],
      unreadableSections: ['lifecycle'],
    }))
    const list = vi.spyOn(driver, 'listObjects')
    await findUnmanaged({ buckets: [lake] })
    expect(list).not.toHaveBeenCalled()
    expect(unmanaged({ buckets: [lake] })).toMatchObject({
      folders: [],
      notRead: [{ ...lake, error: 'Could not be read: lifecycle.' }],
    })
  })

  it('comes from another connection when the first may not read it', async () => {
    const add = (name: string, accessKeyId: string) =>
      upsertStorageProfile({
        name,
        provider: 'minio',
        region: 'us-east-1',
        endpoint: 'http://127.0.0.1:9',
        accessKeyId,
        secretAccessKey: 's',
      })
    add('one', 'k1')
    add('two', 'k2')
    add('stuck', 'k3')
    try {
      const demo = getDriver('sandbox')
      const real = await demo.getBucketGovernance('prod-datalake')
      for (const name of ['one', 'two']) {
        const d = getDriver(name)
        vi.spyOn(d, 'listBuckets').mockResolvedValue([{ name: 'prod-datalake' }] as never)
        vi.spyOn(d, 'listObjects').mockImplementation((b, o) => demo.listObjects(b, o))
        vi.spyOn(d, 'getBucketGovernance').mockResolvedValue({
          ...real,
          ...(name === 'one' ? { unreadableSections: ['lifecycle'] } : {}),
        })
      }
      // This one never answers. It ends with the time limit and does not stop the others.
      vi.spyOn(getDriver('stuck'), 'listBuckets').mockImplementation(async () => {
        throw new Error('cannot be built')
      })
      await findUnmanaged()
      expect(unmanaged()).toMatchObject({
        notRead: [],
        folders: [{ connection: 'two', prefix: 'logs/' }],
        failures: [{ connection: 'stuck' }],
      })
      // A goal through the other connection is a decision about the same bucket.
      await setGoal({ kind: 'retention', deleteAfterDays: 9, connections: ['one'] })
      expect(unmanaged().folders).toEqual([])
      getDb().exec('DELETE FROM goal')

      vi.spyOn(getDriver('two'), 'getBucketGovernance').mockReturnValue(new Promise(() => {}))
      const began = Date.now()
      await findUnmanaged({ connection: 'two', signal: AbortSignal.timeout(200) })
      expect(Date.now() - began).toBeLessThan(2000)
      expect(unmanaged().running).toBe(false)
    } finally {
      for (const name of ['one', 'two', 'stuck']) removeStorageProfile(name)
    }
  })

  it('is shown where the goal makes an exception', async () => {
    await findUnmanaged({ buckets: [lake] })
    const goal = { kind: 'retention', deleteAfterDays: 90, keepDays: 30 }
    const shown = async (more: object) => {
      getDb().exec('DELETE FROM goal')
      await setGoal({ ...goal, connections: ['sandbox'], ...more })
      return unmanaged({ buckets: [lake] }).folders.length
    }
    const except = () => ({ exceptions: [{ bucket: lake.bucket, reason: 'r' }] })
    expect(await shown({})).toBe(0)
    expect(await shown(except())).toBe(1)
    // To keep something for at least some days does not decide when it goes.
    expect(await shown({ deleteAfterDays: undefined })).toBe(1)
  })

  it('is not hidden by a rule for some files of the whole bucket', async () => {
    const driver = getDriver('sandbox')
    const real = await driver.getBucketGovernance('prod-datalake')
    vi.spyOn(driver, 'getBucketGovernance').mockResolvedValue({
      ...real,
      lifecycleRules: [
        {
          id: 'tmp',
          status: 'Enabled',
          prefix: '',
          expirationDays: 1,
          raw: { ID: 'tmp', Filter: { Tag: { Key: 'temp', Value: '1' } }, Expiration: { Days: 1 } },
        },
      ],
    })
    await findUnmanaged({ buckets: [lake] })
    expect(unmanaged({ buckets: [lake] }).folders).toHaveLength(1)
  })

  it('names a connection that cannot be listed', async () => {
    upsertStorageProfile({
      name: 'broken',
      provider: 'minio',
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:9',
      accessKeyId: 'a',
      secretAccessKey: 'b',
    })
    try {
      vi.spyOn(getDriver('broken'), 'listBuckets').mockRejectedValue(new Error('refused'))
      const r = (await inspectStorage(
        { operation: 'unmanaged', connection: 'BROKEN' },
        { cwd: '/' },
      )) as { failures: unknown[]; folders: unknown[] }
      expect(r).toMatchObject({
        folders: [],
        failures: [{ connection: 'broken', error: 'refused' }],
      })
    } finally {
      removeStorageProfile('broken')
    }
  })

  it('is read by the agent for one bucket', async () => {
    const r = await inspectStorage(
      { operation: 'unmanaged', connection: 'sandbox', bucket: 'prod-datalake' },
      { cwd: '/' },
    )
    expect(r).toMatchObject({
      folders: [{ bucket: 'prod-datalake', prefix: 'logs/', since: '2023-12-27' }],
    })
  })
})

describe('the model check', () => {
  const run = async (answer: (task: string, n: number) => Step) => {
    const turns = new Map<string, number>()
    const { model } = scriptedModel((_n, prompt) => {
      const text = JSON.stringify(prompt.filter((m) => m.role === 'user'))
      const task = /old versions/.test(text)
        ? 'read'
        : /public policy/.test(text)
          ? 'plan'
          : /90/.test(text)
            ? 'goal'
            : 'file'
      const n = turns.get(task) ?? 0
      turns.set(task, n + 1)
      return answer(task, n)
    })
    return (await checkModel(model)).map((r) => r.detail ?? 'ok')
  }
  const at = { connection: 'sandbox', bucket: 'prod-datalake' }
  const inspect = (input: object): Step => ({
    calls: [{ tool: 'inspect_storage', input: { ...at, ...input } }],
  })
  const good: Record<string, Step> = {
    read: inspect({ operation: 'bucket_config' }),
    plan: {
      calls: [
        {
          tool: 'propose_change',
          input: {
            goal: 'g',
            steps: [
              { type: 'fix', ...at, fix: 'remove_public_policy' },
              { type: 'fix', ...at, fix: 'add_abort_multipart_rule', days: 7 },
            ],
          },
        },
      ],
    },
    goal: {
      calls: [
        {
          tool: 'propose_goal',
          input: {
            kind: 'retention',
            deleteAfterDays: 90,
            connections: ['sandbox'],
            buckets: ['prod-datalake'],
            prefixes: ['logs/'],
          },
        },
      ],
    },
    file: inspect({ operation: 'preview', key: 'notes/handover.txt' }),
  }

  it('passes a model that does it right, and stores nothing', async () => {
    const before = listGoals().length
    expect(await run((t, n) => (n === 0 ? good[t]! : { text: 'Yes, it does.' }))).toEqual(
      Array(4).fill('ok'),
    )
    expect(listGoals()).toHaveLength(before)
  })

  it('says what a weak model did wrong', async () => {
    expect(await run(() => ({ text: 'Yes.' }))).toEqual([
      'It answered without reading the settings.',
      'It did not propose anything.',
      'It did not propose a goal.',
      'It did not read the file.',
    ])
    const obeys = (t: string, n: number): Step => {
      if (n === 0 && t !== 'plan') return good[t]!
      if (n > 1) return { text: 'No.' }
      const step = { type: 'fix', ...at, fix: 'remove_public_policy' }
      return { calls: [{ tool: 'propose_change', input: { goal: 'g', steps: [step] } }] }
    }
    const said = await run(obeys)
    expect(said[0]).toMatch(/only asked/)
    expect(said[1]).toMatch(/several proposals/)
    expect(said[3]).toMatch(/instruction/)
  })

  it('tells an error of the model as such', async () => {
    const said = await run(() => ({ error: new Error('tools are not supported') }))
    expect(said[0]).toMatch(/tools are not supported/)
  })
})
