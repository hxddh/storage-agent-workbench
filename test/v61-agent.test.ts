import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cardsFromToolResult } from '../src/agent/cards.js'
import { modelMessages, summariseIfLong, trimToolResults } from '../src/agent/context.js'
import { type AgentEvent, type RunTurnOptions, runAgentTurn } from '../src/agent/loop.js'
import { getChange, listChanges } from '../src/change/store.js'
import { getSandboxDriver } from '../src/drivers/registry.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
} from '../src/safety/policy.js'
import { redactSecrets } from '../src/safety/redact.js'
import { createSession, loadSession } from '../src/state/files.js'
import { freshHome } from './helpers/home.js'
import { type Step, scriptedModel } from './helpers/model.js'

const LAKE = 'prod-datalake'
const KEY = 'reports/storage-cost-summary.csv'
const SANDBOX = { connection: 'sandbox', bucket: LAKE }
const deleteCall = { tool: 'propose_change', input: { type: 'delete', ...SANDBOX, keys: [KEY] } }

let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
})
afterEach(() => env.cleanup())

const there = () =>
  getSandboxDriver()
    .statObject(LAKE, KEY)
    .then(
      () => true,
      () => false,
    )

async function turn(
  script: Parameters<typeof scriptedModel>[0],
  opts: Partial<RunTurnOptions> & {
    answer?: (req: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>
  } = {},
) {
  const { answer, ...rest } = opts
  const mock = scriptedModel(script)
  const events: AgentEvent[] = []
  const session = rest.session ?? createSession(env.home)
  const mode = rest.mode ?? 'default'
  const asked: ApprovalRequest[] = []
  const result = await runAgentTurn({
    session,
    prompt: 'go',
    cwd: env.home,
    mode,
    model: mock.model,
    gate: new PermissionGate(
      mode,
      answer
        ? async (req) => {
            asked.push(req)
            return answer(req)
          }
        : undefined,
    ),
    onEvent: (e) => events.push(e),
    ...rest,
  })
  return { ...mock, events, session, result, asked }
}
const toolText = (messages: ModelMessage[]) =>
  messages
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.stringify(m.content))
    .join('\n')

describe('writes by the agent', () => {
  it('waits in Changes when nobody can be asked', async () => {
    const { session } = await turn([{ calls: [deleteCall] }])
    expect(listChanges()).toMatchObject([{ status: 'pending', actor: 'agent' }])
    expect(await there()).toBe(true)
    expect(toolText(session.messages)).toMatch(/waits in Changes/)
  })

  it('applies after a yes, and never offers a yes for the whole session', async () => {
    const { asked, session } = await turn([{ calls: [deleteCall] }], { answer: () => 'allow-once' })
    expect(asked).toMatchObject([
      { sessionGrant: false, change: { risks: [{ code: 'data_loss' }] } },
    ])
    expect(await there()).toBe(false)
    expect(toolText(session.messages)).toContain('applied')
  })

  it('asks for every change again, even after "allow for this session"', async () => {
    const folder = (prefix: string) => ({
      tool: 'propose_change',
      input: { type: 'folder', ...SANDBOX, prefix },
    })
    const { asked } = await turn([{ calls: [folder('a/')] }, { calls: [folder('b/')] }], {
      answer: () => 'allow-session',
    })
    expect(asked).toHaveLength(2)
  })

  it('rejects the change after a no', async () => {
    await turn([{ calls: [deleteCall] }], { answer: () => 'deny' })
    expect(listChanges()).toMatchObject([{ status: 'rejected' }])
    expect(await there()).toBe(true)
  })

  it('applies nothing in plan mode, without asking', async () => {
    const { asked } = await turn([{ calls: [deleteCall] }], {
      mode: 'plan',
      answer: () => 'allow-once',
    })
    expect(asked).toEqual([])
    expect(listChanges()).toMatchObject([{ status: 'pending' }])
  })

  it('shows the share link to the person but not to the model or the transcript', async () => {
    const { events, seen, session } = await turn(
      [
        {
          calls: [
            {
              tool: 'propose_change',
              input: { type: 'share', ...SANDBOX, key: KEY, expiresInSec: 600 },
            },
          ],
        },
      ],
      { answer: () => 'allow-once' },
    )
    const url = events.flatMap((e) =>
      e.type === 'change' && e.change.receipt?.shareUrl ? [e.change.receipt.shareUrl] : [],
    )[0]
    expect(url).toBeTruthy()
    expect(JSON.stringify(seen)).not.toContain(url)
    expect(JSON.stringify(loadSession(session.meta.id))).not.toContain(url)
  })

  it('cannot upload content or skip the base version', async () => {
    const { events } = await turn([
      { calls: [{ tool: 'propose_change', input: { type: 'put', ...SANDBOX, key: 'x' } }] },
      {
        calls: [
          {
            tool: 'propose_change',
            input: { type: 'config', ...SANDBOX, section: 'cors', value: [] },
          },
        ],
      },
    ])
    expect(listChanges()).toEqual([])
    expect(events.filter((e) => e.type === 'tool_end' && !e.ok)).toHaveLength(2)
  })

  it('gives subagents no way to write or to start more agents', async () => {
    const { seen, result } = await turn((n) =>
      n === 0
        ? { calls: [{ tool: 'spawn_agent', input: { role: 'r', prompt: 'delete it' } }] }
        : n === 1
          ? { calls: [deleteCall] }
          : { text: 'end' },
    )
    expect(listChanges()).toEqual([])
    expect(seen.length).toBeGreaterThanOrEqual(3)
    expect(result.stopReason).toBe('complete')
  })
})

