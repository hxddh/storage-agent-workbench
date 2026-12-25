import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageAgentCore, startRpcServer } from '@storage-agent/core'
import { describe, expect, it } from 'vitest'
import { DesktopRpcClient, parseSseFrame } from '../rpc.js'
import { startDesktopSidecar } from '../sidecar.js'

describe('NSH Desktop Shell — Ultra-Thin Agent-Native RPC Client & Sidecar Supervisor', () => {
  it('parses SSE frames safely and drives purified v51 Agent-Native RPC contract', async () => {
    expect(parseSseFrame('data: {"type":"ui_view","view":{"kind":"metrics"}}')).toEqual({
      type: 'ui_view',
      view: { kind: 'metrics' },
    })
    expect(parseSseFrame('event: ping\n: keepalive')).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), 'sagent-desk-rpc-'))
    const core = new StorageAgentCore({ dataDir: dir })
    const rpc = await startRpcServer(core)
    try {
      const client = new DesktopRpcClient({ baseUrl: rpc.url, token: rpc.token })
      const health = await client.health()
      expect(health.ok).toBe(true)
      expect(health.version).toBe('51.0.0')

      // Shift-Left IaC Review & Atomic Vault Key Rotation
      const iac = await client.reviewIac(
        `resource "aws_s3_bucket" "pub" { bucket = "pub" \n acl = "public-read" }`,
        'main.tf',
      )
      expect(iac.report.summary.passed).toBe(false)
      expect(iac.report.summary.critical).toBeGreaterThanOrEqual(1)
      const rot = await client.rotateVaultKey()
      expect(rot.rotation.keyFingerprint.length).toBe(12)

      // Day-0 Onboarding Discovery & Living Skills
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

      // Vault-Sealed LLM Settings
      const savedLlm = await client.saveLlmSettings({
        provider: 'openai',
        modelId: 'gpt-4.1',
        apiKey: 'sk-desk-test-secret',
        fastModelId: 'gpt-4.1-mini',
      })
      expect(savedLlm.settings.configured).toBe(true)
      expect(savedLlm.settings.hasApiKey).toBe(true)
      const clearedLlm = await client.del<{ settings: { configured: boolean } }>('/v1/settings/llm')
      expect(clearedLlm.settings.configured).toBe(false)

      // Sessions, Postmortem, /learn Evolution, Fork & Audit Chain
      const { session } = await client.createSession('Desktop 403 Investigation')
      expect((await client.listSessions()).sessions.some((s) => s.id === session.id)).toBe(true)
      const pm = await client.getPostmortem(session.id)
      expect(pm.markdown).toContain('# Incident Postmortem:')

      const firstLearn = await client.learnSession(session.id, 'desk-evolve-skill')
      expect(firstLearn.skill.name).toBe('desk-evolve-skill')
      expect(firstLearn.skill.evolved).toBe(false)
      const secondLearn = await client.learnSession(session.id, 'desk-evolve-skill')
      expect(secondLearn.skill.evolved).toBe(true)
      await client.deleteSkill('desk-evolve-skill')

      const forked = await client.forkSession(session.id, 'Desktop Fork')
      expect(forked.session.title).toBe('Desktop Fork')
      await client.deleteSession(forked.session.id)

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
      expect((await client.health()).ok).toBe(true)
      expect((await client.verifyAudit()).valid).toBe(true)
    } finally {
      await sidecar.stop()
      expect(existsSync(sidecar.sessionFile)).toBe(false)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
