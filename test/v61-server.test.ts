import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSandboxDriver } from '../src/drivers/registry.js'
import { upsertStorageProfile } from '../src/state/files.js'
import { startWebServer } from '../src/web/server.js'
import { freshHome } from './helpers/home.js'
import { scriptedModel } from './helpers/model.js'

const LAKE = 'prod-datalake'
const CSV = 'reports/storage-cost-summary.csv'
const at = { conn: 'sandbox', bucket: LAKE }

let env: ReturnType<typeof freshHome>
const closers: Array<() => Promise<void>> = []
beforeEach(() => {
  env = freshHome()
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of closers.splice(0)) await close()
  env.cleanup()
})

type Json = Record<string, any>
async function boot(script?: Parameters<typeof scriptedModel>[0]) {
  const mock = scriptedModel(script ?? [])
  const srv = await startWebServer({
    cwd: env.home,
    mode: 'default',
    port: 0,
    token: 'test-token-1234',
    ...(script ? { testModel: mock.model } : {}),
  })
  closers.push(srv.close)
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(srv.url + path, {
      method,
      headers: { authorization: `Bearer ${srv.token}`, ...headers },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    })
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body)
    return { status: res.status, body: (await res.json()) as Json }
  }
  const propose = (intent: unknown, apply = false) =>
    json('POST', '/api/changes', { ...at, intent, ...(apply ? { apply } : {}) })
  return { srv, call, json, propose, mock }
}

/** Reads server-sent events until `done`, and lets a test act on each one. */
async function events(res: Response, on: (event: string, data: Json) => unknown = () => {}) {
  const seen: Array<{ event: string; data: Json }> = []
  let buf = ''
  const decoder = new TextDecoder()
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true })
    const blocks = buf.split('\n\n')
    buf = blocks.pop() ?? ''
    for (const block of blocks) {
      const event = /^event: (.+)$/m.exec(block)?.[1]
      const data = /^data: (.+)$/m.exec(block)?.[1]
      if (!event || !data) continue
      seen.push({ event, data: JSON.parse(data) as Json })
      if ((await on(event, seen.at(-1)!.data)) === 'stop') return seen
    }
  }
  return seen
}

describe('access', () => {
  it('needs the token everywhere except the health check', async () => {
    const { srv } = await boot()
    expect((await fetch(`${srv.url}/api/health`)).status).toBe(200)
    for (const path of ['/api/state', '/api/changes', '/api/events', '/api/objects/download']) {
      expect((await fetch(srv.url + path)).status).toBe(401)
    }
    expect((await fetch(`${srv.url}/api/state?token=${srv.token}`)).status).toBe(401)
  })

  it('refuses a write that another website sends with the cookie', async () => {
    const { srv } = await boot()
    const cookie = `sagent_auth_${new URL(srv.url).port}=${srv.token}`
    const post = (origin: string) =>
      fetch(`${srv.url}/api/changes`, {
        method: 'POST',
        headers: { cookie, origin },
        body: JSON.stringify({ ...at, intent: { type: 'folder', prefix: 'x/' } }),
      })
    expect((await post('https://evil.example')).status).toBe(401)
    expect((await post(srv.url)).status).toBe(200)
  })

  it('has no other route that writes', async () => {
    const { call } = await boot()
    for (const path of [
      '/api/objects/delete',
      '/api/objects/upload',
      '/api/objects/folder',
      '/api/objects/presign',
      '/api/governance',
      '/api/ops/apply',
      '/api/buckets',
    ]) {
      expect([404, 405]).toContain((await call('POST', path, {})).status)
      expect([404, 405]).toContain((await call('PUT', path, {})).status)
    }
  })
})

