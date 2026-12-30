/** The workbench server, the agent turn and the settings: what v62 fixed or added. */
import { existsSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { APICallError, type ModelMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardsFromToolResult } from '../src/agent/cards.js'
import { summariseIfLong } from '../src/agent/context.js'
import { type AgentEvent, runAgentTurn } from '../src/agent/loop.js'
import { modelAccess, verifyModelConnection } from '../src/agent/model.js'
import { buildSystemPrompt } from '../src/agent/prompt.js'
import { openBrowserUrl, removeBinary } from '../src/cli/manage.js'
import { getSandboxDriver } from '../src/drivers/registry.js'
import { PermissionGate } from '../src/safety/policy.js'
import { redactValue } from '../src/safety/redact.js'
import { createSession, loadSession } from '../src/state/files.js'
import { startWebServer } from '../src/web/server.js'
import { freshHome } from './helpers/home.js'
import { type Step, scriptedModel } from './helpers/model.js'

const LAKE = 'prod-datalake'
const TOKEN = 'test-token-1234'
type Json = Record<string, any>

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

async function boot(opts: Partial<Parameters<typeof startWebServer>[0]> = {}) {
  const srv = await startWebServer({
    cwd: env.home,
    mode: 'default',
    port: 0,
    token: TOKEN,
    ...opts,
  })
  closers.push(srv.close)
  const call = (method: string, path: string, body?: unknown, headers = {}) =>
    fetch(srv.url + path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body)
    return { status: res.status, body: (await res.json()) as Json }
  }
  return { ...srv, port: Number(new URL(srv.url).port), call, json }
}

/** A raw request, because fetch does not let a test set Host. */
const raw = (port: number, method: string, path: string, headers: Record<string, string>) =>
  new Promise<{ status: number; headers: Json }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      res.resume()
      resolve({ status: res.statusCode!, headers: res.headers })
    })
    req.on('error', reject)
    req.end(method === 'POST' ? '{}' : undefined)
  })

/** An OpenAI-compatible provider that records what it was sent. */
async function provider() {
  const seen: Array<{ url?: string; auth?: string; model?: string }> = []
  const server: Server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      model: body ? JSON.parse(body).model : undefined,
    })
    if (req.url?.endsWith('/models')) return res.end('{"data":[{"id":"m"}]}')
    const part = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm' }
    const choice = { index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ ...part, choices: [choice] })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  closers.push(() => new Promise((r) => server.close(r)))
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

describe('who may use the server', () => {
  it('lets two workbenches share one browser', async () => {
    const cookies: string[] = []
    const ports: number[] = []
    for (let i = 0; i < 2; i++) {
      const { port } = await boot()
      const res = await raw(port, 'GET', `/?token=${TOKEN}`, {})
      cookies.push(String(res.headers['set-cookie'][0]).split(';')[0]!)
      ports.push(port)
    }
    expect(cookies[0]!.split('=')[0]).not.toBe(cookies[1]!.split('=')[0])
    for (const port of ports) {
      const res = await raw(port, 'GET', '/api/state', { cookie: cookies.join('; ') })
      expect(res.status).toBe(200)
    }
  })

  it('works behind a forwarded port, and still refuses other pages', async () => {
    const { port } = await boot()
    const post = (origin: string, host: string) =>
      raw(port, 'POST', '/api/transfers/clear', {
        origin,
        host,
        cookie: `sagent_auth_8000=${TOKEN}; sagent_auth_${port}=${TOKEN}`,
      }).then((r) => r.status)
    expect(await post('http://localhost:8000', 'localhost:8000')).toBe(200)
    // Another local app, a foreign site, and a foreign name that resolves to this machine.
    expect(await post('http://localhost:3000', `localhost:${port}`)).toBe(401)
    expect(await post('https://evil.example', `127.0.0.1:${port}`)).toBe(401)
    expect(await post('http://evil.example:8000', 'evil.example:8000')).toBe(401)
  })

  it('answers a bad session id with 400', async () => {
    const { json } = await boot()
    expect((await json('GET', '/api/sessions/a')).status).toBe(400)
    expect((await json('POST', '/api/chat', { prompt: 'x', sessionId: '../x' })).status).toBe(400)
  })
})

