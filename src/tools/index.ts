/**
 * Orthogonal Agent Primitives (Engine = Agent = MCP Single Source of Truth):
 *   1. inspect_storage        — Direct in-process multi-cloud read engine (audit/ls/stat/preview/sql/space/inventory/lakehouse+lance/search/deleted/cors/presign/url/cost/eval_access/transfers/snapshots)
 *   2. propose_bucket_change  — Safe Mutation Protocol (all 8 multi-cloud Safe Fixes + rollback + raw policy/lifecycle/BPA/encryption with Diff, HCL & snapshots)
 *   3. execute_storage_action — Gated object actions (Time-Travel Undelete, Cross-Cloud Copy, Prefix Sync, Batch Storage Class)
 *   4. bash                   — Real shell execution (aws/gcloud/az/rclone/mc/duckdb/python/terraform)
 *   5. read_file              — Read file lines (symlink-safe credential boundary)
 *   6. write_file             — Create/overwrite files (gated)
 *   7. edit_file              — Exact search-replace edits (gated)
 *   8. load_skill             — Progressive-disclosure Object Storage Skills + bundled scripts
 *   9. spawn_agent            — Dynamic parallel subagent delegation (root turns only)
 */
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { getDriver } from '../drivers/registry.js'
import type { CorsRule } from '../drivers/types.js'
import { analyzeBucketSpace } from '../engine/analytics.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../engine/inventory.js'
import { inspectCloudLakehouseDetailed } from '../engine/lakehouse.js'
import {
  applySafeFix,
  listOpsSnapshots,
  listUnifiedSnapshots,
  loadUnifiedSnapshot,
  previewRollbackSafeFix,
  previewSafeFix,
  probeCors,
  restoreDeletedObjects,
  rollbackUnifiedSnapshot,
  runDriverAudit,
  type SafeFixActionId,
  scanDeletedObjects,
} from '../engine/ops.js'
import { previewObject } from '../engine/preview.js'
import { searchBucketObjects } from '../engine/search.js'
import { queryCloudObjectSql } from '../engine/sql.js'
import { transferManager } from '../engine/transfers.js'
import { evaluateAccess } from '../generated/eval-access.mjs'
import { inspectLocalTable } from '../generated/inspect-table.mjs'
import type { PermissionGate } from '../safety/policy.js'
import { redactSecrets } from '../safety/redact.js'
import { listSkillSummaries, loadSkill } from '../state/skills.js'
import { type StorageTier, simulateStorageTransition } from '../storage/cost.js'
import { applyBucketMutation, listSnapshots, proposeBucketMutation } from '../storage/mutate.js'
import { explainPresignedUrl } from '../storage/presigned.js'
import { runBashCommand } from './bash.js'
import { execEditFile, execReadFile, execWriteFile } from './files.js'

const SAFE_FIX_ACTION_IDS = [
  'enable_bpa',
  'add_abort_mpu_7d',
  'fix_128kib_lifecycle',
  'enable_encryption_aes256',
  'remove_public_policy_wildcard',
  'add_noncurrent_expire_90d',
  'abort_stale_multiparts',
  'apply_cors_rule',
] as const

export interface ToolRuntimeContext {
  cwd: string
  gate: PermissionGate
  signal?: AbortSignal
  isSubagent?: boolean
  onBashOutput?: (callId: string, chunk: string) => void
  onMutationApplied?: (info: { connectionId?: string; bucket?: string; kind: string }) => void
  onSpawnSubagent?: (task: {
    role: string
    prompt: string
    allowWrites?: boolean
  }) => Promise<string>
  extraTools?: ToolSet
}

