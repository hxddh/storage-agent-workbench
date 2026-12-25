import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StorageAgentCore, startRpcServer } from '@storage-agent/core'
import { parseSseFrame, StorageRpcClient } from '@storage-agent/core/client'
import { describe, expect, it } from 'vitest'

const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cli/dist/index.js')

describe('Shared @storage-agent/core/client RPC Client & sagent serve 0600 Session Lifecycle', () => {
  it('parses SSE frames safely and drives purified v52 Agent-Native RPC contract', async () => {
    expect(parseSseFrame('data: {"type":"ui_view","view":{"kind":"metrics"}}')).toEqual({
      type: 'ui_view',
      view: { kind: 'metrics' },
    })
    expect(parseSseFrame('event: ping\n: keepalive')).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), 'sagent-desk-rpc-'))
    const core = new StorageAgentCore({ dataDir: dir })
    const rpc = await startRpcServer(core)
    try {
      const client = new StorageRpcClient({ baseUrl: rpc.url, token: rpc.token })
      const health = await client.health()
      expect(health.ok).toBe(true)
      expect(health.version).toBe('52.0.0')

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

  it('spawns `sagent serve --port 0` with 0600 desktop-session.json and cleans up on SIGTERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-serve-sess-'))
    const sessionFile = join(dir, 'desktop-session.json')
    const child = spawn(process.execPath, [cliEntry, 'serve', '--port', '0'], {
      stdio: 'pipe',
      env: { ...process.env, SAGENT_DATA_DIR: dir },
    })
    try {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && !existsSync(sessionFile)) {
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(existsSync(sessionFile)).toBe(true)
      const mode = statSync(sessionFile).mode & 0o777
      expect(mode).toBe(0o600)

      const saved = JSON.parse(readFileSync(sessionFile, 'utf8')) as {
        baseUrl: string
        token: string
        pid: number
      }
      expect(saved.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(saved.token.length).toBeGreaterThanOrEqual(32)
      expect(saved.pid).toBe(child.pid)

      const client = new StorageRpcClient({ baseUrl: saved.baseUrl, token: saved.token })
      expect((await client.health()).ok).toBe(true)
      expect((await client.verifyAudit()).valid).toBe(true)
    } finally {
      const exited = new Promise<void>((res) => child.once('exit', () => res()))
      child.kill('SIGTERM')
      await exited
      expect(existsSync(sessionFile)).toBe(false)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