describe('slow uploads', () => {
  const upload = async (uploadIdleMs: number, pauses: number[]) => {
    const srv = await boot({ uploadIdleMs })
    const intent = { type: 'put', key: 'slow.bin', size: pauses.length }
    const { body } = await srv.json('POST', '/api/changes', {
      conn: 'sandbox',
      bucket: LAKE,
      intent,
    })
    const req = request(`${srv.url}/api/changes/${body.id}/content?confirm=1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-length': pauses.length },
    })
    const answer = new Promise<Json>((resolve, reject) => {
      req.on('error', reject)
      req.on('response', async (res) => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve(JSON.parse(text))
      })
    })
    for (const ms of pauses) {
      await new Promise((r) => setTimeout(r, ms))
      req.write('x')
    }
    return answer
  }

  it('leaves the server running when the change is refused before the content is read', async () => {
    const { json, call } = await boot()
    const put = async () =>
      (
        await json('POST', '/api/changes', {
          conn: 'sandbox',
          bucket: LAKE,
          intent: { type: 'put', key: 'up/twice.bin', size: 1 },
        })
      ).body.id
    const [first, second] = [await put(), await put()]
    await call('PUT', `/api/changes/${second}/content`, 'other')
    // Without a listener, the error of the unread stream would end the process.
    const late = await call('PUT', `/api/changes/${first}/content`, 'x'.repeat(4_000_000)).catch(
      () => null,
    )
    if (late) expect((await late.json()).status).toBe('conflict')
    await new Promise((r) => setTimeout(r, 200))
    expect((await json('GET', '/api/state')).status).toBe(200)
  })

  it('may take longer than the idle limit in total', async () => {
    expect((await upload(400, Array(8).fill(100))).status).toBe('applied')
  })

  it('end when nothing arrives any more, with the true reason', async () => {
    const srv = await boot({ uploadIdleMs: 200 })
    const { body } = await srv.json('POST', '/api/changes', {
      conn: 'sandbox',
      bucket: LAKE,
      intent: { type: 'put', key: 'slow.bin', size: 5 },
    })
    const req = request(`${srv.url}/api/changes/${body.id}/content?confirm=1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-length': 5 },
    })
    req.on('error', () => {})
    req.write('x')
    await vi.waitFor(
      async () => {
        const now = (await srv.json('GET', `/api/changes/${body.id}`)).body
        expect(now.receipt?.error).toMatch(/no data arrived/)
      },
      { timeout: 3000 },
    )
  })

  it('have no limit on the whole request', async () => {
    const http = await import('node:http')
    const spy = vi.spyOn(http.Server.prototype, 'listen')
    await boot()
    expect((spy.mock.contexts[0] as Server).requestTimeout).toBe(0)
    spy.mockRestore()
  })
})

describe('plans over HTTP', () => {
  const steps = [
    { conn: 'sandbox', bucket: LAKE, intent: { type: 'folder', prefix: 'a/' } },
    { conn: 'sandbox', bucket: 'media-cdn-assets', intent: { type: 'folder', prefix: 'b/' } },
  ]

  it('prepares one plan and applies it without the dropped step', async () => {
    const { json } = await boot()
    const { status, body } = await json('POST', '/api/changes', { goal: 'Two folders', steps })
    expect(status).toBe(200)
    expect(body).toMatchObject({ goal: 'Two folders', status: 'pending', op: { kind: 'plan' } })
    const apply = (more: Json) => json('POST', `/api/changes/${body.id}/apply`, more)
    expect((await apply({ confirm: true, drop: ['1'] })).status).toBe(400)
    expect((await apply({ drop: [1] })).status).toBe(409)
    expect((await apply({ confirm: true, drop: [1] })).status).toBe(200)
    const done = (await json('GET', `/api/changes/${body.id}`)).body
    expect(done.op.steps.map((s: Json) => s.status)).toEqual(['applied', 'dropped'])
  })

  it('names the bad step', async () => {
    const { json } = await boot()
    const post = (list: unknown) => json('POST', '/api/changes', { goal: 'x', steps: list })
    expect((await post('x')).status).toBe(400)
    expect((await post([steps[0], 5])).body.error).toMatch(/steps\[1\]/)
  })

  it('tells open pages about every bucket it touches', async () => {
    const { call, json } = await boot()
    const res = await call('GET', '/api/events')
    await json('POST', '/api/changes', { goal: 'Two folders', steps })
    let text = ''
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      text += new TextDecoder().decode(chunk)
      if (text.includes('"kind":"plan"')) break
    }
    const line = text.split('\n').find((l) => l.includes('"kind":"plan"'))!
    expect(JSON.parse(line.slice(6)).places).toEqual([
      { conn: 'sandbox', bucket: LAKE },
      { conn: 'sandbox', bucket: 'media-cdn-assets' },
    ])
  })
})

