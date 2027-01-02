/** The agent against model servers over real HTTP, and the tools it got in v68. No real model. */

import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { APICallError, type ModelMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { limitsFor, sizeOf, summariseIfLong, trimToolResults } from '../src/agent/context.js'
import { type AgentEvent, type RunTurnOptions, runAgentTurn } from '../src/agent/loop.js'
import {
  contextWindow,
  explainModelError,
  isContextLengthError,
  pickModel,
  resolveLanguageModel,
  verifyModelConnection,
  WORKBENCH_MODEL_PRESETS,
} from '../src/agent/model.js'
import { applyChange, proposeGoal } from '../src/change/kernel.js'
import { listChanges } from '../src/change/store.js'
import { getSandboxDriver } from '../src/drivers/registry.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { findObjects, foundBefore, recheck } from '../src/engine/find.js'
import { parseGoal } from '../src/goals/input.js'
import { listGoals } from '../src/goals/store.js'
import { createMcpServer } from '../src/mcp-server.js'
import { PermissionGate } from '../src/safety/policy.js'
import {
  createSession,
  loadSession,
  updateUserConfig,
  upsertStorageProfile,
} from '../src/state/files.js'
import { buildCoreTools } from '../src/tools/index.js'
import { inspectArgs, inspectStorage } from '../src/tools/inspect.js'
import { toolText } from '../src/tools/output.js'
import { freshHome } from './helpers/home.js'
import { scriptedModel } from './helpers/model.js'

type Json = Record<string, any>
const LAKE = 'prod-datalake'
const DAY = 864e5

let env: ReturnType<typeof freshHome>
const closers: Array<() => unknown> = []
beforeEach(() => {
  env = freshHome()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of closers.splice(0)) await close()
  env.cleanup()
})

// ── Model servers ────────────────────────────────────────────────────────────────────────
type Step = {
  text?: string
  call?: { name: string; input: object }
  status?: number
  error?: object
}
type Protocol = 'anthropic' | 'openai' | 'compatible'