export function buildCoreTools(ctx: ToolRuntimeContext): ToolSet {
  const tools: ToolSet = {
    inspect_storage: tool({
      description:
        'Fast, zero-subprocess multi-cloud Object Storage engine backed by official AWS S3, Aliyun OSS, Tencent COS, R2/MinIO, and Sandbox SDKs. Supports: audit, ls, search (recursive substring), stat, preview (zero-download Range Parquet/CSV/JSONL/text), sql_query (SELECT/WHERE/GROUP BY SQL on cloud Parquet/CSV/JSONL), space_analytics (quick/standard/deep 3-tier treemap & 128KiB trap), inventory_discover & inventory_analyze (0-LIST S3/OSS/COS Inventory), lakehouse (cloud Delta/Iceberg/Lance + API cost), deleted (Delete Markers for undelete), cors_probe, presign, explain_url, cost, eval_access, inspect_table, transfers_list, snapshots.',
      inputSchema: z.object({
        operation: z.enum([
          'audit',
          'ls',
          'search',
          'stat',
          'head',
          'preview',
          'sql_query',
          'inspect_bucket',
          'space_analytics',
          'inventory_discover',
          'inventory_analyze',
          'lakehouse',
          'deleted',
          'cors_probe',
          'presign',
          'explain_url',
          'cost',
          'eval_access',
          'inspect_table',
          'transfers_list',
          'snapshots',
        ]),
        target: z
          .string()
          .optional()
          .describe('Bucket name, s3://bucket/key, bucket/prefix, URL, or local dir'),
        profile: z
          .string()
          .optional()
          .describe('Connection ID (e.g. sandbox, prod-oss, aws-default)'),
        limit: z.number().int().min(1).max(20000).optional(),
        params: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Structured params: {bucket, key, prefix, query, sql, mode ("quick"|"standard"|"deep"), manifestKey, inventoryBucket, expiresInSeconds, origin, method, objectCount, avgObjectBytes, fromTier, toTier, request, state, format}',
          ),
      }),
      execute: async ({ operation, target, profile, limit, params }) => {
        const p = params || {}
        const parseTarget = () => {
          const clean = (target || '').replace(/^(s3|oss|cos):\/\//i, '')
          const slash = clean.indexOf('/')
          const bucket = String(p.bucket || (slash >= 0 ? clean.slice(0, slash) : clean) || '')
          const keyOrPrefix = String(
            p.key ?? p.prefix ?? (slash >= 0 ? clean.slice(slash + 1) : ''),
          )
          return { bucket, keyOrPrefix }
        }
        let out: unknown
        if (operation === 'audit') {
          const driver = getDriver(profile)
          const { bucket } = parseTarget()
          out = await runDriverAudit(driver, bucket || undefined)
        } else if (operation === 'ls') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          if (!bucket) out = await driver.listBuckets()
          else
            out = await driver.listObjects(bucket, { prefix: keyOrPrefix, maxKeys: limit ?? 200 })
        } else if (operation === 'search') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          const q = String(p.query || p.q || '').trim()
          if (!bucket) throw new Error('bucket is required for search')
          if (!q) throw new Error('params.query is required for search')
          const res = await searchBucketObjects(driver, bucket, {
            prefix: keyOrPrefix,
            query: q,
            limit: Math.min(200, Math.max(1, limit ?? 100)),
            maxPages: 20,
            maxScan: 20_000,
            signal: ctx.signal,
          })
          out = {
            bucket: res.bucket,
            prefix: res.prefix,
            query: res.query.toLowerCase(),
            matchesCount: res.objects.length,
            scannedObjects: res.scanned,
            truncated: res.truncated,
            objects: res.objects.map((obj) => ({
              key: obj.key,
              size: obj.size,
              lastModified: obj.lastModified,
              storageClass: obj.storageClass,
            })),
          }
        } else if (operation === 'stat') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          out = await driver.statObject(bucket, keyOrPrefix)
        } else if (operation === 'head' || operation === 'preview') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          out = await previewObject(driver, bucket, keyOrPrefix, {
            maxRows: Math.min(5000, limit ?? 50),
          })
        } else if (operation === 'sql_query') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          const sql = String(p.sql || 'SELECT * FROM data LIMIT 50')
          const res = await queryCloudObjectSql(driver, bucket, keyOrPrefix, sql, {
            maxScanRows: 5000,
            ...(limit !== undefined ? { maxResultRows: limit } : {}),
          })
          out = { ...res, connectionId: driver.id }
        } else if (operation === 'inspect_bucket') {
          const driver = getDriver(profile)
          const { bucket } = parseTarget()
          out = await driver.getBucketGovernance(bucket || driver.defaultBucket || '')
        } else if (operation === 'space_analytics') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          const modeRaw = typeof p.mode === 'string' ? p.mode.toLowerCase() : 'quick'
          const mode: 'quick' | 'standard' | 'deep' =
            modeRaw === 'standard' || modeRaw === 'deep' ? modeRaw : 'quick'
          const res = await analyzeBucketSpace(driver, bucket, {
            prefix: keyOrPrefix,
            mode,
            ...(limit !== undefined ? { maxObjects: limit } : {}),
            signal: ctx.signal,
          })
          out = { ...res, connectionId: driver.id }
        } else if (operation === 'inventory_discover') {
          const driver = getDriver(profile)
          const { bucket } = parseTarget()
          if (!bucket) throw new Error('bucket is required for inventory_discover')
          out = {
            bucket,
            connectionId: driver.id,
            inventories: await discoverBucketInventories(driver, bucket, ctx.signal),
          }
        } else if (operation === 'inventory_analyze') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          const manifestKey = String(p.manifestKey || p.key || '').trim()
          if (!bucket || !manifestKey) {
            throw new Error('bucket and params.manifestKey are required for inventory_analyze')
          }
          const res = await analyzeBucketInventory(driver, bucket, manifestKey, {
            inventoryBucket:
              typeof p.inventoryBucket === 'string' && p.inventoryBucket.trim()
                ? p.inventoryBucket.trim()
                : undefined,
            prefix:
              typeof p.prefix === 'string'
                ? p.prefix
                : keyOrPrefix && keyOrPrefix !== manifestKey
                  ? keyOrPrefix
                  : '',
            maxRows: limit,
            signal: ctx.signal,
          })
          out = { ...res, connectionId: driver.id }
        } else if (operation === 'lakehouse') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          const res = await inspectCloudLakehouseDetailed(driver, bucket, keyOrPrefix, {
            signal: ctx.signal,
          })
          out = { ...res, connectionId: driver.id }
        } else if (operation === 'deleted') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          out = await scanDeletedObjects(driver, bucket, keyOrPrefix)
        } else if (operation === 'cors_probe') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          out = await probeCors(driver, bucket, {
            url: typeof p.url === 'string' ? p.url : undefined,
            key: keyOrPrefix,
            origin: String(p.origin || 'https://app.example.com'),
            method: String(p.method || 'GET'),
          })
        } else if (operation === 'presign') {
          const driver = getDriver(profile)
          const { bucket, keyOrPrefix } = parseTarget()
          if (!bucket || !keyOrPrefix) throw new Error('bucket and key are required for presign')
          const requestedMethod = String(p.method || 'GET').toUpperCase()
          if (requestedMethod !== 'GET') {
            throw new Error(
              'inspect_storage(presign) is strictly read-only (GET only). Write/PUT presigned URLs are not permitted.',
            )
          }
          const rawExp = Number(p.expiresInSeconds ?? 3600)
          const expiresInSeconds = Number.isFinite(rawExp)
            ? Math.max(60, Math.min(86400, Math.trunc(rawExp)))
            : 3600
          const url = await driver.getPresignedUrl(bucket, keyOrPrefix, expiresInSeconds, 'GET')
          // Return the intentionally generated GET presigned URL without mangling X-Amz-Signature query params.
          return JSON.stringify(
            {
              bucket: redactSecrets(bucket),
              key: redactSecrets(keyOrPrefix),
              method: 'GET',
              expiresInSeconds,
              url,
            },
            null,
            2,
          )
        } else if (operation === 'explain_url') {
          out = explainPresignedUrl(target || '')
        } else if (operation === 'cost') {
          out = simulateStorageTransition({
            objectCount: Number(p.objectCount ?? 1),
            avgObjectBytes: Number(p.avgObjectBytes ?? 1024),
            fromTier: ((p.fromTier as string) || 'STANDARD') as StorageTier,
            toTier: ((p.toTier as string) || 'STANDARD_IA') as StorageTier,
            expectedRetentionDays:
              p.expectedRetentionDays !== undefined ? Number(p.expectedRetentionDays) : undefined,
          })
        } else if (operation === 'eval_access') {
          out = evaluateAccess(
            (p.request as Record<string, unknown>) || {},
            (p.state as Record<string, unknown>) || {},
          )
        } else if (operation === 'inspect_table') {
          const fmt = String(p.format || 'delta') as 'delta' | 'iceberg' | 'hudi'
          out = inspectLocalTable(fmt, target || ctx.cwd, {
            retentionMs: Number(p.retentionDays ?? 7) * 864e5,
          })
        } else if (operation === 'transfers_list') {
          out = { jobs: transferManager.listJobs(Math.min(50, limit ?? 20)) }
        } else {
          const cap = Math.min(100, limit ?? 20)
          out = {
            snapshots: listUnifiedSnapshots(cap),
            opsSnapshots: listOpsSnapshots(cap),
            legacySnapshots: listSnapshots(cap),
          }
        }
        return redactSecrets(JSON.stringify(out, null, 2))
      },
    }),

    bash: tool({
      description:
        'Execute a shell command in the working directory. Use this for aws/gcloud/az/rclone/mc CLIs, DuckDB SQL (`duckdb -c "..."`), terraform plan, rg, jq, and pipelines. Read-only commands auto-run; writes/deletes require human approval.',
      inputSchema: z.object({
        command: z.string().describe('Shell command to execute'),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(600_000)
          .optional()
          .describe('Optional timeout in ms (default 120000)'),
      }),
      execute: async ({ command, timeout_ms }, opts) => {
        const res = await runBashCommand({
          command,
          cwd: ctx.cwd,
          gate: ctx.gate,
          timeoutMs: timeout_ms,
          signal: opts.abortSignal ?? ctx.signal,
          onOutput: (chunk) => ctx.onBashOutput?.(opts.toolCallId, chunk),
        })
        return `exit_code=${res.exitCode ?? 'null'}\n${res.output}`
      },
    }),

    propose_bucket_change: tool({
      description:
        'Unified Safe Mutation Protocol for bucket governance & security/cost remediation across Sandbox, AWS S3, Aliyun OSS, Tencent COS, R2, and MinIO. Supports: (1) `safe_fix_action` (one of 8 multi-cloud Safe Fixes: enable_bpa, add_abort_mpu_7d, fix_128kib_lifecycle, enable_encryption_aes256, remove_public_policy_wildcard, add_noncurrent_expire_90d, abort_stale_multiparts, apply_cors_rule), (2) `rollback_snapshot_id` (1-click rollback of any applied ops_* or snap_* snapshot), or (3) raw `kind` + `proposed` (policy, lifecycle, public-access-block, encryption). Always snapshots live state, generates Diff + Terraform HCL, and asks human approval unless `export_terraform_only: true`.',
      inputSchema: z.object({
        bucket: z.string().optional().describe('Target bucket name (e.g. prod-datalake)'),
        safe_fix_action: z
          .enum(SAFE_FIX_ACTION_IDS)
          .optional()
          .describe('Multi-cloud Safe Fix action ID (works across Sandbox/AWS/OSS/COS/R2/MinIO)'),
        cors_rule: z
          .object({
            allowedOrigins: z.array(z.string()).min(1),
            allowedMethods: z.array(z.string()).min(1),
            allowedHeaders: z.array(z.string()).optional(),
            exposeHeaders: z.array(z.string()).optional(),
            maxAgeSeconds: z.number().int().min(0).optional(),
          })
          .optional()
          .describe('Optional CORS rule when safe_fix_action is apply_cors_rule'),
        rollback_snapshot_id: z
          .string()
          .optional()
          .describe('Existing snapshot ID (ops_* or snap_*) to roll back'),
        kind: z
          .enum(['policy', 'lifecycle', 'public-access-block', 'encryption'])
          .optional()
          .describe('Raw bucket configuration type (when not using safe_fix_action)'),
        proposed: z
          .unknown()
          .optional()
          .describe(
            'Raw proposed config object (policy JSON, lifecycle rule or rule array, BPA flags, or encryption spec)',
          ),
        profile: z.string().optional().describe('Connection ID / saved storage profile name'),
        merge: z
          .boolean()
          .optional()
          .describe(
            'For raw lifecycle: losslessly merge with existing live rules by ID (default true)',
          ),
        export_terraform_only: z
          .boolean()
          .optional()
          .describe('Only preview diff, snapshot & Terraform HCL without applying live'),
      }),
      execute: async ({
        bucket,
        safe_fix_action,
        cors_rule,
        rollback_snapshot_id,
        kind,
        proposed,
        profile,
        merge,
        export_terraform_only,
      }) => {
        // Mode 1: Rollback any unified snapshot (`ops_*` or legacy `snap_*`)
        if (rollback_snapshot_id?.trim()) {
          const snapId = rollback_snapshot_id.trim()
          const loaded = loadUnifiedSnapshot(snapId)
          if (!loaded) throw new Error(`Snapshot "${snapId}" not found`)
          const snap = loaded.snapshot
          const resolveCanonicalConn = (name: string): string => {
            try {
              return getDriver(name).id
            } catch {
              return name
            }
          }
          const snapCanonical = snap.connectionId ? resolveCanonicalConn(snap.connectionId) : ''
          let driver: ReturnType<typeof getDriver> | undefined
          if (loaded.source === 'ops') {
            driver = getDriver(profile || snap.connectionId)
            if (
              snap.connectionId &&
              driver.id.toLowerCase() !== snap.connectionId.toLowerCase() &&
              driver.id.toLowerCase() !== snapCanonical.toLowerCase()
            ) {
              throw new Error(
                `Snapshot "${snapId}" belongs to connection "${snap.connectionId}", not "${driver.id}".`,
              )
            }
          } else if (profile?.trim()) {
            let resolvedId = profile.trim()
            try {
              driver = getDriver(profile.trim())
              resolvedId = driver.id
            } catch {
              // Fall back to raw profile string for legacy-only profiles
            }
            if (
              snap.connectionId &&
              resolvedId.toLowerCase() !== snap.connectionId.toLowerCase() &&
              resolvedId.toLowerCase() !== snapCanonical.toLowerCase() &&
              profile.trim().toLowerCase() !== snap.connectionId.toLowerCase()
            ) {
              throw new Error(
                `Snapshot "${snapId}" belongs to connection "${snap.connectionId}", not "${resolvedId}".`,
              )
            }
          }
          const targetConn = driver?.id || snap.connectionId
          const rbPreview = previewRollbackSafeFix(snap)
          if (export_terraform_only) {
            return redactSecrets(
              JSON.stringify(
                {
                  snapshotId: snap.id,
                  connectionId: targetConn,
                  bucket: snap.bucket,
                  actionId: snap.actionId,
                  title: `Rollback: ${snap.title}`,
                  status: 'rollback-preview',
                  applied: false,
                  previewOnly: true,
                  currentState: rbPreview.currentState,
                  restoreTargetState: rbPreview.restoreTargetState,
                  diff: rbPreview.diff,
                  terraformHcl: rbPreview.terraformHcl,
                  rolledBackAt: snap.rolledBackAt,
                },
                null,
                2,
              ),
            )
          }
          await ctx.gate.check({
            tool: 'propose_bucket_change',
            risk: 'destructive',
            category: 'safe-fix-rollback',
            reason: `Roll back "${snap.title}" on ${snap.bucket} (snapshot: ${snap.id})`,
            preview: `Target connection: ${targetConn}\nBucket: ${snap.bucket}\nAction: ${snap.actionId}\nRestores previous state captured at ${snap.createdAt}.\n\n--- STRUCTURAL DIFF ---\n${rbPreview.diff.slice(0, 1200)}\n\n--- TERRAFORM EQUIVALENT ---\n${rbPreview.terraformHcl.slice(0, 800)}`,
          })
          const rolled = await rollbackUnifiedSnapshot(snap.id, driver)
          ctx.onMutationApplied?.({
            connectionId: rolled.connectionId,
            bucket: snap.bucket,
            kind: 'safe-fix-rollback',
          })
          return redactSecrets(
            JSON.stringify(
              {
                snapshotId: rolled.id,
                connectionId: rolled.connectionId,
                bucket: rolled.bucket,
                actionId: rolled.actionId,
                title: rolled.title,
                status: rolled.rolledBackAt
                  ? 'rolled-back'
                  : rolled.applied
                    ? 'applied'
                    : 'preview',
                rolledBackAt: rolled.rolledBackAt,
                diff: rbPreview.diff,
                terraformHcl: rbPreview.terraformHcl,
              },
              null,
              2,
            ),
          )
        }

        // Mode 2: Multi-cloud Safe Fix via driver registry + ops.ts
        if (safe_fix_action) {
          if (!bucket?.trim()) {
            throw new Error('bucket is required when using safe_fix_action')
          }
          const driver = getDriver(profile)
          const snap = await previewSafeFix(
            driver,
            bucket.trim(),
            safe_fix_action as SafeFixActionId,
            cors_rule ? { corsRule: cors_rule as CorsRule } : undefined,
          )
          if (export_terraform_only) {
            return redactSecrets(
              JSON.stringify(
                {
                  mode: 'preview-only',
                  snapshotId: snap.id,
                  connectionId: snap.connectionId,
                  bucket: snap.bucket,
                  actionId: snap.actionId,
                  title: snap.title,
                  summary: snap.title,
                  status: snap.applied ? 'applied' : 'preview',
                  applied: false,
                  previousState: snap.previousState,
                  proposedState: snap.proposedState,
                  diff: snap.diff,
                  terraformHcl: snap.terraformHcl,
                },
                null,
                2,
              ),
            )
          }
          const isDestructiveFix =
            safe_fix_action === 'abort_stale_multiparts' || safe_fix_action === 'add_abort_mpu_7d'
          await ctx.gate.check({
            tool: 'propose_bucket_change',
            risk: isDestructiveFix ? 'destructive' : 'write',
            category: `safe-fix-${safe_fix_action}`,
            reason: `${snap.title} (connection: ${driver.id}, snapshot: ${snap.id})`,
            preview: `--- STRUCTURAL DIFF ---\n${snap.diff.slice(0, 1400)}\n\n--- TERRAFORM EQUIVALENT ---\n${snap.terraformHcl.slice(0, 900)}`,
          })
          const applied = await applySafeFix(driver, snap.id)
          ctx.onMutationApplied?.({
            connectionId: driver.id,
            bucket: snap.bucket,
            kind: safe_fix_action,
          })
          return redactSecrets(
            JSON.stringify(
              {
                snapshotId: applied.id,
                connectionId: applied.connectionId,
                bucket: applied.bucket,
                actionId: applied.actionId,
                title: applied.title,
                summary: applied.title,
                status: applied.applied ? 'applied' : 'preview',
                applied: applied.applied,
                diff: applied.diff,
                terraformHcl: applied.terraformHcl,
              },
              null,
              2,
            ),
          )
        }

        // Mode 3: Backwards-compatible raw bucket mutation (policy/lifecycle/bpa/encryption)
        if (!bucket?.trim() || !kind) {
          throw new Error(
            'Provide either safe_fix_action + bucket, rollback_snapshot_id, or kind + proposed + bucket',
          )
        }
        const plan = await proposeBucketMutation({
          bucket: bucket.trim(),
          kind,
          proposed,
          profileName: profile,
          merge,
        })
        const resolvedConn = plan.snapshot.profileName || profile || 'default'
        if (export_terraform_only) {
          return redactSecrets(
            JSON.stringify(
              {
                mode: 'terraform-only',
                snapshotId: plan.snapshot.id,
                connectionId: resolvedConn,
                bucket: bucket.trim(),
                title: plan.summary,
                summary: plan.summary,
                warnings: plan.warnings,
                diff: plan.diff,
                terraformHcl: plan.terraformHcl,
              },
              null,
              2,
            ),
          )
        }
        const warnBlock =
          plan.warnings.length > 0
            ? `\nGUARDRAIL WARNINGS:\n${plan.warnings.map((w) => `  [${w.severity.toUpperCase()}] ${w.code}: ${w.message}`).join('\n')}\n`
            : ''
        await ctx.gate.check({
          tool: 'propose_bucket_change',
          risk: plan.risk,
          category: `s3-${kind}`,
          reason: `${plan.summary} (snapshot: ${plan.snapshot.id}, rollback: ${plan.rollbackCommand})`,
          preview: `${warnBlock}--- STRUCTURAL DIFF ---\n${plan.diff.slice(0, 1800)}\n\n--- TERRAFORM EQUIVALENT ---\n${plan.terraformHcl.slice(0, 900)}`,
        })
        const applied = await applyBucketMutation(plan.snapshot.id)
        ctx.onMutationApplied?.({
          connectionId: resolvedConn,
          bucket: bucket.trim(),
          kind: `s3-${kind}`,
        })
        return redactSecrets(
          JSON.stringify(
            {
              ...applied,
              connectionId: resolvedConn,
              applied: true,
              status: 'applied',
              bucket: bucket.trim(),
              title: plan.summary,
              summary: plan.summary,
              warnings: plan.warnings,
              diff: plan.diff,
              terraformHcl: plan.terraformHcl,
            },
            null,
            2,
          ),
        )
      },
    }),

    execute_storage_action: tool({
      description:
        'Execute gated object-level Workbench actions across multi-cloud connections: `undelete` (restore versioned Delete Markers via Time-Travel Undelete), `copy` (streaming same-cloud or cross-cloud copy), `sync` (incremental prefix sync), or `storage_class` (batch storage class transition). Always requires human approval via PermissionGate before mutating.',
      inputSchema: z.object({
        action: z.enum(['undelete', 'copy', 'sync', 'storage_class']),
        profile: z.string().optional().describe('Source connection ID (default: sandbox)'),
        bucket: z.string().describe('Source bucket name'),
        prefix: z.string().optional().describe('Source prefix (for sync)'),
        keys: z
          .array(z.string())
          .max(200)
          .optional()
          .describe('Object keys (for copy / storage_class)'),
        items: z
          .array(
            z.object({
              key: z.string().min(1),
              deleteMarkerVersionId: z.string().min(1),
            }),
          )
          .max(200)
          .optional()
          .describe('Delete marker items (for undelete)'),
        dest_profile: z.string().optional().describe('Destination connection ID (for copy / sync)'),
        dest_bucket: z.string().optional().describe('Destination bucket name (for copy / sync)'),
        dest_prefix: z.string().optional().describe('Destination prefix (for copy / sync)'),
        storage_class: z
          .string()
          .optional()
          .describe('Target storage class (e.g. STANDARD_IA, GLACIER_IR, IA, ARCHIVE)'),
      }),
      execute: async ({
        action,
        profile,
        bucket,
        prefix,
        keys,
        items,
        dest_profile,
        dest_bucket,
        dest_prefix,
        storage_class,
      }) => {
        const srcConn = profile?.trim() || 'sandbox'
        if (action === 'undelete') {
          if (!items || items.length === 0) {
            throw new Error('items (key + deleteMarkerVersionId) are required for undelete')
          }
          const driver = getDriver(srcConn)
          await ctx.gate.check({
            tool: 'execute_storage_action',
            risk: 'write',
            category: 'storage-undelete',
            reason: `Restore ${items.length} deleted object(s) in ${srcConn}/${bucket}`,
            preview: items
              .slice(0, 10)
              .map((it) => `RESTORE ${it.key} (deleteMarker=${it.deleteMarkerVersionId})`)
              .join('\n'),
          })
          const res = await restoreDeletedObjects(driver, bucket, items)
          ctx.onMutationApplied?.({ connectionId: driver.id, bucket, kind: 'undelete' })
          return redactSecrets(
            JSON.stringify({ action, connectionId: driver.id, bucket, ...res }, null, 2),
          )
        }

        const notifyWhenJobSettles = (
          job: { id: string; status: string; itemsDone: number },
          info: { connectionId?: string; bucket?: string; kind: string },
        ) => {
          const cb = ctx.onMutationApplied
          if (!cb) return
          const isTerminal = (st: string) =>
            st === 'completed' || st === 'failed' || st === 'cancelled'
          if (isTerminal(job.status)) {
            if (job.status === 'completed' || job.itemsDone > 0) cb(info)
            return
          }
          const onUpdate = (updated: { id: string; status: string; itemsDone: number }) => {
            if (updated.id !== job.id || !isTerminal(updated.status)) return
            transferManager.off('update', onUpdate)
            if (updated.status === 'completed' || updated.itemsDone > 0) {
              cb(info)
            }
          }
          transferManager.on('update', onUpdate)
        }

        if (action === 'copy') {
          if (!keys || keys.length === 0) throw new Error('keys are required for copy')
          if (!dest_bucket?.trim()) throw new Error('dest_bucket is required for copy')
          const dstConn = dest_profile?.trim() || srcConn
          await ctx.gate.check({
            tool: 'execute_storage_action',
            risk: 'write',
            category: 'storage-copy',
            reason: `Copy ${keys.length} object(s) from ${srcConn}/${bucket} -> ${dstConn}/${dest_bucket.trim()}/${dest_prefix || ''}`,
            preview: keys.slice(0, 10).join('\n'),
          })
          const job = transferManager.startCrossCloudCopy({
            sourceConnectionId: srcConn,
            sourceBucket: bucket,
            sourceKeys: keys,
            destConnectionId: dstConn,
            destBucket: dest_bucket.trim(),
            destPrefix: dest_prefix || '',
            storageClass: storage_class,
          })
          notifyWhenJobSettles(job, {
            connectionId: dstConn,
            bucket: dest_bucket.trim(),
            kind: 'copy',
          })
          return redactSecrets(JSON.stringify({ action, job }, null, 2))
        }

        if (action === 'sync') {
          if (!dest_bucket?.trim()) throw new Error('dest_bucket is required for sync')
          const dstConn = dest_profile?.trim() || srcConn
          await ctx.gate.check({
            tool: 'execute_storage_action',
            risk: 'write',
            category: 'storage-sync',
            reason: `Incremental sync ${srcConn}/${bucket}/${prefix || ''} -> ${dstConn}/${dest_bucket.trim()}/${dest_prefix || ''}`,
            preview: `Source: ${srcConn}/${bucket}/${prefix || '*'}\nDestination: ${dstConn}/${dest_bucket.trim()}/${dest_prefix || ''}\nStorage class: ${storage_class || '(source default)'}`,
          })
          const job = transferManager.startPrefixSync({
            sourceConnectionId: srcConn,
            sourceBucket: bucket,
            sourcePrefix: prefix || '',
            destConnectionId: dstConn,
            destBucket: dest_bucket.trim(),
            destPrefix: dest_prefix || '',
            storageClass: storage_class,
          })
          notifyWhenJobSettles(job, {
            connectionId: dstConn,
            bucket: dest_bucket.trim(),
            kind: 'sync',
          })
          return redactSecrets(JSON.stringify({ action, job }, null, 2))
        }

        // storage_class
        if (!keys || keys.length === 0) throw new Error('keys are required for storage_class')
        if (!storage_class?.trim()) throw new Error('storage_class is required')
        await ctx.gate.check({
          tool: 'execute_storage_action',
          risk: 'write',
          category: 'storage-class',
          reason: `Change storage class of ${keys.length} object(s) in ${srcConn}/${bucket} to ${storage_class.trim()}`,
          preview: keys.slice(0, 10).join('\n'),
        })
        const job = transferManager.startBatchStorageClass({
          connectionId: srcConn,
          bucket,
          keys,
          storageClass: storage_class.trim(),
        })
        notifyWhenJobSettles(job, { connectionId: srcConn, bucket, kind: 'storage_class' })
        return redactSecrets(JSON.stringify({ action, job }, null, 2))
      },
    }),

    read_file: tool({
      description: 'Read a local file with optional 1-based line offset and line limit.',
      inputSchema: z.object({
        path: z.string().describe('Absolute or cwd-relative file path'),
        offset: z.number().int().min(1).optional().describe('1-based starting line number'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Max lines to read (default 250)'),
      }),
      execute: async ({ path, offset, limit }) =>
        execReadFile({ cwd: ctx.cwd, path, offset, limit }),
    }),

    write_file: tool({
      description:
        'Create or overwrite a local file (e.g., Terraform, Python/SQL script, report, SKILL.md).',
      inputSchema: z.object({
        path: z.string().describe('Target file path'),
        content: z.string().describe('Full file contents'),
      }),
      execute: async ({ path, content }) =>
        execWriteFile({ cwd: ctx.cwd, path, content, gate: ctx.gate }),
    }),

    edit_file: tool({
      description: 'Surgically replace an exact substring in an existing file.',
      inputSchema: z.object({
        path: z.string().describe('Existing file path'),
        old_string: z.string().describe('Exact text to find'),
        new_string: z.string().describe('Replacement text'),
        replace_all: z
          .boolean()
          .optional()
          .describe('Replace all matches instead of requiring uniqueness'),
      }),
      execute: async ({ path, old_string, new_string, replace_all }) =>
        execEditFile({
          cwd: ctx.cwd,
          path,
          oldString: old_string,
          newString: new_string,
          replaceAll: replace_all,
          gate: ctx.gate,
        }),
    }),

    load_skill: tool({
      description:
        'Load full expert instructions and bundled deterministic script paths for an Object Storage domain skill (call without a name to list all available skills).',
      inputSchema: z.object({
        name: z.string().optional().describe('Skill name from Available Skills list'),
      }),
      execute: async ({ name }) => {
        if (!name?.trim()) {
          return JSON.stringify(listSkillSummaries(ctx.cwd), null, 2)
        }
        const sk = loadSkill(ctx.cwd, name.trim())
        if (!sk) {
          const avail = listSkillSummaries(ctx.cwd)
            .map((s) => s.name)
            .join(', ')
          return `Skill "${name}" not found. Available: ${avail}`
        }
        const scriptLines =
          sk.scripts.length > 0
            ? `\n\n## Bundled Executable Scripts (run via bash)\n${sk.scripts.map((p) => `- \`${p}\``).join('\n')}`
            : ''
        return `# Skill: ${sk.name} (${sk.source})\n${sk.description}${scriptLines}\n\n${sk.body}`
      },
    }),
  }

  if (!ctx.isSubagent && ctx.onSpawnSubagent) {
    const spawn = ctx.onSpawnSubagent
    tools.spawn_agent = tool({
      description:
        'Spawn a focused parallel subagent with its own clean context window (e.g., to audit one bucket, account, or table independently). Defaults to read-only safety mode.',
      inputSchema: z.object({
        role: z.string().describe('Short role label, e.g. "bucket-auditor" or "log-analyst"'),
        prompt: z.string().describe('Self-contained task instructions and expected findings'),
        allow_writes: z
          .boolean()
          .optional()
          .describe('Inherit write permission gate instead of read-only plan mode (default false)'),
      }),
      execute: async ({ role, prompt, allow_writes }) =>
        spawn({ role, prompt, allowWrites: Boolean(allow_writes) }),
    })
  }

  return ctx.extraTools ? { ...tools, ...ctx.extraTools } : tools
}
