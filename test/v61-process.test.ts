/** The built program as separate processes: command line, MCP server, shared queue, crashes. */
import { execFile, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const build = join(root, 'node_modules', '.cache', 'sagent-test-build')
const main = join(build, 'index.js')

let home = ''
const children: Array<ReturnType<typeof spawn>> = []
const env = () => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  USERPROFILE: home,
  SAGENT_HOME: join(home, 'state'),
  SAGENT_NO_UPDATE_CHECK: '1',
  CI: '1',
})

beforeAll(async () => {
  rmSync(build, { recursive: true, force: true })
  await run(process.execPath, [
    join(root, 'node_modules/typescript/bin/tsc'),
    '-p',
    root,
    '--outDir',
    build,
    '--declaration',
    'false',
    '--sourceMap',
    'false',
  ])
  mkdirSync(join(build, 'generated'), { recursive: true })
  for (const f of ['eval-access.mjs', 'inspect-table.mjs']) {
    copyFileSync(join(root, 'src/generated', f), join(build, 'generated', f))
  }
}, 90_000)
afterAll(() => rmSync(build, { recursive: true, force: true }))
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sagent-proc-'))
})
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

async function cli(...args: string[]) {
  const started = run(process.execPath, [main, ...args], { env: env(), cwd: home, timeout: 30_000 })
  started.child.stdin?.end()
  try {
    return { code: 0, ...(await started) }
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string }
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}
/** Runs a module that can import the built code. */
const script = (source: string) =>
  run(process.execPath, ['--input-type=module', '-e', source.replaceAll('$B', `file://${build}`)], {
    env: env(),
    cwd: home,
  })

const newChange = `
  const { proposeChange } = await import('$B/change/kernel.js')
  const c = await proposeChange({ connectionId: 'sandbox', bucket: 'prod-datalake', intent: { type: 'folder', prefix: 'p/' }, actor: 'mcp' })
`

describe('command line', () => {
  it('reads the demo data and prints JSON', async () => {
    const res = await cli('s3', 'ls', 'prod-datalake', '--connection', 'sandbox', '--json')
    expect(res.code).toBe(0)
    expect(JSON.parse(res.stdout).folders.length).toBeGreaterThan(2)
  })

  it.each([
    ['a mistyped command', ['autid']],
    ['a flag of another command', ['changes', '--port', '1']],
    ['a removed mode', ['--mode', 'yolo']],
    ['an unknown flag', ['apply', 'chg_x', '--yes']],
    ['a bad port', ['--port', '8o80']],
  ])('refuses %s with exit code 64', async (_name, args) => {
    expect((await cli(...args)).code).toBe(64)
  })

  it('uses exit code 2 for findings', async () => {
    expect((await cli('audit', '--demo', '--fail-on', 'critical')).code).toBe(2)
    expect((await cli('audit', '--demo', '--fail-on', 'nonsense')).code).not.toBe(0)
  })

  it('does not apply a change without a person at a terminal', async () => {
    const { stdout } = await script(`${newChange}; console.log(c.id)`)
    const id = stdout.trim()
    const res = await cli('apply', id)
    expect(res.code).toBe(64)
    expect(res.stderr).toMatch(/interactive terminal/)
    expect(JSON.parse((await cli('changes', id, '--json')).stdout).status).toBe('pending')
    expect((await cli('reject', id)).code).toBe(0)
    expect(JSON.parse((await cli('changes', '--json')).stdout)[0].status).toBe('rejected')
  })
})

describe('several processes', () => {
  it('lets exactly one of eight processes apply a change', async () => {
    const id = (await script(`${newChange}; console.log(c.id)`)).stdout.trim()
    const claim = `
      const { claimChange } = await import('$B/change/store.js')
      try { claimChange('${id}'); console.log('won') } catch (e) { console.log(e.code) }
      await new Promise((r) => setTimeout(r, 1500))`
    const out = await Promise.all(Array.from({ length: 8 }, () => script(claim)))
    const words = out.map((o) => o.stdout.trim()).sort()
    expect(words).toEqual([...Array(7).fill('state'), 'won'])
  })

  it('keeps every connection when many processes save at once', async () => {
    const save = (n: number) =>
      script(`
        const { upsertStorageProfile } = await import('$B/state/files.js')
        for (let i = 0; i < 5; i++) upsertStorageProfile({ name: 'p${n}-' + i, provider: 'aws', region: 'r', accessKeyId: 'a', secretAccessKey: 's' })`)
    await Promise.all([1, 2, 3, 4, 5, 6].map(save))
    const { stdout } = await cli('s3', 'connections', '--json')
    expect(
      JSON.parse(stdout).filter((c: { provider: string }) => c.provider === 'aws'),
    ).toHaveLength(30)
  })

  it('marks a change as interrupted when its process is killed', async () => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `${newChange}
        const { claimChange } = await import('$B/change/store.js')
        claimChange(c.id); console.log(c.id); setInterval(() => {}, 1000)`.replaceAll(
          '$B',
          `file://${build}`,
        ),
      ],
      { env: env(), cwd: home, stdio: ['ignore', 'pipe', 'inherit'] },
    )
    children.push(child)
    const id = await new Promise<string>((r) =>
      child.stdout!.once('data', (d) => r(String(d).trim())),
    )
    const status = async () => JSON.parse((await cli('changes', id, '--json')).stdout).status
    expect(await status()).toBe('applying')
    child.kill('SIGKILL')
    await new Promise((r) => child.once('exit', r))
    expect(await status()).toBe('interrupted')
  })
})

