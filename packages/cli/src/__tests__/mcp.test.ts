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
})
