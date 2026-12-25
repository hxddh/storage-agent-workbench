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
      expect(health.version).toBe('50.0.0')

      // v49 Shift-Left IaC Review & Atomic Vault Key Rotation
      const iac = await client.reviewIac(
        `resource "aws_s3_bucket" "pub" { bucket = "pub" \n acl = "public-read" }`,
        'main.tf',
      )
      expect(iac.report.summary.passed).toBe(false)
      expect(iac.report.summary.critical).toBeGreaterThanOrEqual(1)
      const rot = await client.rotateVaultKey()
      expect(rot.rotation.keyFingerprint.length).toBe(12)

      // v48 Day-0 Onboarding Discovery & Dynamic Custom Skills
      const disc = await client.discoverOnboarding()
      expect(Array.isArray(disc.discovered.awsProfiles)).toBe(true)
      await client.saveSkill({
        name: 'desk-test-skill',
        description: 'Desktop skill test',
        body: 'Always verify bucket encryption.',
      })
      expect((await client.listSkills()).skills.some((s) => s.name === 'desk-test-skill')).toBe(
        true,
      )
      await client.deleteSkill('desk-test-skill')

      // v47 LLM Config Center round-trip
      const savedLlm = await client.saveLlmSettings({
        provider: 'openai',
        modelId: 'gpt-4.1',
        apiKey: 'sk-desk-test-secret',
        fastModelId: 'gpt-4.1-mini',
      })
      expect(savedLlm.settings.configured).toBe(true)
      expect(savedLlm.settings.hasApiKey).toBe(true)
      expect(savedLlm.settings.fastModelId).toBe('gpt-4.1-mini')
      const clearedLlm = await client.del<{ settings: { configured: boolean } }>('/v1/settings/llm')
      expect(clearedLlm.settings.configured).toBe(false)

      // v47 Topology Memory & Compliance Exemption round-trip
      const mem = await client.upsertMemory({
        bucket: 'cdn-public',
        category: 'exemption',
        key: 'public_exposure',
        value: 'Intentional CDN origin',
      })
      expect(mem.item.bucket).toBe('cdn-public')
      expect((await client.listMemory()).items.length).toBe(1)
      await client.deleteMemory(mem.item.id)
      expect((await client.listMemory()).items.length).toBe(0)

      const { session } = await client.createSession('Desktop Session 403 Investigation')
      expect((await client.listSessions()).sessions.some((s) => s.id === session.id)).toBe(true)
      const searchRes = await client.searchSessions('403 Investigation')
      expect(searchRes.results.some((r) => r.sessionId === session.id)).toBe(true)
      const pm = await client.getPostmortem(session.id)
      expect(pm.markdown).toContain('# Incident Postmortem:')
      const learned = await client.learnSession(session.id, 'desk-learned-skill')
      expect(learned.skill.name).toBe('desk-learned-skill')
      await client.deleteSkill('desk-learned-skill')
      const forked = await client.forkSession(session.id, 'Desktop Fork')
      expect(forked.session.title).toBe('Desktop Fork')
      await client.deleteSession(forked.session.id)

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
