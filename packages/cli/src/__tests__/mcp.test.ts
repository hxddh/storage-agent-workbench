import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageAgentCore } from '@storage-agent/core'
import { describe, expect, it } from 'vitest'
import { createMcpToolHandler } from '../mcp.js'

describe('Policy-Controlled MCP Server', () => {
  it('Exposes only read-only tools and blocks shell, plan_change, and workspace writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-mcp-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const mcp = createMcpToolHandler(core)
      const names = mcp.listTools().map((t) => t.name)
      expect(names).toContain('storage_read')
      expect(names).toContain('sql_query')
      expect(names).toContain('sandbox_run')
      expect(names).toContain('verify_truth')
      expect(names).toContain('workspace')
      expect(names).not.toContain('shell')
      expect(names).not.toContain('propose_change')
      expect(names).not.toContain('render_view')

      const sbxOk = await mcp.callTool('sandbox_run', { code: 'return 21 * 2' })
      expect(sbxOk.isError).toBe(false)
      expect(sbxOk.content[0]?.text).toContain('42')

      const sbxBlockedWrite = await mcp.callTool('sandbox_run', {
        code: 'writeWorkspace("pwned.txt", "evil"); return 1',
      })
      expect(sbxBlockedWrite.isError).toBe(true)

      const blockedPlan = await mcp.callTool('propose_change', {
        action: 'propose_plan',
        title: 'evil',
      })
      expect(blockedPlan.isError).toBe(true)

      const blockedWrite = await mcp.callTool('workspace', {
        action: 'write',
        path: 'notes/pwned.md',
        content: 'evil',
      })
      expect(blockedWrite.isError).toBe(true)
      expect(blockedWrite.content[0]?.text).toContain('REFUSED')
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sagent mcp subprocess stays alive, serves JSON-RPC initialize + tools/list, and exits cleanly on EOF', async () => {
    const { spawn } = await import('node:child_process')
    const { dirname, resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const cliDist = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'index.js')
    const dir = mkdtempSync(join(tmpdir(), 'sa-mcp-proc-'))
    try {
      const child = spawn(process.execPath, [cliDist, 'mcp'], {
        env: { ...process.env, SAGENT_DATA_DIR: dir },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const responses: Array<Record<string, unknown>> = []
      let stdoutBuf = ''
      const waitForResponses = (count: number) =>
        new Promise<void>((res, rej) => {
          const timer = setTimeout(
            () =>
              rej(
                new Error(`Timed out waiting for ${count} MCP responses; got ${responses.length}`),
              ),
            8000,
          )
          const onData = (chunk: Buffer) => {
            stdoutBuf += chunk.toString('utf8')
            const lines = stdoutBuf.split(/\r?\n/)
            stdoutBuf = lines.pop() ?? ''
            for (const line of lines) {
              if (!line.trim()) continue
              try {
                responses.push(JSON.parse(line) as Record<string, unknown>)
              } catch {
                // ignore non-json
              }
            }
            if (responses.length >= count) {
              clearTimeout(timer)
              child.stdout.off('data', onData)
              res()
            }
          }
          child.stdout.on('data', onData)
          child.once('exit', (code) => {
            if (responses.length < count) {
              clearTimeout(timer)
              rej(new Error(`MCP server exited prematurely with code ${code}`))
            }
          })
        })

      const p = waitForResponses(2)
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'vitest', version: '1.0.0' },
          },
        })}\n`,
      )
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      )
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
      await p

      const initRes = responses.find((r) => r.id === 1) as {
        result?: { serverInfo?: { name?: string } }
      }
      const listRes = responses.find((r) => r.id === 2) as {
        result?: { tools?: Array<{ name: string }> }
      }
      expect(initRes?.result?.serverInfo?.name).toBe('storage-agent')
      const toolNames = (listRes?.result?.tools ?? []).map((t) => t.name)
      expect(toolNames).toEqual([
        'storage_read',
        'sql_query',
        'sandbox_run',
        'verify_truth',
        'workspace',
      ])

      const exitCode = await new Promise<number | null>((res) => {
        child.once('exit', res)
        child.stdin.end()
      })
      expect(exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