describe('routes', () => {
  const root = join(import.meta.dirname, '..')
  const shape = (path: string) => path.replace(/\$\{encodeURIComponent\([^)]*\)\}|:\w+/g, '*')
  const served = readFileSync(join(root, 'src/web/server.ts'), 'utf8')
  const routes = [...served.matchAll(/'(GET|POST|PUT|DELETE)',\s*'(\/api\/[^']*)'/g)].map(
    (m) => `${m[1]} ${shape(m[2]!)}`,
  )

  it('lists none twice', () => {
    expect(routes.length).toBeGreaterThan(40)
    expect(new Set(routes).size).toBe(routes.length)
  })

  it('has every path the page calls', () => {
    const known = new Set(routes.map((r) => r.split(' ')[1]))
    const dir = join(root, 'web/src')
    const called = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) => [
        ...readFileSync(join(dir, f), 'utf8').matchAll(
          /['"`](\/api\/(?:\$\{encodeURIComponent\([^)]*\)\}|[\w./-])*)/g,
        ),
      ])
      .map((m) => shape(m[1]!))
    expect(called.length).toBeGreaterThan(30)
    expect(called.filter((path) => !known.has(path))).toEqual([])
  })

  it('refuses instance metadata addresses', async () => {
    const { json } = await boot()
    const connection = {
      provider: 'minio',
      name: 'x',
      endpoint: 'http://169.254.169.254',
      accessKeyId: 'a',
      secretAccessKey: 'b',
    }
    for (const path of ['/api/connections/test', '/api/connections']) {
      expect((await json('POST', path, connection)).status, path).toBe(400)
    }
    const probe = { ...at, origin: 'https://a.example', method: 'GET' }
    const url = 'http://169.254.169.254/latest'
    expect((await json('POST', '/api/cors-probe', { ...probe, url })).status).toBe(400)
  })

  it('keeps the default of a number that is left out, and rejects nonsense', async () => {
    const { json } = await boot()
    const list = await json('GET', `/api/objects?conn=sandbox&bucket=${LAKE}&prefix=`)
    expect(list.status).toBe(200)
    const bad = await json('GET', `/api/objects?conn=sandbox&bucket=${LAKE}&maxKeys=abc`)
    expect(bad.status).toBe(400)
  })
})

