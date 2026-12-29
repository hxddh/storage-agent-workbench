/**
 * Domain Object Storage MCP Server (`sagent mcp`) powered by `@modelcontextprotocol/sdk`.
 *
 * Exposes our unified multi-cloud Object Storage engines directly to Claude Code / Cursor / Codex / OpenCode:
 *   - `storage_audit`           : Zero-LLM multi-cloud bucket security & cost scorecard
 *   - `storage_space_analytics` : 3-tier Space Lens (quick/standard/deep) + 0-LIST S3/OSS/COS Inventory
 *   - `storage_cloud_lakehouse` : Zero-download Cloud Lakehouse inspector (Delta Lake / Apache Iceberg / Lance)
 *   - `storage_object_preview`  : Range-GET Parquet/CSV/JSONL/text preview & SQL query
 *   - `storage_safe_fix_preview`: Read-only Safe Fix Diff + Terraform HCL preview (zero cloud writes)
 *   - `storage_eval_access`     : Deterministic 9-layer AWS S3 403 + KMS :root + ACL evaluator
 *   - `storage_explain_url`     : Offline Presigned URL X-Ray (expiry, STS token, signed headers)
 *   - `storage_cost_simulate`   : Deterministic 128 KiB IA / transition fee / early-deletion calculator
 *   - `lakehouse_inspect`       : Fail-closed local Iceberg Avro OCF / Delta 7d tombstone / Hudi inspector
 *   - `storage_s3_read`         : Built-in multi-cloud reader (Sandbox / AWS / R2 / OSS / COS / MinIO)
 *   - `storage_shell_read`      : Strictly read-only shell (plan mode; all writes/deletes hard-blocked)
 *   - `storage_skills`          : Progressive-disclosure Object Storage Skills
 *   - `storage_env`             : Ambient cloud CLI & profile discovery
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { getDriver } from './drivers/registry.js'
import { analyzeBucketSpace } from './engine/analytics.js'
import { analyzeBucketInventory, discoverBucketInventories } from './engine/inventory.js'
import { inspectCloudLakehouseDetailed } from './engine/lakehouse.js'
import { previewSafeFix, runDriverAudit, type SafeFixActionId } from './engine/ops.js'
import { previewObject } from './engine/preview.js'
import { queryCloudObjectSql } from './engine/sql.js'
import { APP_VERSION } from './generated/assets.js'
import { evaluateAccess } from './generated/eval-access.mjs'
import { inspectLocalTable } from './generated/inspect-table.mjs'
import { PermissionGate } from './safety/policy.js'
import { redactSecrets } from './safety/redact.js'
import { probeEnvironment } from './state/files.js'
import { listSkillSummaries, loadSkill } from './state/skills.js'
import { type StorageTier, simulateStorageTransition } from './storage/cost.js'
import { explainPresignedUrl } from './storage/presigned.js'
import { runBashCommand } from './tools/bash.js'

const textResult = (payload: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text: redactSecrets(typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)),
    },
  ],
})

const MCP_SAFE_FIX_ACTIONS = [
  'enable_bpa',
  'add_abort_mpu_7d',
  'fix_128kib_lifecycle',
  'enable_encryption_aes256',
  'remove_public_policy_wildcard',
  'add_noncurrent_expire_90d',
  'abort_stale_multiparts',
  'apply_cors_rule',
] as const

export function createMcpServer(cwd: string): McpServer {
  const server = new McpServer({
    name: 'storage-agent',
    version: APP_VERSION,
  })
  const readOnlyGate = new PermissionGate('plan', cwd)

  server.registerTool(
    'storage_audit',
    {
      description:
        'Run deterministic multi-cloud security & cost audit across Sandbox/AWS/R2/OSS/COS/MinIO buckets (BPA, public policies, encryption, ObjectWriter ACL, incomplete multiparts, 128 KiB IA traps).',
      inputSchema: {
        profile: z.string().optional().describe('Connection ID / storage profile name'),
        bucket: z.string().optional().describe('Optional single bucket name'),
      },
    },
    async ({ profile, bucket }) => {
      const driver = getDriver(profile)
      return textResult(await runDriverAudit(driver, bucket || undefined))
    },
  )

  server.registerTool(
    'storage_space_analytics',
    {
      description:
        '3-tier cost-aware Space Lens (quick/standard/deep stratified sampling) and 0-LIST S3/OSS/COS Inventory discovery & offline analysis.',
      inputSchema: {
        action: z.enum(['space', 'inventory_discover', 'inventory_analyze']).optional(),
        profile: z.string().optional().describe('Connection ID / storage profile name'),
        bucket: z.string().describe('Target bucket name'),
        prefix: z.string().optional(),
        mode: z.enum(['quick', 'standard', 'deep']).optional(),
        manifestKey: z.string().optional().describe('Required for inventory_analyze'),
        inventoryBucket: z.string().optional(),
        maxObjects: z.number().int().min(10).max(20000).optional(),
      },
    },
    async ({ action, profile, bucket, prefix, mode, manifestKey, inventoryBucket, maxObjects }) => {
      const driver = getDriver(profile)
      const op = action || 'space'
      if (op === 'inventory_discover') {
        return textResult({ bucket, inventories: await discoverBucketInventories(driver, bucket) })
      }
      if (op === 'inventory_analyze') {
        if (!manifestKey?.trim()) throw new Error('manifestKey is required for inventory_analyze')
        return textResult(
          await analyzeBucketInventory(driver, bucket, manifestKey.trim(), {
            inventoryBucket,
            prefix,
            maxRows: maxObjects,
          }),
        )
      }
      return textResult(
        await analyzeBucketSpace(driver, bucket, {
          prefix,
          mode: mode || 'quick',
          ...(maxObjects !== undefined ? { maxObjects } : {}),
        }),
      )
    },
  )

  server.registerTool(
    'storage_cloud_lakehouse',
    {
      description:
        'Zero-download Cloud Lakehouse & AI table inspector for Delta Lake, Apache Iceberg, and Lance (multimodal blobs, vector/scalar indices, snapshots, small files, orphan risk, API cost).',
      inputSchema: {
        profile: z.string().optional().describe('Connection ID / storage profile name'),
        bucket: z.string().describe('Target bucket name'),
        prefix: z.string().optional().describe('Optional table or folder prefix'),
      },
    },
    async ({ profile, bucket, prefix }) => {
      const driver = getDriver(profile)
      return textResult(await inspectCloudLakehouseDetailed(driver, bucket, prefix || ''))
    },
  )

  server.registerTool(
    'storage_object_preview',
    {
      description:
        'Zero-download Range-GET object preview (Parquet/CSV/JSONL/JSON/text) or in-process SQL query (`SELECT / WHERE / GROUP BY / ORDER BY / LIMIT`) on cloud objects.',
      inputSchema: {
        profile: z.string().optional().describe('Connection ID / storage profile name'),
        bucket: z.string().describe('Target bucket name'),
        key: z.string().describe('Target object key'),
        sql: z.string().optional().describe('Optional SQL query to run against Parquet/CSV/JSONL'),
        maxRows: z.number().int().min(1).max(5000).optional(),
      },
    },
    async ({ profile, bucket, key, sql, maxRows }) => {
      const driver = getDriver(profile)
      if (sql?.trim()) {
        return textResult(
          await queryCloudObjectSql(driver, bucket, key, sql.trim(), {
            maxScanRows: 5000,
            ...(maxRows !== undefined ? { maxResultRows: maxRows } : {}),
          }),
        )
      }
      return textResult(await previewObject(driver, bucket, key, { maxRows: maxRows ?? 50 }))
    },
  )

  server.registerTool(
    'storage_safe_fix_preview',
    {
      description:
        'Read-only Safe Fix preview across Sandbox/AWS/OSS/COS/R2/MinIO: captures current state, computes proposed remediation + Terraform HCL without writing to the cloud.',
      inputSchema: {
        profile: z.string().optional().describe('Connection ID / storage profile name'),
        bucket: z.string().describe('Target bucket name'),
        actionId: z.enum(MCP_SAFE_FIX_ACTIONS),
      },
    },
    async ({ profile, bucket, actionId }) => {
      const driver = getDriver(profile)
      return textResult(await previewSafeFix(driver, bucket, actionId as SafeFixActionId))
    },
  )

  server.registerTool(
    'storage_eval_access',
    {
      description:
        'Deterministic 9-layer AWS S3 403 AccessDenied evaluator (SCP, VPCe, Permission Boundary, Session Policy, Account+Bucket BPA, Bucket Policy, ObjectWriter ACL, IAM Identity, KMS :root delegation).',
      inputSchema: {
        request: z.record(z.string(), z.unknown()),
        state: z.record(z.string(), z.unknown()),
      },
    },
    async ({ request, state }) => textResult(evaluateAccess(request, state)),
  )

  server.registerTool(
    'storage_explain_url',
    {
      description:
        'Offline Presigned URL X-Ray for AWS S3 / R2 / OSS / COS / GCS: diagnoses expiration, missing STS X-Amz-Security-Token, region mismatch, and required X-Amz-SignedHeaders.',
      inputSchema: {
        url: z.string().describe('Presigned URL to diagnose'),
      },
    },
    async ({ url }) => textResult(explainPresignedUrl(url)),
  )

  server.registerTool(
    'storage_cost_simulate',
    {
      description:
        'Deterministic object storage tier transition math: calculates 128 KiB minimum billable size amplification, transition PUT fees, payback months, and early-deletion traps.',
      inputSchema: {
        objectCount: z.number().int().min(1),
        avgObjectBytes: z.number().min(1),
        fromTier: z.string().optional(),
        toTier: z.string(),
        expectedRetentionDays: z.number().optional(),
      },
    },
    async ({ objectCount, avgObjectBytes, fromTier, toTier, expectedRetentionDays }) =>
      textResult(
        simulateStorageTransition({
          objectCount,
          avgObjectBytes,
          fromTier: (fromTier as StorageTier) || 'STANDARD',
          toTier: toTier as StorageTier,
          expectedRetentionDays,
        }),
      ),
  )

  server.registerTool(
    'lakehouse_inspect',
    {
      description:
        'Fail-closed Apache Iceberg (Avro OCF), Delta Lake (7-day tombstone protection), and Apache Hudi local table metadata & orphan inspector.',
      inputSchema: {
        format: z.enum(['delta', 'iceberg', 'hudi']),
        dir: z.string().describe('Local mirrored table directory'),
        retentionDays: z.number().optional(),
      },
    },
    async ({ format, dir, retentionDays }) =>
      textResult(
        inspectLocalTable(format, dir, {
          retentionMs: (retentionDays ?? 7) * 864e5,
        }),
      ),
  )

  server.registerTool(
    'storage_s3_read',
    {
      description:
        'Built-in zero-CLI read-only multi-cloud reader (Sandbox, AWS S3, Cloudflare R2, Aliyun OSS, Tencent COS, MinIO).',
      inputSchema: {
        action: z.enum(['ls', 'stat', 'head', 'inspect-bucket']),
        target: z.string().optional().describe('s3://bucket/prefix or bucket name'),
        profile: z.string().optional(),
        limit: z.number().int().min(1).max(10000).optional(),
      },
    },
    async ({ action, target, profile, limit }) => {
      const driver = getDriver(profile)
      const clean = (target || '').replace(/^(s3|oss|cos):\/\//i, '')
      const slash = clean.indexOf('/')
      const bucket = slash >= 0 ? clean.slice(0, slash) : clean
      const keyOrPrefix = slash >= 0 ? clean.slice(slash + 1) : ''
      if (action === 'ls') {
        if (!bucket) return textResult(await driver.listBuckets())
        return textResult(
          await driver.listObjects(bucket, { prefix: keyOrPrefix, maxKeys: limit ?? 500 }),
        )
      }
      if (action === 'stat') return textResult(await driver.statObject(bucket, keyOrPrefix))
      if (action === 'head') {
        return textResult(
          await previewObject(driver, bucket, keyOrPrefix, {
            maxRows: Math.min(5000, limit ?? 50),
          }),
        )
      }
      return textResult(await driver.getBucketGovernance(bucket || driver.defaultBucket || ''))
    },
  )

  server.registerTool(
    'storage_shell_read',
    {
      description:
        'Run a strictly read-only object storage CLI or DuckDB command. All write/destructive commands and credential paths are hard-blocked.',
      inputSchema: {
        command: z.string().describe('Read-only shell command'),
      },
    },
    async ({ command }) => {
      const res = await runBashCommand({ command, cwd, gate: readOnlyGate })
      return textResult(`exit_code=${res.exitCode ?? 'null'}\n${res.output}`)
    },
  )

  server.registerTool(
    'storage_skills',
    {
      description: 'List or load expert Object Storage domain skills (SKILL.md).',
      inputSchema: { name: z.string().optional() },
    },
    async ({ name }) => {
      if (!name?.trim()) return textResult(listSkillSummaries(cwd))
      const sk = loadSkill(cwd, name.trim())
      if (!sk) return textResult(`Skill "${name}" not found.`)
      return textResult(`# ${sk.name}\n${sk.description}\n\n${sk.body}`)
    },
  )

  server.registerTool(
    'storage_env',
    {
      description: 'Inspect detected cloud CLIs, ambient profiles, and sagent storage profiles.',
      inputSchema: {},
    },
    async () => textResult(probeEnvironment(cwd)),
  )

  return server
}

export async function startMcpServer(cwd: string): Promise<void> {
  const server = createMcpServer(cwd)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
