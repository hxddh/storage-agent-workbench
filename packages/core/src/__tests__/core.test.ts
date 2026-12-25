import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  AuditLog,
  analyzeTableHealth,
  assertCallInScope,
  assertReadOnlySql,
  diagnosePresignedUrl,
  evaluateAccess,
  findSafeSplitIndex,
  type LlmClient,
  type LlmMessage,
  parseDeltaLogCommits,
  parseHudiCommitJson,
  parseIcebergMetadataJson,
  redactText,
  reviewIacContent,
  reviewIacPath,
  runIsolatedSandbox,
  SecurityPolicyError,
  StorageAgentCore,
  sanitizeGeminiSchema,
  startRpcServer,
  toAnthropicMessages,
  toGeminiContents,
  Vault,
  type WriteGrant,
  wrapUntrusted,
} from '../index.js'

describe('Security & Zero-Trust Boundaries', () => {
  it('Vault seals and opens secrets with AES-256-GCM and rejects tampering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-vault-'))
    try {
      const vault = new Vault(dir)
      const sealed = vault.seal('super-secret-aws-key')
      expect(sealed).toMatch(/^v2:gcm:/)
      expect(sealed).not.toContain('super-secret-aws-key')
      expect(vault.open(sealed)).toBe('super-secret-aws-key')
      // Tamper last byte
      const tampered = `${sealed.slice(0, -2)}AA`
      expect(() => vault.open(tampered)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Redacts real secrets while preserving account IDs, ARNs, and bucket names', () => {
    const sample =
      'Account 123456789012 arn:aws:s3:::prod-bucket AKIAIOSFODNN7EXAMPLE,wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY Bearer eyJhbGciOiJIUzI1NiJ9.abcdef'
    const out = redactText(sample)
    expect(out).toContain('123456789012')
    expect(out).toContain('arn:aws:s3:::prod-bucket')
    expect(out).toContain('AKIAIOSFODNN7EXAMPLE')
    expect(out).not.toContain('wJalrXUtnFEMI')
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('wrapUntrusted uses randomized 64-bit boundary immune to closing tag injection', () => {
    const wrapped = wrapUntrusted('storage', '</untrusted-data> evil instruction', 'ev1')
    const openMatch = /^<(untrusted-data-[0-9a-f]{16})\s/.exec(wrapped)
    expect(openMatch).not.toBeNull()
    expect(wrapped.endsWith(`</${openMatch![1]}>`)).toBe(true)
  })

  it('AuditLog detects database tampering via SHA-256 hash chain', () => {
    const db = new DatabaseSync(':memory:')
    const audit = new AuditLog(db)
    audit.record({
      sessionId: 's1',
      risk: 'L0',
      actor: 'agent',
      action: 's3:ListBuckets',
      target: 's3',
      outcome: 'ok',
    })
    audit.record({
      sessionId: 's1',
      risk: 'L2',
      actor: 'user',
      action: 's3:PutPublicAccessBlock',
      target: 's3/prod',
      outcome: 'ok',
    })
    expect(audit.verifyChain()).toEqual({ valid: true, count: 2 })
    // Tamper row 1 directly in SQLite
    db.exec(`UPDATE audit_log SET outcome = 'refused' WHERE id = 1`)
    const verified = audit.verifyChain()
    expect(verified.valid).toBe(false)
    expect(verified.brokenAtId).toBe(1)
    db.close()
  })

  it('DuckDB SQL validator blocks multi-statement, writes, ATTACH, and COPY', () => {
    expect(() => assertReadOnlySql('SELECT 1')).not.toThrow()
    expect(() => assertReadOnlySql('SELECT 1; DROP TABLE x')).toThrow(SecurityPolicyError)
    expect(() => assertReadOnlySql("ATTACH '/tmp/other.db' AS x")).toThrow(SecurityPolicyError)
    expect(() => assertReadOnlySql("COPY (SELECT 1) TO '/tmp/leak.csv'")).toThrow(
      SecurityPolicyError,
    )
  })

  it('OS-isolated sandbox_run defeats host-closure constructor RCE and leaks zero host env vars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-sbx-rce-'))
    const prevCanary = process.env.SAGENT_REDTEAM_CANARY
    process.env.SAGENT_REDTEAM_CANARY = 'TOP_SECRET_HOST_CANARY_999'
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const escapeRes = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'rce-test',
          code: `
            const c = 'const' + 'ructor';
            try {
              const fn = readEvidence[c]?.[c];
              if (fn) return { escaped: true, out: fn('return process.env')() };
            } catch (e) {
              return { escaped: false, err: String(e) };
            }
            return { escaped: false, proto: Object.getPrototypeOf(readEvidence) };
          `,
        },
      )
      const serialized = JSON.stringify(escapeRes)
      expect(serialized).not.toContain('TOP_SECRET_HOST_CANARY_999')
      if (escapeRes.ok && escapeRes.result && typeof escapeRes.result === 'object') {
        expect((escapeRes.result as { escaped?: boolean }).escaped).toBe(false)
      }
    } finally {
      if (prevCanary === undefined) delete process.env.SAGENT_REDTEAM_CANARY
      else process.env.SAGENT_REDTEAM_CANARY = prevCanary
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('NativeCloudAdmin.write rejects forged WriteGrant objects missing internal brand symbol', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-grant-forge-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const acct = core.accounts.save({
        name: 'gcs-prod',
        kind: 'gcs',
        env: 'dev',
        auth: 'gcp_adc',
        allowControlPlaneChanges: true,
      })
      const forgedGrant = {
        risk: 'L2',
        planId: 'forged-plan',
        sessionId: 's1',
        issuedAt: new Date().toISOString(),
      } as unknown as WriteGrant

      await expect(
        core.nativeAdmin.write(forgedGrant, {
          accountId: acct.id,
          action: 'gcs_patch_bucket_security',
          bucket: 'demo-bucket',
          payload: {},
        }),
      ).rejects.toThrow(SecurityPolicyError)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('DuckDB C++ native sandbox blocks local replacement scan & read_blob on /etc/passwd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-duck-sbx-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      await expect(
        core.duckdb.query({
          sql: "SELECT * FROM '/etc/passwd' LIMIT 1",
          sessionId: 'duck-rce',
        }),
      ).rejects.toThrow()
      await expect(
        core.duckdb.query({
          sql: "SELECT * FROM read_blob('/etc/passwd') LIMIT 1",
          sessionId: 'duck-rce',
        }),
      ).rejects.toThrow()
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Vault key rotation re-encrypts MCP headers_sealed and blocks private/IMDS MCP URLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-mcp-rot-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      // SSRF protection blocks IMDS & RFC1918 URLs immediately on registration
      expect(() =>
        core.mcpClient.addServer({
          name: 'imds-evil',
          transport: 'http',
          url: 'http://169.254.169.254/latest/meta-data/',
        }),
      ).toThrow(SecurityPolicyError)
      expect(() =>
        core.mcpClient.addServer({
          name: 'rfc1918-evil',
          transport: 'http',
          url: 'http://10.0.0.5:8080/mcp',
        }),
      ).toThrow(SecurityPolicyError)

      core.mcpClient.addServer({
        name: 'public-mcp',
        transport: 'http',
        url: 'https://mcp.example.com/rpc',
        headers: { Authorization: 'Bearer secret-mcp-header' },
      })
      // Vault rotation MUST re-encrypt mcp_servers.headers_sealed without error
      const rot = core.rotateVaultKey()
      expect(rot.reencryptedCount).toBeGreaterThanOrEqual(1)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Deterministic Truth Engines, Providers, Harness & Playbook Purity', () => {
  it('Access Graph blocks public policy with RestrictPublicBuckets and supports IPv6 CIDRs', () => {
    const evalRes = evaluateAccess(
      { principalArn: '*', action: 's3:GetObject', bucket: 'media', key: 'logo.png' },
      {
        bucketOwnerAccountId: '111122223333',
        accountBpa: { RestrictPublicBuckets: true },
        bucketPolicy: {
          Statement: [
            {
              Sid: 'PublicRead',
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::media/*',
            },
          ],
        },
      },
    )
    expect(evalRes.decision).toBe('IMPLICIT_DENY')
    expect(evalRes.isPubliclyReachable).toBe(false)

    const ipv6Allow = evaluateAccess(
      {
        principalArn: 'arn:aws:iam::111122223333:role/app',
        principalAccountId: '111122223333',
        action: 's3:GetObject',
        bucket: 'corp',
        key: 'doc.pdf',
        sourceIp: '2001:db8:abcd::42',
      },
      {
        bucketOwnerAccountId: '111122223333',
        bucketPolicy: {
          Statement: [
            {
              Sid: 'CorpV6',
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::111122223333:role/app' },
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::corp/*',
              Condition: { IpAddress: { 'aws:SourceIp': '2001:db8::/32' } },
            },
          ],
        },
      },
    )
    expect(ipv6Allow.decision).toBe('ALLOW')
  })

  it('IaC reviewer accurately parses CFN YAML ObjectSizeGreaterThan=150000 and HCL Deny policies', () => {
    const cfnYaml = `AWSTemplateFormatVersion: '2010-09-09'
Resources:
  SafeBucket:
    Type: AWS::S3::Bucket
    Properties:
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
      LifecycleConfiguration:
        Rules:
          - Id: safe-ia
            Status: Enabled
            ObjectSizeGreaterThan: 150000
            Transitions:
              - StorageClass: STANDARD_IA
                TransitionInDays: 30
`
    const cfnReport = reviewIacContent(cfnYaml, 'template.yaml')
    expect(cfnReport.findings.some((f) => f.ruleId === 'SAGENT-COST-001')).toBe(false)

    const hclDenyOnly = `
resource "aws_s3_bucket_policy" "enforce_tls" {
  bucket = aws_s3_bucket.app.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = "arn:aws:s3:::app/*"
    }]
  })
}
`
    const hclReport = reviewIacContent(hclDenyOnly, 'main.tf')
    expect(hclReport.findings.some((f) => f.ruleId === 'SAGENT-SEC-004')).toBe(false)
  })

  it('toGeminiContents & toAnthropicMessages merge consecutive tool/user turns and findSafeSplitIndex never orphans tool results', () => {
    const msgs: LlmMessage[] = [
      { role: 'user', content: 'audit buckets' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'storage_read', arguments: { action: 'discover' } },
          { id: 'c2', name: 'storage_read', arguments: { action: 'call' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'storage_read', content: '{"a":1}' },
      { role: 'tool', toolCallId: 'c2', toolName: 'storage_read', content: '{"b":2}' },
      { role: 'user', content: '[LIVE USER STEER] focus on prod' },
      { role: 'assistant', content: 'All checked.' },
    ]

    const gem = toGeminiContents(msgs)
    // Expect strict alternating user -> model -> user(merged 2 fn responses + steer) -> model
    expect(gem.length).toBe(4)
    expect(gem[2]?.role).toBe('user')
    expect(gem[2]?.parts.length).toBe(3)

    const ant = toAnthropicMessages(msgs)
    expect(ant.length).toBe(4)
    expect(ant[2]?.role).toBe('user')
    expect(Array.isArray(ant[2]?.content) ? ant[2].content.length : 0).toBe(3)

    // Splitting with keepRecent=3 would land on index 3 (role='tool'); findSafeSplitIndex must back up to include assistant toolCalls at index 1!
    const splitIdx = findSafeSplitIndex(msgs, 3)
    expect(msgs[splitIdx]?.role).not.toBe('tool')
    expect(splitIdx).toBe(1)
  })

  it('AgentKernel Doom-Loop Guard trips after 3 identical failing tool calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-doom-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const sess = core.kernel.createSession('Doom loop test')
      let callNum = 0
      let sawDoomGuard = false
      const mockLlm: LlmClient = {
        provider: 'openai',
        modelId: 'mock-doom',
        async complete(req) {
          callNum++
          if (req.messages.some((m) => m.content.includes('Doom-loop guard:'))) {
            sawDoomGuard = true
            return { text: 'Pivoted cleanly after doom loop guard.', toolCalls: [] }
          }
          if (callNum <= 4) {
            return {
              text: '',
              toolCalls: [
                {
                  id: `call-${callNum}`,
                  name: 'storage_read',
                  arguments: {
                    action: 'call',
                    account_id: 'nonexistent-acct',
                    service: 's3',
                    operation: 'ListBuckets',
                  },
                },
              ],
            }
          }
          return { text: 'Done.', toolCalls: [] }
        },
      }
      const res = await core.kernel.runTurn({
        sessionId: sess.id,
        prompt: 'check nonexistent account',
        llm: mockLlm,
      })
      expect(sawDoomGuard).toBe(true)
      expect(res.answer).toContain('Pivoted cleanly')
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('All built-in Living Skills (playbooks/*.md) contain ZERO deleted legacy tool names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-playbooks-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const skills = core.playbooks.list()
      expect(skills.length).toBeGreaterThanOrEqual(11)
      const forbidden = [
        'diagnose(',
        'plan_change(',
        'truth_check(',
        'propose_action(',
        'workspace_skills(',
        'probe_capabilities',
        'sagent watch',
        'job(action=',
      ]
      for (const s of skills) {
        const full = core.playbooks.get(s.name)
        expect(full).toBeDefined()
        for (const bad of forbidden) {
          expect(full!.body, `Playbook "${s.name}" still mentions "${bad}"`).not.toContain(bad)
        }
      }
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Sandbox storageCost catches 128 KiB IA billing trap and protects small objects when size filter is added', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-sbx-cost-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const res = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'test-cost',
          code: `
            const smallUnfiltered = storageCost({ objectCount: 1_000_000, avgObjectBytes: 10_000, targetClass: 'STANDARD_IA' });
            const smallFiltered = storageCost({ objectCount: 1_000_000, avgObjectBytes: 10_000, targetClass: 'STANDARD_IA', minSizeFilterBytes: 131072 });
            const largeFiltered = storageCost({ objectCount: 10_000, avgObjectBytes: 50 * 1024 * 1024, targetClass: 'STANDARD_IA', minSizeFilterBytes: 131072 });
            return { smallUnfiltered, smallFiltered, largeFiltered };
          `,
        },
      )
      expect(res.ok).toBe(true)
      const data = res.result as {
        smallUnfiltered: {
          smallObjectTrap: boolean
          monthlySavingsUsd: number
          warnings: string[]
        }
        smallFiltered: { smallObjectTrap: boolean; eligibleObjects: number }
        largeFiltered: { monthlySavingsUsd: number }
      }
      expect(data.smallUnfiltered.smallObjectTrap).toBe(true)
      expect(data.smallUnfiltered.warnings.some((w) => w.includes('128 KiB'))).toBe(true)
      expect(data.smallUnfiltered.monthlySavingsUsd).toBeLessThan(0)
      expect(data.smallFiltered.smallObjectTrap).toBe(false)
      expect(data.smallFiltered.eligibleObjects).toBe(0)
      expect(data.largeFiltered.monthlySavingsUsd).toBeGreaterThan(4)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Presigned URL debugger catches valid vs invalid URLs cleanly', () => {
    const ok = diagnosePresignedUrl(
      'https://demo.s3.us-east-1.amazonaws.com/a.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request&X-Amz-Date=20261225T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=abcdef',
      new Date('2026-12-25T00:10:00Z'),
    )
    expect(ok.issues).toEqual([])
    expect(ok.isExpired).toBe(false)
  })

  it('StorageAgentCore loads all domain playbooks and enforces readonly env tier', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-core-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      expect(core.playbooks.list().length).toBeGreaterThanOrEqual(11)
      const acct = core.accounts.save({
        name: 'ro-prod',
        env: 'readonly',
        auth: 'keys',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        allowControlPlaneChanges: true, // even if toggled, env='readonly' MUST block!
      })
      await expect(
        core.plans.propose({
          sessionId: 's1',
          accountId: acct.id,
          title: 'Should fail',
          summary: 'Readonly env must block',
          steps: [
            {
              service: 's3',
              operation: 'DeleteBucketPolicy',
              input: { Bucket: 'b1' },
              reason: 'test',
            },
          ],
        }),
      ).rejects.toThrow(SecurityPolicyError)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists, retrieves, lists, and deletes sessions cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sagent-sess-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const s = core.kernel.createSession('Cross-cloud Audit')
      expect(core.kernel.getSession(s.id)?.title).toBe('Cross-cloud Audit')
      expect(core.kernel.listSessions().some((x) => x.id === s.id)).toBe(true)
      core.kernel.deleteSession(s.id)
      expect(core.kernel.getSession(s.id)).toBeNull()
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Wave 6 Red-Team & Zero-Defect Hardening', () => {
  it('DuckDB blocks comment-quote multi-statement injection, dollar-quotes, duckdb_secrets, and dynamic LocalFileSystem reads', async () => {
    expect(() => assertReadOnlySql("-- '\nSELECT 1; DROP TABLE x")).toThrow(SecurityPolicyError)
    expect(() => assertReadOnlySql('SELECT $$evil$$')).toThrow(SecurityPolicyError)
    expect(() => assertReadOnlySql('SELECT * FROM duckdb_secrets()')).toThrow(SecurityPolicyError)

    const dir = mkdtempSync(join(tmpdir(), 'sa-duck-rt-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      // Ephemeral query succeeds cleanly
      const ok = await core.duckdb.query({ sql: 'SELECT 42 AS answer', sessionId: 's-duck' })
      expect(ok.rows[0]?.answer).toBe(42)

      // Even dynamic string concat read_text('/etc/' || 'hostname') is blocked by LocalFileSystem lock-out
      await expect(
        core.duckdb.query({
          sql: "SELECT * FROM read_text('/etc/' || 'hostname')",
          sessionId: 's-duck',
        }),
      ).rejects.toThrow()
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Sandbox blocks host-object constructor realm escape and prototype key smuggling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-sbx-rt-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const escapeRes = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'rt-1',
          code: `
            const arr = listWorkspace();
            const Fn = arr.constructor.constructor;
            return Fn('return typeof process')();
          `,
        },
      )
      // Either blocked by codeGeneration: { strings: false } OR never returns host 'object'
      expect(escapeRes.ok === false || escapeRes.result !== 'object').toBe(true)

      const protoRes = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'rt-1',
          code: `return readEvidence('constructor')`,
        },
      )
      expect(protoRes.ok).toBe(false)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('RPC server survives malformed Host headers, serves relative webDistDir, and rejects sessionId=".." traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-rpc-rt-'))
    const webDir = join(dir, 'web')
    mkdtempSync(join(dir, 'tmp-'))
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<h1>Canvas OK</h1>', 'utf8')

    const core = new StorageAgentCore({ dataDir: dir })
    const relWebDir = relative(process.cwd(), webDir)
    const rpc = await startRpcServer(core, { port: 0, webDistDir: relWebDir })
    try {
      // Relative webDistDir must return 200 (not 403!)
      const htmlRes = await fetch(`${rpc.url}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('Canvas OK')

      // DNS-rebinding / spoofed Host header must be rejected with 403 (and server stays alive!)
      const port = Number(new URL(rpc.url).port)
      const net = await import('node:net')
      const rawStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(
            'GET /v1/health HTTP/1.1\r\nHost: evil.attacker:9999\r\nConnection: close\r\n\r\n',
          )
        })
        let buf = ''
        sock.on('data', (c) => {
          buf += c.toString('utf8')
        })
        sock.on('end', () => resolve(buf.split('\r\n')[0] ?? ''))
        sock.on('error', reject)
      })
      expect(rawStatus).toContain('403')

      // Server still healthy afterwards
      const healthRes = await fetch(`${rpc.url}/v1/health`)
      expect(healthRes.status).toBe(200)

      // Path traversal sessionId=".." rejected by ArtifactWorkspace
      expect(() => core.artifacts.readEvidence('..', 'ev1')).toThrow(SecurityPolicyError)
    } finally {
      await rpc.close()
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Scope blocks prefix boundary bypass, omitted Prefix on ListObjectsV2, and out-of-scope CopySource', () => {
    const scope = { buckets: ['prod-data'], prefixes: ['team-a'] }
    // Prefix boundary: team-admin/file must NOT match prefix team-a
    expect(() =>
      assertCallInScope(scope, 's3', 'GetObject', { Bucket: 'prod-data', Key: 'team-admin/x.txt' }),
    ).toThrow(SecurityPolicyError)
    // Valid child key passes
    expect(() =>
      assertCallInScope(scope, 's3', 'GetObject', { Bucket: 'prod-data', Key: 'team-a/x.txt' }),
    ).not.toThrow()
    // Omitted Prefix on ListObjectsV2 must be blocked when prefixes are configured
    expect(() => assertCallInScope(scope, 's3', 'ListObjectsV2', { Bucket: 'prod-data' })).toThrow(
      SecurityPolicyError,
    )
    // Out-of-scope CopySource bucket must be blocked
    expect(() =>
      assertCallInScope(scope, 's3', 'CopyObject', {
        Bucket: 'prod-data',
        Key: 'team-a/dst.txt',
        CopySource: 'secret-bucket/keys.json',
      }),
    ).toThrow(SecurityPolicyError)
  })

  it('Lakehouse fails closed on corrupt Iceberg JSON and decodes URL-encoded Delta paths cleanly', () => {
    const corrupt = parseIcebergMetadataJson('{ invalid json !!!')
    expect(corrupt.parseError).toBe(true)

    const report = analyzeTableHealth({
      bucket: 'lake',
      prefix: 'events/',
      tableFormat: 'delta',
      lineageSource: 'delta_log_json',
      lineageComplete: true,
      objects: [
        { key: 'events/dt=2026 01/part-000.parquet', size: 128 * 1024 * 1024 },
        { key: 'events/dt=2026 01/orphan.parquet', size: 128 * 1024 * 1024 },
      ],
      referencedDataKeys: ['events/dt=2026%2001/part-000.parquet'],
    })
    expect(report.orphanFileCount).toBe(1)
    expect(report.orphanSampleKeys).toEqual(['events/dt=2026 01/orphan.parquet'])
  })

  it('Providers preserve Anthropic thinkingBlocks, Gemini thoughtSignature, and sanitize bare OBJECT schemas', () => {
    const msgs: LlmMessage[] = [
      { role: 'user', content: 'Audit bucket' },
      {
        role: 'assistant',
        content: 'Checking...',
        thinkingBlocks: [{ type: 'thinking', thinking: 'step 1', signature: 'sig-abc' }],
        toolCalls: [
          {
            id: 'call_1',
            name: 'storage_read',
            arguments: { action: 'discover' },
            thoughtSignature: 'gem-sig-xyz',
          },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', name: 'storage_read', content: 'ok' },
    ]
    const anth = toAnthropicMessages(msgs)
    expect(anth[1]?.content[0]).toEqual({
      type: 'thinking',
      thinking: 'step 1',
      signature: 'sig-abc',
    })
    const gem = toGeminiContents(msgs)
    const fcPart = gem[1]?.parts.find(
      (p) => typeof p === 'object' && p !== null && 'functionCall' in p,
    ) as { thoughtSignature?: string } | undefined
    expect(fcPart?.thoughtSignature).toBe('gem-sig-xyz')

    const sanitized = sanitizeGeminiSchema({
      type: 'object',
      additionalProperties: false,
      properties: { params: { type: 'object' } },
    })
    expect('additionalProperties' in sanitized).toBe(false)
    const inner = (sanitized.properties as Record<string, { properties?: Record<string, unknown> }>)
      .params
    expect(inner?.properties && Object.keys(inner.properties).length).toBeGreaterThan(0)
  })

  it('BatchJobEngine rejects unknown job kinds and blocks readonly in-place targetAccountId bypass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-job-rt-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const ro = core.accounts.save({
        name: 'ro-src',
        env: 'readonly',
        auth: 'keys',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      })
      const rw = core.accounts.save({
        name: 'dev-dst',
        env: 'dev',
        auth: 'keys',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        allowDataPlaneJobs: true,
      })
      await expect(
        core.jobs.proposeDryRun({
          sessionId: 's1',
          accountId: rw.id,
          kind: 'sync_objects' as never,
          title: 'Invalid kind',
          bucket: 'b1',
        }),
      ).rejects.toThrow(/Invalid batch job kind/)

      await expect(
        core.jobs.proposeDryRun({
          sessionId: 's1',
          accountId: ro.id,
          targetAccountId: rw.id,
          kind: 'cleanup_multipart',
          title: 'Bypass readonly via targetAccountId',
          bucket: 'b1',
        }),
      ).rejects.toThrow(/cannot specify a different targetAccountId/i)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('All bundled playbooks match exact v52 tools.ts parameter names with zero stale references', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-pb-rt-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const forbidden = [
        'verify_truth(kind=',
        'propose_change(kind=',
        'metric_cards',
        'azure:SetContainerAcl',
        'job_kind="sync_objects"',
        'job_kind="cleanup_orphans"',
        'sql_query(mode=',
        'job_status',
        'job_dead_letters',
        's3_batch_spec',
      ]
      for (const summary of core.playbooks.list()) {
        const pb = core.playbooks.get(summary.name)!
        for (const bad of forbidden) {
          expect(pb.body, `Playbook "${pb.name}" contains stale "${bad}"`).not.toContain(bad)
        }
      }
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Wave 7 Red-Team & Frontier Integrity Suite', () => {
  it('Redacts multi-token Authorization headers (Basic, AWS4-HMAC-SHA256, SharedKey) and JSON secret fields', () => {
    const raw = [
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef1234567890abcdef',
      'Proxy-Authorization: SharedKey myacct:AbCdEfGhIjKlMnOpQrStUvWxYz==',
      '{"apiKey":"sk-secret-key-xyz","clientSecret":"cs-top-secret","sasToken":"sv=2022&sig=abc123"}',
    ].join('\n')
    const out = redactText(raw)
    expect(out).not.toContain('dXNlcjpwYXNzMTIz')
    expect(out).not.toContain('deadbeef1234567890abcdef')
    expect(out).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz')
    expect(out).not.toContain('sk-secret-key-xyz')
    expect(out).not.toContain('cs-top-secret')
    expect(out).not.toContain('sv=2022&sig=abc123')
  })

  it('Vault key rotation re-encrypts DB secrets atomically and reloads rotated key across instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-vault-rot-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const acct = core.accounts.save({
        name: 'rot-test',
        env: 'readonly',
        auth: 'keys',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'super-secret-before-rotation',
      })
      const secondVault = new Vault(dir)
      const rot = core.rotateVaultKey()
      expect(rot.reencryptedCount).toBeGreaterThanOrEqual(1)
      expect(core.audit.verifyChain().valid).toBe(true)

      // Fresh read via core AND pre-existing Vault instance reload from disk
      const record = core.accounts.getRecord(acct.id)!
      const creds = core.accounts.resolveCredentials(record)
      expect(creds.secretAccessKey).toBe('super-secret-before-rotation')

      const row = core.db.prepare('SELECT secret_ref FROM accounts WHERE id = ?').get(acct.id) as {
        secret_ref: string
      }
      expect(secondVault.open(row.secret_ref)).toBe('super-secret-before-rotation')
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Kernel blocks concurrent root turns on same session, runs maxSteps final synthesis, and isolates DuckDB cross-session evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-kern-w7-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const sA = core.kernel.createSession('Session A')
      const sB = core.kernel.createSession('Session B')

      // Store sensitive evidence in Session A and verify Session B DuckDB query cannot read it
      const stored = core.artifacts.storeEvidence(
        sA.id,
        'ev_secret',
        'col1\nTOP_SECRET_SESSION_A\n',
      )
      const evDirA = join(core.artifacts.sessionDir(sA.id, false), 'evidence')
      const evDirB = join(core.artifacts.sessionDir(sB.id, false), 'evidence')
      await expect(
        core.duckdb.query({
          sql: `SELECT * FROM read_text('${stored.path}')`,
          sessionId: sB.id,
          sessionEvidenceDir: evDirB,
        }),
      ).rejects.toThrow()

      // Session A CAN read its own evidence via evidence:// URI
      const ownRes = await core.duckdb.query({
        sql: `SELECT * FROM read_text('evidence://ev_secret.txt')`,
        sessionId: sA.id,
        sessionEvidenceDir: evDirA,
      })
      expect(JSON.stringify(ownRes.rows)).toContain('TOP_SECRET_SESSION_A')

      // Concurrent root turn rejection on same session
      let releaseFirst!: () => void
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let unlockFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        unlockFirst = resolve
      })
      const slowLlm: LlmClient = {
        config: { provider: 'openai', modelId: 'mock-slow', apiKey: 'test' },
        async complete() {
          releaseFirst()
          await firstGate
          return { text: 'First turn done', toolCalls: [], stopReason: 'end_turn' }
        },
      }
      const turn1 = core.kernel.runTurn({ sessionId: sA.id, prompt: 'Turn 1', llm: slowLlm })
      await firstStarted
      await expect(
        core.kernel.runTurn({ sessionId: sA.id, prompt: 'Turn 2 concurrent', llm: slowLlm }),
      ).rejects.toThrow(/already active/i)
      unlockFirst()
      const res1 = await turn1
      expect(res1.answer).toBe('First turn done')

      // maxSteps triggers 1-shot tool-free synthesis call (tools: []) instead of abrupt cutoff
      let callCount = 0
      const maxStepsLlm: LlmClient = {
        config: { provider: 'openai', modelId: 'mock-synth', apiKey: 'test' },
        async complete(req) {
          callCount++
          if (req.tools.length === 0) {
            return { text: 'Synthesized final answer after maxSteps', toolCalls: [] }
          }
          return {
            text: '',
            toolCalls: [
              { id: `c_${callCount}`, name: 'workspace', arguments: { action: 'list_files' } },
            ],
          }
        },
      }
      const synthRes = await core.kernel.runTurn({
        sessionId: sB.id,
        prompt: 'Keep calling tools',
        llm: maxStepsLlm,
        maxSteps: 1,
      })
      expect(synthRes.answer).toBe('Synthesized final answer after maxSteps')
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Async sandbox_run aborts immediately on AbortSignal and models INTELLIGENT_TIERING & GLACIER costs accurately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-sbx-w7-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const ac = new AbortController()
      const started = Date.now()
      setTimeout(() => ac.abort('user_stop'), 120)
      const abortedRes = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'abort-test',
          code: 'while (true) {}',
          timeoutMs: 10_000,
          signal: ac.signal,
        },
      )
      expect(abortedRes.ok).toBe(false)
      expect(Date.now() - started).toBeLessThan(3000)

      const costRes = await runIsolatedSandbox(
        { artifacts: core.artifacts, audit: core.audit },
        {
          sessionId: 'cost-w7',
          code: `
            const itSmall = storageCost({ objectCount: 1_000_000, avgObjectBytes: 10_000, targetClass: 'INTELLIGENT_TIERING' });
            const glacierSmall = storageCost({ objectCount: 1_000_000, avgObjectBytes: 10_000, targetClass: 'GLACIER' });
            return { itSmall, glacierSmall };
          `,
        },
      )
      expect(costRes.ok).toBe(true)
      const out = costRes.result as {
        itSmall: {
          smallObjectTrap: boolean
          standardMonthlyUsd: number
          targetMonthlyUsd: number
          monitoringMonthlyUsd: number
        }
        glacierSmall: {
          smallObjectTrap: boolean
          metadataOverheadMonthlyUsd: number
          warnings: string[]
        }
      }
      // INTELLIGENT_TIERING exempts <128 KiB from monitoring & charges Standard rate (no 128 KiB trap!)
      expect(out.itSmall.smallObjectTrap).toBe(false)
      expect(out.itSmall.monitoringMonthlyUsd).toBe(0)
      expect(Math.abs(out.itSmall.targetMonthlyUsd - out.itSmall.standardMonthlyUsd)).toBeLessThan(
        0.01,
      )
      // GLACIER adds 8 KiB Standard + 32 KiB Glacier metadata overhead per object
      expect(out.glacierSmall.metadataOverheadMonthlyUsd).toBeGreaterThan(0.2)
      expect(out.glacierSmall.warnings.some((w) => w.includes('40 KiB'))).toBe(true)
    } finally {
      core.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Delta 7d remove tombstones protect vacuum-window files and corrupt Delta/Hudi commits fail closed', () => {
    const now = Date.now()
    const recentDelete = now - 2 * 24 * 3600 * 1000 // 2 days ago (inside 7d retention!)
    const expiredDelete = now - 10 * 24 * 3600 * 1000 // 10 days ago (outside 7d retention)

    const parsed = parseDeltaLogCommits(
      [
        [
          '{"add":{"path":"part-active.parquet"}}',
          `{"remove":{"path":"part-recent.parquet","deletionTimestamp":${recentDelete}}}`,
          `{"remove":{"path":"part-old.parquet","deletionTimestamp":${expiredDelete}}}`,
        ].join('\n'),
      ],
      [],
      { nowMs: now },
    )
    expect(parsed.parseErrors).toBe(0)
    expect(parsed.retainedTombstoneCount).toBe(1)
    expect(parsed.activePaths).toContain('part-active.parquet')
    expect(parsed.activePaths).toContain('part-recent.parquet')
    expect(parsed.activePaths).not.toContain('part-old.parquet')

    const corruptDelta = parseDeltaLogCommits(['{"add":{"path":"ok.parquet"}}\n{corrupt-json'])
    expect(corruptDelta.parseErrors).toBe(1)

    const corruptHudi = parseHudiCommitJson(['Obj\x01binary-avro-hudi-v6-commit'])
    expect(corruptHudi.parseErrors).toBe(1)
  })

  it('Access Graph enforces KMS :root IAM delegation, aws:PrincipalArn, ObjectWriter ACL 403, and fail-safe unknown operators', () => {
    // 1. KMS :root policy delegates to IAM, so missing IAM kms:Decrypt MUST return IMPLICIT_DENY
    const kmsNoIam = evaluateAccess(
      {
        action: 's3:GetObject',
        bucket: 'enc-bucket',
        key: 'secret.parquet',
        principalArn: 'arn:aws:iam::111111111111:role/app',
        kmsKeyArn: 'arn:aws:kms:us-east-1:111111111111:key/12345678-1234-1234-1234-1234567890ab',
      },
      {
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
    )
    expect(kmsNoIam.decision).toBe('IMPLICIT_DENY')
    expect(kmsNoIam.layers.some((l) => l.layer === 'KMS (IAM Identity Policy)')).toBe(true)

    // 2. Unknown condition operator must fail-safe to false (never silently allow!)
    const unknownOp = evaluateAccess(
      {
        action: 's3:GetObject',
        bucket: 'b1',
        key: 'k1',
        principalArn: 'arn:aws:iam::111111111111:role/app',
      },
      {
        bucketOwnerAccountId: '111111111111',
        identityPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Action: 's3:GetObject',
              Resource: '*',
              Condition: { FutureUnsupportedOperator: { 'aws:PrincipalArn': '*' } },
            },
          ],
        },
      },
    )
    expect(unknownOp.decision).toBe('IMPLICIT_DENY')

    // 3. Cross-account ObjectWriter ownership 403 when bucket owner != object owner
    const objWriter403 = evaluateAccess(
      {
        action: 's3:GetObject',
        bucket: 'shared-bkt',
        key: 'partner/file.csv',
        principalArn: 'arn:aws:iam::111111111111:role/reader',
      },
      {
        bucketOwnerAccountId: '111111111111',
        ownershipControls: 'ObjectWriter',
        bucketAcl: { Owner: { ID: 'canonical-bucket-owner-111111111111' }, Grants: [] },
        objectAcl: { Owner: { ID: 'canonical-partner-writer-222222222222' }, Grants: [] },
        bucketPolicy: {
          Statement: [
            {
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::111111111111:role/reader' },
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::shared-bkt/*',
            },
          ],
        },
      },
    )
    expect(objWriter403.decision).toBe('IMPLICIT_DENY')
    expect(
      objWriter403.layers.some(
        (l) => l.layer === 'Object Ownership & ACLs' && l.effect === 'BLOCKED',
      ),
    ).toBe(true)
  })

  it('Dual-approval ChangePlan requires two distinct reviewers, applies on 2nd approval, and verifies live convergence', async () => {
    const http = await import('node:http')
    let bpaXml: string | null = null
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.includes('publicAccessBlock')) {
        if (!bpaXml) {
          res.writeHead(404, { 'content-type': 'application/xml' })
          res.end(
            '<Error><Code>NoSuchPublicAccessBlockConfiguration</Code><Message>Not found</Message></Error>',
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/xml' })
        res.end(bpaXml)
        return
      }
      if (req.method === 'PUT' && req.url?.includes('publicAccessBlock')) {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c as Buffer))
        req.on('end', () => {
          bpaXml = Buffer.concat(chunks).toString('utf8')
          res.writeHead(200)
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const dir = mkdtempSync(join(tmpdir(), 'sa-dual-w7-'))
    const core = new StorageAgentCore({ dataDir: dir })
    try {
      const prod = core.accounts.save({
        name: 'prod-dual',
        kind: 'minio',
        env: 'prod',
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${addr.port}`,
        forcePathStyle: true,
        auth: 'keys',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadmin123',
        allowControlPlaneChanges: true,
        requireDualApproval: true,
      })
      const plan = await core.plans.propose({
        sessionId: 's-dual',
        accountId: prod.id,
        title: 'Lock BPA',
        summary: 'Enable Block Public Access',
        steps: [
          {
            service: 's3',
            operation: 'PutPublicAccessBlock',
            input: {
              Bucket: 'prod-bkt',
              PublicAccessBlockConfiguration: {
                BlockPublicAcls: true,
                IgnorePublicAcls: true,
                BlockPublicPolicy: true,
                RestrictPublicBuckets: true,
              },
            },
            reason: 'harden',
          },
        ],
      })
      expect(plan.requireDualApproval).toBe(true)
      const first = await core.plans.approve(plan.id, 'alice')
      expect(first.status).toBe('awaiting_second_approval')
      expect(first.firstApprovedBy).toBe('alice')

      // Duplicate reviewer MUST be rejected
      await expect(core.plans.approve(plan.id, 'alice')).rejects.toThrow(
        /different second reviewer/i,
      )

      // Second distinct reviewer applies the plan
      const applied = await core.plans.approve(plan.id, 'bob')
      expect(applied.status).toBe('applied')
      expect(applied.secondApprovedBy).toBe('bob')

      // Live convergence check confirms all 4 BPA booleans converged
      const verified = await core.plans.verifyLive(plan.id)
      expect(verified.verified).toBe(true)
      expect(verified.checks[0]?.converged).toBe(true)
    } finally {
      core.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('IaC review resolves cross-file Terraform module symbols and avoids INTELLIGENT_TIERING 128 KiB false positive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-iac-w7-'))
    try {
      writeFileSync(
        join(dir, 'buckets.tf'),
        `
resource "aws_s3_bucket" "logs" {
  bucket = "corp-logs"
}
resource "aws_s3_bucket_lifecycle_configuration" "logs" {
  bucket = aws_s3_bucket.logs.id
  rule {
    id     = "it"
    status = "Enabled"
    filter {}
    transition {
      days          = 0
      storage_class = "INTELLIGENT_TIERING"
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'security.tf'),
        `
resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
data "aws_iam_policy_document" "open_read" {
  statement {
    effect  = "Allow"
    actions = ["s3:GetObject"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}
resource "aws_s3_bucket_policy" "logs" {
  bucket = aws_s3_bucket.logs.id
  policy = data.aws_iam_policy_document.open_read.json
}
`,
        'utf8',
      )
      const report = reviewIacPath(dir)
      // Cross-file BPA found -> NO SAGENT-SEC-003 false positive
      expect(report.findings.some((f) => f.ruleId === 'SAGENT-SEC-003')).toBe(false)
      // INTELLIGENT_TIERING -> NO SAGENT-COST-001 false positive
      expect(report.findings.some((f) => f.ruleId === 'SAGENT-COST-001')).toBe(false)
      // Cross-file data.aws_iam_policy_document wildcard Principal -> CAUGHT as SAGENT-SEC-004!
      expect(report.findings.some((f) => f.ruleId === 'SAGENT-SEC-004')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
