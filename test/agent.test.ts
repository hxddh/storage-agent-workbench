import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyBashCommand, PermissionGate } from '../src/safety/policy.js'
import { redactSecrets } from '../src/safety/redact.js'
import {
  appendMemory,
  appendSessionMessage,
  createSession,
  deleteSession,
  listSessions,
  loadMemory,
  loadSession,
  probeEnvironment,
} from '../src/state/files.js'
import { listSkillSummaries, loadSkill, saveUserSkill } from '../src/state/skills.js'
import { runBashCommand } from '../src/tools/bash.js'
import { execEditFile, execReadFile, execWriteFile } from '../src/tools/files.js'
import { startWebServer } from '../src/web/server.js'

const REPO_ROOT = resolve(import.meta.dirname, '..')

describe('Semantic Object-Storage Permission Gate', () => {
  it('classifies AWS, GCS, Azure, rclone, MinIO, DuckDB, and Terraform commands accurately', () => {
    expect(classifyBashCommand('aws s3 ls s3://prod-data --summarize').risk).toBe('read')
    expect(classifyBashCommand('aws s3api get-bucket-policy --bucket prod-data').risk).toBe('read')
    expect(classifyBashCommand('aws s3 sync s3://a s3://b --dryrun').risk).toBe('read')
    expect(classifyBashCommand('aws s3 cp file.parquet s3://prod-data/').risk).toBe('write')
    expect(classifyBashCommand('aws s3 rm s3://prod-data/key.parquet').risk).toBe('destructive')
    expect(classifyBashCommand('aws s3 sync s3://a s3://b --delete').risk).toBe('destructive')
    expect(classifyBashCommand('aws s3api put-object-lock-configuration --bucket b').risk).toBe(
      'destructive',
    )

    expect(classifyBashCommand('gcloud storage buckets describe gs://my-bkt').risk).toBe('read')
    expect(classifyBashCommand('gcloud storage rm gs://my-bkt/file').risk).toBe('destructive')
    expect(classifyBashCommand('az storage container list --account-name acct').risk).toBe('read')
    expect(classifyBashCommand('az storage blob delete --container-name c --name x').risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand('rclone ls remote:bkt').risk).toBe('read')
    expect(classifyBashCommand('rclone copy src:a dst:b --dry-run').risk).toBe('read')
    expect(classifyBashCommand('rclone sync src:a dst:b').risk).toBe('destructive')
    expect(classifyBashCommand('mc ls myminio/data').risk).toBe('read')
    expect(classifyBashCommand('mc rb --force myminio/data').risk).toBe('destructive')
    expect(classifyBashCommand('terraform plan').risk).toBe('read')
    expect(classifyBashCommand('terraform apply').risk).toBe('write')
    expect(classifyBashCommand('terraform destroy').risk).toBe('destructive')
    expect(classifyBashCommand(`duckdb -c "SELECT count(*) FROM 'a.parquet'"`).risk).toBe('read')
    expect(classifyBashCommand(`duckdb -c "COPY (SELECT 1) TO '/tmp/x.csv'"`).risk).toBe('write')
  })

  it('catches hidden writes/deletes inside compound chains, subshells, and redirects', () => {
    expect(classifyBashCommand('aws s3 ls s3://a && aws s3 rb s3://prod --force').risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand('echo $(rm -rf /tmp/x)').risk).toBe('destructive')
    expect(classifyBashCommand('aws s3 ls s3://a > /tmp/out.txt').risk).toBe('write')
    expect(classifyBashCommand('aws s3 ls s3://a 2>/dev/null | jq .').risk).toBe('read')
  })

  it('enforces plan mode, session allowlist (never auto-allowing destructive), and .sagent/policy.json deny rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-pol-'))
    try {
      mkdirSync(join(dir, '.sagent'), { recursive: true })
      writeFileSync(
        join(dir, '.sagent', 'policy.json'),
        JSON.stringify({ deny: ['prod-forbidden-bucket'] }),
      )

      const planGate = new PermissionGate('plan', dir)
      await expect(
        planGate.check({
          tool: 'bash',
          risk: 'read',
          category: 'aws-s3',
          reason: 'ls',
          preview: 'aws s3 ls',
        }),
      ).resolves.toBeUndefined()
      await expect(
        planGate.check({
          tool: 'bash',
          risk: 'write',
          category: 'aws-s3',
          reason: 'cp',
          preview: 'aws s3 cp a b',
        }),
      ).rejects.toThrow(/plan-only/i)

      // Deny rule blocks even in yolo mode
      const yoloGate = new PermissionGate('yolo', dir)
      await expect(
        yoloGate.check({
          tool: 'bash',
          risk: 'read',
          category: 'aws-s3',
          reason: 'ls',
          preview: 'aws s3 ls s3://prod-forbidden-bucket',
        }),
      ).rejects.toThrow(/policy\.json deny/i)

      // Session allow works for writes, NEVER for destructive
      let promptCalls = 0
      const interactiveGate = new PermissionGate('default', dir, async () => {
        promptCalls++
        return 'allow-session'
      })
      await interactiveGate.check({
        tool: 'bash',
        risk: 'write',
        category: 'aws-s3',
        reason: 'cp',
        preview: 'aws s3 cp a b',
      })
      await interactiveGate.check({
        tool: 'bash',
        risk: 'write',
        category: 'aws-s3',
        reason: 'cp2',
        preview: 'aws s3 cp c d',
      })
      expect(promptCalls).toBe(1) // 2nd write reused session grant

      await interactiveGate.check({
        tool: 'bash',
        risk: 'destructive',
        category: 'aws-s3',
        reason: 'rm1',
        preview: 'aws s3 rm s3://a/1',
      })
      await interactiveGate.check({
        tool: 'bash',
        risk: 'destructive',
        category: 'aws-s3',
        reason: 'rm2',
        preview: 'aws s3 rm s3://a/2',
      })
      expect(promptCalls).toBe(3) // BOTH destructive ops prompted!
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Secret Redaction, Real Bash, File Primitives & Files-as-State', () => {
  it('redacts credentials/tokens while preserving AWS account IDs and ARNs', () => {
    const raw = [
      'Account 123456789012 arn:aws:s3:::prod-bucket',
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, Signature=deadbeef1234567890',
      'https://acct.blob.core.windows.net/c/f?sv=2022&sig=SuperSecretSasSig',
      '{"apiKey":"sk-secret-key-xyz","clientSecret":"cs-top-secret"}',
    ].join('\n')
    const out = redactSecrets(raw)
    expect(out).toContain('123456789012')
    expect(out).toContain('arn:aws:s3:::prod-bucket')
    expect(out).not.toContain('dXNlcjpwYXNzMTIz')
    expect(out).not.toContain('deadbeef1234567890')
    expect(out).not.toContain('SuperSecretSasSig')
    expect(out).not.toContain('sk-secret-key-xyz')
    expect(out).not.toContain('cs-top-secret')
  })

  it('runs real bash commands, aborts cleanly on AbortSignal, redacts output, and spills large output', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-home-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home
    try {
      const gate = new PermissionGate('default', home)
      const ok = await runBashCommand({
        command: 'echo "hello Authorization: Bearer supersecrettoken1234567890"',
        cwd: home,
        gate,
      })
      expect(ok.exitCode).toBe(0)
      expect(ok.output).toContain('hello')
      expect(ok.output).not.toContain('supersecrettoken1234567890')

      // AbortSignal kills long-running process immediately
      const ac = new AbortController()
      const t0 = Date.now()
      setTimeout(() => ac.abort('stop'), 120)
      const aborted = await runBashCommand({
        command: 'sleep 10',
        cwd: home,
        gate: new PermissionGate('yolo', home),
        signal: ac.signal,
      })
      expect(aborted.aborted).toBe(true)
      expect(Date.now() - t0).toBeLessThan(3000)

      // Large output spills to ~/.sagent/tmp/
      const big = await runBashCommand({
        command: 'head -c 25000 /dev/zero | tr "\\0" "A"',
        cwd: home,
        gate,
      })
      expect(big.spilledTo).toBeTruthy()
      expect(readFileSync(big.spilledTo!, 'utf8').length).toBeGreaterThanOrEqual(25_000)
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('persists JSONL sessions, MEMORY.md/STORAGE.md, progressive Skills, and file edits', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-state-'))
    const work = mkdtempSync(join(tmpdir(), 'sagent-work-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home
    try {
      // JSONL session lifecycle
      const s = createSession(work, 'Bucket Audit')
      appendSessionMessage(s.meta.id, { role: 'user', content: 'Check bucket X' })
      appendSessionMessage(s.meta.id, { role: 'assistant', content: 'Bucket X is private.' })
      const loaded = loadSession(s.meta.id)
      expect(loaded?.messages.length).toBe(2)
      expect(listSessions(10).some((x) => x.id === s.meta.id)).toBe(true)
      expect(deleteSession(s.meta.id)).toBe(true)

      // Memory & STORAGE.md
      appendMemory('prod-logs bucket uses SSE-KMS key alias/logs')
      writeFileSync(
        join(work, 'STORAGE.md'),
        '# Team Storage\nAlways require ObjectSizeGreaterThan=131072',
      )
      const mem = loadMemory(work)
      expect(mem.globalMemory).toContain('alias/logs')
      expect(mem.projectContext).toContain('131072')

      // Skills discovery + /learn write + bundled scripts
      const builtinSkills = listSkillSummaries(work)
      expect(builtinSkills.length).toBeGreaterThanOrEqual(6)
      const s403 = loadSkill(work, 's3-403-triage')
      expect(s403?.scripts.some((p) => p.endsWith('eval-access.mjs'))).toBe(true)
      const learned = saveUserSkill(
        'custom-r2-rule',
        'Custom R2 audit rule',
        'Check r2.dev status.',
      )
      expect(learned.evolved).toBe(false)
      expect(loadSkill(work, 'custom-r2-rule')?.source).toBe('user')

      // File primitives with PermissionGate
      const roGate = new PermissionGate('plan', work)
      await expect(
        execWriteFile({ cwd: work, path: 'a.tf', content: 'x', gate: roGate }),
      ).rejects.toThrow(/plan-only/i)
      const rwGate = new PermissionGate('auto-edit', work)
      await execWriteFile({ cwd: work, path: 'a.tf', content: 'bucket = "old"\n', gate: rwGate })
      await execEditFile({
        cwd: work,
        path: 'a.tf',
        oldString: '"old"',
        newString: '"new"',
        gate: rwGate,
      })
      expect(execReadFile({ cwd: work, path: 'a.tf' })).toContain('bucket = "new"')

      expect(probeEnvironment(work).cwd).toBe(work)
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })
})

describe('Distilled Deterministic Skill Scripts', () => {
  it('eval-access.mjs enforces KMS :root IAM delegation, ObjectWriter 403, and fail-safe unknown operators', () => {
    const script = join(REPO_ROOT, 'skills', 's3-403-triage', 'scripts', 'eval-access.mjs')
    const runEval = (payload: unknown) =>
      JSON.parse(
        execFileSync(process.execPath, [script], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
        }),
      ) as { decision: string; decidingLayer: string }

    // 1. KMS :root delegates to IAM -> missing IAM kms:Decrypt MUST DENY
    const r1 = runEval({
      request: {
        action: 's3:GetObject',
        bucket: 'enc',
        key: 'a.parquet',
        principalArn: 'arn:aws:iam::111111111111:role/app',
        kmsKeyArn: 'arn:aws:kms:us-east-1:111111111111:key/abc',
      },
      state: {
        bucketOwnerAccountId: '111111111111',
        kmsKeyPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::111111111111:root' },
              Action: 'kms:*',
              Resource: '*',
            },
          ],
        },
        identityPolicy: {
          Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
        },
      },
    })
    expect(r1.decision).toBe('IMPLICIT_DENY')
    expect(r1.decidingLayer).toBe('KMS (IAM Identity Policy)')

    // 2. ObjectWriter cross-account ownership mismatch -> BLOCKED
    const r2 = runEval({
      request: {
        action: 's3:GetObject',
        bucket: 'shared',
        key: 'partner.csv',
        principalArn: 'arn:aws:iam::111111111111:role/reader',
      },
      state: {
        bucketOwnerAccountId: '111111111111',
        ownershipControls: 'ObjectWriter',
        bucketAcl: { Owner: { ID: 'owner-1' }, Grants: [] },
        objectAcl: { Owner: { ID: 'partner-2' }, Grants: [] },
        bucketPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::111111111111:role/reader' },
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::shared/*',
            },
          ],
        },
      },
    })
    expect(r2.decision).toBe('IMPLICIT_DENY')
    expect(r2.decidingLayer).toBe('Object Ownership & ACLs')

    // 3. Unknown IAM condition operator -> fail-safe false
    const r3 = runEval({
      request: {
        action: 's3:GetObject',
        bucket: 'b',
        key: 'k',
        principalArn: 'arn:aws:iam::111111111111:role/app',
      },
      state: {
        bucketOwnerAccountId: '111111111111',
        identityPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Action: 's3:GetObject',
              Resource: '*',
              Condition: { FutureOp: { 'aws:PrincipalArn': '*' } },
            },
          ],
        },
      },
    })
    expect(r3.decision).toBe('IMPLICIT_DENY')
  })

  it('inspect-table.mjs protects Delta 7d remove tombstones and fails closed on corrupt logs', () => {
    const script = join(REPO_ROOT, 'skills', 'lakehouse-tables', 'scripts', 'inspect-table.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'sagent-delta-'))
    try {
      mkdirSync(join(dir, '_delta_log'), { recursive: true })
      const now = Date.now()
      const recentDel = now - 2 * 864e5
      const oldDel = now - 10 * 864e5
      writeFileSync(
        join(dir, '_delta_log', '00000000000000000000.json'),
        [
          '{"add":{"path":"active.parquet"}}',
          `{"remove":{"path":"recent-tombstone.parquet","deletionTimestamp":${recentDel}}}`,
          `{"remove":{"path":"old-orphan.parquet","deletionTimestamp":${oldDel}}}`,
        ].join('\n'),
      )
      writeFileSync(join(dir, 'active.parquet'), 'x')
      writeFileSync(join(dir, 'recent-tombstone.parquet'), 'x')
      writeFileSync(join(dir, 'old-orphan.parquet'), 'x')

      const res = JSON.parse(
        execFileSync(process.execPath, [script, '--format', 'delta', '--dir', dir], {
          encoding: 'utf8',
        }),
      ) as { lineageComplete: boolean; orphanCount: number; orphanSamples: string[] }
      expect(res.lineageComplete).toBe(true)
      expect(res.orphanCount).toBe(1)
      expect(res.orphanSamples).toEqual(['old-orphan.parquet'])

      // Add corrupt JSON line -> MUST fail closed (0 orphans reported!)
      writeFileSync(join(dir, '_delta_log', '00000000000000000001.json'), '{broken-json')
      const corrupt = JSON.parse(
        execFileSync(process.execPath, [script, '--format', 'delta', '--dir', dir], {
          encoding: 'utf8',
        }),
      ) as { lineageComplete: boolean; orphanCount: number }
      expect(corrupt.lineageComplete).toBe(false)
      expect(corrupt.orphanCount).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Ultra-Thin Web Chat Server & Official Read-Only MCP Server', () => {
  it('serves single-file Web Chat UI, enforces Bearer auth & Host check, and manages JSONL sessions', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-web-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home
    const srv = await startWebServer({ cwd: home, mode: 'default', port: 0 })
    try {
      const page = await fetch(`${srv.url}/`)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('Storage Agent')

      const unauth = await fetch(`${srv.url}/api/state`)
      expect(unauth.status).toBe(401)

      const authRes = await fetch(`${srv.url}/api/state`, {
        headers: { authorization: `Bearer ${srv.token}` },
      })
      expect(authRes.status).toBe(200)
      const stateJson = (await authRes.json()) as { skills: unknown[] }
      expect(stateJson.skills.length).toBeGreaterThanOrEqual(6)

      const created = await fetch(`${srv.url}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${srv.token}` },
        body: JSON.stringify({ title: 'Web Test' }),
      })
      expect(created.status).toBe(201)
    } finally {
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('sagent mcp subprocess serves official JSON-RPC initialize + tools/list and blocks destructive commands', async () => {
    const distEntry = join(REPO_ROOT, 'dist', 'index.js')
    const child = spawn(process.execPath, [distEntry, 'mcp'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const l of lines) {
        if (l.trim()) {
          try {
            responses.push(JSON.parse(l) as Record<string, unknown>)
          } catch {
            // ignore
          }
        }
      }
    })

    const send = (msg: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(msg)}\n`)
    const waitForId = async (id: number) => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const hit = responses.find((r) => r.id === id)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 30))
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`)
    }

    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      })
      const initRes = await waitForId(1)
      expect(initRes.result).toBeTruthy()
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })

      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      const listRes = (await waitForId(2)) as { result?: { tools?: Array<{ name: string }> } }
      const toolNames = (listRes.result?.tools ?? []).map((t) => t.name)
      expect(toolNames).toContain('storage_readonly_exec')
      expect(toolNames).toContain('load_storage_skill')

      // Destructive command MUST be blocked over MCP!
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'storage_readonly_exec',
          arguments: { command: 'aws s3 rm s3://prod/secret' },
        },
      })
      const blocked = (await waitForId(3)) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      expect(blocked.result?.isError).toBe(true)
      expect(blocked.result?.content?.[0]?.text).toMatch(/plan-only/i)
    } finally {
      child.stdin.end()
      child.kill('SIGTERM')
    }
  })

  it('runAgentTurn executes multi-step load_skill + bash tool calls via AI SDK and persists JSONL transcript', async () => {
    const { MockLanguageModelV4, simulateReadableStream } = await import('ai/test')
    const { runAgentTurn } = await import('../src/agent/loop.js')
    const home = mkdtempSync(join(tmpdir(), 'sagent-loop-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home
    try {
      let step = 0
      const mockModel = new MockLanguageModelV4({
        doStream: async () => {
          step++
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallId: 'tc_skill',
                    toolName: 'load_skill',
                    input: JSON.stringify({ name: 's3-403-triage' }),
                  },
                  {
                    type: 'tool-call',
                    toolCallId: 'tc_bash',
                    toolName: 'bash',
                    input: JSON.stringify({ command: 'echo "verified-from-bash"' }),
                  },
                  {
                    type: 'finish',
                    finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                    usage: {
                      inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 20, text: 0, reasoning: 0 },
                    },
                  },
                ],
              }),
            }
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'Verified: 403 skill loaded & bash ran.' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'end_turn' },
                  usage: {
                    inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 12, text: 12, reasoning: 0 },
                  },
                },
              ],
            }),
          }
        },
      })

      const session = createSession(REPO_ROOT, 'New Session', 'openai/mock')
      const seenTools: string[] = []
      const res = await runAgentTurn({
        session,
        prompt: 'Check 403 triage skill and run echo',
        cwd: REPO_ROOT,
        mode: 'default',
        model: {
          provider: 'openai',
          modelId: 'mock',
          spec: 'openai/mock',
          model: mockModel as any,
        },
        onEvent: (ev) => {
          if (ev.type === 'tool_end' && ev.ok) seenTools.push(ev.name)
        },
      })

      expect(res.answer).toContain('Verified: 403 skill loaded & bash ran.')
      expect(seenTools).toContain('load_skill')
      expect(seenTools).toContain('bash')
      const persisted = loadSession(session.meta.id)
      expect(persisted?.messages.length).toBeGreaterThanOrEqual(2)
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })
})
