import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageAgentCore, startRpcServer } from '@storage-agent/core'
import { describe, expect, it } from 'vitest'
import { DesktopRpcClient, parseSseFrame } from '../rpc.js'
import { startDesktopSidecar } from '../sidecar.js'

describe('NSH Desktop Shell — RPC Client & Sidecar Supervisor', () => {
  it('parses SSE frames safely and drives full /v1/* desktop contract', async () => {
    expect(parseSseFrame('data: {"type":"tool_end","status":"ok"}')).toEqual({
      type: 'tool_end',
      status: 'ok',
    })
    expect(parseSseFrame('event: ping\n: keepalive')).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), 'sagent-desk-rpc-'))
    const core = new StorageAgentCore({ dataDir: dir })
    const rpc = await startRpcServer(core)
    try {
      const client = new DesktopRpcClient({ baseUrl: rpc.url, token: rpc.token })
      const health = await client.health()
      expect(health.ok).toBe(true)

      const { session } = await client.createSession('Desktop Session')
      expect((await client.listSessions()).sessions.some((s) => s.id === session.id)).toBe(true)

      const fleet = await client.runFleetAudit(true)
      expect(fleet.report.postureScore).toBe(100)
      expect(fleet.report.grade).toBe('A')
      expect(fleet.savedPath).toMatch(/^reports\/fleet-posture-/)

      const audit = await client.verifyAudit()
      expect(audit.valid).toBe(true)

      await client.deleteSession(session.id)
      expect((await client.listSessions()).sessions.some((s) => s.id === session.id)).toBe(false)
    } finally {
      await rpc.close()
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('spawns sagent serve sidecar with 0600 session file and tears down cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-desk-sidecar-'))
    const sidecar = await startDesktopSidecar({ port: 0, dataDir: dir })
    try {
      expect(sidecar.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(existsSync(sidecar.sessionFile)).toBe(true)
      const mode = statSync(sidecar.sessionFile).mode & 0o777
      expect(mode).toBe(0o600)

      const saved = JSON.parse(readFileSync(sidecar.sessionFile, 'utf8')) as {
        baseUrl: string
        token: string
      }
      expect(saved.baseUrl).toBe(sidecar.url)
      expect(saved.token).toBe(sidecar.token)

      const client = new DesktopRpcClient({ baseUrl: saved.baseUrl, token: saved.token })
      const health = await client.health()
      expect(health.ok).toBe(true)
      const audit = await client.verifyAudit()
      expect(audit.valid).toBe(true)
    } finally {
      await sidecar.stop()
      expect(existsSync(sidecar.sessionFile)).toBe(false)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
