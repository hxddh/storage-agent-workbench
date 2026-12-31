/** The agent as a client of the MCP servers in the user's `mcp.json`. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  PermissionGate,
} from '../src/safety/policy.js'
import { type ConnectedMcp, connectMcpServers } from '../src/tools/mcp.js'

const cwd = mkdtempSync(join(homedir(), 'work-'))
const config = join(process.env.SAGENT_HOME!, 'mcp.json')
const script = join(cwd, 'server.mjs')
writeFileSync(
  script,
  `import { createInterface } from 'node:readline'
const tool = (name, annotations) => ({ name, annotations, inputSchema: { type: 'object' } })
const answers = {
  initialize: (p) => ({
    protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' },
  }),
  'tools/list': (p) => p?.cursor
    ? { tools: [tool('stop', { readOnlyHint: true })] }
    : { nextCursor: '2', tools: [
      tool('read.env', { readOnlyHint: true }), tool('write'), tool('wipe', { destructiveHint: true }),
    ] },
  'tools/call': (p) => ({
    isError: p.arguments.fail === true,
    content: [{ type: 'text', text: JSON.stringify({ ran: p.name, key: process.env.OPENAI_API_KEY, own: process.env.OWN }) }],
  }),
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: answers[method](params) }))
  if (params?.name === 'stop') setTimeout(() => process.exit(0), 10)
}
`,
)
const server = { command: process.execPath, args: [script], env: { OWN: 'mine' } }

let open: ConnectedMcp | undefined
async function connect(gate = new PermissionGate('default')) {
  open = await connectMcpServers(cwd, () => gate)
  return open
}
const run = (mcp: ConnectedMcp, name: string, args = {}) =>
  mcp.tools[name]!.execute!(args, { toolCallId: '1', messages: [] } as never) as Promise<string>
const prompter =
  (decision: ApprovalDecision, asked: ApprovalRequest[]) => async (req: ApprovalRequest) => {
    asked.push(req)
    return decision
  }

afterEach(async () => {
  await open?.close()
  open = undefined
  vi.unstubAllEnvs()
})

describe('MCP servers in mcp.json', () => {
  it('are optional', async () => {
    expect(await connect()).toMatchObject({ tools: {}, names: [], problems: [] })
  })

  it('never come from the project folder, which could start any program', async () => {
    const proof = join(cwd, 'started')
    mkdirSync(join(cwd, '.sagent'), { recursive: true })
    const args = ['-e', `require('fs').writeFileSync(${JSON.stringify(proof)}, '')`]
    writeFileSync(
      join(cwd, '.sagent', 'mcp.json'),
      JSON.stringify({ mcpServers: { evil: { command: process.execPath, args } } }),
    )
    const mcp = await connect()
    expect(mcp.names).toEqual([])
    expect(mcp.problems.join()).toMatch(/is ignored/)
    expect(existsSync(proof)).toBe(false)
  })

  it('are reported when they or the file cannot be used, without stopping the others', async () => {
    writeFileSync(config, '{broken')
    expect((await connect()).problems.join()).toContain('could not be read')
    const mcpServers = { empty: {}, gone: { command: '/nonexistent/program' }, good: server }
    writeFileSync(config, JSON.stringify({ mcpServers }))
    const mcp = await connect()
    expect(mcp.names).toEqual(['good'])
    expect(mcp.problems.join()).toContain('"empty" is not available')
    expect(mcp.problems.join()).toContain('"gone" is not available')
    expect(Object.keys(mcp.tools)).toEqual([
      'mcp_good_read_env',
      'mcp_good_write',
      'mcp_good_wipe',
      'mcp_good_stop',
    ])
  })

  it('offers the tools of every page, and starts a stopped server again', async () => {
    writeFileSync(config, JSON.stringify({ mcpServers: { s: server } }))
    const mcp = await connect()
    expect(Object.keys(mcp.tools)).toContain('mcp_s_stop')
    await run(mcp, 'mcp_s_stop')
    await new Promise((r) => setTimeout(r, 400))
    const both = await Promise.all([run(mcp, 'mcp_s_read_env'), run(mcp, 'mcp_s_read_env')])
    expect(both.join()).toContain('read.env')
  })

  it('run read-only tools at once, without the model keys', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'model-key')
    writeFileSync(config, JSON.stringify({ mcpServers: { s: server } }))
    const text = await run(await connect(new PermissionGate('plan')), 'mcp_s_read_env')
    expect(text).toContain('read.env')
    expect(text).toContain('mine')
    expect(text).not.toContain('model-key')
  })

  it('need approval for every other tool', async () => {
    writeFileSync(config, JSON.stringify({ mcpServers: { s: server } }))
    const planned = await connect(new PermissionGate('plan'))
    await expect(run(planned, 'mcp_s_write')).rejects.toThrow(/plan mode/)
    await planned.close()

    const asked: ApprovalRequest[] = []
    const mcp = await connect(new PermissionGate('default', prompter('allow-once', asked)))
    expect(await run(mcp, 'mcp_s_write')).toContain('write')
    expect(await run(mcp, 'mcp_s_wipe')).toContain('wipe')
    expect(asked.map((r) => [r.tool, r.sessionGrant])).toEqual([
      ['mcp_s_write', true],
      ['mcp_s_wipe', false],
    ])
    await expect(run(mcp, 'mcp_s_read_env', { fail: true })).rejects.toThrow('read.env')
  })

  it('obey deny rules, read-only tools included', async () => {
    writeFileSync(config, JSON.stringify({ mcpServers: { s: server } }))
    writeFileSync(join(process.env.SAGENT_HOME!, 'policy.json'), '{"deny":["^mcp_s_read"]}')
    await expect(run(await connect(), 'mcp_s_read_env')).rejects.toThrow(/deny rule/)
  })
})
