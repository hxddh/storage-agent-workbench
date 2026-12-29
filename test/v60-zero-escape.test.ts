/**
 * v60.0.0 Zero-Escape Contract, Invariant & MCP Conformance Suite.
 *
 * Permanently locks down all 7 post-v59 bugs + sibling defects across:
 *   1. Real MCP protocol invocation of ALL 13 registered tools + strict numeric cap honoring
 *   2. Canonical Terraform HCL completeness across all 8 Safe Fixes + rollback + digit-leading buckets
 *   3. Unified SnapshotStore (`ops_*` + legacy `snap_*`) across HTTP API, Agent tools & Action Cards
 *   4. Strict SQL negative-grammar fuzz corpus (20+ malformed queries on non-empty & empty rowsets)
 *   5. Shared searchBucketObjects exact-boundary `limit + 1` lookahead across HTTP & Agent
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { extractActionCardsFromToolResult } from '../src/agent/cards.js'
import { clearDriverCache } from '../src/drivers/registry.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { BucketGovernance, ListObjectsResult, StorageDriver } from '../src/drivers/types.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import {
  renderBucketEncryptionHcl,
  renderBucketLifecycleHcl,
  sanitizeTfResourceName,
} from '../src/engine/hcl.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../src/engine/inventory.js'
import {
  applySafeFix,
  listUnifiedSnapshots,
  loadUnifiedSnapshot,
  previewRollbackSafeFix,
  previewSafeFix,
  rollbackUnifiedSnapshot,
} from '../src/engine/ops.js'
import { previewObject } from '../src/engine/preview.js'
import { searchBucketObjects } from '../src/engine/search.js'
import { executeSqlOnRows, queryCloudObjectSql } from '../src/engine/sql.js'
import { createMcpServer } from '../src/mcp-server.js'
import { PermissionGate } from '../src/safety/policy.js'
import { upsertStorageProfile } from '../src/state/files.js'
import { applyBucketMutation, proposeBucketMutation } from '../src/storage/mutate.js'
import { buildCoreTools } from '../src/tools/index.js'
import { startWebServer } from '../src/web/server.js'

function parseMcpJson(res: { content?: Array<{ type: string; text?: string }> }): unknown {
  const txt = res.content?.[0]?.text || ''
  try {
    return JSON.parse(txt)
  } catch {
    return txt
  }
}

describe('v60 Zero-Escape Suite', () => {
  it('MCP Conformance: invokes ALL 13 registered tools and strictly enforces maxRows / maxObjects / limit bounds', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v60-mcp-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    clearDriverCache()

    const mcpServer = createMcpServer(tmpHome)
    const client = new Client({ name: 'v60-test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)])

    try {
      const listed = await client.listTools()
      const names = listed.tools.map((t) => t.name).sort()
      expect(names).toEqual([
        'lakehouse_inspect',
        'storage_audit',
        'storage_cloud_lakehouse',
        'storage_cost_simulate',
        'storage_env',
        'storage_eval_access',
        'storage_explain_url',
        'storage_object_preview',
        'storage_s3_read',
        'storage_safe_fix_preview',
        'storage_shell_read',
        'storage_skills',
        'storage_space_analytics',
      ])

      // 1. storage_audit
      const auditRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_audit',
          arguments: { profile: 'sandbox', bucket: 'prod-datalake' },
        })) as never,
      ) as { bucketsScanned: number }
      expect(auditRes.bucketsScanned).toBe(1)

      // 2. storage_object_preview preview mode: maxRows=2 MUST return strictly 2 rows (NOT 10!)
      const prev2 = parseMcpJson(
        (await client.callTool({
          name: 'storage_object_preview',
          arguments: {
            profile: 'sandbox',
            bucket: 'prod-datalake',
            key: 'events/dt=2026-12-25/part-00000.parquet',
            maxRows: 2,
          },
        })) as never,
      ) as { kind: string; rows: unknown[]; truncated: boolean }
      expect(prev2.kind).toBe('parquet')
      expect(prev2.rows.length).toBe(2)
      expect(prev2.truncated).toBe(true)

      // 3. storage_object_preview SQL mode: maxRows=3 MUST return strictly 3 rows while scanning full source
      const sql3 = parseMcpJson(
        (await client.callTool({
          name: 'storage_object_preview',
          arguments: {
            profile: 'sandbox',
            bucket: 'prod-datalake',
            key: 'events/dt=2026-12-25/part-00000.parquet',
            sql: 'SELECT * FROM data',
            maxRows: 3,
          },
        })) as never,
      ) as { rows: unknown[]; scannedRows: number; totalMatched: number }
      expect(sql3.rows.length).toBe(3)
      expect(sql3.scannedRows).toBeGreaterThan(3)
      expect(sql3.totalMatched).toBeGreaterThanOrEqual(sql3.rows.length)

      // 4. storage_space_analytics: maxObjects=10 MUST scan <= 10 objects (NOT 38!)
      const space10 = parseMcpJson(
        (await client.callTool({
          name: 'storage_space_analytics',
          arguments: {
            action: 'space',
            profile: 'sandbox',
            bucket: 'prod-datalake',
            mode: 'quick',
            maxObjects: 10,
          },
        })) as never,
      ) as { scannedObjects: number; truncated: boolean }
      expect(space10.scannedObjects).toBeGreaterThan(0)
      expect(space10.scannedObjects).toBeLessThanOrEqual(10)
      expect(space10.truncated).toBe(true)

      // 4b. storage_space_analytics inventory_discover & inventory_analyze
      const invDisc = parseMcpJson(
        (await client.callTool({
          name: 'storage_space_analytics',
          arguments: { action: 'inventory_discover', profile: 'sandbox', bucket: 'prod-datalake' },
        })) as never,
      ) as { inventories: Array<{ manifestKey: string }> }
      expect(invDisc.inventories.length).toBeGreaterThan(0)

      const inv10 = parseMcpJson(
        (await client.callTool({
          name: 'storage_space_analytics',
          arguments: {
            action: 'inventory_analyze',
            profile: 'sandbox',
            bucket: 'prod-datalake',
            manifestKey: invDisc.inventories[0]!.manifestKey,
            maxObjects: 10,
          },
        })) as never,
      ) as { scannedObjects: number }
      expect(inv10.scannedObjects).toBeGreaterThan(0)
      expect(inv10.scannedObjects).toBeLessThanOrEqual(10)

      // 5. storage_cloud_lakehouse
      const lhRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_cloud_lakehouse',
          arguments: { profile: 'sandbox', bucket: 'prod-datalake' },
        })) as never,
      ) as { tables: unknown[] }
      expect(lhRes.tables.length).toBeGreaterThan(0)

      // 6. storage_safe_fix_preview
      const sfRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_safe_fix_preview',
          arguments: {
            profile: 'sandbox',
            bucket: 'prod-datalake',
            actionId: 'fix_128kib_lifecycle',
          },
        })) as never,
      ) as { id: string; terraformHcl: string }
      expect(sfRes.id).toMatch(/^ops_/)
      expect(sfRes.terraformHcl).toContain('rule {')
      expect(sfRes.terraformHcl).toContain('object_size_greater_than = 131072')

      // 7. storage_eval_access
      const evalRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_eval_access',
          arguments: {
            request: {
              action: 's3:GetObject',
              resource: 'arn:aws:s3:::prod/a.parquet',
              principalArn: 'arn:aws:iam::111111111111:role/app',
              principalAccount: '111111111111',
              bucketAccount: '111111111111',
            },
            state: {},
          },
        })) as never,
      ) as { decision: string }
      expect(typeof evalRes.decision).toBe('string')

      // 8. storage_explain_url
      const urlRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_explain_url',
          arguments: {
            url: 'https://prod.s3.us-east-1.amazonaws.com/a.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20260101%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20260101T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef',
          },
        })) as never,
      ) as { scheme: string }
      expect(urlRes.scheme).toBe('aws-sigv4')

      // 9. storage_cost_simulate
      const costRes = parseMcpJson(
        (await client.callTool({
          name: 'storage_cost_simulate',
          arguments: { objectCount: 100000, avgObjectBytes: 8192, toTier: 'STANDARD_IA' },
        })) as never,
      ) as { warnings: unknown[] }
      expect(Array.isArray(costRes.warnings)).toBe(true)

      // 10. lakehouse_inspect
      const localLh = parseMcpJson(
        (await client.callTool({
          name: 'lakehouse_inspect',
          arguments: { format: 'delta', dir: tmpHome },
        })) as never,
      ) as Record<string, unknown>
      expect(localLh).toBeTruthy()

      // 11. storage_s3_read (ls, stat, head with limit=2, inspect-bucket)
      const s3Head2 = parseMcpJson(
        (await client.callTool({
          name: 'storage_s3_read',
          arguments: {
            action: 'head',
            profile: 'sandbox',
            target: 's3://prod-datalake/events/dt=2026-12-25/part-00000.parquet',
            limit: 2,
          },
        })) as never,
      ) as { rows: unknown[] }
      expect(s3Head2.rows.length).toBe(2)

      const s3Ls = parseMcpJson(
        (await client.callTool({
          name: 'storage_s3_read',
          arguments: { action: 'ls', profile: 'sandbox', target: 's3://prod-datalake/' },
        })) as never,
      ) as { objects: unknown[] }
      expect(Array.isArray(s3Ls.objects)).toBe(true)

      const s3Stat = parseMcpJson(
        (await client.callTool({
          name: 'storage_s3_read',
          arguments: {
            action: 'stat',
            profile: 'sandbox',
            target: 's3://prod-datalake/events/dt=2026-12-25/part-00000.parquet',
          },
        })) as never,
      ) as { size: number }
      expect(s3Stat.size).toBeGreaterThan(0)

      const s3Inspect = parseMcpJson(
        (await client.callTool({
          name: 'storage_s3_read',
          arguments: { action: 'inspect-bucket', profile: 'sandbox', target: 'prod-datalake' },
        })) as never,
      ) as { bucket: string }
      expect(s3Inspect.bucket).toBe('prod-datalake')

      // 12. storage_shell_read (read-only allowed; destructive blocked)
      const shBlocked = (await client.callTool({
        name: 'storage_shell_read',
        arguments: { command: 'aws s3 rm s3://prod/a.txt' },
      })) as { isError?: boolean; content?: Array<{ text?: string }> }
      expect(
        shBlocked.isError ||
          /blocked|denied|read-only|plan/i.test(shBlocked.content?.[0]?.text || ''),
      ).toBe(true)

      // 13. storage_skills & storage_env
      const skillsRes = parseMcpJson(
        (await client.callTool({ name: 'storage_skills', arguments: {} })) as never,
      ) as unknown[]
      expect(Array.isArray(skillsRes)).toBe(true)

      const envRes = parseMcpJson(
        (await client.callTool({ name: 'storage_env', arguments: {} })) as never,
      ) as { cwd: string }
      expect(envRes.cwd).toBe(tmpHome)
    } finally {
      await client.close().catch(() => {})
      await mcpServer.close().catch(() => {})
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      clearDriverCache()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Canonical HCL Completeness: forward & rollback Safe Fix HCL preserve ALL existing rules, expose_headers, omit absent defaults, and sanitize digit-leading bucket names', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v60-hcl-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    try {
      expect(sanitizeTfResourceName('123-prod.bucket')).toBe('b_123_prod_bucket')

      let lifecyclePutCount = 0
      const existingGov: BucketGovernance = {
        bucket: '123-prod',
        versioning: 'Enabled',
        encryption: 'None',
        ownership: 'BucketOwnerEnforced',
        publicAccessBlock: {
          blockPublicAcls: false,
          ignorePublicAcls: false,
          blockPublicPolicy: false,
          restrictPublicBuckets: false,
        },
        policy: null,
        lifecycleRules: [
          {
            id: 'existing-ia-no-minsize',
            status: 'Enabled',
            prefix: 'logs/',
            transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
          },
          {
            id: 'existing-expire-365',
            status: 'Enabled',
            prefix: 'archive/',
            expirationDays: 365,
          },
        ],
        corsRules: [
          {
            id: 'existing-cors',
            allowedOrigins: ['https://existing.example.com'],
            allowedMethods: ['GET'],
            exposeHeaders: ['ETag', 'x-amz-request-id'],
          },
        ],
        incompleteMultiparts: [
          { key: 'tmp/part.bin', uploadId: 'u-1', initiated: '2026-01-01T00:00:00Z' },
        ],
      }

      const driver = {
        id: 'mock-hcl',
        provider: 'aws',
        region: 'us-east-1',
        getBucketGovernance: async () => structuredClone(existingGov),
        putBucketLifecycle: async (_b: string, rules: BucketGovernance['lifecycleRules']) => {
          lifecyclePutCount++
          existingGov.lifecycleRules = rules
        },
        putBucketCors: async (_b: string, rules: BucketGovernance['corsRules']) => {
          existingGov.corsRules = rules
        },
        listMultipartUploads: async () => existingGov.incompleteMultiparts,
        abortMultipartUpload: async () => {
          existingGov.incompleteMultiparts = []
        },
      } as unknown as StorageDriver

      // 1. fix_128kib_lifecycle MUST emit real rule blocks with object_size_greater_than = 131072 AND preserve existing-expire-365
      const snap128 = await previewSafeFix(driver, '123-prod', 'fix_128kib_lifecycle')
      expect(snap128.terraformHcl).toContain(
        'resource "aws_s3_bucket_lifecycle_configuration" "b_123_prod"',
      )
      expect(snap128.terraformHcl).toContain('id     = "existing-ia-no-minsize"')
      expect(snap128.terraformHcl).toContain('and {')
      expect(snap128.terraformHcl).toContain('prefix                   = "logs/"')
      expect(snap128.terraformHcl).toContain('object_size_greater_than = 131072')
      expect(snap128.terraformHcl).toContain('id     = "existing-expire-365"')
      expect(snap128.terraformHcl).toContain('expiration { days = 365 }')
      expect(snap128.terraformHcl).not.toContain('# Adds filter')

      // 2. add_abort_mpu_7d MUST preserve BOTH existing lifecycle rules + add 7-day abort rule
      const snapMpu = await previewSafeFix(driver, '123-prod', 'add_abort_mpu_7d')
      expect(snapMpu.terraformHcl).toContain('id     = "existing-ia-no-minsize"')
      expect(snapMpu.terraformHcl).toContain('id     = "existing-expire-365"')
      expect(snapMpu.terraformHcl).toContain('id     = "sagent-abort-incomplete-mpu-7d"')
      expect(snapMpu.terraformHcl).toContain('days_after_initiation = 7')

      // 3. abort_stale_multiparts MUST NOT mutate or append lifecycle rules, and rollback MUST fail clearly as irreversible
      const snapAbortOnly = await previewSafeFix(driver, '123-prod', 'abort_stale_multiparts')
      expect(snapAbortOnly.terraformHcl).not.toContain('sagent-abort-incomplete-mpu-7d')
      await applySafeFix(driver, snapAbortOnly.id)
      expect(lifecyclePutCount).toBe(0)
      await expect(rollbackUnifiedSnapshot(snapAbortOnly.id, driver)).rejects.toThrow(
        /cannot be restored/i,
      )

      // 3b. HCL2 template escaping for AWS IAM policy variables (${aws:username} -> $${aws:username})
      existingGov.policy = {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowPublic',
            Effect: 'Allow',
            Principal: '*',
            Action: 's3:GetObject',
            Resource: 'arn:aws:s3:::123-prod/*',
          },
          {
            Sid: 'UserHome',
            Effect: 'Allow',
            Principal: { AWS: 'arn:aws:iam::111111111111:root' },
            Action: 's3:GetObject',
            Resource: `arn:aws:s3:::123-prod/home/${'$'}{aws:username}/*`,
          },
        ],
      }
      const snapPolicy = await previewSafeFix(driver, '123-prod', 'remove_public_policy_wildcard')
      expect(snapPolicy.terraformHcl).toContain('$${aws:username}')
      expect(snapPolicy.terraformHcl).not.toMatch(/(?<!\$)\$\{aws:username\}/)

      // 4. add_noncurrent_expire_90d MUST preserve BOTH existing lifecycle rules + add 90d rule
      const snapVer = await previewSafeFix(driver, '123-prod', 'add_noncurrent_expire_90d')
      expect(snapVer.terraformHcl).toContain('id     = "existing-ia-no-minsize"')
      expect(snapVer.terraformHcl).toContain('id     = "existing-expire-365"')
      expect(snapVer.terraformHcl).toContain('id     = "sagent-expire-noncurrent-90d"')
      expect(snapVer.terraformHcl).toContain('noncurrent_days = 90')

      // 5. apply_cors_rule MUST preserve existing CORS rules, emit expose_headers, and NOT fabricate allowed_headers/max_age_seconds
      const snapCors = await previewSafeFix(driver, '123-prod', 'apply_cors_rule', {
        corsRule: {
          allowedOrigins: ['https://new.example.com'],
          allowedMethods: ['GET', 'HEAD'],
          exposeHeaders: ['x-custom-hdr'],
        },
      })
      expect(snapCors.terraformHcl).toContain('https://existing.example.com')
      expect(snapCors.terraformHcl).toContain('expose_headers  = ["ETag","x-amz-request-id"]')
      expect(snapCors.terraformHcl).toContain('https://new.example.com')
      expect(snapCors.terraformHcl).toContain('expose_headers  = ["x-custom-hdr"]')
      expect(snapCors.terraformHcl).not.toContain('allowed_headers')
      expect(snapCors.terraformHcl).not.toContain('max_age_seconds')
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Unified SnapshotStore: legacy snap_* and ops_* share count, listing, detail GET, Action Card preview, and Agent/HTTP rollback', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v60-snap-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    clearDriverCache()

    let livePolicy: string | null = null
    const mockS3 = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.searchParams.has('policy')) {
        if (req.method === 'GET') {
          if (!livePolicy) {
            res.writeHead(404, { 'content-type': 'application/xml' })
            res.end('<Error><Code>NoSuchBucketPolicy</Code></Error>')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(livePolicy)
          return
        }
        if (req.method === 'PUT') {
          const chunks: Buffer[] = []
          req.on('data', (c) => chunks.push(Buffer.from(c)))
          req.on('end', () => {
            livePolicy = Buffer.concat(chunks).toString('utf8')
            res.writeHead(204)
            res.end()
          })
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
    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const s3Port = (mockS3.address() as { port: number }).port

    upsertStorageProfile({
      name: 'local-raw',
      provider: 's3-compatible',
      endpoint: `http://127.0.0.1:${s3Port}`,
      region: 'us-east-1',
      accessKeyId: 'AKIA_TEST_LOCAL',
      secretAccessKey: 'SECRET_TEST_LOCAL',
      pathStyle: true,
      defaultBucket: 'raw-bkt',
    })

    const web = await startWebServer({ cwd: tmpHome, port: 0 })
    const base = web.url
    const authHeaders = {
      authorization: `Bearer ${web.token}`,
      'content-type': 'application/json',
    }

    try {
      // 1. Raw propose_bucket_change preview (export_terraform_only: true) MUST emit Action Card + be visible in unified API
      const tools = buildCoreTools({
        cwd: tmpHome,
        gate: new PermissionGate('yolo', tmpHome),
      })
      const rawPreviewStr = (await tools.propose_bucket_change!.execute!(
        {
          bucket: 'raw-bkt',
          profile: 'local-raw',
          kind: 'policy',
          proposed: {
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'ReadOnlyApp',
                Effect: 'Allow',
                Principal: { AWS: 'arn:aws:iam::123456789012:role/app' },
                Action: 's3:GetObject',
                Resource: 'arn:aws:s3:::raw-bkt/*',
              },
            ],
          },
          export_terraform_only: true,
        },
        { toolCallId: 'tc_raw_prev', messages: [] },
      )) as string
      const rawPreview = JSON.parse(rawPreviewStr) as {
        snapshotId: string
        connectionId: string
        diff: string
        terraformHcl: string
      }
      expect(rawPreview.snapshotId).toMatch(/^snap_/)
      expect(rawPreview.connectionId).toBe('local-raw')

      const cards = extractActionCardsFromToolResult(
        'tc_raw_prev',
        'propose_bucket_change',
        { bucket: 'raw-bkt', kind: 'policy', export_terraform_only: true },
        rawPreview,
      )
      expect(cards.length).toBe(1)
      expect(cards[0]?.kind).toBe('safe_fix')
      if (cards[0]?.kind === 'safe_fix') {
        expect(cards[0].snapshotId).toBe(rawPreview.snapshotId)
        expect(cards[0].diff).toBeTruthy()
        expect(cards[0].terraformHcl).toContain('aws_s3_bucket_policy')
      }

      // 2. HTTP /api/state count === /api/ops/snapshots opsSnapshots.length AND /api/ops/snapshots/:id returns 200 for snap_*
      const stateRes = (await (
        await fetch(`${base}/api/state`, { headers: authHeaders })
      ).json()) as {
        snapshotsCount: number
      }
      const listRes = (await (
        await fetch(`${base}/api/ops/snapshots`, { headers: authHeaders })
      ).json()) as { opsSnapshots: Array<{ id: string }> }
      expect(stateRes.snapshotsCount).toBe(listRes.opsSnapshots.length)
      expect(listRes.opsSnapshots.some((s) => s.id === rawPreview.snapshotId)).toBe(true)

      const detailRes = await fetch(
        `${base}/api/ops/snapshots/${encodeURIComponent(rawPreview.snapshotId)}`,
        { headers: authHeaders },
      )
      expect(detailRes.status).toBe(200)
      const detailJson = (await detailRes.json()) as {
        snapshot: { id: string; terraformHcl: string }
      }
      expect(detailJson.snapshot.id).toBe(rawPreview.snapshotId)

      // 3. Unapplied snap_* rollback MUST be rejected with 409 (not blindly execute live DELETE!)
      const unappliedRb = await fetch(
        `${base}/api/ops/snapshots/${encodeURIComponent(rawPreview.snapshotId)}/rollback`,
        { method: 'POST', headers: authHeaders, body: JSON.stringify({}) },
      )
      expect(unappliedRb.status).toBe(409)

      // 3b. Cross-connection sandbox bypass MUST be blocked with 403 on legacy snap_* apply!
      const wrongConnApply = await fetch(`${base}/api/ops/fix/apply`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ snapshotId: rawPreview.snapshotId, conn: 'sandbox' }),
      })
      expect(wrongConnApply.status).toBe(403)

      // 4. Apply snap_* via unified /api/ops/fix/apply, then preview & execute rollback via Agent tool!
      const applyRes = await fetch(`${base}/api/ops/fix/apply`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ snapshotId: rawPreview.snapshotId }),
      })
      expect(applyRes.status).toBe(200)
      expect(livePolicy).toContain('ReadOnlyApp')

      // Wrong connection on rollback MUST also fail with 403 (no sandbox bypass!)
      const wrongConnRb = await fetch(
        `${base}/api/ops/snapshots/${encodeURIComponent(rawPreview.snapshotId)}/rollback`,
        { method: 'POST', headers: authHeaders, body: JSON.stringify({ conn: 'sandbox' }) },
      )
      expect(wrongConnRb.status).toBe(403)
      await expect(
        tools.propose_bucket_change!.execute!(
          { rollback_snapshot_id: rawPreview.snapshotId, profile: 'sandbox' },
          { toolCallId: 'tc_rb_wrong_conn', messages: [] },
        ),
      ).rejects.toThrow(/belongs to connection/i)

      const rbPreviewStr = (await tools.propose_bucket_change!.execute!(
        { rollback_snapshot_id: rawPreview.snapshotId, export_terraform_only: true },
        { toolCallId: 'tc_rb_prev', messages: [] },
      )) as string
      const rbPreview = JSON.parse(rbPreviewStr) as { status: string; terraformHcl: string }
      expect(rbPreview.status).toBe('rollback-preview')
      expect(rbPreview.terraformHcl).toContain('no bucket policy')

      const rbExecStr = (await tools.propose_bucket_change!.execute!(
        { rollback_snapshot_id: rawPreview.snapshotId },
        { toolCallId: 'tc_rb_exec', messages: [] },
      )) as string
      const rbExec = JSON.parse(rbExecStr) as { status: string; rolledBackAt?: string }
      expect(rbExec.status).toBe('rolled-back')
      expect(rbExec.rolledBackAt).toBeTruthy()
      expect(livePolicy).toBeNull()

      // 5. Double rollback MUST fail cleanly with 409
      const doubleRb = await fetch(
        `${base}/api/ops/snapshots/${encodeURIComponent(rawPreview.snapshotId)}/rollback`,
        { method: 'POST', headers: authHeaders, body: JSON.stringify({}) },
      )
      expect(doubleRb.status).toBe(409)

      // Direct helper sanity
      expect(loadUnifiedSnapshot(rawPreview.snapshotId)?.snapshot.rolledBackAt).toBeTruthy()
      expect(listUnifiedSnapshots(10).some((s) => s.id === rawPreview.snapshotId)).toBe(true)
      expect(
        previewRollbackSafeFix(loadUnifiedSnapshot(rawPreview.snapshotId)!.snapshot).diff,
      ).toBeTruthy()
      await expect(rollbackUnifiedSnapshot('nonexistent_id')).rejects.toThrow(/not found/i)
      await expect(applyBucketMutation(rawPreview.snapshotId)).rejects.toThrow(
        /already rolled back/i,
      )
      const directPlan = await proposeBucketMutation({
        bucket: 'raw-bkt',
        profileName: 'local-raw',
        kind: 'policy',
        proposed: { Version: '2012-10-17', Statement: [] },
      })
      expect(directPlan.snapshot.id).toMatch(/^snap_/)
    } finally {
      await web.close()
      await new Promise<void>((r) => mockS3.close(() => r()))
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      clearDriverCache()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Strict SQL Negative Grammar Corpus: rejects malformed SQL & multi-statement injections on both non-empty and empty datasets', async () => {
    const sampleRows = [
      { a: 1, name: 'alpha', status: 200 },
      { a: 2, name: 'beta', status: 404 },
      { a: 3, name: 'alpha', status: 200 },
    ]
    const malformedQueries = [
      'SELECT * FROM data WHERE a = ; ; DROP',
      'SELECT * FROM data WHERE a = 1; DROP TABLE users',
      'SELECT * FROM data WHERE a = unquoted_bad_token',
      'SELECT * FROM data WHERE ()',
      'SELECT * FROM data WHERE (a = 1',
      'SELECT * FROM data WHERE a = 1))',
      'SELECT * FROM data WHERE',
      'SELECT * FROM data GROUP BY',
      'SELECT * FROM data ORDER BY',
      'SELECT * FROM data ORDER BY a BOGUS; DROP',
      'SELECT * FROM data ORDER BY a DESCENDING',
      'SELECT foo bar FROM data',
      'SELECT foo; DROP FROM data',
      'SELECT * FROM data WHERE a LIKE unquoted',
      'SELECT * FROM data WHERE a IN ()',
      'SELECT * FROM data WHERE a IN (1, , 2)',
      'SELECT * FROM data WHERE a = 1 AND',
      'SELECT * FROM data WHERE OR a = 1',
      'SELECT * FROM data WHERE ???',
      'DELETE FROM data',
      'SELECT * AS alias FROM data',
      'SELECT SUM(*) FROM data',
      'SELECT *, a FROM data',
    ]

    for (const badSql of malformedQueries) {
      expect(() => executeSqlOnRows(sampleRows, ['a', 'name', 'status'], badSql), badSql).toThrow()
      expect(() => executeSqlOnRows([], [], badSql), `empty-rows: ${badSql}`).toThrow()
    }

    // Valid SQL: multiline IN, GROUP BY SELECT alias, ORDER BY COUNT(*) DESC, and maxResultRows > 200 without LIMIT
    const multiIn = executeSqlOnRows(
      sampleRows,
      ['a', 'name', 'status'],
      'SELECT name AS grp, COUNT(*) FROM data WHERE status IN (\n  200,\n  500\n) GROUP BY grp ORDER BY COUNT(*) DESC',
    )
    expect(multiIn.rows.length).toBe(1)
    expect(multiIn.rows[0]?.grp).toBe('alpha')
    expect(multiIn.rows[0]?.count_all).toBe(2)

    const manyRows = Array.from({ length: 300 }, (_, i) => ({ a: i }))
    const over200 = executeSqlOnRows(manyRows, ['a'], 'SELECT * FROM data', { maxResultRows: 250 })
    expect(over200.rows.length).toBe(250)

    // Valid SQL (including trailing single semicolon, quoted strings with semicolons, negative/decimal numbers) MUST succeed
    const okSemiInString = executeSqlOnRows(
      [{ a: '; ; DROP' }, { a: 'ok' }],
      ['a'],
      "SELECT * FROM data WHERE a = '; ; DROP';",
    )
    expect(okSemiInString.rows.length).toBe(1)

    // queryCloudObjectSql with maxResultRows caps output rows without starving scan
    const sandbox = new SandboxStorageDriver()
    const sqlCap = await queryCloudObjectSql(
      sandbox,
      'prod-datalake',
      'events/dt=2026-12-25/part-00000.parquet',
      'SELECT * FROM data',
      { maxScanRows: 500, maxResultRows: 2 },
    )
    expect(sqlCap.rows.length).toBe(2)
    expect(sqlCap.scannedRows).toBeGreaterThan(2)

    // previewObject with maxRows=1 and analyzeBucketSpace with maxObjects=5 strictly honored
    const p1 = await previewObject(
      sandbox,
      'prod-datalake',
      'events/dt=2026-12-25/part-00000.parquet',
      { maxRows: 1 },
    )
    expect(p1.kind === 'parquet' && p1.rows.length).toBe(1)

    const sp5 = await analyzeBucketSpace(sandbox, 'prod-datalake', { maxObjects: 5 })
    expect(sp5.scannedObjects).toBeLessThanOrEqual(5)
    expect(sp5.truncated).toBe(true)

    const invs = await discoverBucketInventories(sandbox, 'prod-datalake')
    expect(invs.length).toBeGreaterThan(0)
    const inv5 = await analyzeBucketInventory(sandbox, 'prod-datalake', invs[0]!.manifestKey, {
      maxRows: 5,
    })
    expect(inv5.scannedObjects).toBeLessThanOrEqual(5)
  })

  it('Shared searchBucketObjects & inspect_storage(search): exact-boundary limit+1 lookahead never falsely flags truncated', async () => {
    const mockDriver = {
      id: 'mock-search',
      provider: 'aws',
      listObjects: async (): Promise<ListObjectsResult> => ({
        bucket: 'bkt',
        prefix: '',
        folders: [],
        objects: [
          { key: 'dir/', name: 'dir/', isFolder: true, size: 0 },
          { key: 'logs/a.txt', name: 'logs/a.txt', isFolder: false, size: 10 },
          {
            key: 'needle/only-match.parquet',
            name: 'needle/only-match.parquet',
            isFolder: false,
            size: 20,
          },
          { key: 'logs/b.txt', name: 'logs/b.txt', isFolder: false, size: 10 },
          { key: 'logs/c.txt', name: 'logs/c.txt', isFolder: false, size: 10 },
        ],
        truncated: false,
      }),
    } as unknown as StorageDriver

    // 1 match in bucket + limit=1 -> truncated MUST be false!
    const exact1 = await searchBucketObjects(mockDriver, 'bkt', { query: 'only-match', limit: 1 })
    expect(exact1.objects.length).toBe(1)
    expect(exact1.truncated).toBe(false)

    // 3 matches ("logs/") + limit=2 -> truncated MUST be true!
    const over2 = await searchBucketObjects(mockDriver, 'bkt', { query: 'logs/', limit: 2 })
    expect(over2.objects.length).toBe(2)
    expect(over2.truncated).toBe(true)

    // 3 matches ("logs/") + limit=3 -> truncated MUST be false!
    const exact3 = await searchBucketObjects(mockDriver, 'bkt', { query: 'logs/', limit: 3 })
    expect(exact3.objects.length).toBe(3)
    expect(exact3.truncated).toBe(false)

    // Real inspect_storage(search) on sandbox: unique key with limit=1 -> truncated: false!
    const tools = buildCoreTools({
      cwd: tmpdir(),
      gate: new PermissionGate('plan', tmpdir()),
    })
    const res1 = JSON.parse(
      (await tools.inspect_storage!.execute!(
        {
          operation: 'search',
          profile: 'sandbox',
          target: 'prod-datalake',
          params: { query: 'storage-cost-summary.csv' },
          limit: 1,
        },
        { toolCallId: 'tc_search_1', messages: [] },
      )) as string,
    ) as { matchesCount: number; truncated: boolean }
    expect(res1.matchesCount).toBe(1)
    expect(res1.truncated).toBe(false)
  })

  it('Canonical Lifecycle Filter HCL: preserves Tag / ObjectSizeLessThan / And filters verbatim and fails closed on unsupported provider filter keys', () => {
    // 1. Single Tag filter MUST emit filter { tag { ... } }, never empty prefix = ""
    const tagHcl = renderBucketLifecycleHcl('tag-bkt', [
      {
        id: 'expire-tagged',
        status: 'Enabled',
        prefix: '',
        expirationDays: 30,
        raw: { Filter: { Tag: { Key: 'cleanup', Value: 'true' } } },
      },
    ])
    expect(tagHcl).toContain('tag {')
    expect(tagHcl).toContain('key   = "cleanup"')
    expect(tagHcl).toContain('value = "true"')
    expect(tagHcl).not.toContain('filter { prefix = "" }')

    // 2. Combined And filter (Prefix + ObjectSizeLessThan + Tags + minObjectSizeBytes)
    const andHcl = renderBucketLifecycleHcl('and-bkt', [
      {
        id: 'archive-scoped',
        status: 'Enabled',
        prefix: '',
        minObjectSizeBytes: 131072,
        transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
        raw: {
          Filter: {
            And: {
              Prefix: 'tmp/',
              ObjectSizeLessThan: 655360,
              Tags: [{ Key: 'env', Value: 'dev' }],
            },
          },
        },
      },
    ])
    expect(andHcl).toContain('and {')
    expect(andHcl).toContain('prefix                   = "tmp/"')
    expect(andHcl).toContain('object_size_greater_than = 131072')
    expect(andHcl).toContain('object_size_less_than    = 655360')
    expect(andHcl).toContain('"env" = "dev"')

    // 3. Unsupported provider filter key MUST fail closed (no executable resource block)
    const refusedHcl = renderBucketLifecycleHcl('custom-bkt', [
      {
        id: 'custom-predicate-rule',
        status: 'Enabled',
        prefix: '',
        expirationDays: 7,
        raw: { Filter: { CustomPredicate: 'only-cold' } },
      },
    ])
    expect(refusedHcl).toContain('# REFUSED EXECUTABLE EXPORT')
    expect(refusedHcl).toContain('CustomPredicate')
    const uncommentedResources = refusedHcl.split('\n').filter((ln) => /^\s*resource\s+"/.test(ln))
    expect(uncommentedResources).toEqual([])

    // 4. NewerNoncurrentVersions, NoncurrentVersionTransitions, Expiration.ExpiredObjectDeleteMarker, Transition.Date MUST all be preserved verbatim
    const retainedHcl = renderBucketLifecycleHcl('ver-bkt', [
      {
        id: 'keep-10-versions',
        status: 'Enabled',
        prefix: 'data/',
        noncurrentExpirationDays: 30,
        raw: {
          ID: 'keep-10-versions',
          Status: 'Enabled',
          Filter: { Prefix: 'data/' },
          Transitions: [
            { Date: new Date('2027-01-01T00:00:00.000Z'), StorageClass: 'DEEP_ARCHIVE' },
          ],
          Expiration: { ExpiredObjectDeleteMarker: true },
          NoncurrentVersionExpiration: { NoncurrentDays: 30, NewerNoncurrentVersions: 10 },
          NoncurrentVersionTransitions: [
            { NoncurrentDays: 7, NewerNoncurrentVersions: 3, StorageClass: 'GLACIER' },
          ],
        },
      },
    ])
    expect(retainedHcl).toContain('noncurrent_days           = 30')
    expect(retainedHcl).toContain('newer_noncurrent_versions = 10')
    expect(retainedHcl).toContain('noncurrent_version_transition {')
    expect(retainedHcl).toContain('noncurrent_days           = 7')
    expect(retainedHcl).toContain('newer_noncurrent_versions = 3')
    expect(retainedHcl).toContain('storage_class             = "GLACIER"')
    expect(retainedHcl).toContain('expired_object_delete_marker = true')
    expect(retainedHcl).toContain('date          = "2027-01-01T00:00:00.000Z"')
    expect(retainedHcl).not.toContain('# REFUSED EXECUTABLE EXPORT')

    // 5. Unknown provider lifecycle action field MUST fail closed
    const refusedActionHcl = renderBucketLifecycleHcl('unknown-action-bkt', [
      {
        id: 'unknown-action',
        status: 'Enabled',
        prefix: '',
        noncurrentExpirationDays: 30,
        raw: {
          NoncurrentVersionExpiration: { NoncurrentDays: 30, CustomRetentionGuard: 5 },
        },
      },
    ])
    expect(refusedActionHcl).toContain('# REFUSED EXECUTABLE EXPORT')
    expect(refusedActionHcl).toContain('NoncurrentVersionExpiration.CustomRetentionGuard')
    expect(refusedActionHcl.split('\n').filter((ln) => /^\s*resource\s+"/.test(ln))).toEqual([])
  })

  it('Ambient AWS Profile Alias Rollback: profile "prod" matches canonical connectionId "aws:prod" and round-trips rollback cleanly', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v60-alias-'))
    const prevHome = process.env.SAGENT_HOME
    const prevCreds = process.env.AWS_SHARED_CREDENTIALS_FILE
    const prevCfg = process.env.AWS_CONFIG_FILE
    process.env.SAGENT_HOME = tmpHome
    clearDriverCache()

    let livePolicy: string | null = null
    const mockS3 = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.searchParams.has('policy')) {
        if (req.method === 'GET') {
          if (!livePolicy) {
            res.writeHead(404, { 'content-type': 'application/xml' })
            res.end('<Error><Code>NoSuchBucketPolicy</Code></Error>')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(livePolicy)
          return
        }
        if (req.method === 'PUT') {
          const chunks: Buffer[] = []
          req.on('data', (c) => chunks.push(Buffer.from(c)))
          req.on('end', () => {
            livePolicy = Buffer.concat(chunks).toString('utf8')
            res.writeHead(204)
            res.end()
          })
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
    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const s3Port = (mockS3.address() as { port: number }).port

    const credsPath = join(tmpHome, 'aws_credentials')
    const cfgPath = join(tmpHome, 'aws_config')
    writeFileSync(
      credsPath,
      [
        '[prod]',
        'aws_access_key_id = AKIA_ALIAS_TEST',
        'aws_secret_access_key = SECRET_ALIAS_TEST',
      ].join('\n'),
    )
    writeFileSync(
      cfgPath,
      ['[profile prod]', 'region = us-east-1', `endpoint_url = http://127.0.0.1:${s3Port}`].join(
        '\n',
      ),
    )
    process.env.AWS_SHARED_CREDENTIALS_FILE = credsPath
    process.env.AWS_CONFIG_FILE = cfgPath

    try {
      const tools = buildCoreTools({
        cwd: tmpHome,
        gate: new PermissionGate('yolo', tmpHome),
      })

      // Propose + apply using ambient alias "prod" -> stored connectionId is canonical "aws:prod"
      const proposal = await proposeBucketMutation({
        profileName: 'prod',
        bucket: 'alias-bkt',
        kind: 'policy',
        proposed: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'AppRead',
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::123456789012:root' },
              Action: 's3:GetObject',
              Resource: 'arn:aws:s3:::alias-bkt/*',
            },
          ],
        },
      })
      const snap = proposal.snapshot
      expect(snap.profileName).toBe('aws:prod')
      await applyBucketMutation(snap.id)
      expect(livePolicy).toContain('AppRead')

      // Rollback preview passing alias "prod" MUST match canonical "aws:prod"
      const rbPrevStr = (await tools.propose_bucket_change!.execute!(
        { rollback_snapshot_id: snap.id, profile: 'prod', export_terraform_only: true },
        { toolCallId: 'tc_alias_prev', messages: [] },
      )) as string
      const rbPrev = JSON.parse(rbPrevStr) as { status: string }
      expect(rbPrev.status).toBe('rollback-preview')

      // Mismatched profile MUST still be rejected
      await expect(
        tools.propose_bucket_change!.execute!(
          { rollback_snapshot_id: snap.id, profile: 'sandbox' },
          { toolCallId: 'tc_alias_wrong', messages: [] },
        ),
      ).rejects.toThrow(/belongs to connection/i)

      // Actual rollback with alias "prod" MUST succeed and clear livePolicy
      const rbExecStr = (await tools.propose_bucket_change!.execute!(
        { rollback_snapshot_id: snap.id, profile: 'prod' },
        { toolCallId: 'tc_alias_exec', messages: [] },
      )) as string
      const rbExec = JSON.parse(rbExecStr) as { status: string }
      expect(rbExec.status).toBe('rolled-back')
      expect(livePolicy).toBeNull()
    } finally {
      mockS3.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      if (prevCreds === undefined) delete process.env.AWS_SHARED_CREDENTIALS_FILE
      else process.env.AWS_SHARED_CREDENTIALS_FILE = prevCreds
      if (prevCfg === undefined) delete process.env.AWS_CONFIG_FILE
      else process.env.AWS_CONFIG_FILE = prevCfg
      clearDriverCache()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Legacy Lifecycle XML Forward & Rollback HCL: preserves Tag / ObjectSizeLessThan / NewerNoncurrentVersions verbatim from raw XML and fails closed on unknown tags', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v60-xml-hcl-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    clearDriverCache()

    let liveLifecycleXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      '  <Rule>',
      '    <ID>tag-restricted-exp</ID>',
      '    <Filter><And><Prefix>tmp/</Prefix><ObjectSizeLessThan>65536</ObjectSizeLessThan><Tag><Key>cleanup</Key><Value>true</Value></Tag></And></Filter>',
      '    <Status>Enabled</Status>',
      '    <Expiration><Days>1</Days></Expiration>',
      '    <NoncurrentVersionExpiration><NoncurrentDays>30</NoncurrentDays><NewerNoncurrentVersions>10</NewerNoncurrentVersions></NoncurrentVersionExpiration>',
      '  </Rule>',
      '</LifecycleConfiguration>',
    ].join('')

    const mockS3 = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.searchParams.has('lifecycle')) {
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(liveLifecycleXml)
          return
        }
        if (req.method === 'PUT') {
          const chunks: Buffer[] = []
          req.on('data', (c) => chunks.push(Buffer.from(c)))
          req.on('end', () => {
            liveLifecycleXml = Buffer.concat(chunks).toString('utf8')
            res.writeHead(200)
            res.end()
          })
          return
        }
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', () => r()))
    const s3Port = (mockS3.address() as { port: number }).port

    upsertStorageProfile({
      name: 'xml-test',
      provider: 's3-compatible',
      endpoint: `http://127.0.0.1:${s3Port}`,
      region: 'us-east-1',
      accessKeyId: 'AKIA_XML',
      secretAccessKey: 'SECRET_XML',
      pathStyle: true,
    })

    try {
      // 1. Propose adding a second rule (merge: true preserves untouched raw XML rule verbatim)
      const proposal = await proposeBucketMutation({
        profileName: 'xml-test',
        bucket: 'xml-bkt',
        kind: 'lifecycle',
        proposed: [
          {
            id: 'abort-mpu-7d',
            status: 'Enabled',
            prefix: '',
            abortIncompleteMultipartDays: 7,
          },
        ],
      })

      // Forward HCL MUST preserve tag-restricted-exp's Tag, ObjectSizeLessThan, and NewerNoncurrentVersions!
      expect(proposal.terraformHcl).toContain('id     = "tag-restricted-exp"')
      expect(proposal.terraformHcl).toContain('object_size_less_than    = 65536')
      expect(proposal.terraformHcl).toContain('"cleanup" = "true"')
      expect(proposal.terraformHcl).toContain('newer_noncurrent_versions = 10')
      expect(proposal.terraformHcl).toContain('id     = "abort-mpu-7d"')

      // 2. Rollback preview from unified store MUST ALSO preserve Tag, ObjectSizeLessThan, and NewerNoncurrentVersions (NEVER bucket-wide expiration!)
      const loaded = loadUnifiedSnapshot(proposal.snapshot.id)
      expect(loaded).toBeTruthy()
      const rb = previewRollbackSafeFix(loaded!.snapshot)
      expect(rb.terraformHcl).toContain('id     = "tag-restricted-exp"')
      expect(rb.terraformHcl).toContain('object_size_less_than    = 65536')
      expect(rb.terraformHcl).toContain('"cleanup" = "true"')
      expect(rb.terraformHcl).toContain('newer_noncurrent_versions = 10')
      expect(rb.terraformHcl).not.toContain('filter { prefix = "" }')

      // 3. Unknown XML element in live bucket MUST fail closed on rollback & forward HCL export!
      liveLifecycleXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<LifecycleConfiguration>',
        '  <Rule>',
        '    <ID>custom-xml</ID>',
        '    <Filter><CustomXmlPredicate>cold-only</CustomXmlPredicate></Filter>',
        '    <Status>Enabled</Status>',
        '    <Expiration><Days>1</Days></Expiration>',
        '  </Rule>',
        '</LifecycleConfiguration>',
      ].join('')
      const propUnknown = await proposeBucketMutation({
        profileName: 'xml-test',
        bucket: 'xml-bkt',
        kind: 'lifecycle',
        proposed: [{ id: 'other-rule', status: 'Enabled', prefix: 'a/', expirationDays: 90 }],
      })
      expect(propUnknown.terraformHcl).toContain('# REFUSED EXECUTABLE EXPORT')
      expect(
        propUnknown.terraformHcl.split('\n').filter((ln) => /^\s*resource\s+"/.test(ln)),
      ).toEqual([])
      const rbUnknown = previewRollbackSafeFix(
        loadUnifiedSnapshot(propUnknown.snapshot.id)!.snapshot,
      )
      expect(rbUnknown.terraformHcl).toContain('# REFUSED EXECUTABLE EXPORT')
      expect(
        rbUnknown.terraformHcl.split('\n').filter((ln) => /^\s*resource\s+"/.test(ln)),
      ).toEqual([])

      // 4. Significant whitespace in <Prefix> </Prefix> and <Tag> values MUST be preserved verbatim (never collapsed to bucket-wide prefix = "")
      liveLifecycleXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<LifecycleConfiguration>',
        '  <Rule>',
        '    <ID>space-prefix-exp</ID>',
        '    <Filter><Prefix> </Prefix></Filter>',
        '    <Status>Enabled</Status>',
        '    <Expiration><Days>1</Days></Expiration>',
        '  </Rule>',
        '  <Rule>',
        '    <ID>space-tag-exp</ID>',
        '    <Filter><Tag><Key> env </Key><Value> dev </Value></Tag></Filter>',
        '    <Status>Enabled</Status>',
        '    <Expiration><Days>2</Days></Expiration>',
        '  </Rule>',
        '</LifecycleConfiguration>',
      ].join('')
      const propWs = await proposeBucketMutation({
        profileName: 'xml-test',
        bucket: 'xml-bkt',
        kind: 'lifecycle',
        proposed: [{ id: 'keep-other', status: 'Enabled', prefix: 'x/', expirationDays: 90 }],
      })
      expect(propWs.terraformHcl).toContain('filter { prefix = " " }')
      expect(propWs.terraformHcl).toContain('key   = " env "')
      expect(propWs.terraformHcl).toContain('value = " dev "')
      const rbWs = previewRollbackSafeFix(loadUnifiedSnapshot(propWs.snapshot.id)!.snapshot)
      expect(rbWs.terraformHcl).toContain('filter { prefix = " " }')
      expect(rbWs.terraformHcl).not.toContain('filter { prefix = "" }')
      expect(rbWs.terraformHcl).toContain('key   = " env "')
      expect(rbWs.terraformHcl).toContain('value = " dev "')

      // 5. Zero-valued ObjectSizeGreaterThan: 0 MUST be preserved (never dropped to bucket-wide filter { prefix = "" })
      const zeroSizeDirect = renderBucketLifecycleHcl('zero-size-bkt', [
        {
          id: 'nonempty-only',
          status: 'Enabled',
          prefix: '',
          minObjectSizeBytes: 0,
          expirationDays: 1,
          raw: { Filter: { ObjectSizeGreaterThan: 0 }, Expiration: { Days: 1 } },
        },
      ])
      expect(zeroSizeDirect).toContain('object_size_greater_than = 0')
      expect(zeroSizeDirect).not.toContain('filter { prefix = "" }')

      liveLifecycleXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<LifecycleConfiguration>',
        '  <Rule>',
        '    <ID>nonempty-xml</ID>',
        '    <Filter><ObjectSizeGreaterThan>0</ObjectSizeGreaterThan></Filter>',
        '    <Status>Enabled</Status>',
        '    <Expiration><Days>1</Days></Expiration>',
        '  </Rule>',
        '</LifecycleConfiguration>',
      ].join('')
      const propZero = await proposeBucketMutation({
        profileName: 'xml-test',
        bucket: 'xml-bkt',
        kind: 'lifecycle',
        proposed: [{ id: 'other', status: 'Enabled', prefix: 'y/', expirationDays: 60 }],
      })
      expect(propZero.terraformHcl).toContain('object_size_greater_than = 0')
      const rbZero = previewRollbackSafeFix(loadUnifiedSnapshot(propZero.snapshot.id)!.snapshot)
      expect(rbZero.terraformHcl).toContain('object_size_greater_than = 0')
      expect(rbZero.terraformHcl).not.toContain('filter { prefix = "" }')

      // 6. DSSE-KMS (aws:kms:dsse) MUST preserve kms_master_key_id in encryption HCL exports
      const dsseHcl = renderBucketEncryptionHcl(
        'dsse-bkt',
        {
          SSEAlgorithm: 'aws:kms:dsse',
          KMSMasterKeyID: 'arn:aws:kms:us-east-1:111111111111:key/dsse-1',
        },
        'rollback',
      )
      expect(dsseHcl).toContain('sse_algorithm = "aws:kms:dsse"')
      expect(dsseHcl).toContain(
        'kms_master_key_id = "arn:aws:kms:us-east-1:111111111111:key/dsse-1"',
      )

      // 7. CDATA containing comment/PI-like text MUST be preserved verbatim (never stripped to empty prefix = "")
      liveLifecycleXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!-- real xml comment outside cdata -->',
        '<LifecycleConfiguration>',
        '  <Rule>',
        '    <ID>cdata-comment-prefix</ID>',
        '    <Filter><Prefix><![CDATA[<!--cleanup-->]]></Prefix></Filter>',
        '    <Status>Enabled</Status>',
        '    <Expiration><Days>1</Days></Expiration>',
        '  </Rule>',
        '</LifecycleConfiguration>',
      ].join('')
      const propCdata = await proposeBucketMutation({
        profileName: 'xml-test',
        bucket: 'xml-bkt',
        kind: 'lifecycle',
        proposed: [{ id: 'other-2', status: 'Enabled', prefix: 'z/', expirationDays: 60 }],
      })
      expect(propCdata.terraformHcl).toContain('filter { prefix = "<!--cleanup-->" }')
      const rbCdata = previewRollbackSafeFix(loadUnifiedSnapshot(propCdata.snapshot.id)!.snapshot)
      expect(rbCdata.terraformHcl).toContain('filter { prefix = "<!--cleanup-->" }')
      expect(rbCdata.terraformHcl).not.toContain('filter { prefix = "" }')
    } finally {
      mockS3.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      clearDriverCache()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