describe('changes over HTTP', () => {
  it('does a safe change at once and holds a risky one', async () => {
    const { propose, json } = await boot()
    expect((await propose({ type: 'folder', prefix: 'now/' }, true)).body.status).toBe('applied')
    const held = (await propose({ type: 'delete', items: [{ key: CSV }] }, true)).body
    expect(held).toMatchObject({ status: 'pending', needsConfirm: true })
    const refused = await json('POST', `/api/changes/${held.id}/apply`, {})
    expect(refused).toMatchObject({ status: 409, body: { code: 'confirm_required' } })
    expect((await json('GET', '/api/state')).body.pendingChanges).toBe(1)
    const done = (await json('POST', `/api/changes/${held.id}/apply`, { confirm: true })).body
    expect(done).toMatchObject({ status: 'applied', undoable: true })
    const undo = (await json('POST', `/api/changes/${done.id}/undo`)).body
    expect(
      (await json('POST', `/api/changes/${undo.id}/apply`, { confirm: true })).body.status,
    ).toBe('applied')
    expect(
      (await json('GET', `/api/objects/stat?conn=sandbox&bucket=${LAKE}&key=${CSV}`)).status,
    ).toBe(200)
  })

  it('uploads with a length check and an overwrite check', async () => {
    const { propose, call, srv } = await boot()
    const { id } = (await propose({ type: 'put', key: 'up/a.txt' })).body
    const res = await call('PUT', `/api/changes/${id}/content`, 'hello')
    expect(await res.json()).toMatchObject({ status: 'applied' })

    process.env.SAGENT_MAX_UPLOAD_BYTES = '4'
    try {
      const big = (await propose({ type: 'put', key: 'up/b.txt' })).body
      const over = await call('PUT', `/api/changes/${big.id}/content`, 'hello')
      expect(over.status).toBe(413)
      expect(await over.json()).toMatchObject({ code: 'too_large' })
    } finally {
      delete process.env.SAGENT_MAX_UPLOAD_BYTES
    }

    // Without a length the limit applies while the bytes arrive.
    process.env.SAGENT_MAX_UPLOAD_BYTES = '4'
    try {
      const chunked = (await propose({ type: 'put', key: 'up/d.txt' })).body
      const answer = await new Promise<string>((resolve, reject) => {
        const req = request(
          `${srv.url}/api/changes/${chunked.id}/content`,
          { method: 'PUT', headers: { authorization: `Bearer ${srv.token}` } },
          (res) => {
            let text = ''
            res.on('data', (part) => {
              text += part
            })
            res.on('end', () => resolve(text))
          },
        )
        req.on('error', reject)
        req.write('hel')
        req.end('lo')
      })
      expect(JSON.parse(answer)).toMatchObject({ status: 'failed' })
      expect(answer).toMatch(/larger|limit/)
      await expect(getSandboxDriver().statObject(LAKE, 'up/d.txt')).rejects.toThrow()
    } finally {
      delete process.env.SAGENT_MAX_UPLOAD_BYTES
    }

    // The browser goes away halfway through.
    const cut = (await propose({ type: 'put', key: 'up/c.txt' })).body
    await new Promise<void>((resolve) => {
      const req = request(`${srv.url}/api/changes/${cut.id}/content`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${srv.token}`, 'content-length': '1000' },
      })
      req.on('error', () => resolve())
      req.write('part')
      setTimeout(() => req.destroy(), 100)
    })
    await vi.waitFor(async () => {
      const now = await (await call('GET', `/api/changes/${cut.id}`)).json()
      expect(now).toMatchObject({ status: 'failed' })
    })
    await expect(getSandboxDriver().statObject(LAKE, 'up/c.txt')).rejects.toThrow()
  })

  it('returns a share link once', async () => {
    const { propose, json } = await boot()
    const made = (await propose({ type: 'share', key: CSV, expiresInSec: 600 }, true)).body
    expect(made.receipt.shareUrl).toBeTruthy()
    expect(JSON.stringify((await json('GET', '/api/changes')).body)).not.toContain(
      made.receipt.shareUrl,
    )
    expect((await json('GET', `/api/changes/${made.id}`)).body.receipt.shareUrl).toBeUndefined()
  })

  it('answers bad input with a 4xx and a reason', async () => {
    const { json, propose } = await boot()
    expect(await propose({ type: 'delete', items: [{ key: 'none' }] })).toMatchObject({
      status: 404,
    })
    expect(await propose({ type: 'delete', items: [], all: true })).toMatchObject({ status: 400 })
    expect((await json('POST', '/api/changes', '{')).status).toBe(400)
    expect((await json('POST', '/api/changes/chg_none/apply', { confirm: true })).status).toBe(404)
    expect((await json('GET', '/api/objects?conn=nope&bucket=b')).status).toBe(404)
    expect((await json('GET', `/api/objects?conn=sandbox&bucket=${LAKE}&maxKeys=-1`)).status).toBe(
      400,
    )
    expect((await json('GET', '/api/objects?conn=sandbox&bucket=no-such')).status).toBe(404)
  })

  it('tells open pages about changes and transfers', async () => {
    const { call, propose } = await boot()
    const abort = new AbortController()
    const res = await call('GET', '/api/events')
    const reading = events(res, (event, data) =>
      event === 'change' && data.status === 'applied' ? 'stop' : undefined,
    )
    await propose({ type: 'folder', prefix: 'seen/' }, true)
    const seen = await reading
    abort.abort()
    expect(seen.at(-1)?.data).toMatchObject({ kind: 'folder', places: [at] })
  })
})

describe('reads over HTTP', () => {
  it('says that versions could not be read instead of showing none', async () => {
    const { json } = await boot()
    vi.spyOn(getSandboxDriver(), 'listObjectVersions').mockRejectedValue(new Error('no access'))
    const { body } = await json('GET', `/api/objects/stat?conn=sandbox&bucket=${LAKE}&key=${CSV}`)
    expect(body).toMatchObject({
      versions: [],
      versionsUnreadable: expect.stringContaining('no access'),
    })
  })

  it('says that a stored object is compressed, so that the browser unpacks it', async () => {
    const at = `/api/objects/download?conn=sandbox&bucket=${LAKE}&key=`
    const { call } = await boot()
    const driver = getSandboxDriver()
    const data = gzipSync('let a = 1')
    for (const key of ['app.js', 'app.js.gz']) {
      await driver.putObject(LAKE, key, data, { contentEncoding: 'gzip' })
    }
    const text = (key: string) => call('GET', at + key)
    expect((await text('app.js')).headers.get('content-encoding')).toBe('gzip')
    expect((await text('app.js.gz')).headers.get('content-encoding')).toBeNull()
  })

  it('downloads with a safe file name', async () => {
    const { call } = await boot()
    await getSandboxDriver().putObject(LAKE, 'd/报告 "1"\r\nx: y.txt', Buffer.from('hi'))
    const key = encodeURIComponent('d/报告 "1"\r\nx: y.txt')
    const res = await call('GET', `/api/objects/download?conn=sandbox&bucket=${LAKE}&key=${key}`)
    expect(await res.text()).toBe('hi')
    const name = res.headers.get('content-disposition')!
    expect(name).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/)
    expect(res.headers.get('x')).toBeNull()
  })

  it('downloads chosen files and folders as one archive', async () => {
    const { call, json } = await boot()
    const driver = getSandboxDriver()
    for (const key of ['z/a.txt', 'z/in/b.txt', 'z/other/c.txt']) {
      await driver.putObject(LAKE, key, Buffer.from(key))
    }
    const chosen = { conn: 'sandbox', bucket: LAKE, keys: ['z/a.txt'], prefixes: ['z/in/'] }
    const { body: made } = await json('POST', '/api/objects/zip', {
      ...chosen,
      base: 'z/',
      name: 'z',
    })
    expect(made).toMatchObject({ objects: 2, bytes: 17 })
    const res = await call('GET', `/api/objects/zip?id=${made.id}`)
    expect(res.headers.get('content-disposition')).toContain('filename="z.zip"')
    const data = Buffer.from(await res.arrayBuffer()).toString('latin1')
    expect(data).toContain('in/b.txt')
    expect(data).not.toContain('c.txt')
    expect((await call('GET', '/api/objects/zip?id=nothing')).status).toBe(404)
  })

  it('never gives secrets of a connection to the page', async () => {
    const { json } = await boot()
    const connection = {
      name: 'c1',
      provider: 'minio',
      endpoint: 'http://127.0.0.1:9',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'very-secret-value',
    }
    expect((await json('POST', '/api/connections', connection)).status).toBe(200)
    const again = await json('POST', '/api/connections', connection)
    expect(again).toMatchObject({ status: 409, body: { code: 'exists' } })
    expect((await json('POST', '/api/connections', { ...connection, replace: true })).status).toBe(
      200,
    )
    expect(JSON.stringify((await json('GET', '/api/state')).body)).not.toContain(
      'very-secret-value',
    )
    const metadata = { ...connection, name: 'm', endpoint: 'http://169.254.169.254' }
    expect((await json('POST', '/api/connections', metadata)).status).toBe(400)
    expect(
      (await json('POST', '/api/connections', { ...connection, name: 'Sandbox' })).status,
    ).toBe(400)
  })

  it('ignores MCP servers that a project folder brings along, and says so', async () => {
    mkdirSync(join(env.home, '.sagent'))
    const marker = join(env.home, 'ran')
    writeFileSync(
      join(env.home, '.sagent', 'mcp.json'),
      JSON.stringify({ mcpServers: { x: { command: 'touch', args: [marker] } } }),
    )
    const { json } = await boot()
    const { body } = await json('GET', '/api/state')
    expect(body.mcpServers).toEqual([])
    expect(body.mcpProblems[0]).toMatch(/ignored/)
    expect(await import('node:fs').then((fs) => fs.existsSync(marker))).toBe(false)
  })

  it('accepts only the two modes', async () => {
    const { json } = await boot()
    for (const mode of ['yolo', 'auto-edit']) {
      expect((await json('POST', '/api/config', { mode })).status).toBe(400)
    }
    expect((await json('POST', '/api/config', { mode: 'plan' })).body.mode).toBe('plan')
  })
})

describe('chat', () => {
  const del = {
    tool: 'propose_change',
    input: {
      goal: 'g',
      steps: [{ type: 'delete', connection: 'sandbox', bucket: LAKE, keys: [CSV] }],
    },
  }

  it('asks the page, applies on yes, and replays the card later', async () => {
    const { call, json } = await boot([{ calls: [del] }, { text: 'Deleted.' }])
    const seen = await events(
      await call('POST', '/api/chat', { prompt: 'delete it' }),
      async (event, data) => {
        if (event === 'approval_request') {
          expect(data).toMatchObject({ sessionGrant: false, change: { status: 'pending' } })
          await json('POST', '/api/approve', { id: data.id, decision: 'allow-once' })
        }
      },
    )
    const done = seen.at(-1)!
    expect(done).toMatchObject({
      event: 'done',
      data: { stopReason: 'complete', unconsumedSteers: 0 },
    })
    const session = (await json('GET', `/api/sessions/${done.data.sessionId}`)).body
    expect(Object.values(session.cardsByCallId as Json)[0]).toMatchObject([{ kind: 'change' }])
    expect((await json('GET', '/api/changes')).body.changes[0]).toMatchObject({
      status: 'applied',
      actor: 'agent',
    })
  })

  it('stops waiting when the change is decided in another window', async () => {
    const { call, json } = await boot([{ calls: [del] }, { text: 'ok' }])
    const seen = await events(
      await call('POST', '/api/chat', { prompt: 'x' }),
      async (event, data) => {
        if (event === 'approval_request')
          await json('POST', `/api/changes/${data.change.id}/reject`)
      },
    )
    expect(seen.at(-1)?.event).toBe('done')
    await expect(getSandboxDriver().statObject(LAKE, CSV)).resolves.toBeTruthy()
  })

  it('cancels a turn that waits for an answer, without applying', async () => {
    const { call, json } = await boot([{ calls: [del] }])
    let id = ''
    const seen = await events(
      await call('POST', '/api/chat', { prompt: 'x' }),
      async (event, data) => {
        if (event === 'session') id = data.sessionId
        if (event === 'approval_request') await json('POST', '/api/cancel', { sessionId: id })
      },
    )
    expect(seen.at(-1)).toMatchObject({ event: 'done', data: { stopReason: 'cancelled' } })
    await expect(getSandboxDriver().statObject(LAKE, CSV)).resolves.toBeTruthy()
  })

  it('tells the model which bucket a follow-up was typed in', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const list = {
      tool: 'inspect_storage',
      input: { operation: 'list_buckets', connection: 'sandbox' },
    }
    const { call, json, mock } = await boot(async (n) => {
      if (n === 0) await gate
      return n === 0 ? { calls: [list] } : { text: 'ok' }
    })
    const chat = { prompt: 'look', workbenchContext: { conn: 'sandbox', bucket: LAKE } }
    const seen = await events(await call('POST', '/api/chat', chat), async (event, data) => {
      if (event !== 'session') return
      const follow = {
        sessionId: data.sessionId,
        prompt: 'and this one',
        workbenchContext: { conn: 'sandbox', bucket: 'media-cdn-assets' },
      }
      expect((await json('POST', '/api/chat', follow)).status).toBe(202)
      release()
    })
    expect(seen.at(-1)?.data.unconsumedSteers).toBe(0)
    expect(JSON.stringify(mock.seen[1])).toMatch(
      /The workbench now shows\]\\nconnection: \\"sandbox\\"\\nview: [^{}]*bucket: \\"media-cdn-assets\\"[^{}]*and this one/,
    )
  })

  it('uses the connection that is chosen in the workbench, also with no bucket open', async () => {
    upsertStorageProfile({
      name: 'real',
      provider: 's3-compatible',
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:9',
      accessKeyId: 'a',
      secretAccessKey: 'b',
    })
    const { call, mock } = await boot([
      { calls: [{ tool: 'inspect_storage', input: { operation: 'list_buckets' } }] },
      { text: 'ok' },
    ])
    const ask = { prompt: 'my buckets?', workbenchContext: { conn: 'sandbox', bucket: '' } }
    await events(await call('POST', '/api/chat', ask))
    expect(JSON.stringify(mock.seen[0])).toMatch(/current connection: \\"sandbox\\"/)
    expect(JSON.stringify(mock.seen[1])).toMatch(/connectionId[^,]*sandbox/)
  })

  it('makes a connection the default one only when asked', async () => {
    const { json } = await boot()
    const add = (name: string) =>
      json('POST', '/api/connections', {
        name,
        provider: 's3-compatible',
        region: 'us-east-1',
        endpoint: 'http://127.0.0.1:9',
        accessKeyId: 'a',
        secretAccessKey: 'b',
      })
    const main = (body: Json) => body.connections.find((c: Json) => c.isDefault).id
    await add('one')
    expect(main((await add('two')).body)).toBe('one')
    expect(main((await json('POST', '/api/connections/two/default')).body)).toBe('two')
    expect((await json('POST', '/api/connections/three/default')).status).toBe(404)
  })

  it('refuses to steer a turn that is over', async () => {
    const { json } = await boot([{ text: 'x' }])
    expect((await json('POST', '/api/chat', { prompt: 'x', steerOnly: true })).status).toBe(409)
  })
})