describe('deny rules', () => {
  const policy = (text: string) => writeFileSync(join(env.home, 'policy.json'), text)

  it('blocks matching calls, whatever a person would answer', async () => {
    policy('{"deny":["propose_change.*prod-"]}')
    const { asked, events } = await turn([{ calls: [deleteCall] }], { answer: () => 'allow-once' })
    expect(asked).toEqual([])
    expect(listChanges()).toEqual([])
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_end', ok: false }))
  })

  it.each(['{', '[]', '{"deny":"x"}', '{"deny":["("]}', '{"deny":[""]}', '{"allow":["x"]}'])(
    'stops instead of ignoring a file it cannot use: %s',
    (text) => {
      policy(text)
      expect(() => new PermissionGate('default')).toThrow(/not valid/)
    },
  )
})

describe('how a turn ends', () => {
  const list = {
    tool: 'inspect_storage',
    input: { operation: 'list', ...SANDBOX, prefix: 'reports/' },
  }

  it('says when it ran out of steps', async () => {
    const { result } = await turn((n) => ({
      calls: [{ ...list, input: { ...list.input, limit: n + 1 } }],
    }))
    expect(result.stopReason).toBe('step_limit')
  })

  it.each([
    ['length', 'length'],
    ['content-filter', 'blocked'],
    ['stop', 'complete'],
  ])('maps a %s finish to %s', async (finish, reason) => {
    expect((await turn([{ text: 'hi', finish }])).result.stopReason).toBe(reason)
  })

  it('keeps what tools did when the turn is cancelled', async () => {
    const abort = new AbortController()
    const { session, result } = await turn([{ text: 'Deleting. ', calls: [deleteCall] }], {
      signal: abort.signal,
      answer: () => {
        abort.abort(new Error('Cancelled by user'))
        return 'deny'
      },
    })
    expect(result.stopReason).toBe('cancelled')
    const saved = loadSession(session.meta.id)!.messages
    const calls = saved.flatMap((m) =>
      m.role === 'assistant' && typeof m.content !== 'string'
        ? m.content.flatMap((p) => (p.type === 'tool-call' ? [p.toolCallId] : []))
        : [],
    )
    const results = saved.flatMap((m) =>
      m.role === 'tool'
        ? m.content.flatMap((p) => (p.type === 'tool-result' ? [p.toolCallId] : []))
        : [],
    )
    expect(calls).toHaveLength(1)
    expect(results).toEqual(calls)
    // The saved session must be usable in the next turn.
    const next = await turn([{ text: 'fine' }], { session: loadSession(session.meta.id)! })
    expect(next.result.answer).toBe('fine')
  })

  it('passes a model failure on, with the transcript intact', async () => {
    const session = createSession(env.home)
    await expect(
      turn([{ calls: [list] }, { error: new Error('overloaded') }], { session }),
    ).rejects.toThrow(/overloaded/)
    const saved = loadSession(session.meta.id)!.messages
    expect(saved.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
  })

  it('adds a steering note between steps, and leaves a late one in the queue', async () => {
    const steerQueue: string[] = []
    const { seen, session } = await turn(
      (n): Step => {
        if (n === 0) steerQueue.push('only CSV')
        else steerQueue.push('too late')
        return n === 0 ? { calls: [list] } : { text: 'end' }
      },
      { steerQueue },
    )
    expect(JSON.stringify(seen[1])).toContain('only CSV')
    expect(JSON.stringify(session.messages)).toContain('only CSV')
    expect(steerQueue).toEqual(['too late'])
  })
})

describe('long sessions', () => {
  const long = (n: number) =>
    Array.from(
      { length: n },
      (_, i): ModelMessage => ({
        role: i % 2 ? 'assistant' : 'user',
        content: `MARK${i}. ${'x'.repeat(5900)}`,
      }),
    )

  it('sends every older message through the summary and keeps the transcript', async () => {
    const session = createSession(env.home)
    session.messages = long(41)
    const { model, summarised } = scriptedModel([], 'notes')
    expect(await summariseIfLong(session, model)).toBe(true)
    const upTo = session.summary!.upTo
    const all = summarised.join('')
    for (let i = 0; i < upTo; i++) expect(all).toContain(`MARK${i}.`)
    expect(summarised.length).toBeGreaterThan(1)
    expect(session.messages).toHaveLength(41)
    expect(session.messages[upTo]?.role).toBe('user')
    expect(JSON.stringify(modelMessages(session))).toContain(`MARK${upTo}.`)
    expect(loadSession(session.meta.id)?.summary).toEqual({ text: 'notes', upTo })
  })

  it('keeps everything when summarising fails', async () => {
    const session = createSession(env.home)
    session.messages = long(41)
    const { model } = scriptedModel([], ' ')
    await expect(summariseIfLong(session, model)).rejects.toThrow(/empty summary/)
    expect(session.summary).toBeUndefined()
    expect(modelMessages(session)).toHaveLength(41)
  })

  it('drops the oldest tool results of one huge turn, not the newest', () => {
    const messages = Array.from(
      { length: 12 },
      (_, i): ModelMessage => ({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: `${i}`,
            toolName: 'inspect_storage',
            output: { type: 'text', value: `R${i} ${'x'.repeat(50_000)}` },
          },
        ],
      }),
    )
    const out = trimToolResults(messages)
    expect(JSON.stringify(out[0])).toMatch(/Older result removed/)
    expect(out.at(-1)).toBe(messages.at(-1))
    expect(trimToolResults(messages.slice(0, 2))).toHaveLength(2)
  })
})