function answer(protocol: Protocol, step: Step, n: number): object[] {
  const { text, call } = step
  const args = JSON.stringify(call?.input ?? {})
  if (protocol === 'anthropic') {
    const block = call
      ? { type: 'tool_use', id: `t${n}`, name: call.name, input: {} }
      : { type: 'text', text: '' }
    const delta = call
      ? { type: 'input_json_delta', partial_json: args }
      : { type: 'text_delta', text: text ?? '' }
    return [
      {
        type: 'message_start',
        message: {
          id: `m${n}`,
          type: 'message',
          role: 'assistant',
          model: 'm',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ]
  }
  if (protocol === 'openai') {
    const item = call
      ? { type: 'function_call', id: `fc_${n}`, call_id: `t${n}`, name: call.name, arguments: '' }
      : { type: 'message', id: `msg_${n}`, role: 'assistant', content: [] }
    const done = call ? { ...item, arguments: args, status: 'completed' } : item
    return [
      { type: 'response.created', response: { id: `r${n}`, created_at: 1, model: 'm' } },
      { type: 'response.output_item.added', output_index: 0, item },
      ...(call
        ? []
        : [
            {
              type: 'response.output_text.delta',
              item_id: `msg_${n}`,
              output_index: 0,
              content_index: 0,
              delta: text ?? '',
            },
          ]),
      { type: 'response.output_item.done', output_index: 0, item: done },
      {
        type: 'response.completed',
        response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ]
  }
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `t${n}`,
            type: 'function',
            function: { name: call.name, arguments: args },
          },
        ],
      }
    : { role: 'assistant', content: text ?? '' }
  return [
    {
      id: `c${n}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'm',
      choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }],
    },
  ]
}

/** Records every request. A request without `stream` is a summary. */
async function modelServer(
  protocol: Protocol,
  script: (n: number, body: Json) => Step,
  models: object[] = [{ id: 'm' }],
) {
  const bodies: Json[] = []
  const urls: string[] = []
  const summaries: Json[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    urls.push(req.url!)
    if (req.method === 'GET') return res.end(JSON.stringify({ data: models }))
    const body = JSON.parse(raw) as Json
    if (!body.stream) {
      summaries.push(body)
      return res.end(
        JSON.stringify({
          id: 's',
          created: 1,
          model: 'm',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'NOTES' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
    }
    const n = bodies.push(body) - 1
    const step = script(n, body)
    if (step.status) {
      res.writeHead(step.status, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(step.error))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of answer(protocol, step, n)) {
      const name = 'type' in e ? `event: ${e.type}\n` : ''
      res.write(`${name}data: ${JSON.stringify(e)}\n\n`)
    }
    res.end(protocol === 'anthropic' ? '' : 'data: [DONE]\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  closers.push(
    () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(r)
      }),
  )
  return {
    bodies,
    urls,
    summaries,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  }
}

function use(provider: Protocol, baseUrl: string, model: string) {
  updateUserConfig({ provider, model: `${provider}/${model}`, baseUrl })
  const own = {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    compatible: 'SAGENT_API_KEY',
  }
  vi.stubEnv(own[provider], 'k')
}

async function turn(opts: Partial<RunTurnOptions> = {}) {
  const events: AgentEvent[] = []
  const session = opts.session ?? createSession(env.home)
  const result = await runAgentTurn({
    session,
    prompt: 'go',
    cwd: env.home,
    mode: 'default',
    onEvent: (e) => events.push(e),
    ...opts,
  })
  return { events, session, result }
}
const buckets = {
  name: 'inspect_storage',
  input: { operation: 'list_buckets', connection: 'sandbox' },
}

// ── 1. Models ────────────────────────────────────────────────────────────────────────────
describe('the model list of the provider', () => {
  it('gives the model to start with: the newest of a family', () => {
    expect(
      pickModel([
        'claude-opus-5-6',
        'claude-sonnet-4-5-20250929',
        'claude-sonnet-5-6',
        'claude-sonnet-5',
      ]),
    ).toBe('claude-sonnet-5-6')
    expect(pickModel(['claude-sonnet-4-20250514', 'claude-sonnet-4-5'])).toBe('claude-sonnet-4-5')
    expect(pickModel(['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6-sol'])).toBe('gpt-6.2-sol')
    expect(pickModel(['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash'])).toBe(
      'gemini-3.8-flash',
    )
    expect(pickModel(['deepseek-v4-pro', 'deepseek-flash'])).toBe('deepseek-flash')
    expect(pickModel(['llama3.3', 'mine'])).toBe('llama3.3')
    expect(pickModel([])).toBeUndefined()
  })

  it('comes without models that cannot chat, and without a cut', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `vendor/m${i}` }))
    const { url } = await modelServer('compatible', () => ({}), [
      ...many,
      { id: 'text-embedding-4' },
    ])
    const res = await verifyModelConnection({ provider: 'compatible', apiKey: 'k', baseUrl: url })
    expect(res).toMatchObject({ ok: true, defaultModel: 'vendor/m0' })
    expect(res.models).toHaveLength(60)
  })

  it('has no retired name among those built in', () => {
    const names = WORKBENCH_MODEL_PRESETS.flatMap((p) => p.models).join(' ')
    expect(names).not.toMatch(/claude-\w+-4|gpt-4|\bo3\b|deepseek-chat|deepseek-reasoner|gemini-2/)
    expect(names).not.toMatch(/qwen-(plus|max)/)
  })

  it('is in the message when the saved model is gone', async () => {
    const gone = { error: { message: 'model: claude-old', type: 'not_found_error' } }
    const { url } = await modelServer('anthropic', () => ({ status: 404, error: gone }), [
      { id: 'claude-opus-5-6' },
      { id: 'claude-sonnet-5-6' },
    ])
    use('anthropic', url, 'claude-old')
    const err = await turn().catch((e) => e)
    expect(await explainModelError(err)).toBe(
      'The AI provider no longer offers the model "claude-old". Choose another one in Settings, or run "sagent setup". It offers: claude-sonnet-5-6, claude-opus-5-6',
    )
  })

  it('says how much a model can read, else a table does', async () => {
    const { url, urls } = await modelServer('compatible', () => ({}), [
      { id: 'mine', max_model_len: 40_000 },
      { id: 'silent' },
    ])
    use('compatible', url, 'mine')
    expect(await contextWindow({ provider: 'compatible', modelId: 'mine' })).toBe(40_000)
    expect(await contextWindow({ provider: 'compatible', modelId: 'silent' })).toBeUndefined()
    const asked = urls.length
    await contextWindow({ provider: 'compatible', modelId: 'silent' })
    expect(urls).toHaveLength(asked)
    expect(await contextWindow({ provider: 'anthropic', modelId: 'claude-haiku-4-5' })).toBe(
      200_000,
    )
    expect(await contextWindow({ provider: 'anthropic', modelId: 'claude-sonnet-5-6' })).toBe(1e6)
  })

  it('tells each Claude to think in the form it accepts', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'k')
    const thinking = (id: string) =>
      resolveLanguageModel(`anthropic/${id}`).providerOptions?.anthropic?.thinking
    expect(thinking('claude-opus-4-5-20251101')).toEqual({ type: 'enabled', budgetTokens: 4096 })
    expect(thinking('claude-opus-4-7')).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(thinking('claude-opus-5-5')).toMatchObject({
      type: 'adaptive',
      blockBinding: { prefixMismatchBehavior: 'drop_block' },
    })
  })
})

// ── 4. Long conversations ────────────────────────────────────────────────────────────────
describe('a long conversation', () => {
  const old = (pairs: number): ModelMessage[] =>
    Array.from({ length: pairs }, (_, i) => [
      { role: 'user' as const, content: `question ${i}` },
      { role: 'assistant' as const, content: `answer ${i} ${'x'.repeat(2000)}` },
    ]).flat()

  it('goes on after the model said it is too long, also below the size that is summarised', async () => {
    const { url, summaries } = await modelServer('compatible', (_n, body) =>
      JSON.stringify(body.messages).length > 60_000
        ? { status: 400, error: { error: { message: 'maximum context length is 20000 tokens' } } }
        : { text: 'fine' },
    )
    use('compatible', url, 'small')
    const session = createSession(env.home)
    session.messages = old(30)
    const first = await turn({ session })
    expect(first.result).toMatchObject({ answer: 'fine', stopReason: 'complete' })
    expect(summaries.length).toBeGreaterThan(0)
    expect(JSON.stringify(first.events)).toMatch(/Its earlier part was summarised/)
    // It stays usable, without failing first each time.
    const before = first.events.filter((e) => e.type === 'notice').length
    const second = await turn({ session, prompt: 'more' })
    expect(before).toBe(1)
    expect(second.events.filter((e) => e.type === 'notice')).toEqual([])
    expect(loadSession(session.meta.id)!.summary).toBeTruthy()
  })

  it('is summarised before it is too long when the provider states its limit', async () => {
    const { url, bodies, summaries } = await modelServer('compatible', () => ({ text: 'ok' }), [
      { id: 'small', context_window: 32_000 },
    ])
    use('compatible', url, 'small')
    const session = createSession(env.home)
    session.messages = old(40)
    await turn({ session })
    expect(summaries.length).toBeGreaterThan(0)
    expect(bodies).toHaveLength(1)
  })

  it('keeps what the person asked when the turn itself is summarised', async () => {
    const session = createSession(env.home)
    const pair = (i: number): ModelMessage[] => [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: `${i}`, toolName: 't', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: `${i}`,
            toolName: 't',
            output: { type: 'text', value: 'x'.repeat(4000) },
          },
        ],
      },
    ]
    session.messages = [
      { role: 'user', content: 'delete nothing, only count' },
      ...[1, 2, 3, 4, 5].flatMap(pair),
    ]
    const half = Math.floor(sizeOf(session.messages) / 2)
    expect(await summariseIfLong(session, scriptedModel([]).model, undefined, half)).toBe(true)
    expect(session.summary!.text).toContain('delete nothing, only count')
  })

  it('has limits that follow the model', () => {
    expect(limitsFor(32_000, 30_000).summariseAbove).toBeLessThan(limitsFor(200_000).summariseAbove)
    const big = limitsFor(1_000_000, 30_000)
    expect(big.trimAbove).toBeGreaterThan(big.summariseAbove)
    expect(big.trimAbove).toBeLessThan(1_000_000)
  })

  it('gets a report from a subagent that ran out of steps', async () => {
    const isChild = (body: Json) => JSON.stringify(body.messages[0]).includes('read-only subagent')
    const { url, bodies } = await modelServer('compatible', (_n, body) => {
      if (isChild(body))
        return body.tools?.length ? { call: buckets } : { text: 'Found 3 buckets.' }
      return body.messages.at(-1).role === 'user'
        ? { call: { name: 'spawn_agent', input: { role: 'r', prompt: 'look' } } }
        : { text: 'end' }
    })
    use('compatible', url, 'm')
    await turn()
    expect(bodies.filter(isChild)).toHaveLength(16)
    const result = JSON.stringify(bodies.at(-1)!.messages.at(-1))
    expect(result).toContain('Unfinished (step_limit)')
    expect(result).toContain('Found 3 buckets.')
  })
})

describe('a result that is too long', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ key: `logs/${i}.json`, size: i }))

  it('keeps its end, and can be read on to the last entry', () => {
    const seen = new Set<number>()
    let offset = 0
    for (let i = 0; i < 100; i++) {
      const out = JSON.parse(toolText({ rows }, offset)) as Json
      for (const r of out.rows) seen.add(r.size)
      expect(out.rows.at(-1).size).toBe(4999)
      const next = /"offset": (\d+)/.exec(out.readOn ?? '')
      if (!next) break
      offset = Number(next[1])
    }
    expect(seen.size).toBe(5000)
  })

  it('keeps both ends of a long text', () => {
    const text = JSON.parse(toolText({ a: `START${'x'.repeat(40_000)}END` })).a as string
    expect(text.startsWith('START')).toBe(true)
    expect(text.endsWith('END')).toBe(true)
    expect(text).toMatch(/characters in between not shown/)
  })
})

// ── 5. Cost ──────────────────────────────────────────────────────────────────────────────
describe('what is sent again', () => {
  const marks = (body: Json) =>
    [...body.system, ...body.messages.flatMap((m: Json) => m.content), ...body.tools].filter(
      (b: Json) => b.cache_control,
    )

  it('is marked for the cache of Anthropic', async () => {
    const { url, bodies } = await modelServer('anthropic', (n) =>
      n < 3 ? { call: buckets } : { text: 'end' },
    )
    use('anthropic', url, 'claude-sonnet-5-6')
    const { session } = await turn({ workbenchContext: 'bucket a' })
    expect(bodies).toHaveLength(4)
    for (const body of bodies) {
      expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' })
      expect(body.system[0].text).not.toContain('bucket a')
      expect(body.system[1].text).toContain('bucket a')
      expect(body.messages.at(-1).content.at(-1).cache_control).toEqual({ type: 'ephemeral' })
      expect(marks(body)).toHaveLength(2)
    }
    expect(JSON.stringify(session.messages)).not.toContain('cacheControl')
    // The beginning is the same each time, or the marks are of no use.
    const plain = (x: unknown) =>
      JSON.stringify(x).replaceAll(',"cache_control":{"type":"ephemeral"}', '')
    expect(plain(bodies[3]!.messages)).toContain(plain(bodies[1]!.messages).slice(1, -1))
    expect(plain(bodies[3]!.tools)).toBe(plain(bodies[0]!.tools))
  })

  it('does not depend on what OpenAI stored', async () => {
    const { url, bodies } = await modelServer('openai', (n) =>
      n === 0 ? { call: buckets } : { text: 'end' },
    )
    use('openai', url, 'gpt-6.2-sol')
    const { session } = await turn()
    await turn({ session: loadSession(session.meta.id)! })
    expect(bodies).toHaveLength(3)
    expect(bodies.every((b) => b.store === false)).toBe(true)
    expect(JSON.stringify(bodies)).not.toContain('item_reference')
    expect(JSON.stringify(bodies[2]!.input)).toContain('function_call_output')
  })
})

// ── 6. Arguments and connections ─────────────────────────────────────────────────────────
describe('tool arguments', () => {
  it('with a wrong name are an error that lists the right ones', async () => {
    const wrong = { operation: 'list_buckets', profile: 'prod', target: 'b' }
    const { url, bodies } = await modelServer('compatible', (n) =>
      n === 0 ? { call: { name: 'inspect_storage', input: wrong } } : { text: 'end' },
    )
    use('compatible', url, 'm')
    await turn()
    const result = JSON.stringify(bodies[1]!.messages.at(-1))
    expect(result).toMatch(/Unknown argument .*profile.*target/)
    expect(result).toMatch(/The arguments are: operation, connection, bucket/)
  })

  it('that are null are not given, except where null is a value', () => {
    const args = inspectArgs.parse({ operation: 'list', bucket: LAKE, prefix: null, limit: null })
    expect(args.prefix).toBeUndefined()
    expect(inspectArgs.safeParse({ operation: null }).success).toBe(false)
    const { propose_change: propose } = tools()
    const parse = (step: object) =>
      (propose!.inputSchema as any).parse({ goal: 'g', steps: [step] }).steps[0]
    const step = { type: 'config', bucket: 'b', section: 'policy', value: null, key: null }
    expect(parse(step)).toMatchObject({ value: null })
    expect(parse(step).key).toBeUndefined()
    expect(() => parse({ type: 'delete', bucket: 'b', objects: ['k'] })).toThrow(/Unknown argument/)
  })
})

const tools = (gate = new PermissionGate('default')) =>
  buildCoreTools({ cwd: env.home, gate, onSpawnSubagent: async () => '' })
const call = async (name: string, input: object, gate?: PermissionGate): Promise<Json> =>
  JSON.parse(
    (await tools(gate)[name]!.execute!(input, {
      toolCallId: '1',
      messages: [],
    } as never)) as string,
  )

async function mcpClient() {
  const client = new Client({ name: 'test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createMcpServer(env.home).connect(a)
  await client.connect(b)
  closers.push(() => client.close())
  const ask = async (name: string, args: object) => {
    const res = (await client.callTool({ name, arguments: args as Json })) as Json
    return { error: Boolean(res.isError), text: res.content[0].text as string }
  }
  return { client, ask }
}

describe('an MCP client', () => {
  it('learns which connections exist, and nothing secret', async () => {
    upsertStorageProfile({
      name: 'prod',
      provider: 'minio',
      endpoint: 'http://127.0.0.1:1',
      region: 'us-east-1',
      accessKeyId: 'AKIDSECRET',
      secretAccessKey: 'verysecretvalue',
    } as never)
    const { client, ask } = await mcpClient()
    expect(client.getInstructions()).toContain('operation=connections')
    const { text } = await ask('inspect_storage', { operation: 'connections' })
    expect(JSON.parse(text).connections).toEqual([
      { name: 'prod', provider: 'minio', default: true },
      { name: 'sandbox', provider: 'sandbox', demo: true },
    ])
    expect(text).not.toMatch(/AKID|verysecret/)
  })

  it('is told the right arguments, sees them in the schema, and may send null', async () => {
    const { client, ask } = await mcpClient()
    const wrong = await ask('inspect_storage', { operation: 'list_buckets', profile: 'x' })
    expect(wrong.error).toBe(true)
    expect(wrong.text).toMatch(/Unknown argument/)
    const ok = await ask('inspect_storage', { ...buckets.input, bucket: null })
    expect(ok.error).toBe(false)
    const { tools } = await client.listTools()
    const inspect = tools.find((t) => t.name === 'inspect_storage')!
    expect(Object.keys(inspect.inputSchema.properties!)).toContain('olderThanDays')
    expect(inspect.inputSchema.required).toEqual(['operation'])
  })

  it('can propose what it found by its id', async () => {
    const { ask } = await mcpClient()
    const at = { connection: 'sandbox', bucket: LAKE }
    const found = JSON.parse(
      (await ask('inspect_storage', { operation: 'find', ...at, nameEndsWith: '.csv' })).text,
    )
    const step = { type: 'storage_class', found: found.found, storageClass: 'STANDARD_IA' }
    const res = await ask('propose_change', { goal: 'g', steps: [step] })
    expect(res.error, res.text).toBe(false)
    expect(listChanges()).toMatchObject([{ status: 'pending', bucket: LAKE, actor: 'mcp' }])
  })
})

// ── 2. Find ──────────────────────────────────────────────────────────────────────────────
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()

/** Only what finding needs, with a page size small enough to need many pages. */
function fakeDriver(objects: Array<{ key: string; size: number; days: number; cls?: string }>) {
  const all = objects.map((o) => ({
    key: o.key,
    name: o.key,
    isFolder: false,
    size: o.size,
    lastModified: ago(o.days),
    storageClass: o.cls,
    etag: `e-${o.key}`,
  }))
  const calls = { list: 0, head: 0 }
  const driver = {
    id: 'fake',
    provider: 'aws-s3',
    listObjects: async (bucket: string, opts: Json) => {
      calls.list++
      if (opts.delimiter === '/')
        return { bucket, prefix: '', folders: [], objects: [], truncated: false }
      const match = all.filter((o) => o.key.startsWith(opts.prefix))
      const from = Number(opts.cursor ?? 0)
      const end = from + opts.maxKeys
      const truncated = match.length > end
      return {
        bucket,
        prefix: opts.prefix,
        folders: [],
        objects: match.slice(from, end),
        truncated,
        nextCursor: truncated ? String(end) : undefined,
      }
    },
    statObject: async (_b: string, key: string) => {
      calls.head++
      const found = all.find((o) => o.key === key)
      if (!found)
        throw Object.assign(new Error('NotFound'), {
          name: 'NotFound',
          code: 'NoSuchKey',
          statusCode: 404,
        })
      return { ...found, metadata: {}, tags: {} }
    },
  }
  return { driver: driver as unknown as StorageDriver, all, calls }
}

describe('finding objects by condition', () => {
  const some = [
    { key: 'logs/a/1.log', size: 500, days: 200 },
    { key: 'logs/a/2.log', size: 900, days: 120 },
    { key: 'logs/a/3.LOG', size: 50, days: 200 },
    { key: 'logs/b/4.log', size: 700, days: 1 },
    { key: 'logs/b/5.txt', size: 800, days: 300, cls: 'GLACIER' },
    { key: 'other/6.log', size: 999, days: 400 },
  ]

  it('applies all conditions, and sums up by folder', async () => {
    const { driver } = fakeDriver(some)
    const res = await findObjects(driver, 'b', {
      prefix: 'logs/',
      olderThanDays: 90,
      minBytes: 100,
      orderBy: 'size',
      byFolder: true,
    })
    expect(res.matched).toEqual({ objects: 3, bytes: 2200 })
    expect(res.complete).toBe(true)
    expect(res.examples.map((o) => o.key)).toEqual(['logs/a/2.log', 'logs/b/5.txt', 'logs/a/1.log'])
    expect(res.folders).toEqual([
      expect.objectContaining({ prefix: 'logs/a/', objects: 2, bytesOlderThan90Days: 1400 }),
      expect.objectContaining({ prefix: 'logs/b/', objects: 1, bytesOlderThan90Days: 800 }),
    ])
    const keys = async (c: object) =>
      (await findObjects(driver, 'b', { prefix: 'logs/', ...c })).examples.map((o) => o.key.at(-5))
    expect(await keys({ nameEndsWith: '.log' })).toEqual(['1', '2', '3', '4'])
    expect(await keys({ newerThanDays: 7 })).toEqual(['4'])
    expect(await keys({ storageClass: 'glacier' })).toEqual(['5'])
    expect(await keys({ maxBytes: 600, nameContains: '/A/' })).toEqual(['1', '3'])
    expect(await keys({ orderBy: 'age', limit: 2 })).toEqual(['5', '1'])
  })

  const many = Array.from({ length: 30_000 }, (_, i) => ({
    key: `p/${String(i).padStart(6, '0')}`,
    size: i,
    days: 100,
  }))

  it('holds at most as many as a change can, and says so', async () => {
    const { driver } = fakeDriver(many)
    const res = await findObjects(driver, 'b', { prefix: 'p/', orderBy: 'size' })
    expect(res.matched.objects).toBe(30_000)
    expect(res.kept?.objects).toBe(20_000)
    expect(res.keptMeans).toMatch(/only 20,000 of them: the largest/)
    expect(Math.min(...foundBefore(res.found!).objects.map((o) => o.size))).toBe(10_000)
  })

  it('says when only a part was read', async () => {
    const { driver } = fakeDriver(many)
    const list = driver.listObjects.bind(driver)
    driver.listObjects = async (b, o) => {
      await new Promise((r) => setTimeout(r, 20))
      return list(b, o)
    }
    const res = await findObjects(driver, 'b', { prefix: 'p/', timeLimitMs: 100 })
    expect(res.complete).toBe(false)
    expect(res.coverage).toMatch(/^Only part was read: [\d,]+ objects under "p\/", up to the key/)
  })

  it('uses a recent inventory for a large folder, and not an old one', async () => {
    const withInventory = (date: string) => {
      const { driver, calls } = fakeDriver(many)
      const at = `inv/b/daily/${date.slice(0, 10)}T01-00Z/`
      const csv = many.map((o) => `b,${o.key},${o.size},${ago(o.days)},STANDARD`).join('\n')
      const files: Record<string, string> = {
        [`${at}manifest.json`]: JSON.stringify({
          sourceBucket: 'b',
          fileFormat: 'CSV',
          fileSchema: 'Bucket, Key, Size, LastModifiedDate, StorageClass',
          files: [{ key: `${at}d.csv` }],
        }),
        [`${at}d.csv`]: csv,
      }
      const list = driver.listObjects.bind(driver)
      Object.assign(driver, {
        listBucketInventories: async () => [
          { id: 'daily', destinationBucket: 'dest', destinationPrefix: 'inv/', enabled: true },
        ],
        listObjects: async (bucket: string, o: Json) =>
          bucket === 'dest'
            ? { bucket, prefix: o.prefix, folders: [{ key: at }], objects: [], truncated: false }
            : list(bucket, o),
        statObject: async () => ({ size: 1 }),
        getObjectRange: async (_b: string, key: string) => Buffer.from(files[key]!),
        getObjectStream: async (_b: string, key: string) => {
          const { Readable } = await import('node:stream')
          return { stream: Readable.from([Buffer.from(files[key]!)]) }
        },
      })
      return { driver, calls }
    }
    const recent = withInventory(ago(1))
    const res = await findObjects(recent.driver, 'b', { prefix: 'p/', olderThanDays: 90 })
    expect(res).toMatchObject({ source: 'inventory', complete: true, matched: { objects: 30_000 } })
    expect(res.coverage).toMatch(/Later writes are not in it/)
    expect(recent.calls.list).toBeLessThan(15)
    const stale = withInventory(ago(30))
    const listed = await findObjects(stale.driver, 'b', { prefix: 'p/', olderThanDays: 90 })
    expect(listed).toMatchObject({
      source: 'listing',
      complete: true,
      matched: { objects: 30_000 },
    })
  })

  it('leaves out what changed or is gone, without a request for each object', async () => {
    const { driver, all, calls } = fakeDriver(many.slice(0, 5000))
    const { found } = await findObjects(driver, 'b', { prefix: 'p/', olderThanDays: 90 })
    all[3]!.etag = 'new'
    all[3]!.lastModified = ago(0)
    all.splice(10, 2)
    const res = await recheck(driver, foundBefore(found!))
    expect(res).toMatchObject({ gone: 2, changed: 1, notChecked: 0 })
    expect(res.keys).toHaveLength(4997)
    expect(res.keys).not.toContain('p/000003')
    expect(calls.head).toBe(0)
  })

  it('forgets a result after an hour', async () => {
    const { driver } = fakeDriver(some)
    const { found } = await findObjects(driver, 'b', {})
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 3600_001)
    try {
      expect(() => foundBefore(found!)).toThrow(/Run inspect_storage find again/)
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('a proposal for what was found', () => {
  const at = { connection: 'sandbox', bucket: LAKE }
  const put = (key: string) => getSandboxDriver().putObject(LAKE, key, Buffer.from(key))
  const find = async (c: object) => call('inspect_storage', { operation: 'find', ...at, ...c })
  const propose = (step: object, gate?: PermissionGate) =>
    call('propose_change', { goal: 'g', steps: [step] }, gate)

  it('holds the exact objects, and says what was left out', async () => {
    for (const k of ['a', 'b', 'c']) await put(`tmp/${k}`)
    const { found, matched } = await find({ prefix: 'tmp/' })
    expect(matched.objects).toBe(3)
    await getSandboxDriver().deleteObjects(LAKE, [{ key: 'tmp/b' }] as never)
    // Written after it was found: not meant.
    await put('tmp/d')
    const res = await propose({ type: 'delete', found })
    expect(res.leftOut).toEqual(['Step 1 is about 2 of 3 objects: 1 no longer exist.'])
    expect(res.diff).toMatch(/tmp\/a[\s\S]*tmp\/c/)
    expect(res.diff).not.toMatch(/tmp\/[bd]/)
    expect(listChanges()).toMatchObject([{ status: 'pending' }])
  })

  it('works for a copy, and for no other kind of step', async () => {
    await put('tmp/a')
    const { found } = await find({ prefix: 'tmp/' })
    const copied = await propose({ type: 'copy', found, destBucket: 'media-cdn-assets' })
    expect(copied.status).toBe('pending')
    await expect(propose({ type: 'undelete', found })).rejects.toThrow(/not for undelete/)
    await expect(propose({ type: 'delete', found, keys: ['x'] })).rejects.toThrow(/not both/)
    await expect(propose({ type: 'delete', found, bucket: 'other' })).rejects.toThrow(/not there/)
    await expect(propose({ type: 'delete', found: 'found_0' })).rejects.toThrow(/no result/)
  })

  it('takes whole folders, and holds what is in them against the deny rules', async () => {
    for (const k of ['a', 'sub/b']) await put(`old name/${k}`)
    const step = { type: 'move', ...at, prefixes: ['old name/'], base: 'old name/' }
    const res = await propose({ ...step, destBucket: LAKE, destPrefix: 'new/' })
    expect(res.status).toBe('pending')
    expect(res.diff).toContain('new/sub/b')
    expect(res.diff).not.toContain('new/old name')
    writeFileSync(join(env.home, 'policy.json'), JSON.stringify({ deny: ['sub/b'] }))
    for (const type of ['delete', 'move', 'copy']) {
      const { base: _, ...rest } = step
      const dest = type === 'delete' ? {} : { destBucket: LAKE, destPrefix: 'new/' }
      await expect(
        propose({ ...rest, type, ...dest }, new PermissionGate('default')),
      ).rejects.toThrow(/Blocked by your deny rule/)
    }
    expect(listChanges()).toHaveLength(1)
  })

  it('is held against the deny rules by its keys', async () => {
    await put('keep/a')
    const { found } = await find({ prefix: 'keep/' })
    writeFileSync(
      join(env.home, 'policy.json'),
      JSON.stringify({ deny: ['propose_change .*keep/'] }),
    )
    await expect(propose({ type: 'delete', found }, new PermissionGate('default'))).rejects.toThrow(
      /Blocked by your deny rule/,
    )
    expect(listChanges()).toEqual([])
  })
})

// ── 3. Overview ──────────────────────────────────────────────────────────────────────────
describe('the overview for the agent', () => {
  it('has totals with cost, a chosen order, and says what it leaves out', async () => {
    const ask = async (sql: string) =>
      (await inspectStorage({ operation: 'query', sql, limit: 2 } as never, {
        cwd: env.home,
      })) as Json
    const driver = getSandboxDriver()
    const real = driver.getBucketTotals.bind(driver)
    driver.getBucketTotals = async (bucket: string) => {
      const totals = await real(bucket)
      const bytes = (totals.totalBytes + 1) * 1024 ** 3
      return { ...totals, totalBytes: bytes, classes: [{ storageClass: 'STANDARD', bytes }] }
    }
    const sums = await ask('SELECT count(*), sum(bytes), sum(usd_per_month) FROM buckets')
    const [count, bytes, usd] = sums.rows[0]
    expect(count).toBeGreaterThan(2)
    expect(Number(bytes)).toBeGreaterThan(0)
    expect(usd).toBeGreaterThan(0)
    const first = await ask('SELECT bucket, bytes FROM buckets ORDER BY bytes DESC')
    expect(Number(first.rows[0][1])).toBeGreaterThanOrEqual(Number(first.rows[1][1]))
    expect(first).toMatchObject({ more: true, total: count })
    await expect(ask('SELECT size FROM buckets')).rejects.toThrow(/Columns: buckets\(connection,/)
    await expect(ask('SELECT * FROM secrets')).rejects.toThrow(/Tables: buckets, rules/)
    await expect(ask('DELETE FROM buckets')).rejects.toThrow(/SELECT/)
  })
})

describe('the deny rules', () => {
  const deny = (...rules: string[]) =>
    writeFileSync(join(env.home, 'policy.json'), JSON.stringify({ deny: rules }))
  const put = (key: string) => getSandboxDriver().putObject(LAKE, key, Buffer.from(key))
  const run = (name: string, input: object, connection?: string) => {
    const gate = new PermissionGate('default')
    const tools = buildCoreTools({
      cwd: env.home,
      gate,
      connection,
      onSpawnSubagent: async () => '',
    } as never)
    return (tools[name] as any).execute(
      (tools[name] as any).inputSchema.parse(input),
      {},
    ) as Promise<string>
  }
  const propose = (step: object, connection = 'sandbox') =>
    run('propose_change', { goal: 'g', steps: [{ bucket: LAKE, ...step }] }, connection)
  const BLOCKED = /Blocked by your deny rule/

  it('see the connection that a call without one uses', async () => {
    upsertStorageProfile({
      name: 'main',
      provider: 'minio',
      endpoint: 'http://127.0.0.1:1',
      accessKeyId: 'a',
      secretAccessKey: 'b',
    } as never)
    await put('tmp/a')
    const list = { operation: 'list', bucket: LAKE }
    expect(await run('inspect_storage', list, 'sandbox')).toContain('tmp/')
    deny('"connection":"sandbox"')
    await expect(run('inspect_storage', list, 'sandbox')).rejects.toThrow(BLOCKED)
    await expect(propose({ type: 'delete', keys: ['tmp/a'] })).rejects.toThrow(BLOCKED)
    expect(listChanges()).toEqual([])
  })

  it('see where things end up, and what a sync takes', async () => {
    await put('staging/live/x')
    deny('prod/live/')
    const step = { destBucket: LAKE, destPrefix: 'prod/' }
    for (const s of [
      { type: 'copy', prefixes: ['staging/'], base: 'staging/' },
      { type: 'move', keys: ['staging/live/x'], base: 'staging/' },
      { type: 'sync', prefix: 'staging/' },
    ]) {
      await expect(propose({ ...step, ...s })).rejects.toThrow(BLOCKED)
    }
    deny('staging/live')
    await expect(
      propose({ type: 'sync', prefix: 'staging/', destBucket: LAKE, destPrefix: 'q/' }),
    ).rejects.toThrow(BLOCKED)
    expect(listChanges()).toEqual([])
  })

  it('see the buckets of a goal step that names none', async () => {
    const goal = proposeGoal({
      spec: parseGoal({ kind: 'cleanup', uploadsDays: 7, connections: ['sandbox'] }),
      actor: 'human',
    })
    await applyChange(goal.id, { confirmed: true })
    const step = { type: 'goal', goalId: listGoals()[0]!.id, bucket: undefined }
    deny(`propose_change .*"type":"goal".*${LAKE}`)
    await expect(propose(step)).rejects.toThrow(BLOCKED)
    deny('no such thing')
    expect(await propose(step)).toContain(LAKE)
  })

  it('come before anything is read', async () => {
    deny(LAKE)
    const list = vi.spyOn(getSandboxDriver(), 'listObjects')
    await expect(propose({ type: 'delete', prefixes: ['nothing/'] })).rejects.toThrow(BLOCKED)
    expect(list).not.toHaveBeenCalled()
  })
})

it('keeps secrets out of the words of an error', async () => {
  const tools = buildCoreTools({
    cwd: env.home,
    gate: new PermissionGate('default'),
    onSpawnSubagent: async () => '',
    extraTools: {
      x: {
        execute: async () => {
          throw new Error('failed: secretAccessKey=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY')
        },
      },
    },
  } as never)
  await expect((tools.x as any).execute({}, {})).rejects.toThrow(
    'secretAccessKey=[REDACTED_SECRET]',
  )
})

it('shortens the results of one large step until it fits', () => {
  const call = (i: number) => ({
    type: 'tool-result' as const,
    toolCallId: `c${i}`,
    toolName: 'inspect_storage',
    output: {
      type: 'text' as const,
      value: i === 0 ? 'short' : `${i}start${'"x",'.repeat(8000)}end`,
    },
  })
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'calls' },
    { role: 'tool', content: Array.from({ length: 10 }, (_, i) => call(i)) },
  ] as ModelMessage[]
  const out = trimToolResults(messages, 100_000)
  expect(sizeOf(out)).toBeLessThanOrEqual(100_000)
  expect(sizeOf(out)).toBeGreaterThan(60_000)
  const parts = out[2]!.content as any[]
  expect(parts.map((p) => p.toolCallId)).toEqual(Array.from({ length: 10 }, (_, i) => `c${i}`))
  expect(parts[0].output.value).toBe('short')
  expect(parts[3].output.value).toMatch(/^3start[\s\S]*removed to save space[\s\S]*end$/)
})

it('tells the limit of an answer from that of a conversation', () => {
  const err = (message: string) =>
    new APICallError({ message, statusCode: 400, url: 'x', requestBodyValues: {} })
  for (const m of [
    'max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens',
    "Invalid 'max_output_tokens': maximum is 4096 tokens",
  ]) {
    expect(isContextLengthError(err(m))).toBe(false)
  }
  for (const m of [
    'prompt is too long: 210000 tokens > 200000 maximum',
    "This model's maximum context length is 8192 tokens, however you requested 9000 (8000 in the messages, 1000 max_tokens).",
  ]) {
    expect(isContextLengthError(err(m))).toBe(true)
  }
})