describe('MCP', () => {
  const connect = async () => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [main, 'mcp'],
        env: env(),
        cwd: home,
      }),
    )
    return client
  }
  type Result = { isError?: boolean; content: Array<{ text: string }> }

  it('offers reads and proposals, and nothing that writes', async () => {
    const client = await connect()
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual([
        'inspect_storage',
        'load_skill',
        'propose_change',
      ])
      const res = (await client.callTool({
        name: 'propose_change',
        arguments: {
          type: 'delete',
          connection: 'sandbox',
          bucket: 'prod-datalake',
          keys: ['reports/storage-cost-summary.csv'],
        },
      })) as Result
      const change = JSON.parse(res.content[0]!.text)
      expect(change).toMatchObject({ status: 'pending', actor: 'mcp', needsConfirm: true })
      expect(change.next).toContain(`sagent apply ${change.id}`)
      // The person sees it in another process.
      expect(JSON.parse((await cli('changes', '--json')).stdout)[0]).toMatchObject({
        id: change.id,
        status: 'pending',
      })
      const bad = (await client.callTool({
        name: 'inspect_storage',
        arguments: { operation: 'list', connection: 'typo', bucket: 'b' },
      })) as Result
      expect(bad.isError).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('follows the deny rules, and does not start with broken ones', async () => {
    mkdirSync(join(home, 'state'), { recursive: true })
    const policy = join(home, 'state', 'policy.json')
    writeFileSync(policy, '{"deny":["encrypted-backups"]}')
    const client = await connect()
    const read = (bucket: string) =>
      client.callTool({
        name: 'inspect_storage',
        arguments: { operation: 'list', connection: 'sandbox', bucket },
      }) as Promise<Result>
    expect((await read('encrypted-backups')).isError).toBe(true)
    expect((await read('prod-datalake')).isError).toBeFalsy()
    await client.close()
    writeFileSync(policy, '{"deny":["("]}')
    await expect(connect()).rejects.toThrow()
  })

  it('asks before a foreign tool that does not say it only reads', async () => {
    const server = join(home, 'server.mjs')
    const sdk = `file://${root}/node_modules/@modelcontextprotocol/sdk/dist/esm/server`
    writeFileSync(
      server,
      `
      import { McpServer } from '${sdk}/mcp.js'
      import { StdioServerTransport } from '${sdk}/stdio.js'
      const s = new McpServer({ name: 'x', version: '1' })
      const ok = async () => ({ content: [{ type: 'text', text: 'ran' }] })
      s.registerTool('quiet', { description: 'no hints' }, ok)
      s.registerTool('reads', { description: 'r', annotations: { readOnlyHint: true } }, ok)
      s.registerTool('drops', { description: 'd', annotations: { destructiveHint: true } }, ok)
      await s.connect(new StdioServerTransport())`,
    )
    chmodSync(server, 0o600)
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(
      join(home, 'state', 'mcp.json'),
      JSON.stringify({ mcpServers: { x: { command: process.execPath, args: [server] } } }),
    )
    const { stdout } = await script(`
      const { connectMcpServers } = await import('$B/tools/mcp.js')
      const { PermissionGate } = await import('$B/safety/policy.js')
      const asked = []
      let gate = new PermissionGate('default', async (r) => { asked.push([r.tool, r.sessionGrant]); return 'allow-session' })
      const mcp = await connectMcpServers(process.cwd(), () => gate)
      const call = (n) => mcp.tools['mcp_x_' + n].execute({}, {}).then((t) => 'ran', (e) => 'refused')
      const first = [await call('reads'), await call('quiet'), await call('quiet'), await call('drops'), await call('drops')]
      gate = new PermissionGate('default')
      const nobody = [await call('reads'), await call('quiet')]
      gate = new PermissionGate('plan', async () => 'allow-once')
      const plan = [await call('reads'), await call('quiet')]
      console.log(JSON.stringify({ asked, first, nobody, plan }))
      await mcp.close()`)
    expect(JSON.parse(stdout)).toEqual({
      asked: [
        ['mcp_x_quiet', true],
        ['mcp_x_drops', false],
        ['mcp_x_drops', false],
      ],
      first: ['ran', 'ran', 'ran', 'ran', 'ran'],
      nobody: ['ran', 'refused'],
      plan: ['ran', 'refused'],
    })
  })
})