describe('the model that is used', () => {
  const settings = (url: string, model: string, apiKey?: string) => ({
    provider: 'compatible',
    model,
    baseUrl: url,
    apiKey,
  })

  it('gives a saved key only to the host it was entered for', async () => {
    const [a, b] = [await provider(), await provider()]
    const { json } = await boot()
    const save = async (...args: Parameters<typeof settings>) =>
      (await json('POST', '/api/config', settings(...args))).body
    await save(a.url, 'ma', 'key-of-vendor-a')
    expect((await save(b.url, 'mb')).modelSettings).toEqual({
      provider: 'compatible',
      model: 'mb',
      baseUrl: b.url,
      keySource: null,
    })
    await json('POST', '/api/test-model', settings(b.url, 'mb'))
    expect(JSON.stringify(b.seen)).not.toContain('key-of-vendor-a')
    // Going back needs no key again.
    const back = await save(a.url, 'ma')
    expect(back.modelSettings.keySource).toBe('saved')
    expect(back.savedKeys).toEqual([`compatible ${new URL(a.url).origin}`])
    expect(JSON.stringify(back)).not.toContain('key-of-vendor-a')
    await json('POST', '/api/test-model', settings(a.url, 'ma'))
    expect(a.seen.at(-1)?.auth).toBe('Bearer key-of-vendor-a')
  })

  it('is the one in Settings when an old session is continued after a restart', async () => {
    const { url, seen } = await provider()
    const old = createSession(env.home, 'old', 'compatible/old-model')
    const { json } = await boot()
    await json('POST', '/api/config', settings(url, 'new-model'))
    const restarted = await boot()
    const res = await restarted.call('POST', '/api/chat', { prompt: 'x', sessionId: old.meta.id })
    expect(await res.text()).toContain('"stopReason":"complete"')
    expect(seen.at(-1)?.model).toBe('new-model')
  })

  it('reaches an Anthropic gateway at the address that was checked', async () => {
    const { url, seen } = await provider()
    vi.stubEnv('SAGENT_BASE_URL', url.replace(/\/v1$/, '/'))
    expect(modelAccess('anthropic').baseUrl).toBe(url)
    await verifyModelConnection({
      provider: 'anthropic',
      apiKey: 'k',
      baseUrl: process.env.SAGENT_BASE_URL,
    })
    expect(seen[0]?.url).toBe('/v1/models')
  })
})

describe('secrets', () => {
  const secret = 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY12'

  it('are removed wherever they are in a structure', () => {
    const value = {
      text: JSON.stringify({ secretAccessKey: secret, password: secret }, null, 2),
      twice: JSON.stringify(JSON.stringify({ secretAccessKey: secret, apiKey: secret })),
      env: `AWS_SECRET_ACCESS_KEY="${secret}"\nDB_PASSWORD='${secret}'`,
      rows: [{ User: 'bob', 'Secret access key': secret, password: 12345678 }],
      prose: `Secret access key: ${secret}`,
    }
    const out = JSON.stringify(redactValue(value))
    expect(out).not.toContain(secret)
    expect(out).not.toContain('12345678')
    expect(out).toContain('bob')
  })

  it('leave everything else as it is', () => {
    const value = {
      nextCursor: 'abc',
      hasSecurityToken: false,
      count: 3,
      columns: ['password'],
      nothing: null,
      text: '{"a": "b"}',
    }
    expect(redactValue(value)).toEqual(value)
  })
})

