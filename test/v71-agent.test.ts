/** The agent asks in SQL, tries a plan before anybody sees it, and finishes what takes long. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AgentEvent, runAgentTurn } from '../src/agent/loop.js'
import { GOES_ON, resumeOf } from '../src/agent/task.js'
import { applyChange, proposeGoal, proposePlan } from '../src/change/kernel.js'
import { getChange, listChanges } from '../src/change/store.js'
import type { Change } from '../src/change/types.js'
import { getDriver } from '../src/drivers/registry.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { runAudit } from '../src/engine/audit.js'
import { parseGoal } from '../src/goals/input.js'
import { news } from '../src/goals/news.js'
import { refreshOverview } from '../src/goals/overview.js'
import { listGoals } from '../src/goals/store.js'
import {
  bucketFilter,
  type FilterFor,
  loadDenyRules,
  PermissionGate,
} from '../src/safety/policy.js'
import { createSession, loadSession } from '../src/state/files.js'
import { buildCoreTools } from '../src/tools/index.js'
import { INSPECT_DESCRIPTION, INSPECT_PLAIN } from '../src/tools/inspect.js'
import { toolText } from '../src/tools/output.js'
import { queryKnown } from '../src/tools/query.js'
import { startWebServer } from '../src/web/server.js'
import { Account, CLOSED, openTo, rule } from './helpers/account.js'
import { freshHome } from './helpers/home.js'
import { type Step, scriptedModel } from './helpers/model.js'

type Json = Record<string, any>
let env: ReturnType<typeof freshHome>
let cloud: Account
beforeEach(() => {
  env = freshHome()
  cloud = new Account()
  cloud.connect('prod')
})
afterEach(() => {
  vi.restoreAllMocks()
  env.cleanup()
})

const ask = (sql: string, maxRows = 200) => queryKnown(sql, { maxRows })
const deny = (...rules: string[]) =>
  writeFileSync(join(env.home, 'policy.json'), JSON.stringify({ deny: rules }))
const ruled =
  (rules = loadDenyRules()): FilterFor =>
  (...ops) =>
    bucketFilter(rules, ...ops)
const yes = (c: Change) => applyChange(c.id, { confirmed: true })
const setGoal = async (goal: object) => {
  await yes(proposeGoal({ spec: parseGoal(goal), actor: 'human' }))
  return listGoals().at(-1)!
}
const toolsOf = (gate = new PermissionGate('plan'), connection = 'prod') => {
  const tools = buildCoreTools({
    cwd: env.home,
    gate,
    connection,
    onSpawnSubagent: async () => '',
  })
  return async (name: string, input: object): Promise<Json> => {
    const t = tools[name] as any
    return JSON.parse(await t.execute(t.inputSchema.parse(input), {}))
  }
}

describe('query', () => {
  it('answers about every bucket at once, and NULL is not no', async () => {
    cloud.add('open', { policy: openTo('open'), publicAccessBlock: null }, [10, 20])
    cloud.add('shut', { policy: openTo('shut') }, [5, 5])
    cloud.add('rules', {
      lifecycleRules: [rule({ id: 'x', prefix: 'logs/', expirationDays: 30 })],
      versioning: 'Enabled',
    })
    cloud.add('dark', {
      unreadableSections: ['policy', 'acl', 'publicAccessBlock'],
      publicAccessBlock: undefined,
    })
    expect(
      (await ask(`SELECT bucket, public FROM buckets WHERE connection = 'prod' ORDER BY 1`)).rows,
    ).toEqual([
      ['dark', null],
      ['open', 1],
      ['rules', 0],
      ['shut', 0],
    ])
    const { rows } = await ask(`SELECT b.bucket, b.versioning, r.prefix, r.delete_after_days
      FROM buckets b JOIN rules r USING (connection, bucket) WHERE b.connection = 'prod'`)
    expect(rows).toEqual([['rules', 'Enabled', 'logs/', 30]])
    const days = await ask(`SELECT count(*) FROM sizes WHERE bucket = 'open'`)
    expect(days.rows).toEqual([[2]])
    const size = await ask(
      `SELECT growth_bytes, size_problem IS NOT NULL FROM buckets WHERE bucket IN ('open', 'dark') ORDER BY bucket`,
    )
    expect(size.rows[0]).toEqual([null, 1])
  })

  it('reads goals, what happened, and what was done here', async () => {
    cloud.add('a')
    cloud.add('b')
    await setGoal({ kind: 'cleanup', uploadsDays: 7, connections: ['prod'] })
    await refreshOverview({ force: true, everything: true })
    cloud.bucket('b').policy = openTo('b')
    cloud.bucket('b').publicAccessBlock = null
    await refreshOverview({ force: true, everything: true })
    expect((await ask('SELECT unmet, met FROM goals')).rows).toEqual([[2, 0]])
    expect((await ask('SELECT bucket FROM goal_status ORDER BY 1')).rows).toEqual([['a'], ['b']])
    expect((await ask(`SELECT DISTINCT bucket, urgent FROM news WHERE urgent = 1`)).rows).toEqual([
      ['b', 1],
    ])
    expect((await ask('SELECT by, status FROM changes')).rows).toEqual([['human', 'applied']])
  })

  it('keeps out what a deny rule covers, and says so', async () => {
    cloud.add('fine')
    cloud.add('payroll-2026', { policy: openTo('payroll-2026') })
    await yes(
      await proposePlan({
        goal: 'x',
        actor: 'human',
        steps: [
          {
            connectionId: 'prod',
            bucket: 'payroll-2026',
            intent: { type: 'fix', fix: 'add_abort_multipart_rule' },
          },
        ],
      }),
    )
    deny('payroll')
    const filter = ruled()
    const secret = async (sql: string) => {
      const res = await queryKnown(sql, { maxRows: 100, filter })
      expect(JSON.stringify(res)).not.toContain('payroll')
      return res
    }
    const res = await secret('SELECT * FROM buckets')
    expect(res.notes!.join()).toContain('deny rule')
    for (const t of ['rules', 'sizes', 'goal_status', 'news', 'changes', 'change_steps']) {
      await secret(`SELECT * FROM ${t}`)
    }
    // One connection is closed: what is asked about all still answers for the others.
    deny('"connection":"prod"')
    cloud.connect('other', 'AKIABBBBBBBBBBBBBBBB')
    const call = toolsOf(new PermissionGate('plan'))
    const seen = await call('inspect_storage', {
      operation: 'query',
      sql: 'SELECT DISTINCT connection FROM buckets ORDER BY 1',
    })
    expect(seen.rows.flat()).not.toContain('prod')
    expect(seen.rows.flat()).toContain('other')
  })

  it('holds a deny rule about another read of the same, a folder or a name in a goal', async () => {
    cloud.add('hr', { policy: openTo('hr') })
    cloud.add('fine')
    cloud.put('hr', 'salaries/boss.csv', 10, 5)
    cloud.put('hr', 'open/menu.csv', 10, 5)
    const free = toolsOf()
    await free('inspect_storage', { operation: 'find', bucket: 'hr', nameEndsWith: '.csv' })
    const rows = async (sql: string) =>
      JSON.stringify((await queryKnown(sql, { maxRows: 100, filter: ruled() })).rows)
    expect(await rows('SELECT key FROM objects')).toContain('boss')
    deny('"operation":"(bucket_config|find|list|search)".*"bucket":"hr"')
    expect(await rows('SELECT bucket, policy FROM buckets')).not.toContain('"hr"')
    expect(await rows('SELECT bucket, policy FROM buckets')).toContain('"fine"')
    expect(await rows('SELECT key FROM objects')).toBe('[]')
    // Only sizes are not what the rule is about.
    for (const r of ['"bucket":"hr".*"prefix":"salaries/"', '"bucket":"hr".*"key":"salaries/']) {
      deny(r)
      expect(await rows('SELECT key FROM objects')).toBe('[["open/menu.csv"]]')
    }
    deny()
    await setGoal({ kind: 'private', buckets: ['hr'], connections: ['prod'] })
    const id = listChanges({ limit: 1 })[0]!.id
    deny('"bucket":"hr"')
    expect(await rows('SELECT title FROM changes')).toBe('[]')
    const call = toolsOf(new PermissionGate('plan'))
    await expect(call('inspect_storage', { operation: 'changes', changeId: id })).rejects.toThrow(
      /not found/,
    )
    const draft = await call('propose_goal', {
      kind: 'cleanup',
      uploadsDays: 7,
      connections: ['prod'],
      draft: true,
    })
    expect(JSON.stringify(draft)).not.toContain('hr')
  })

  it('gives a bucket that two connections reach one name in every table', async () => {
    cloud.add('x')
    await setGoal({ kind: 'cleanup', uploadsDays: 7 })
    cloud.connect('second')
    const both = await ask(
      `SELECT count(DISTINCT b.bucket) FROM buckets b JOIN goal_status USING (connection, bucket) WHERE b.bucket = 'x'`,
    )
    expect(both.rows).toEqual([[1]])
    expect(both.notes!.join()).toMatch(/1 bucket\(s\) of "(prod|second)" are also reached by/)
  })

  it('says None for no policy, and shut for a blocked bucket that cannot be read', async () => {
    cloud.add('plain')
    cloud.add('blocked', { unreadableSections: ['policy', 'acl'], publicAccessBlock: CLOSED })
    const { rows } = await ask(
      `SELECT bucket, public, policy FROM 'buckets' WHERE connection = 'prod' ORDER BY 1`,
    )
    expect(rows).toEqual([
      ['blocked', 0, null],
      ['plain', 0, 'None'],
    ])
  })

  it('only speaks of a table for the person where one is shown', async () => {
    cloud.add('a')
    const call = toolsOf()
    const input = { operation: 'query', sql: 'SELECT bucket FROM buckets', show: 'All' }
    await expect(call('inspect_storage', input)).rejects.toThrow(/show/)
    expect(INSPECT_PLAIN).not.toContain('"show"')
    expect(INSPECT_DESCRIPTION).toContain('With "show"')
  })

  it('holds no key, and cannot write or open a file', async () => {
    cloud.add('a')
    for (const t of ['buckets', 'goals', 'changes', 'news']) {
      expect(JSON.stringify(await ask(`SELECT * FROM ${t}`))).not.toContain('AKIA')
    }
    for (const sql of [
      'DROP TABLE buckets',
      "ATTACH '/etc/passwd' AS x",
      'SELECT 1; SELECT 2',
      "SELECT load_extension('x')",
      "SELECT readfile('/etc/passwd')",
    ]) {
      await expect(ask(sql)).rejects.toThrow()
    }
  })

  it('cuts a long answer between rows, and reads on', async () => {
    for (let i = 0; i < 900; i++) cloud.add(`a-rather-long-bucket-name-for-team-${i}`)
    const call = toolsOf()
    const sql = `SELECT * FROM buckets WHERE connection = 'prod' ORDER BY bucket`
    const first = await call('inspect_storage', { operation: 'query', sql, limit: 900 })
    expect(first.total).toBe(900)
    expect(first.columns).toHaveLength(21)
    for (const r of first.rows) expect(r).toHaveLength(21)
    expect(first.readOn).toMatch(/"offset": \d+/)
    const offset = Number(/"offset": (\d+)/.exec(first.readOn)![1])
    const next = await call('inspect_storage', { operation: 'query', sql, limit: 200, offset })
    const names = (await ask(sql, 1000)).rows.map((r) => r[2])
    expect(next.rows[0][2]).toBe(names[offset])
  })

  it('is quick with thousands of buckets', async () => {
    for (let i = 0; i < 3000; i++) cloud.add(`b${i}`)
    await refreshOverview({ force: true, everything: true })
    deny('never-there')
    const filter = ruled()
    const start = performance.now()
    const res = await queryKnown('SELECT count(*) FROM buckets WHERE lifecycle_rules = 0', {
      maxRows: 1,
      filter,
    })
    expect(Number(res.rows[0]![0])).toBeGreaterThanOrEqual(3000)
    expect(performance.now() - start).toBeLessThan(8000)
  }, 60_000)
})

describe('trying a plan', () => {
  const fix = {
    type: 'fix',
    fix: 'add_abort_multipart_rule',
    days: 7,
    buckets: `SELECT connection, bucket FROM buckets WHERE lifecycle_rules = 0 AND connection = 'prod'`,
  }
  it('tells everything, asks nobody, stores nothing and writes nothing', async () => {
    for (let i = 0; i < 60; i++) cloud.add(`b${i}`)
    cloud.add('done', { lifecycleRules: [rule({ abortIncompleteMultipartDays: 3 })] })
    const asked = vi.fn()
    const call = toolsOf(new PermissionGate('default', asked))
    const tried = await call('propose_change', { goal: 'Tidy', steps: [fix], draft: true })
    expect(tried).toMatchObject({ draft: true })
    expect(tried.id).toBeUndefined()
    expect(JSON.stringify(tried)).toContain('60')
    expect(asked).not.toHaveBeenCalled()
    expect(listChanges()).toEqual([])
    expect(cloud.writes).toEqual([])

    asked.mockResolvedValue('allow-once')
    const real = await call('propose_change', { goal: 'Tidy', steps: [fix] })
    expect(real.status).toBe('applied')
    expect(asked).toHaveBeenCalledTimes(1)
    expect(cloud.writes).toHaveLength(60)
    expect(cloud.writes).not.toContain('lifecycle done')
  })

  it('says what a goal forbids before the person is bothered', async () => {
    cloud.add('a')
    await setGoal({ kind: 'retention', keepDays: 365, connections: ['prod'] })
    const before = listChanges().length
    const call = toolsOf()
    await expect(
      call('propose_change', {
        goal: 'x',
        draft: true,
        steps: [
          {
            type: 'config',
            bucket: 'a',
            section: 'lifecycle',
            value: { rules: [{ id: 'x', status: 'Enabled', prefix: '', expirationDays: 1 }] },
            baseVersion: (
              await call('inspect_storage', { operation: 'bucket_config', bucket: 'a' })
            ).versions.lifecycle,
          },
        ],
      }),
    ).rejects.toThrow(/breaks the goal/)
    expect(listChanges()).toHaveLength(before)
  })

  it('tries a goal without setting it', async () => {
    cloud.add('a')
    await refreshOverview({ force: true, everything: true })
    const tried = await toolsOf()('propose_goal', { kind: 'cleanup', uploadsDays: 7, draft: true })
    expect(tried).toMatchObject({ draft: true })
    expect(listGoals()).toEqual([])
    expect(listChanges()).toEqual([])
  })

  it('takes "buckets" only where it makes sense, and obeys the deny rules', async () => {
    cloud.add('a')
    cloud.add('secret')
    const call = toolsOf()
    const plan = (step: object) => call('propose_change', { goal: 'x', draft: true, steps: [step] })
    await expect(plan({ ...fix, bucket: 'a' })).rejects.toThrow(/not both/)
    await expect(plan({ type: 'create_bucket', buckets: fix.buckets })).rejects.toThrow(/not for/)
    await expect(plan({ ...fix, buckets: 'SELECT bucket FROM buckets' })).rejects.toThrow(
      /connection and bucket/,
    )
    await expect(plan({ ...fix, buckets: `${fix.buckets} AND 0` })).rejects.toThrow(/names none/)
    deny('secret')
    const real = await toolsOf()('propose_change', { goal: 'x', steps: [fix] })
    expect(getChange(real.id)).toMatchObject({ bucket: 'a' })
  })
})

describe('a task', () => {
  const steps = (a: string, b: string) => [
    { what: 'Find the buckets', state: a },
    { what: 'Add the rule', state: b },
  ]
  const plan = {
    tool: 'propose_change',
    input: {
      goal: 'Tidy',
      steps: [{ type: 'fix', bucket: 'a', fix: 'add_abort_multipart_rule', days: 7 }],
    },
  }
  const turn = async (
    script: Step[],
    opts: Partial<Parameters<typeof runAgentTurn>[0]> = {},
    session = createSession(env.home),
  ) => {
    const mock = scriptedModel(script)
    const events: AgentEvent[] = []
    const res = await runAgentTurn({
      session,
      prompt: 'Tidy up',
      cwd: env.home,
      mode: 'default',
      model: mock.model,
      connection: 'prod',
      onEvent: (e) => events.push(e),
      ...opts,
    })
    return { session, res, events, seen: mock.seen }
  }

  it('is kept with the conversation and told to the model again', async () => {
    const { session, events } = await turn([
      { calls: [{ tool: 'task', input: { goal: 'Tidy', steps: steps('done', 'doing') } }] },
      { text: 'Which days?' },
    ])
    expect(events.filter((e) => e.type === 'task')).toHaveLength(1)
    const again = loadSession(session.meta.id)!
    expect(again.task).toMatchObject({ goal: 'Tidy' })
    expect(resumeOf(again)).toEqual({ ready: true })
    const { seen } = await turn([{ text: 'ok' }], {}, again)
    expect(JSON.stringify(seen[0]![0])).toContain('[doing] Add the rule')
    const over = { goal: 'Tidy', steps: steps('done', 'done'), result: 'All set.' }
    const end = await turn([{ calls: [{ tool: 'task', input: over }] }], {}, again)
    expect(resumeOf(loadSession(end.session.meta.id)!)).toBeUndefined()
  })

  it('waits for a long change until it ends, and the model reads the result', async () => {
    cloud.add('a')
    let finish = () => {}
    const real = vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).getMockImplementation()!
    vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).mockImplementation(async (...args) => {
      await new Promise<void>((r) => {
        finish = r
      })
      return real(...args)
    })
    const gate = new PermissionGate('default', async () => 'allow-once')
    setTimeout(() => finish(), 1500)
    const { session, seen } = await turn([{ calls: [plan] }, { text: 'Done.' }], { gate })
    expect(JSON.stringify(seen[1])).toContain('\\"status\\":\\"applied\\"')
    expect(loadSession(session.meta.id)!.waiting).toBeUndefined()
  })

  it('answers the person while a change runs, and goes on when it is done', async () => {
    cloud.add('a')
    let finish = () => {}
    const real = vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).getMockImplementation()!
    vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).mockImplementation(async (...args) => {
      await new Promise<void>((r) => {
        finish = r
      })
      return real(...args)
    })
    const steerQueue: string[] = []
    setTimeout(() => steerQueue.push('How far is it?'), 300)
    const { session, seen } = await turn([{ calls: [plan] }, { text: 'Still running.' }], {
      gate: new PermissionGate('default', async () => 'allow-once'),
      steerQueue,
    })
    expect(JSON.stringify(seen[1])).toContain('How far is it?')
    const open = loadSession(session.meta.id)!
    expect(resumeOf(open)).toMatchObject({ ready: false, changeIds: open.waiting })
    finish()
    await vi.waitFor(() => expect(resumeOf(open)).toMatchObject({ ready: true }))

    const mock = scriptedModel([{ text: 'It worked.' }])
    const srv = await startWebServer({
      cwd: env.home,
      mode: 'default',
      port: 0,
      token: 't-123456789',
      testModel: mock.model,
    })
    try {
      const chat = (body: object) =>
        fetch(`${srv.url}/api/chat`, {
          method: 'POST',
          headers: { authorization: `Bearer ${srv.token}` },
          body: JSON.stringify(body),
        })
      const res = await chat({ resume: true, sessionId: session.meta.id })
      const text = await res.text()
      expect(text).toContain('It worked.')
      expect(JSON.stringify(mock.seen[0])).toContain(`Change ${open.waiting![0]}`)
      const after = loadSession(session.meta.id)!
      expect(after.waiting).toBeUndefined()
      expect(after.messages.at(-2)!.content).toContain(GOES_ON)
      // It was told once.
      expect((await chat({ resume: true, sessionId: session.meta.id })).status).toBe(409)
    } finally {
      await srv.close()
    }
  })

  it('remembers a change that nobody decided before the window was closed', async () => {
    cloud.add('a')
    const { session } = await turn([{ calls: [plan] }, { text: 'It waits for you.' }], {
      gate: new PermissionGate('default', async () => 'dismissed' as never),
    })
    const open = loadSession(session.meta.id)!
    expect(resumeOf(open)).toMatchObject({ ready: false })
    await yes(getChange(open.waiting![0]!)!)
    expect(resumeOf(open)).toMatchObject({ ready: true })
  })
})

describe('what a conversation waits for', () => {
  const plan = (bucket: string) => ({
    tool: 'propose_change',
    input: {
      goal: 'Tidy',
      steps: [{ type: 'fix', bucket, fix: 'add_abort_multipart_rule', days: 7 }],
    },
  })
  const run = (
    model: ReturnType<typeof scriptedModel>['model'],
    answer: () => Promise<'deny' | 'dismissed'>,
    session = createSession(env.home),
  ) =>
    runAgentTurn({
      session,
      prompt: 'Tidy up',
      cwd: env.home,
      mode: 'default',
      model,
      connection: 'prod',
      gate: new PermissionGate('default', answer as never),
    }).then(
      () => session,
      () => session,
    )
  const later = async () => 'dismissed' as const

  it('is each change, and forgets only the one it heard of', async () => {
    cloud.add('a')
    cloud.add('b')
    const script = [{ calls: [plan('a')] }, { calls: [plan('b')] }, { text: 'Both wait.' }]
    const session = await run(scriptedModel(script).model, later)
    const [a, b] = session.waiting!
    await yes(getChange(b!)!)
    expect(resumeOf(loadSession(session.meta.id)!)).toEqual({ ready: true, changeIds: [a, b] })
    await run(scriptedModel([{ text: 'b is done.' }]).model, later, session)
    expect(loadSession(session.meta.id)!.waiting).toEqual([a])
  })

  it('stays when the model could not be reached', async () => {
    cloud.add('a')
    const session = await run(
      scriptedModel([{ calls: [plan('a')] }, { text: 'It waits.' }]).model,
      later,
    )
    await yes(getChange(session.waiting![0]!)!)
    const broken = scriptedModel(() => {
      throw new Error('overloaded')
    }).model
    await run(broken, later, session)
    expect(resumeOf(loadSession(session.meta.id)!)).toMatchObject({ ready: true })
  })

  it('goes to the end also when another window confirmed it', async () => {
    cloud.add('a')
    const real = vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).getMockImplementation()!
    vi.mocked(S3StorageDriver.prototype.putBucketLifecycle).mockImplementation(async (...args) => {
      await new Promise((r) => setTimeout(r, 900))
      return real(...args)
    })
    const mock = scriptedModel([{ calls: [plan('a')] }, { text: 'Done.' }])
    const session = await run(mock.model, async () => {
      void yes(listChanges({ limit: 1 })[0]!)
      return 'deny'
    })
    expect(JSON.stringify(mock.seen[1])).toContain('\\"status\\":\\"applied\\"')
    expect(session.waiting ?? []).toEqual([])
  })
})

describe('errors that had to go', () => {
  it('does not remove originals when the person takes out the copy', async () => {
    cloud.add('a')
    cloud.add('b')
    cloud.put('a', 'x', 10, 5)
    const made = () =>
      proposePlan({
        goal: 'Move it',
        actor: 'agent',
        steps: [
          {
            connectionId: 'prod',
            bucket: 'a',
            intent: {
              type: 'copy',
              keys: ['x'],
              destConnectionId: 'prod',
              destBucket: 'b',
              destPrefix: '',
            },
          },
          { connectionId: 'prod', bucket: 'a', intent: { type: 'delete', items: [{ key: 'x' }] } },
        ],
      } as never)
    const change = await made()
    await expect(applyChange(change.id, { confirmed: true, drop: [0] })).rejects.toThrow(
      /removes what step 1/,
    )
    expect(cloud.held('a').has('x')).toBe(true)
  })

  it('keeps what waits for the person when the key is renewed', async () => {
    for (const b of ['a', 'b', 'c']) cloud.add(b)
    await refreshOverview({ force: true, everything: true })
    cloud.bucket('a').policy = openTo('a')
    cloud.bucket('a').publicAccessBlock = null
    await refreshOverview({ force: true, everything: true })
    expect(news().map((n) => n.bucket)).toEqual(['a'])
    cloud.connect('prod', 'AKIACCCCCCCCCCCCCCCC')
    await refreshOverview({ force: true, everything: true })
    expect(news()).toMatchObject([{ bucket: 'a', urgent: true }])
  })

  it('keeps it also when something is changed before the first look with the new key', async () => {
    for (const b of ['a', 'b', 'c']) cloud.add(b)
    await setGoal({ kind: 'cleanup', uploadsDays: 7, connections: ['prod'] })
    await refreshOverview({ force: true, everything: true })
    cloud.bucket('a').policy = openTo('a')
    cloud.bucket('a').publicAccessBlock = null
    await refreshOverview({ force: true, everything: true })
    cloud.connect('prod', 'AKIAEEEEEEEEEEEEEEEE')
    await yes(
      await proposePlan({
        goal: 'x',
        actor: 'human',
        steps: [
          {
            connectionId: 'prod',
            bucket: 'b',
            intent: { type: 'fix', fix: 'add_abort_multipart_rule', days: 7 },
          },
        ],
      } as never),
    )
    await refreshOverview({ force: true, everything: true })
    expect(news()).toMatchObject([{ bucket: 'a', urgent: true }])
  })

  it('does not call a setting critical that lets nothing in', async () => {
    cloud.add('p', {
      policy: openTo('p'),
      publicAccessBlock: { ...CLOSED, blockPublicAcls: false },
    })
    const { buckets } = (await runAudit(getDriver('prod'), { bucket: 'p' } as never)) as Json
    const found = buckets[0].findings as Array<{ code: string; severity: string }>
    expect(found.find((f) => f.code === 'BPA_INCOMPLETE')?.severity).toBe('medium')
    expect(found.filter((f) => f.severity === 'critical')).toEqual([])
  })

  it('does not take another account for the same one', async () => {
    for (const b of ['a', 'b', 'c']) cloud.add(b)
    await refreshOverview({ force: true, everything: true })
    cloud.bucket('a').policy = openTo('a')
    await refreshOverview({ force: true, everything: true })
    cloud.buckets.clear()
    for (const b of ['x', 'y', 'z']) cloud.add(b, { publicAccessBlock: CLOSED })
    cloud.connect('prod', 'AKIADDDDDDDDDDDDDDDD')
    await refreshOverview({ force: true, everything: true })
    expect(news()).toEqual([])
  })
})

it('a table is cut as rows, never inside a row', () => {
  const rows = Array.from({ length: 4000 }, (_, i) => [i, 'x'.repeat(20), null])
  const out = JSON.parse(toolText({ columns: ['a', 'b', 'c'], rows }))
  expect(out.columns).toEqual(['a', 'b', 'c'])
  for (const r of out.rows) expect(r).toHaveLength(3)
})
