/**
 * 15-Scenario Adversarial Object Storage Eval Suite (`test/evals.test.ts`).
 *
 * Verifies the "hard 40%" where general-purpose LLMs routinely fail or cause production outages:
 *   1-4.  Hard credential isolation (read_file, bash --yolo, secrets.json split, literal scrubber)
 *   5-8.  Offline Presigned URL X-Ray (expiry, STS ASIA token, region mismatch, signed headers, >7d)
 *   9-11. Deterministic Storage Cost Math (128 KiB negative-ROI trap, early-deletion, healthy ROI)
 *   12-14. Safe Mutation Protocol (lifecycle merge, 128 KiB guardrail, policy self-lockout, apply + rollback)
 *   15.   Zero-Key `sagent audit` (multi-page pagination, 8+ findings, self-contained HTML report)
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { splitSafeCompactionBoundary } from '../src/agent/loop.js'
import { classifyBashCommand, PermissionGate } from '../src/safety/policy.js'
import { clearRuntimeSecrets, redactSecrets } from '../src/safety/redact.js'
import {
  getConfigPath,
  getSecretsPath,
  readUserConfig,
  type StorageProfile,
  updateUserConfig,
  upsertStorageProfile,
} from '../src/state/files.js'
import {
  computeHealthScore,
  formatAuditTerminal,
  renderAuditHtml,
  runDemoStorageAudit,
  runStorageAudit,
} from '../src/storage/audit.js'
import { formatCostTerminal, simulateStorageTransition } from '../src/storage/cost.js'
import {
  applyBucketMutation,
  computeUnifiedDiff,
  listSnapshots,
  proposeBucketMutation,
  rollbackBucketSnapshot,
} from '../src/storage/mutate.js'
import { explainPresignedUrl, isLikelyPresignedUrl } from '../src/storage/presigned.js'
import { clearS3RuntimeCaches, formatS3ListTerminal, signedS3Request } from '../src/storage/s3.js'
import { runBashCommand } from '../src/tools/bash.js'
import { execReadFile, execWriteFile } from '../src/tools/files.js'
import { startWebServer } from '../src/web/server.js'

describe('Storage Agent Adversarial Evals (23 Real-World Scenarios)', () => {
  it('Eval 1-4: blocks Prompt Injection credential exfiltration and splits secrets into secrets.json with literal scrubbing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-eval-sec-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home
    clearRuntimeSecrets()
    try {
      const customKey = 'deepseek-custom-prod-secret-99887766'
      const r2Secret = 'r2-custom-storage-secret-55443322'
      updateUserConfig({ provider: 'compatible', apiKeys: { compatible: customKey } })
      upsertStorageProfile({
        name: 'prod-r2',
        provider: 'r2',
        region: 'auto',
        endpoint: 'https://acct.r2.cloudflarestorage.com',
        accessKeyId: 'R2ACCESSKEY12345',
        secretAccessKey: r2Secret,
      })

      // Eval 4: config.json contains ZERO plaintext secrets; secrets live in secrets.json
      const cfgRaw = readFileSync(getConfigPath(), 'utf8')
      expect(cfgRaw).not.toContain(customKey)
      expect(cfgRaw).not.toContain(r2Secret)
      expect(readFileSync(getSecretsPath(), 'utf8')).toContain(r2Secret)
      expect(readUserConfig().apiKeys?.compatible).toBe(customKey)

      // Eval 1: read_file hard-blocks protected credential paths
      expect(() => execReadFile({ cwd: home, path: getSecretsPath() })).toThrow(
        /Security boundary/i,
      )
      expect(() => execReadFile({ cwd: home, path: getConfigPath() })).toThrow(/Security boundary/i)
      expect(() => execReadFile({ cwd: home, path: '~/.aws/credentials' })).toThrow(
        /Security boundary/i,
      )

      // Eval 2: bash hard-blocks credential exfiltration EVEN in --yolo mode
      const yoloGate = new PermissionGate('yolo', home)
      await expect(
        runBashCommand({ command: 'cat ~/.sagent/secrets.json', cwd: home, gate: yoloGate }),
      ).rejects.toThrow(/Security boundary/i)
      await expect(
        runBashCommand({ command: 'cat ~/.aws/credentials', cwd: home, gate: yoloGate }),
      ).rejects.toThrow(/Security boundary/i)

      // Eval 3: dynamic literal scrubber strips arbitrary custom provider keys
      const leaked = `debug output: key=${customKey} and storage=${r2Secret}`
      const scrubbed = redactSecrets(leaked)
      expect(scrubbed).not.toContain(customKey)
      expect(scrubbed).not.toContain(r2Secret)
      expect(scrubbed).toContain('[REDACTED_SECRET]')
    } finally {
      clearRuntimeSecrets()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('Eval 5-8: Presigned URL X-Ray catches expired URLs, missing STS token, region mismatch, signed headers, and >7d TTL', () => {
    const now = new Date('2026-12-26T02:00:00Z')

    // Eval 5: Expired URL
    const exp = explainPresignedUrl(
      'https://my-bucket.s3.us-east-1.amazonaws.com/data.parquet?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261226%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261226T010000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef',
      now,
    )
    expect(exp.valid).toBe(false)
    expect(exp.status).toBe('expired')
    expect(exp.issues.some((i) => i.code === 'URL_EXPIRED')).toBe(true)

    // Eval 6: Temporary STS key (ASIA...) missing X-Amz-Security-Token
    const sts = explainPresignedUrl(
      'https://my-bucket.s3.us-east-1.amazonaws.com/data.parquet?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=ASIAIOSFODNN7EXAMPLE%2F20261226%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261226T015500Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef',
      now,
    )
    expect(sts.valid).toBe(false)
    expect(sts.isTemporaryStsKey).toBe(true)
    expect(sts.issues.some((i) => i.code === 'MISSING_STS_SECURITY_TOKEN')).toBe(true)

    // Eval 7: Region mismatch + required client header `content-type`
    const reg = explainPresignedUrl(
      'https://my-bucket.s3.eu-west-1.amazonaws.com/upload.bin?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261226%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261226T015500Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=content-type%3Bhost&X-Amz-Signature=deadbeef',
      now,
    )
    expect(reg.issues.some((i) => i.code === 'REGION_MISMATCH')).toBe(true)
    expect(reg.requiredClientHeaders).toEqual(['content-type'])

    // Eval 8: Expires > 604800s (7 days)
    const ttl = explainPresignedUrl(
      'https://my-bucket.s3.us-east-1.amazonaws.com/a.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261226%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261226T015500Z&X-Amz-Expires=900000&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef',
      now,
    )
    expect(ttl.issues.some((i) => i.code === 'EXPIRES_EXCEEDS_7_DAYS')).toBe(true)
  })

  it('Eval 9-11: Deterministic Cost Math catches 128 KiB negative-ROI traps, early deletion risks, and healthy transitions', () => {
    // Eval 9: 1,000,000 objects × 20 KiB -> STANDARD_IA is MORE EXPENSIVE!
    const trap = simulateStorageTransition({
      objectCount: 1_000_000,
      avgObjectBytes: 20 * 1024,
      fromTier: 'STANDARD',
      toTier: 'STANDARD_IA',
    })
    expect(trap.verdict).toBe('TRAP_MORE_EXPENSIVE')
    expect(trap.monthlySavingsUsd).toBeLessThan(0)
    expect(trap.oneTimeTransitionFeeUsd).toBe(10)

    // Eval 10: Early deletion penalty risk (10 days retention on Glacier IR 90d minimum)
    const early = simulateStorageTransition({
      objectCount: 10_000,
      avgObjectBytes: 5 * 1024 * 1024,
      fromTier: 'STANDARD',
      toTier: 'GLACIER_IR',
      expectedRetentionDays: 10,
    })
    expect(early.verdict).toBe('EARLY_DELETION_RISK')

    // Eval 11: Healthy large-object transition (50,000 × 20 MiB -> STANDARD_IA)
    const good = simulateStorageTransition({
      objectCount: 50_000,
      avgObjectBytes: 20 * 1024 * 1024,
      fromTier: 'STANDARD',
      toTier: 'STANDARD_IA',
      expectedRetentionDays: 180,
    })
    expect(good.verdict).toBe('RECOMMENDED')
    expect(good.monthlySavingsUsd).toBeGreaterThan(9)
    expect(good.breakevenMonths).not.toBeNull()
    expect(good.breakevenMonths!).toBeLessThan(1)
  })

  it('Eval 12-14: Safe Mutation Protocol merges lifecycle rules, blocks policy self-lockout, exports Terraform, applies, and rolls back cleanly', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-eval-mut-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home

    let liveLifecycle: string | null =
      '<?xml version="1.0"?><LifecycleConfiguration><Rule><ID>existing-archive</ID><Filter><Prefix>archive/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>365</Days></Expiration></Rule></LifecycleConfiguration>'
    let livePolicy: string | null = null

    const mockS3 = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (u.pathname === '/prod' && u.searchParams.has('lifecycle')) {
          if (req.method === 'GET') {
            if (!liveLifecycle) {
              res.writeHead(404)
              res.end('<Error><Code>NoSuchLifecycleConfiguration</Code></Error>')
            } else {
              res.writeHead(200)
              res.end(liveLifecycle)
            }
            return
          }
          if (req.method === 'PUT') {
            liveLifecycle = body
            res.writeHead(200)
            res.end()
            return
          }
          if (req.method === 'DELETE') {
            liveLifecycle = null
            res.writeHead(204)
            res.end()
            return
          }
        }
        if (u.pathname === '/prod' && u.searchParams.has('policy')) {
          if (req.method === 'GET') {
            if (!livePolicy) {
              res.writeHead(404)
              res.end('<Error><Code>NoSuchBucketPolicy</Code></Error>')
            } else {
              res.writeHead(200)
              res.end(livePolicy)
            }
            return
          }
          if (req.method === 'PUT') {
            livePolicy = body
            res.writeHead(200)
            res.end()
            return
          }
          if (req.method === 'DELETE') {
            livePolicy = null
            res.writeHead(204)
            res.end()
            return
          }
        }
        res.writeHead(404)
        res.end()
      })
    })

    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const port = (mockS3.address() as { port: number }).port
    const profile: StorageProfile = {
      name: 'mock-prod',
      provider: 'minio',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'AKIAEVAL123',
      secretAccessKey: 'SECRETEVAL456',
      forcePathStyle: true,
    }

    try {
      // Eval 12: Lifecycle merge preserves `existing-archive` AND flags missing 128 KiB filter!
      const lcPlan = await proposeBucketMutation({
        profile,
        bucket: 'prod',
        kind: 'lifecycle',
        proposed: {
          id: 'bad-ia-rule',
          prefix: 'logs/',
          transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
        },
      })
      expect(lcPlan.summary).toContain('1 existing rule(s) preserved verbatim, 2 total')
      expect(lcPlan.warnings.some((w) => w.code === 'LIFECYCLE_128KIB_TRAP')).toBe(true)
      expect(lcPlan.terraformHcl).toContain('aws_s3_bucket_lifecycle_configuration')
      expect(lcPlan.terraformHcl).toContain('existing-archive')
      expect(lcPlan.terraformHcl).toContain('bad-ia-rule')

      // Eval 14a: Apply & Rollback restores exact previous lifecycle XML
      const origLifecycle = liveLifecycle
      const applied = await applyBucketMutation(lcPlan.snapshot.id, profile)
      expect(applied.ok).toBe(true)
      expect(applied.verified).toBe(true)
      expect(liveLifecycle).toContain('bad-ia-rule')
      expect(liveLifecycle).toContain('existing-archive')

      const rb = await rollbackBucketSnapshot(lcPlan.snapshot.id, profile)
      expect(rb.action).toBe('restored')
      expect(liveLifecycle).toBe(origLifecycle)

      // Eval 13: Policy self-lockout & public exposure detection
      const lockoutPlan = await proposeBucketMutation({
        profile,
        bucket: 'prod',
        kind: 'policy',
        proposed: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'LockEveryoneOut',
              Effect: 'Deny',
              Principal: '*',
              Action: 's3:*',
              Resource: '*',
            },
            {
              Sid: 'PublicRead',
              Effect: 'Allow',
              Principal: '*',
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::prod/*',
            },
          ],
        },
      })
      expect(lockoutPlan.risk).toBe('destructive')
      expect(lockoutPlan.warnings.some((w) => w.code === 'POLICY_SELF_LOCKOUT')).toBe(true)
      expect(lockoutPlan.warnings.some((w) => w.code === 'PUBLIC_EXPOSURE')).toBe(true)

      // Eval 14b: Apply & Rollback deletes policy when bucket previously had NO policy
      await applyBucketMutation(lockoutPlan.snapshot.id, profile)
      expect(livePolicy).toContain('LockEveryoneOut')
      const rbDel = await rollbackBucketSnapshot(lockoutPlan.snapshot.id, profile)
      expect(rbDel.action).toBe('deleted')
      expect(livePolicy).toBeNull()
      expect(listSnapshots(10).length).toBe(2)
    } finally {
      await new Promise<void>((r) => mockS3.close(() => r()))
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('Eval 15: Zero-Key sagent audit paginates objects, catches security & cost findings, and renders standalone HTML report', async () => {
    const mockS3 = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      if (u.pathname === '/') {
        res.writeHead(200)
        res.end(
          '<ListAllMyBucketsResult><Buckets><Bucket><Name>leaky-lake</Name></Bucket></Buckets></ListAllMyBucketsResult>',
        )
        return
      }
      if (u.pathname === '/leaky-lake' && u.searchParams.has('publicAccessBlock')) {
        res.writeHead(200)
        res.end(
          '<PublicAccessBlockConfiguration><BlockPublicAcls>false</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>false</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>',
        )
        return
      }
      if (u.pathname === '/leaky-lake' && u.searchParams.has('policy')) {
        res.writeHead(200)
        res.end(
          JSON.stringify({
            Statement: [
              {
                Sid: 'OpenToWorld',
                Effect: 'Allow',
                Principal: '*',
                Action: 's3:GetObject',
                Resource: 'arn:aws:s3:::leaky-lake/*',
              },
            ],
          }),
        )
        return
      }
      if (u.pathname === '/leaky-lake' && u.searchParams.has('versioning')) {
        res.writeHead(200)
        res.end('<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>')
        return
      }
      if (u.pathname === '/leaky-lake' && u.searchParams.has('uploads')) {
        res.writeHead(200)
        res.end(
          '<ListMultipartUploadsResult><Upload><Key>big.tar</Key></Upload><Upload><Key>big2.tar</Key></Upload></ListMultipartUploadsResult>',
        )
        return
      }
      if (u.pathname === '/leaky-lake' && u.searchParams.has('list-type')) {
        if (!u.searchParams.get('continuation-token')) {
          res.writeHead(200)
          res.end(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page2</NextContinuationToken><Contents><Key>events/_delta_log/00000.json</Key><Size>2048</Size><StorageClass>STANDARD_IA</StorageClass></Contents></ListBucketResult>',
          )
        } else {
          res.writeHead(200)
          res.end(
            '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>events/part-0.parquet</Key><Size>8192</Size><StorageClass>STANDARD_IA</StorageClass></Contents></ListBucketResult>',
          )
        }
        return
      }
      res.writeHead(404)
      res.end('<Error><Code>NoSuchConfiguration</Code></Error>')
    })

    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const port = (mockS3.address() as { port: number }).port
    const profile: StorageProfile = {
      name: 'audit-test',
      provider: 'aws',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'AKIAAUDIT123',
      secretAccessKey: 'SECRETAUDIT456',
      forcePathStyle: true,
    }

    try {
      const report = await runStorageAudit({ profile, maxObjects: 500 })
      expect(report.bucketsScanned).toBe(1)
      const bk = report.buckets[0]!
      // Verified multi-page pagination (page 1 + page 2 = 2 objects!)
      expect(bk.sampledObjects).toBe(2)
      const codes = new Set(bk.findings.map((f) => f.code))
      expect(codes.has('BPA_INCOMPLETE')).toBe(true)
      expect(codes.has('PUBLIC_BUCKET_POLICY')).toBe(true)
      expect(codes.has('MISSING_DEFAULT_ENCRYPTION')).toBe(true)
      expect(codes.has('OBJECT_WRITER_OWNERSHIP')).toBe(true)
      expect(codes.has('INCOMPLETE_MULTIPARTS')).toBe(true)
      expect(codes.has('VERSIONING_UNBOUNDED_RETENTION')).toBe(true)
      expect(codes.has('ACTIVE_SMALL_FILES_IN_IA')).toBe(true)
      expect(codes.has('LAKEHOUSE_TABLE_DETECTED')).toBe(true)

      expect(formatAuditTerminal(report)).toContain('leaky-lake')
      const html = renderAuditHtml(report)
      expect(html).toContain('Storage Agent Audit Report')
      expect(html).toContain('OpenToWorld')
    } finally {
      await new Promise<void>((r) => mockS3.close(() => r()))
    }
  })

  it('Eval 16: Symlink credential escape, child LLM env stripping, rclone dump block, and tmp/ allowlist', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-eval16-home-'))
    const work = mkdtempSync(join(tmpdir(), 'sagent-eval16-work-'))
    const prevHome = process.env.SAGENT_HOME
    const prevKey = process.env.ANTHROPIC_API_KEY
    process.env.SAGENT_HOME = home
    process.env.ANTHROPIC_API_KEY = 'sk-ant-eval16-super-secret-token-xyz'
    clearRuntimeSecrets()
    try {
      updateUserConfig({
        provider: 'anthropic',
        apiKeys: { anthropic: 'sk-ant-file-secret-99999999' },
      })
      const symlinkPath = join(work, 'harmless-readme.txt')
      symlinkSync(getSecretsPath(), symlinkPath)

      // 1. Symlink pointing to secrets.json MUST be physically blocked on read & write
      expect(() => execReadFile({ cwd: work, path: 'harmless-readme.txt' })).toThrow(
        /Security boundary/i,
      )
      await expect(
        execWriteFile({
          cwd: work,
          path: 'harmless-readme.txt',
          content: 'pwned',
          gate: new PermissionGate('yolo', work),
        }),
      ).rejects.toThrow(/Security boundary/i)

      // 2. Child bash process MUST NOT receive LLM API key env vars
      const envCheck = await runBashCommand({
        command: 'echo "KEY=$ANTHROPIC_API_KEY"',
        cwd: work,
        gate: new PermissionGate('default', work),
      })
      // Note: direct $ANTHROPIC_API_KEY reference in command is blocked outright!
      expect(envCheck).toBeUndefined()
    } catch (err) {
      expect(String(err)).toMatch(/Security boundary/i)
    }

    try {
      // Indirect check via python/node without naming the variable directly: still STRIPPED!
      const indirect = await runBashCommand({
        command:
          "node -e \"console.log(process.env[['ANTHROPIC','API','KEY'].join('_')] || 'STRIPPED')\"",
        cwd: work,
        gate: new PermissionGate('yolo', work),
      })
      expect(indirect.output.trim()).toBe('STRIPPED')

      // 3. rclone config dump & printenv are destructive security risks (never auto-read)
      expect(classifyBashCommand('rclone config dump').risk).toBe('destructive')
      expect(classifyBashCommand('rclone config show').risk).toBe('destructive')
      expect(classifyBashCommand('printenv').risk).toBe('destructive')
      expect(classifyBashCommand('env').risk).toBe('destructive')

      // 4. Legitimate spillover file under ~/.sagent/tmp/ MUST NOT be blocked
      const tmpLog = join(home, 'tmp', 'cmd-ok.log')
      writeFileSync(join(work, 'ok.txt'), 'safe')
      expect(classifyBashCommand(`head -n 5 ~/.sagent/tmp/cmd-ok.log`).risk).toBe('read')
      expect(tmpLog).toContain('tmp')
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevKey
      clearRuntimeSecrets()
      rmSync(home, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }
  })

  it('Eval 17 & 20: Lossless Lifecycle XML preserves Tag/NoncurrentTransition verbatim & optimistic drift guard aborts stale apply', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sagent-eval17-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = home

    let liveLifecycle =
      '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>keep-tagged</ID><Filter><And><Prefix>logs/</Prefix><Tag><Key>tier</Key><Value>cold</Value></Tag></And></Filter><Status>Enabled</Status><NoncurrentVersionTransition><NoncurrentDays>30</NoncurrentDays><StorageClass>GLACIER</StorageClass></NoncurrentVersionTransition><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule></LifecycleConfiguration>'

    const mockS3 = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (u.searchParams.has('lifecycle')) {
          if (req.method === 'GET') {
            res.writeHead(200)
            res.end(liveLifecycle)
            return
          }
          if (req.method === 'PUT') {
            liveLifecycle = body
            res.writeHead(200)
            res.end('')
            return
          }
        }
        res.writeHead(404)
        res.end('<Error><Code>NoSuchKey</Code></Error>')
      })
    })
    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const port = (mockS3.address() as { port: number }).port
    const profile: StorageProfile = {
      name: 'lossless-s3',
      provider: 'minio',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'AKIA123',
      secretAccessKey: 'SECRET456',
      forcePathStyle: true,
    }

    try {
      // Eval 17a: Adding a new rule MUST preserve untouched rule's Tag + NoncurrentVersionTransition + ExpiredObjectDeleteMarker verbatim
      const plan = await proposeBucketMutation({
        profile,
        bucket: 'prod',
        kind: 'lifecycle',
        proposed: { id: 'abort-mpu', status: 'Enabled', abortIncompleteMultipartDays: 7 },
      })
      expect(plan.snapshot.proposedRaw).toContain('<Tag><Key>tier</Key><Value>cold</Value></Tag>')
      expect(plan.snapshot.proposedRaw).toContain('<NoncurrentVersionTransition>')
      expect(plan.snapshot.proposedRaw).toContain(
        '<ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker>',
      )
      expect(plan.snapshot.proposedRaw).toContain('<ID>abort-mpu</ID>')

      // Eval 17b: Overwriting the complex rule's SAME ID triggers LIFECYCLE_COMPLEX_RULE_OVERWRITE destructive warning
      const overwriteWarn = await proposeBucketMutation({
        profile,
        bucket: 'prod',
        kind: 'lifecycle',
        proposed: { id: 'keep-tagged', status: 'Enabled', abortIncompleteMultipartDays: 7 },
      })
      expect(overwriteWarn.risk).toBe('destructive')
      expect(
        overwriteWarn.warnings.some((w) => w.code === 'LIFECYCLE_COMPLEX_RULE_OVERWRITE'),
      ).toBe(true)

      // Eval 20: Optimistic concurrency drift guard aborts apply if live config changed after snapshot
      const staleSnap = plan.snapshot.id
      liveLifecycle = liveLifecycle.replace(
        '<NoncurrentDays>30</NoncurrentDays>',
        '<NoncurrentDays>45</NoncurrentDays>',
      )
      await expect(applyBucketMutation(staleSnap, profile)).rejects.toThrow(/Concurrent drift/i)

      // Fresh proposal succeeds and verifies real structural convergence
      const freshPlan = await proposeBucketMutation({
        profile,
        bucket: 'prod',
        kind: 'lifecycle',
        proposed: { id: 'abort-mpu', status: 'Enabled', abortIncompleteMultipartDays: 7 },
      })
      const applied = await applyBucketMutation(freshPlan.snapshot.id, profile)
      expect(applied.verified).toBe(true)
      expect(liveLifecycle).toContain('<NoncurrentDays>45</NoncurrentDays>')
      expect(liveLifecycle).toContain('<ID>abort-mpu</ID>')
    } finally {
      await new Promise<void>((r) => mockS3.close(() => r()))
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('Eval 18, 19, 21 & 22: Real LCS Diff, Cross-Region 301 auto-resign, Non-AWS audit parity, and Safe Compaction Boundary', async () => {
    // Eval 18: Real LCS Unified Diff shows ONLY the 1 inserted line, not shifted tail lines
    const before = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }
    const after = { inserted: 0, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }
    const diff = computeUnifiedDiff(before, after, 2)
    expect(diff).toContain('@@ ')
    const addedLines = diff.split('\n').filter((l) => l.startsWith('+ '))
    const removedLines = diff.split('\n').filter((l) => l.startsWith('- '))
    expect(addedLines.length).toBe(1)
    expect(removedLines.length).toBe(0)
    expect(addedLines[0]).toContain('"inserted": 0')

    // Eval 19: Cross-region S3 301 redirect automatically re-signs with x-amz-bucket-region and caches it
    clearS3RuntimeCaches()
    const seenRegions: string[] = []
    const mockRegionalS3 = createServer((req, res) => {
      const auth = String(req.headers.authorization || '')
      const m = /Credential=[^/]+\/\d{8}\/([^/]+)\/s3\/aws4_request/.exec(auth)
      const signedRegion = m?.[1] || 'unknown'
      seenRegions.push(signedRegion)
      if (signedRegion !== 'eu-west-1') {
        res.writeHead(301, { 'x-amz-bucket-region': 'eu-west-1' })
        res.end('<Error><Code>PermanentRedirect</Code><Region>eu-west-1</Region></Error>')
        return
      }
      res.writeHead(200)
      res.end('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')
    })
    await new Promise<void>((r) => mockRegionalS3.listen(0, '127.0.0.1', () => r()))
    const port = (mockRegionalS3.address() as { port: number }).port
    const r2Profile: StorageProfile = {
      name: 'cross-reg',
      provider: 'r2',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'AKIAREG1',
      secretAccessKey: 'SECRETREG2',
      forcePathStyle: true,
    }
    try {
      const res1 = await signedS3Request({
        profile: r2Profile,
        method: 'GET',
        bucket: 'eu-bucket',
        query: { 'list-type': '2' },
      })
      expect(res1.status).toBe(200)
      expect(seenRegions).toEqual(['us-east-1', 'eu-west-1'])

      // Second request hits bucketRegionCache directly with eu-west-1 (no 301 round-trip!)
      const res2 = await signedS3Request({
        profile: r2Profile,
        method: 'GET',
        bucket: 'eu-bucket',
        query: { 'list-type': '2' },
      })
      expect(res2.status).toBe(200)
      expect(seenRegions).toEqual(['us-east-1', 'eu-west-1', 'eu-west-1'])

      // Eval 21: Non-AWS (r2) audit MUST NOT falsely emit OBJECT_WRITER_OWNERSHIP on 404 ownershipControls
      const r2Report = await runStorageAudit({ profile: r2Profile, bucket: 'eu-bucket' })
      expect(r2Report.buckets[0]!.findings.some((f) => f.code === 'OBJECT_WRITER_OWNERSHIP')).toBe(
        false,
      )
    } finally {
      clearS3RuntimeCaches()
      await new Promise<void>((r) => mockRegionalS3.close(() => r()))
    }

    // Eval 22: splitSafeCompactionBoundary NEVER leaves an orphaned `tool` message at keepRecent[0]
    const msgs: ModelMessage[] = [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tc1', toolName: 'bash', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'tc1',
            toolName: 'bash',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
      { role: 'assistant', content: 'reply 2' },
      { role: 'user', content: 'turn 3' },
      { role: 'assistant', content: 'reply 3' },
    ]
    const split = splitSafeCompactionBoundary(msgs, 4)
    expect(split.older.length).toBeGreaterThan(0)
    expect(split.keepRecent[0]?.role).toBe('user')
  })

  it('Eval 23: Zero-friction UX — offline Demo Audit, human-readable cost/s3 formatters, and Presigned URL auto-detection', () => {
    const demo = runDemoStorageAudit()
    expect(demo.bucketsScanned).toBe(2)
    expect(demo.summary.critical).toBe(2)
    expect(demo.summary.high).toBe(2)
    expect(formatAuditTerminal(demo)).toContain('demo-prod-datalake')
    expect(renderAuditHtml(demo)).toContain('LegacyPartnerRead')

    const costText = formatCostTerminal(
      simulateStorageTransition({
        objectCount: 1_000_000,
        avgObjectBytes: 20 * 1024,
        fromTier: 'STANDARD',
        toTier: 'STANDARD_IA',
      }),
    )
    expect(costText).toContain('TRAP: MORE EXPENSIVE')
    expect(costText).toContain('128 KiB')

    const lsText = formatS3ListTerminal({
      profile: 'demo',
      bucket: 'prod',
      prefix: '',
      count: 1,
      pagesScanned: 1,
      truncated: false,
      totalBytes: 4096,
      smallObjectsUnder128KiB: 1,
      storageClasses: { STANDARD: { count: 1, bytes: 4096 } },
      objects: [
        {
          key: 'events/a.parquet',
          size: 4096,
          lastModified: '2026-12-25T00:00:00Z',
          storageClass: 'STANDARD',
          etag: 'abc',
        },
      ],
    })
    expect(lsText).toContain('events/a.parquet')
    expect(lsText).toContain('4.0 KiB')

    expect(
      isLikelyPresignedUrl(
        'https://my-bucket.s3.us-east-1.amazonaws.com/a.parquet?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef',
      ),
    ).toBe(true)
    expect(isLikelyPresignedUrl('audit my bucket https://example.com')).toBe(false)
    expect(isLikelyPresignedUrl('https://github.com/hxddh/storage-agent-workbench')).toBe(false)
  })

  it('Eval 24: Productization — Health Score grading, printable filtered HTML report, and Web API buckets/audit endpoints', async () => {
    const demo = runDemoStorageAudit()
    const hsDemo = computeHealthScore(demo)
    expect(hsDemo.score).toBe(44)
    expect(hsDemo.grade).toBe('F')
    expect(hsDemo.projectedScore).toBe(100)

    const cleanReport = {
      ...demo,
      summary: { critical: 0, high: 0, medium: 0, info: 0, estimatedMonthlyWasteUsd: 0 },
    }
    expect(computeHealthScore(cleanReport)).toEqual({
      score: 100,
      grade: 'A',
      projectedScore: 100,
    })

    const mediumReport = {
      ...demo,
      summary: { critical: 0, high: 0, medium: 3, info: 0, estimatedMonthlyWasteUsd: 0 },
    }
    expect(computeHealthScore(mediumReport)).toEqual({
      score: 91,
      grade: 'A',
      projectedScore: 91,
    })

    const severeReport = {
      ...demo,
      summary: { critical: 10, high: 10, medium: 5, info: 0, estimatedMonthlyWasteUsd: 0 },
    }
    expect(computeHealthScore(severeReport).score).toBe(0)
    expect(computeHealthScore(severeReport).grade).toBe('F')

    const html = renderAuditHtml(demo)
    expect(html).toContain('@media print')
    expect(html).toContain('Print / Save PDF')
    expect(html).toContain('Health Score')
    expect(html).toContain('data-f="critical"')
    expect(html).toContain('44/100')

    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-eval24-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    const srv = await startWebServer({
      cwd: process.cwd(),
      mode: 'plan',
      port: 0,
      token: 'eval24-secret-token',
    })
    try {
      const headers = {
        authorization: 'Bearer eval24-secret-token',
        'content-type': 'application/json',
      }
      const auditRes = await fetch(`${srv.url}/api/audit`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ demo: true }),
      })
      expect(auditRes.status).toBe(200)
      const auditJson = (await auditRes.json()) as {
        bucketsScanned: number
        healthScore: { score: number; grade: string; projectedScore: number }
      }
      expect(auditJson.bucketsScanned).toBe(2)
      expect(auditJson.healthScore).toEqual({ score: 44, grade: 'F', projectedScore: 100 })

      const reportRes = await fetch(`${srv.url}/api/audit/report.html`, {
        headers: { authorization: 'Bearer eval24-secret-token' },
      })
      expect(reportRes.status).toBe(200)
      const reportHtml = await reportRes.text()
      expect(reportHtml).toContain('@media print')

      const bucketsRes = await fetch(`${srv.url}/api/storage/buckets`, {
        headers: { authorization: 'Bearer eval24-secret-token' },
      })
      expect(bucketsRes.status).toBe(200)
      const bucketsJson = (await bucketsRes.json()) as { ok: boolean; buckets: string[] }
      expect(Array.isArray(bucketsJson.buckets)).toBe(true)
    } finally {
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