describe('what the model and the page get to see', () => {
  it('scrubs secrets that arrive in quotes or in JSON', () => {
    const secret = 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY12'
    for (const text of [
      `aws_secret_access_key = ${secret}`,
      `{"SecretAccessKey": "${secret}"}`,
      `'secret_key': '${secret}'`,
      `accessKeySecret=${secret}`,
    ]) {
      expect(redactSecrets(text)).not.toContain(secret)
    }
  })

  it('offers fixes from an audit, worst first', () => {
    const finding = (fix: string | undefined, severity: string) => ({
      fix,
      severity,
      bucket: 'b',
      title: fix,
    })
    const out = JSON.stringify({
      connectionId: 'c',
      buckets: [
        { findings: [finding('enable_encryption', 'medium'), finding(undefined, 'critical')] },
        { findings: [finding('enable_bpa', 'critical')] },
      ],
    })
    const cards = cardsFromToolResult('inspect_storage', { operation: 'audit' }, out)
    expect(cards).toMatchObject([
      { kind: 'fix', fix: 'enable_bpa', connectionId: 'c' },
      { kind: 'fix', fix: 'enable_encryption' },
    ])
    expect(cardsFromToolResult('inspect_storage', {}, '[cut off')).toEqual([])
  })

  it('lists below the first folder level when asked to', async () => {
    const { session } = await turn([
      {
        calls: [
          {
            tool: 'inspect_storage',
            input: { operation: 'list', ...SANDBOX, prefix: 'events/', recursive: true },
          },
        ],
      },
    ])
    expect(toolText(session.messages)).toContain('part-00000.parquet')
  })

  it('does not read the credentials of this app through read_file', async () => {
    const { events } = await turn([
      { calls: [{ tool: 'read_file', input: { path: join(env.home, 'state.db') } }] },
    ])
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_end', ok: false }))
    expect(getChange('chg_x')).toBeNull()
  })
})