describe('the agent', () => {
  const plan = (...buckets: string[]) => ({
    tool: 'propose_change',
    input: {
      goal: 'Two folders',
      steps: buckets.map((bucket, i) => ({
        type: 'folder',
        connection: 'sandbox',
        bucket,
        prefix: `p${i}/`,
      })),
    },
  })
  const chat = async (script: Step[], on: (data: Json, json: any) => unknown) => {
    const mock = scriptedModel(script)
    const srv = await boot({ testModel: mock.model })
    const res = await srv.call('POST', '/api/chat', { prompt: 'x' })
    let buf = ''
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += new TextDecoder().decode(chunk)
      const asked = /event: approval_request\ndata: (.+)\n/.exec(buf)
      if (asked) {
        buf = ''
        if ((await on(JSON.parse(asked[1]!), srv.json)) === 'leave') break
      }
    }
    return srv
  }

  it('applies a plan without the steps the person took out', async () => {
    let id = ''
    const srv = await chat([{ calls: [plan(LAKE, 'media-cdn-assets')] }], async (data, json) => {
      id = data.change.id
      await json('POST', '/api/approve', { id: data.id, decision: 'allow-once', drop: [0] })
    })
    const done = (await srv.json('GET', `/api/changes/${id}`)).body
    expect(done.op.steps.map((s: Json) => s.status)).toEqual(['dropped', 'applied'])
  })

  it('keeps a change pending when the page goes away while it asks', async () => {
    let id = ''
    const srv = await chat([{ calls: [plan(LAKE)] }], (data) => {
      id = data.change.id
      return 'leave'
    })
    await new Promise((r) => setTimeout(r, 200))
    expect((await srv.json('GET', `/api/changes/${id}`)).body.status).toBe('pending')
  })

  it('cannot hide a step of a plan from a deny rule', () => {
    writeFileSync(
      join(env.home, 'policy.json'),
      JSON.stringify({ deny: ['"connection":"sandbox".*"type":"delete"'] }),
    )
    const gate = new PermissionGate('default')
    const step = (type: string) => ({ type, bucket: LAKE })
    const check = (...types: string[]) =>
      gate.assertAllowed('propose_change', { goal: 'delete it', steps: types.map(step) })
    // No connection is saved, so leaving it out means the sandbox.
    expect(() => check('folder', 'delete')).toThrow(/deny rule/)
    expect(() => check('folder')).not.toThrow()
    // Only our own tool has plan steps. Of any other tool, the whole input counts.
    const foreign = { connection: 'sandbox', type: 'delete', steps: [] }
    expect(() => gate.assertAllowed('mcp_x', foreign)).toThrow(/deny rule/)
  })

  it('shows a card for a plan, and the finding code of a fix', () => {
    expect(
      cardsFromToolResult('propose_change', plan(LAKE).input, '{"id":"chg_1","op":{}}'),
    ).toEqual([{ kind: 'change', changeId: 'chg_1' }])
    const finding = { fix: 'enable_bpa', code: 'BPA_MISSING', bucket: 'b', severity: 'high' }
    const audit = JSON.stringify({ connectionId: 'c', buckets: [{ findings: [finding] }] })
    expect(cardsFromToolResult('inspect_storage', { operation: 'audit' }, audit)[0]).toMatchObject({
      code: 'BPA_MISSING',
    })
  })

  it('is told to make one plan and never to list a huge bucket', () => {
    const base = { skills: [], globalMemory: '', projectContext: '', mode: 'default' as const }
    const environment = {
      cwd: '/',
      connections: [],
      awsProfiles: [],
      awsEnvActive: false,
      rcloneRemotes: [],
      minioAliases: [],
    }
    const text = buildSystemPrompt({ ...base, env: environment })
    expect(text).toMatch(/ONE plan/)
    expect(text).toMatch(/totals from "space"/)
    expect(buildSystemPrompt({ ...base, env: environment, isSubagent: true })).not.toMatch(
      /propose_change/,
    )
  })
})

describe('a conversation longer than the model can read', () => {
  const list = (n: number) => ({
    tool: 'inspect_storage',
    input: { operation: 'list', connection: 'sandbox', bucket: LAKE, prefix: 'many/', limit: n },
  })

  it('goes on with the older results left out', async () => {
    const driver = getSandboxDriver()
    for (let i = 0; i < 150; i++) await driver.putObject(LAKE, `many/${i}`, Buffer.from('x'))
    const LIMIT = 60_000
    const tooLong = new APICallError({
      message: "This model's maximum context length is 1000 tokens",
      url: 'x',
      requestBodyValues: {},
      statusCode: 400,
    })
    const { model } = scriptedModel((n, prompt) => {
      if (JSON.stringify(prompt).length > LIMIT) return { error: tooLong }
      return n < 6 ? { calls: [list(100 + n)] } : { text: 'end' }
    })
    const events: AgentEvent[] = []
    const session = createSession(env.home)
    const run = () =>
      runAgentTurn({
        session,
        prompt: 'go',
        cwd: env.home,
        mode: 'default',
        model,
        onEvent: (e) => events.push(e),
      })
    expect((await run()).stopReason).toBe('complete')
    expect(events.some((e) => e.type === 'notice')).toBe(true)
    // Nothing is taken from the saved transcript.
    expect(JSON.stringify(loadSession(session.meta.id))).not.toContain('Older result removed')
  })

  it('can be summarised even if it is one long turn', async () => {
    const session = createSession(env.home)
    const tool = (i: number): ModelMessage[] => [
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
            output: { type: 'text', value: 'x'.repeat(20_000) },
          },
        ],
      },
    ]
    session.messages = [
      { role: 'user', content: 'go' },
      ...Array.from({ length: 10 }, (_, i) => tool(i)).flat(),
    ]
    expect(await summariseIfLong(session, scriptedModel([]).model)).toBe(true)
    const { upTo } = session.summary!
    expect(session.messages[upTo]?.role).toBe('assistant')
    expect(session.messages[upTo - 1]?.role).toBe('tool')
  })
})

describe('the machine it runs on', () => {
  it('needs no browser opener', async () => {
    vi.stubEnv('PATH', env.home)
    // An unhandled error event would fail this test run.
    openBrowserUrl('http://127.0.0.1:1/')
    await new Promise((r) => setTimeout(r, 200))
  })

  it('moves a running Windows program aside instead of deleting it', () => {
    vi.stubEnv('PATH', env.home)
    const exe = join(env.home, 'sagent.exe')
    writeFileSync(exe, 'x')
    removeBinary(exe, true)
    expect(existsSync(exe)).toBe(false)
    writeFileSync(exe, 'x')
    removeBinary(exe, false)
    expect(existsSync(exe)).toBe(false)
  })
})
