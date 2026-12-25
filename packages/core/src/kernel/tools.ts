/**
 * The 9 orthogonal high-leverage tools of Storage Agent v2.
 *
 * Notice what is intentionally ABSENT:
 * - NO raw `shell` with cloud credentials injected into env.
 * - NO single-call write escape hatch outside ChangePlanEngine / BatchJobEngine.
 *
 * Every tool output is:
 * 1. Redacted whole (preserving identifiers, scrubbing secrets).
 * 2. Stored on disk under the session's evidence directory for `inspect`.
 * 3. Sliced to the model's context budget and wrapped in `<untrusted-data-<nonce>>`.
 */
import type { DuckDbEngine } from '../analytics/duckdb.js'
import {
  type AccessRequestContext,
  type AccessStateSnapshot,
  diagnoseLiveAccess,
  evaluateAccess,
  type PolicyDocument,
} from '../diagnose/access-graph.js'
import {
  analyzeCloudTrailEvents,
  type RawCloudTrailEvent,
  runLiveChangeForensics,
} from '../diagnose/change-forensics.js'
import {
  type LifecyclePrefixStat,
  type LifecycleSimulationInput,
  simulateLifecycle,
  synthesizeLifecyclePolicy,
} from '../diagnose/cost-sim.js'
import { renderFleetPostureMarkdown, runFleetPostureAudit } from '../diagnose/fleet-audit.js'
import { reviewIacContent } from '../diagnose/iac-review.js'
import { analyzeAccessLogAttribution } from '../diagnose/log-attribution.js'
import { diagnosePresignedUrl, runNetProbe } from '../diagnose/net-probe.js'
import {
  analyzeTableHealth,
  extractDeltaLogVersion,
  type LineageSource,
  normalizeStorageUriToKey,
  parseDeltaCheckpointParquet,
  parseDeltaLogCommits,
  parseHudiCommitJson,
  parseIcebergManifestAvro,
  parseIcebergManifestListAvro,
  parseIcebergMetadataJson,
} from '../diagnose/table-health.js'
import type { ChangePlanEngine } from '../plans/change-plan.js'
import type { BatchJobEngine, CreateJobInput } from '../plans/job-engine.js'
import { redactText, wrapUntrusted } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'
import type { NativeAdminAction, NativeCloudAdmin } from '../storage/admin-apis.js'
import { type CapabilityBroker, describeAwsError, SUPPORTED_SERVICES } from '../storage/broker.js'
import type { AgentEvent, BatchJobKind, InvestigationStep } from '../types.js'
import type { ArtifactWorkspace } from './artifacts.js'
import type { PlaybookStore } from './playbooks.js'
import type { LlmToolSchema } from './providers.js'
import { runIsolatedSandbox } from './sandbox.js'

export interface ToolExecutionContext {
  sessionId: string
  callId: string
  actor: 'agent' | 'mcp' | 'daemon'
  signal?: AbortSignal
  maxResultChars: number
  isChild?: boolean
  emit?: (event: AgentEvent) => void
  delegateRun?: (
    task: string,
    title: string,
    role?: string,
    maxSteps?: number,
  ) => Promise<{ answer: string; toolCalls: number }>
}

export interface ToolExecutionResult {
  /** Text returned to the model (already wrapped in untrusted-data envelope when external). */
  modelContent: string
  status: 'ok' | 'refused' | 'error'
  evidenceId?: string
  summary: string
  /** If true, end the current agent turn cleanly (waiting for human approval or answer). */
  terminateTurn?: boolean
  raw?: unknown
}

export interface AgentTool {
  readonly name: string
  readonly readOnly: boolean
  readonly schema: LlmToolSchema
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult>
}

export interface ToolRegistryDeps {
  broker: CapabilityBroker
  nativeAdmin?: NativeCloudAdmin
  duckdb: DuckDbEngine
  plans: ChangePlanEngine
  jobs: BatchJobEngine
  artifacts: ArtifactWorkspace
  playbooks: PlaybookStore
}

export function createToolRegistry(deps: ToolRegistryDeps): AgentTool[] {
  const wrapEvidence = (
    ctx: ToolExecutionContext,
    source: string,
    payload: unknown,
    summary: string,
    terminateTurn = false,
  ): ToolExecutionResult => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    const stored = deps.artifacts.storeEvidence(ctx.sessionId, ctx.callId, text, ctx.maxResultChars)
    return {
      modelContent: wrapUntrusted(source, stored.slice, ctx.callId),
      status: 'ok',
      evidenceId: ctx.callId,
      summary,
      terminateTurn,
      raw: payload,
    }
  }

  const wrapError = (
    ctx: ToolExecutionContext,
    source: string,
    error: unknown,
  ): ToolExecutionResult => {
    const isRefused = error instanceof SecurityPolicyError
    const msg = describeAwsError(error)
    const text = `${isRefused ? 'REFUSED' : 'ERROR'}: ${msg}`
    const stored = deps.artifacts.storeEvidence(ctx.sessionId, ctx.callId, text, ctx.maxResultChars)
    return {
      modelContent: wrapUntrusted(source, stored.slice, ctx.callId),
      status: isRefused ? 'refused' : 'error',
      evidenceId: ctx.callId,
      summary: msg.slice(0, 140),
    }
  }

  const tools: AgentTool[] = [
    // 1. storage_read
    {
      name: 'storage_read',
      readOnly: true,
      schema: {
        name: 'storage_read',
        description: `Read-only control-plane, multi-cloud native admin, and object-listing tool across AWS S3 (${SUPPORTED_SERVICES.join(', ')}), MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), and Azure Blob. Actions: "call" (one AWS/S3 read operation), "list_parallel" (high-throughput prefix-split object listing), "native_admin" (GCS/Azure/R2/MinIO/Ceph native read APIs), "probe_capabilities" (auto-detect endpoint feature matrix), "discover" (list supported services or read operations).`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['call', 'list_parallel', 'native_admin', 'probe_capabilities', 'discover'],
              description: 'Default "call".',
            },
            account_id: {
              type: 'string',
              description: 'Account id or name (optional if only one configured).',
            },
            service: {
              type: 'string',
              description: `Service name for "call"/"discover": ${SUPPORTED_SERVICES.join(', ')}.`,
            },
            operation: {
              type: 'string',
              description:
                'Read-only SDK operation (for action="call") OR native_admin action (gcs_list_buckets, gcs_get_bucket, gcs_get_iam_policy, gcs_list_objects, azure_list_containers, azure_list_blobs, r2_list_buckets, r2_get_public_domains, minio_health, ceph_rgw_info).',
            },
            tenant_id: {
              type: 'string',
              description: 'GCP Project ID or Cloudflare Account ID for native_admin.',
            },
            input: { type: 'object', description: 'Operation input matching SDK member names.' },
            region: { type: 'string', description: 'Optional region override.' },
            max_bytes: {
              type: 'integer',
              description: 'Max bytes for GetObject body streaming (default 2 MiB).',
            },
            bucket: {
              type: 'string',
              description:
                'Bucket or container name for list_parallel, native_admin, or probe_capabilities.',
            },
            prefix: {
              type: 'string',
              description: 'Optional prefix for list_parallel or native_admin.',
            },
            max_keys: {
              type: 'integer',
              description: 'Max objects for list_parallel (default 100000).',
            },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? 'call')
        try {
          if (action === 'native_admin') {
            if (!deps.nativeAdmin) throw new Error('Native multi-cloud admin adapter unavailable.')
            const op = String(args.operation ?? '') as NativeAdminAction
            const res = await deps.nativeAdmin.read({
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              action: op,
              tenantId: typeof args.tenant_id === 'string' ? args.tenant_id : undefined,
              bucket: typeof args.bucket === 'string' ? args.bucket : undefined,
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              maxResults: typeof args.max_keys === 'number' ? args.max_keys : undefined,
              sessionId: ctx.sessionId,
              actor: ctx.actor,
              signal: ctx.signal,
            })
            return wrapEvidence(ctx, 'native_admin', res, `native:${op}`)
          }

          if (action === 'discover') {
            const svc = typeof args.service === 'string' ? args.service.toLowerCase() : ''
            if (!svc)
              return wrapEvidence(
                ctx,
                'discover',
                { services: SUPPORTED_SERVICES },
                'Listed services',
              )
            const ops = deps.broker.listReadOperations(svc)
            const op = typeof args.operation === 'string' ? args.operation : ''
            if (op) {
              return wrapEvidence(
                ctx,
                'discover',
                { service: svc, operation: op, ...deps.broker.operationMembers(svc, op) },
                `Members of ${svc}:${op}`,
              )
            }
            return wrapEvidence(
              ctx,
              'discover',
              { service: svc, operations: ops },
              `${ops.length} read ops in ${svc}`,
            )
          }

          if (action === 'probe_capabilities') {
            const acct = deps.broker.registry.resolve(
              typeof args.account_id === 'string' ? args.account_id : undefined,
            )
            const caps = await deps.broker.probeCapabilities(
              acct.id,
              typeof args.bucket === 'string' ? args.bucket : undefined,
            )
            return wrapEvidence(ctx, 'storage', caps, `Probed capabilities for ${acct.name}`)
          }

          if (action === 'list_parallel') {
            const bucket = String(args.bucket ?? '')
            const listed = await deps.broker.listObjectsParallel({
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              bucket,
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              maxKeys: typeof args.max_keys === 'number' ? args.max_keys : undefined,
              sessionId: ctx.sessionId,
              signal: ctx.signal,
            })
            return wrapEvidence(
              ctx,
              'storage',
              listed,
              `${listed.objects.length} objects across ${listed.prefixesScanned} prefix(es)`,
            )
          }

          // Default: "call"
          const service = String(args.service ?? 's3')
          const operation = String(args.operation ?? '')
          const result = await deps.broker.read({
            accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
            service,
            operation,
            input: (args.input as Record<string, unknown> | undefined) ?? {},
            region: typeof args.region === 'string' ? args.region : undefined,
            maxBytes: typeof args.max_bytes === 'number' ? args.max_bytes : undefined,
            sessionId: ctx.sessionId,
            actor: ctx.actor,
            bodyDir: deps.artifacts.sessionDir(ctx.sessionId),
            signal: ctx.signal,
          })
          return wrapEvidence(ctx, 'storage', result, `${service}:${operation}`)
        } catch (err) {
          return wrapError(ctx, 'storage', err)
        }
      },
    },

    // 2. sql_query (DuckDB zero-copy analytical engine)
    {
      name: 'sql_query',
      readOnly: true,
      schema: {
        name: 'sql_query',
        description:
          'Run read-only DuckDB analytical SQL directly over remote s3:// Parquet/CSV/JSONL/Inventory files (zero-copy HTTP Range scan), local workspace files, S3 Server Access Logs (mode="access_logs"), or a live parallel bucket listing (mode="bucket_listing", querying table `objects(key, size, last_modified, etag, storage_class, prefix1, prefix2)`).',
        parameters: {
          type: 'object',
          required: ['sql'],
          properties: {
            mode: {
              type: 'string',
              enum: ['sql', 'bucket_listing', 'access_logs', 'inventory'],
              description:
                'Default "sql". Use "inventory" for zero-LIST analytics over S3 Inventory manifests (100M+ objects).',
            },
            sql: {
              type: 'string',
              description: 'Read-only DuckDB SELECT/WITH/DESCRIBE/SUMMARIZE query.',
            },
            account_id: {
              type: 'string',
              description:
                'Account id/name when querying s3:// URIs, bucket_listing, or inventory.',
            },
            bucket: {
              type: 'string',
              description: 'Bucket name for mode="bucket_listing" or mode="inventory".',
            },
            prefix: { type: 'string', description: 'Optional prefix for mode="bucket_listing".' },
            manifest_key: {
              type: 'string',
              description: 'S3 object key of S3 Inventory manifest.json for mode="inventory".',
            },
            file_path: {
              type: 'string',
              description:
                'Local workspace file path/glob for mode="access_logs" or local manifest.json for mode="inventory".',
            },
            max_rows: { type: 'integer', description: 'Max rows to return (default 5000).' },
          },
        },
      },
      async execute(args, ctx) {
        const mode = String(args.mode ?? 'sql')
        const sql = String(args.sql ?? '')
        const maxRows = typeof args.max_rows === 'number' ? args.max_rows : 5000
        try {
          if (mode === 'inventory') {
            let manifestRaw: string
            let localBaseDir: string | undefined
            if (typeof args.file_path === 'string' && args.file_path.trim()) {
              const resolved = deps.artifacts.resolveWorkspacePath(args.file_path.trim())
              const { readFileSync } = await import('node:fs')
              const { dirname } = await import('node:path')
              manifestRaw = readFileSync(resolved, 'utf8')
              localBaseDir = dirname(resolved)
            } else {
              const bucket = String(args.bucket ?? '')
              const manifestKey = String(args.manifest_key ?? '')
              if (!bucket || !manifestKey) {
                throw new Error(
                  'mode="inventory" requires either (bucket + manifest_key) or file_path.',
                )
              }
              const bytes = await deps.broker.getObjectBytes({
                accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
                bucket,
                key: manifestKey,
                sessionId: ctx.sessionId,
                actor: ctx.actor,
                signal: ctx.signal,
              })
              manifestRaw = Buffer.from(bytes).toString('utf8')
            }
            const manifest = JSON.parse(manifestRaw) as {
              destinationBucket?: string
              fileFormat?: string
              fileSchema?: string
              files: Array<{ key: string }>
            }
            const res = await deps.duckdb.queryS3Inventory({
              manifest,
              localBaseDir,
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              sql,
              sessionId: ctx.sessionId,
              maxRows,
            })
            return wrapEvidence(
              ctx,
              'duckdb',
              { ...res, inventoryFiles: manifest.files?.length ?? 0 },
              `${res.rowCount} inventory row(s) from ${manifest.files?.length ?? 0} file(s) (${res.elapsedMs}ms)`,
            )
          }

          if (mode === 'bucket_listing') {
            const bucket = String(args.bucket ?? '')
            const listed = await deps.broker.listObjectsParallel({
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              bucket,
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              sessionId: ctx.sessionId,
              signal: ctx.signal,
            })
            const res = await deps.duckdb.queryObjectsListing({
              objects: listed.objects,
              sql,
              sessionId: ctx.sessionId,
              maxRows,
            })
            return wrapEvidence(
              ctx,
              'duckdb',
              { ...res, objectsScanned: listed.objects.length, truncatedListing: listed.truncated },
              `${res.rowCount} row(s) from ${listed.objects.length} objects (${res.elapsedMs}ms)`,
            )
          }

          if (mode === 'access_logs') {
            const rel = String(args.file_path ?? '')
            const resolved = deps.artifacts.resolveWorkspacePath(rel)
            const res = await deps.duckdb.queryAccessLogs({
              filePathOrGlob: resolved,
              sql,
              sessionId: ctx.sessionId,
              maxRows,
            })
            return wrapEvidence(
              ctx,
              'duckdb',
              res,
              `${res.rowCount} access-log row(s) (${res.elapsedMs}ms)`,
            )
          }

          const res = await deps.duckdb.query({
            sql,
            accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
            sessionId: ctx.sessionId,
            maxRows,
          })
          return wrapEvidence(ctx, 'duckdb', res, `${res.rowCount} row(s) (${res.elapsedMs}ms)`)
        } catch (err) {
          return wrapError(ctx, 'duckdb', err)
        }
      },
    },

    // 3. diagnose (4 Deterministic Truth Engines)
    {
      name: 'diagnose',
      readOnly: true,
      schema: {
        name: 'diagnose',
        description:
          'Invoke deterministic object-storage truth engines instead of guessing: (1) "access_graph": exact multi-layer 403/public-access evaluation across SCP, VPCe, BPA, Bucket Policy, ACL/Ownership, IAM, and KMS; (2) "cost_sim": exact S3 Lifecycle & Storage Class ROI simulator (detects 128KiB billing trap, early-delete penalties, transition fees); (3) "table_health": Parquet/Iceberg/Delta small-file, orphan-file, and partition-skew analyzer (auto-parses Iceberg metadata.json and Delta _delta_log JSON); (4) "net_probe": DNS-pinned unsigned HTTP/CORS/TLS/latency probe; (5) "presigned_url": SigV4 presigned URL decoder & expiry/region/STS debugger; (6) "fleet_audit": multi-account cross-cloud posture audit across all configured accounts (AWS/MinIO/R2/Ceph/OSS/GCS/Azure).',
        parameters: {
          type: 'object',
          required: ['kind'],
          properties: {
            kind: {
              type: 'string',
              enum: [
                'access_graph',
                'access_live',
                'cost_sim',
                'synthesize_lifecycle',
                'iac_review',
                'table_health',
                'net_probe',
                'presigned_url',
                'fleet_audit',
                'log_attribution',
                'change_forensics',
              ],
            },
            account_id: { type: 'string' },
            // iac_review
            iac_content: {
              type: 'string',
              description:
                'Raw Terraform Plan JSON, .tf HCL, or CloudFormation YAML/JSON for iac_review.',
            },
            filename: { type: 'string', description: 'Optional source filename for iac_review.' },
            // synthesize_lifecycle
            prefixes: {
              type: 'array',
              items: { type: 'object' },
              description:
                'Optional prefix size stats for synthesize_lifecycle (auto-computed from bucket if omitted).',
            },
            target_class: {
              type: 'string',
              enum: ['STANDARD_IA', 'GLACIER_IR', 'INTELLIGENT_TIERING'],
            },
            transition_days: { type: 'integer' },
            abort_multipart_days: { type: 'integer' },
            noncurrent_expire_days: { type: 'integer' },
            // change_forensics
            lookback_hours: {
              type: 'integer',
              description: 'Hours to look back in CloudTrail for change_forensics (default 24).',
            },
            events: {
              type: 'array',
              items: { type: 'object' },
              description: 'Optional offline CloudTrail events array for change_forensics.',
            },
            // log_attribution
            log_path: {
              type: 'string',
              description: 'Local workspace path/glob or s3:// URI of S3 Server Access Logs.',
            },
            // fleet_audit
            account_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional subset of account IDs/names for fleet_audit.',
            },
            stale_multipart_days: {
              type: 'integer',
              description: 'Threshold in days for stale multipart detection in fleet_audit.',
            },
            save_markdown: {
              type: 'boolean',
              description:
                'Save a Markdown executive report to workspace/reports/ for fleet_audit.',
            },
            // access_graph & access_live
            key: { type: 'string', description: 'Optional object key for access_live.' },
            request: {
              type: 'object',
              description: 'AccessRequestContext for access_graph or access_live.',
            },
            state: { type: 'object', description: 'AccessStateSnapshot for access_graph.' },
            identity_policy: {
              type: 'object',
              description: 'Optional IAM identity policy for access_live.',
            },
            permission_boundary: {
              type: 'object',
              description: 'Optional IAM permission boundary for access_live.',
            },
            session_policy: {
              type: 'object',
              description: 'Optional STS session policy for access_live.',
            },
            scp_policy: {
              type: 'object',
              description: 'Optional AWS Organizations SCP for access_live.',
            },
            vpce_policy: {
              type: 'object',
              description: 'Optional VPC Endpoint policy for access_live.',
            },
            // cost_sim
            simulation: { type: 'object', description: 'LifecycleSimulationInput for cost_sim.' },
            // table_health
            bucket: { type: 'string', description: 'Bucket for table_health or access_live.' },
            prefix: { type: 'string', description: 'Table prefix for table_health.' },
            referenced_data_keys: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional active manifest/delta data keys for exact orphan detection.',
            },
            snapshot_count: { type: 'integer' },
            // net_probe & presigned_url
            url: { type: 'string', description: 'Target URL for net_probe or presigned_url.' },
            method: { type: 'string', enum: ['HEAD', 'GET', 'OPTIONS'] },
            headers: {
              type: 'object',
              description: 'Request headers for net_probe (no credential headers).',
            },
          },
        },
      },
      async execute(args, ctx) {
        const kind = String(args.kind ?? '')
        try {
          if (kind === 'access_graph') {
            const evalResult = evaluateAccess(
              args.request as AccessRequestContext,
              args.state as AccessStateSnapshot,
            )
            return wrapEvidence(
              ctx,
              'diagnose',
              evalResult,
              `Access decision: ${evalResult.decision} (public=${evalResult.isPubliclyReachable})`,
            )
          }
          if (kind === 'access_live') {
            const bucket = String(args.bucket ?? '')
            if (!bucket) throw new Error('diagnose(kind="access_live") requires bucket.')
            const liveRes = await diagnoseLiveAccess(deps.broker, {
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              bucket,
              key: typeof args.key === 'string' ? args.key : undefined,
              request: (args.request as Partial<AccessRequestContext>) ?? {},
              identityPolicy: (args.identity_policy as PolicyDocument | undefined) ?? null,
              permissionBoundary: (args.permission_boundary as PolicyDocument | undefined) ?? null,
              sessionPolicy: (args.session_policy as PolicyDocument | undefined) ?? null,
              scpPolicy: (args.scp_policy as PolicyDocument | undefined) ?? null,
              vpcePolicy: (args.vpce_policy as PolicyDocument | undefined) ?? null,
              sessionId: ctx.sessionId,
              actor: ctx.actor,
              signal: ctx.signal,
            })
            return wrapEvidence(
              ctx,
              'diagnose',
              liveRes,
              `Live access (${bucket}): ${liveRes.evaluation.decision} across ${liveRes.collectedLayers.length} layers`,
            )
          }
          if (kind === 'cost_sim') {
            const sim = simulateLifecycle(args.simulation as LifecycleSimulationInput)
            return wrapEvidence(
              ctx,
              'diagnose',
              sim,
              `Cost sim: $${sim.currentMonthlyUsd} -> $${sim.projectedMonthlyUsd}/mo (savings $${sim.monthlySavingsUsd}/mo)`,
            )
          }
          if (kind === 'iac_review') {
            const raw = String(args.iac_content ?? '')
            if (!raw.trim()) throw new Error('diagnose(kind="iac_review") requires iac_content.')
            const report = reviewIacContent(
              raw,
              typeof args.filename === 'string' ? args.filename : 'input.tf',
            )
            return wrapEvidence(
              ctx,
              'diagnose',
              report,
              `IaC review (${report.format}): score ${report.summary.score}/100, ${report.summary.critical} critical, ${report.summary.high} high`,
            )
          }
          if (kind === 'synthesize_lifecycle') {
            const bucket = String(args.bucket ?? '')
            if (!bucket) throw new Error('diagnose(kind="synthesize_lifecycle") requires bucket.')
            let prefixes = Array.isArray(args.prefixes)
              ? (args.prefixes as LifecyclePrefixStat[])
              : undefined
            if (!prefixes) {
              const listed = await deps.broker.listObjectsParallel({
                accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
                bucket,
                prefix: typeof args.prefix === 'string' ? args.prefix : '',
                sessionId: ctx.sessionId,
                signal: ctx.signal,
              })
              const byPrefix = new Map<string, LifecyclePrefixStat>()
              for (const obj of listed.objects) {
                const top = obj.key.includes('/') ? `${obj.key.split('/')[0]}/` : ''
                let stat = byPrefix.get(top)
                if (!stat) {
                  stat = {
                    prefix: top,
                    totalObjects: 0,
                    smallObjectCount: 0,
                    smallBytes: 0,
                    largeObjectCount: 0,
                    largeBytes: 0,
                  }
                  byPrefix.set(top, stat)
                }
                stat.totalObjects++
                if (obj.size < 131_072) {
                  stat.smallObjectCount++
                  stat.smallBytes += obj.size
                } else {
                  stat.largeObjectCount++
                  stat.largeBytes += obj.size
                }
              }
              prefixes = [...byPrefix.values()]
            }
            const synth = synthesizeLifecyclePolicy({
              bucket,
              prefixes,
              targetClass:
                (args.target_class as
                  | 'STANDARD_IA'
                  | 'GLACIER_IR'
                  | 'INTELLIGENT_TIERING'
                  | undefined) ?? 'STANDARD_IA',
              transitionDays:
                typeof args.transition_days === 'number' ? args.transition_days : undefined,
              abortMultipartDays:
                typeof args.abort_multipart_days === 'number'
                  ? args.abort_multipart_days
                  : undefined,
              noncurrentExpireDays:
                typeof args.noncurrent_expire_days === 'number'
                  ? args.noncurrent_expire_days
                  : undefined,
            })
            return wrapEvidence(
              ctx,
              'diagnose',
              synth,
              `Lifecycle synthesis (${bucket}): ${synth.rulesCount} rules, est. savings $${synth.estimatedMonthlySavingsUsd}/mo (protected ${synth.skippedSmallObjects} small objects)`,
            )
          }
          if (kind === 'table_health') {
            const bucket = String(args.bucket ?? '')
            const prefix = String(args.prefix ?? '')
            const accountId = typeof args.account_id === 'string' ? args.account_id : undefined
            const listed = await deps.broker.listObjectsParallel({
              accountId,
              bucket,
              prefix,
              sessionId: ctx.sessionId,
              signal: ctx.signal,
            })

            let referencedDataKeys = Array.isArray(args.referenced_data_keys)
              ? (args.referenced_data_keys as string[])
              : undefined
            let snapshotCount =
              typeof args.snapshot_count === 'number' ? args.snapshot_count : undefined
            let lineageComplete: boolean | undefined = referencedDataKeys ? true : undefined
            let lineageSource: LineageSource | undefined = referencedDataKeys
              ? 'explicit'
              : undefined
            let lineageReason: string | undefined

            // Auto-parse REAL Iceberg Avro manifests or Delta Lake Parquet checkpoints + JSON logs
            if (!referencedDataKeys) {
              const icebergMetas = listed.objects
                .filter((o) => /(?:^|\/)metadata\/.*\.metadata\.json$/i.test(o.key))
                .sort((a, b) => a.key.localeCompare(b.key))
              const deltaJsonLogs = listed.objects
                .filter((o) => /(?:^|\/)_delta_log\/\d+\.json$/i.test(o.key))
                .map((o) => ({ obj: o, ver: extractDeltaLogVersion(o.key) ?? -1 }))
                .filter((x) => x.ver >= 0)
                .sort((a, b) => a.ver - b.ver)
              const deltaCheckpoints = listed.objects
                .filter((o) =>
                  /(?:^|\/)_delta_log\/\d+\.checkpoint(?:\.\d+\.\d+)?\.parquet$/i.test(o.key),
                )
                .map((o) => ({ obj: o, ver: extractDeltaLogVersion(o.key) ?? -1 }))
                .filter((x) => x.ver >= 0)
                .sort((a, b) => a.ver - b.ver)

              if (deltaJsonLogs.length > 0 || deltaCheckpoints.length > 0) {
                try {
                  let baseActive: string[] = []
                  let startAfterVer = -1
                  if (deltaCheckpoints.length > 0) {
                    const maxCkptVer = deltaCheckpoints.at(-1)!.ver
                    const latestCkptParts = deltaCheckpoints.filter((c) => c.ver === maxCkptVer)
                    const ckptBuffers: Uint8Array[] = []
                    for (const part of latestCkptParts) {
                      ckptBuffers.push(
                        await deps.broker.getObjectBytes({
                          accountId,
                          bucket,
                          key: part.obj.key,
                          sessionId: ctx.sessionId,
                          actor: ctx.actor,
                          signal: ctx.signal,
                        }),
                      )
                    }
                    baseActive = await parseDeltaCheckpointParquet(
                      deps.duckdb,
                      ckptBuffers,
                      deps.artifacts.workspaceDir,
                      ctx.sessionId,
                    )
                    startAfterVer = maxCkptVer
                  }

                  const replayLogs = deltaJsonLogs.filter((l) => l.ver > startAfterVer)
                  // Fail-closed check: if no checkpoint exists and earliest JSON commit > 0, history is truncated!
                  if (startAfterVer < 0 && replayLogs.length > 0 && replayLogs[0]!.ver > 0) {
                    lineageComplete = false
                    lineageSource = 'incomplete'
                    lineageReason = `Delta _delta_log starts at version ${replayLogs[0]!.ver} without a checkpoint.parquet; earlier active files cannot be verified.`
                  } else {
                    const commits: string[] = []
                    for (const entry of replayLogs) {
                      const bytes = await deps.broker.getObjectBytes({
                        accountId,
                        bucket,
                        key: entry.obj.key,
                        sessionId: ctx.sessionId,
                        actor: ctx.actor,
                        signal: ctx.signal,
                      })
                      commits.push(Buffer.from(bytes).toString('utf8'))
                    }
                    const parsedDelta = parseDeltaLogCommits(commits, baseActive)
                    referencedDataKeys = parsedDelta.activePaths
                    snapshotCount ??= (replayLogs.at(-1)?.ver ?? startAfterVer) + 1
                    lineageComplete = true
                    lineageSource =
                      startAfterVer >= 0 ? 'delta_checkpoint_and_json' : 'delta_json_only'
                  }
                } catch (err) {
                  lineageComplete = false
                  lineageSource = 'incomplete'
                  lineageReason = `Failed to decode complete Delta Lake checkpoint/log lineage: ${err instanceof Error ? err.message : String(err)}`
                }
              } else if (icebergMetas.length > 0) {
                try {
                  const latestMeta = icebergMetas.at(-1)!
                  const metaBytes = await deps.broker.getObjectBytes({
                    accountId,
                    bucket,
                    key: latestMeta.key,
                    sessionId: ctx.sessionId,
                    actor: ctx.actor,
                    signal: ctx.signal,
                  })
                  const parsedIce = parseIcebergMetadataJson(
                    Buffer.from(metaBytes).toString('utf8'),
                  )
                  snapshotCount ??= parsedIce.snapshotCount

                  if (parsedIce.manifestListPaths.length > 0) {
                    const allRefs = new Set<string>(parsedIce.referencedPaths)
                    const manifestPaths = new Set<string>()
                    for (const mlPath of parsedIce.manifestListPaths) {
                      const mlKey = normalizeStorageUriToKey(mlPath, prefix)
                      const mlBytes = await deps.broker.getObjectBytes({
                        accountId,
                        bucket,
                        key: mlKey,
                        sessionId: ctx.sessionId,
                        actor: ctx.actor,
                        signal: ctx.signal,
                      })
                      for (const mp of parseIcebergManifestListAvro(mlBytes)) {
                        manifestPaths.add(mp)
                      }
                    }
                    for (const mPath of manifestPaths) {
                      const mKey = normalizeStorageUriToKey(mPath, prefix)
                      const mBytes = await deps.broker.getObjectBytes({
                        accountId,
                        bucket,
                        key: mKey,
                        sessionId: ctx.sessionId,
                        actor: ctx.actor,
                        signal: ctx.signal,
                      })
                      for (const dp of parseIcebergManifestAvro(mBytes)) {
                        allRefs.add(dp)
                      }
                    }
                    referencedDataKeys = [...allRefs]
                    lineageComplete = true
                    lineageSource = 'iceberg_avro'
                  } else if (parsedIce.referencedPaths.length > 0) {
                    referencedDataKeys = parsedIce.referencedPaths
                    lineageComplete = true
                    lineageSource = 'iceberg_json'
                  } else if (parsedIce.snapshotCount === 0) {
                    referencedDataKeys = []
                    lineageComplete = true
                    lineageSource = 'iceberg_json'
                  } else {
                    lineageComplete = false
                    lineageSource = 'incomplete'
                    lineageReason =
                      'Iceberg metadata has snapshots without readable Avro manifest-list paths; orphan cleanup fail-closed.'
                  }
                } catch (err) {
                  lineageComplete = false
                  lineageSource = 'incomplete'
                  lineageReason = `Failed to decode complete Iceberg Avro manifest lineage: ${err instanceof Error ? err.message : String(err)}`
                }
              } else {
                const hudiCommits = listed.objects
                  .filter((o) => /(?:^|\/)\.hoodie\/\d+\.(?:commit|deltacommit)$/i.test(o.key))
                  .sort((a, b) => a.key.localeCompare(b.key))
                if (hudiCommits.length > 0) {
                  try {
                    const contents: string[] = []
                    for (const hc of hudiCommits.slice(-30)) {
                      const rawBytes = await deps.broker.getObjectBytes({
                        accountId,
                        bucket,
                        key: hc.key,
                        sessionId: ctx.sessionId,
                        actor: ctx.actor,
                        signal: ctx.signal,
                      })
                      contents.push(Buffer.from(rawBytes).toString('utf8'))
                    }
                    const parsedHudi = parseHudiCommitJson(contents)
                    referencedDataKeys = parsedHudi.activePaths
                    snapshotCount = hudiCommits.length
                    lineageComplete = hudiCommits.length <= 30
                    lineageSource = lineageComplete ? 'hudi_commits' : 'incomplete'
                    if (!lineageComplete) {
                      lineageReason = `Hudi table has ${hudiCommits.length} commits (capped at 30); orphan cleanup fail-closed.`
                    }
                  } catch (err) {
                    lineageComplete = false
                    lineageSource = 'incomplete'
                    lineageReason = `Failed to read Hudi .hoodie commits: ${err instanceof Error ? err.message : String(err)}`
                  }
                }
              }
            }

            const report = analyzeTableHealth({
              prefix,
              objects: listed.objects,
              referencedDataKeys,
              snapshotCount,
              lineageComplete,
              lineageSource,
              lineageReason,
            })
            return wrapEvidence(
              ctx,
              'diagnose',
              report,
              `Table (${report.tableFormat}, lineage=${report.lineageSource}): ${report.totalDataFiles} files, ${report.findings.length} finding(s)`,
            )
          }
          if (kind === 'net_probe') {
            let allowedPrivateHost: string | undefined
            try {
              const acct = deps.broker.registry.resolve(
                typeof args.account_id === 'string' ? args.account_id : undefined,
              )
              if (acct.endpoint) allowedPrivateHost = new URL(acct.endpoint).hostname
            } catch {
              // No account configured — only public hosts allowed
            }
            const res = await runNetProbe({
              url: String(args.url ?? ''),
              method: (args.method as 'HEAD' | 'GET' | 'OPTIONS' | undefined) ?? 'HEAD',
              headers: (args.headers as Record<string, string> | undefined) ?? {},
              allowedPrivateHost,
              signal: ctx.signal,
            })
            return wrapEvidence(ctx, 'probe', res, `HTTP ${res.status} (${res.timingMs.total}ms)`)
          }
          if (kind === 'presigned_url') {
            const diag = diagnosePresignedUrl(String(args.url ?? ''))
            return wrapEvidence(
              ctx,
              'diagnose',
              diag,
              `Presigned URL: ${diag.issues.length} issue(s)`,
            )
          }
          if (kind === 'fleet_audit') {
            const report = await runFleetPostureAudit({
              broker: deps.broker,
              nativeAdmin: deps.nativeAdmin,
              accountIds: Array.isArray(args.account_ids)
                ? (args.account_ids as string[])
                : undefined,
              staleMultipartDays:
                typeof args.stale_multipart_days === 'number'
                  ? args.stale_multipart_days
                  : undefined,
              sessionId: ctx.sessionId,
            })
            let markdownReportPath: string | undefined
            if (args.save_markdown) {
              const ts = report.generatedAt.replaceAll(':', '-').slice(0, 19)
              markdownReportPath = `reports/fleet-posture-${ts}.md`
              deps.artifacts.write(markdownReportPath, renderFleetPostureMarkdown(report))
            }
            return wrapEvidence(
              ctx,
              'diagnose',
              { ...report, ...(markdownReportPath ? { markdownReportPath } : {}) },
              `Fleet Posture ${report.postureScore}/100 (${report.grade}): ${report.findings.length} finding(s) across ${report.summary.accountsAudited} account(s)`,
            )
          }
          if (kind === 'log_attribution') {
            const rep = await analyzeAccessLogAttribution({
              duckdb: deps.duckdb,
              filePathOrGlob: String(args.log_path ?? ''),
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              sessionId: ctx.sessionId,
            })
            return wrapEvidence(
              ctx,
              'diagnose',
              rep,
              `Access Logs: ${rep.totals.requests} reqs (${rep.totals.error403Count} 403s, ${rep.totals.error503Count} 503s)`,
            )
          }
          if (kind === 'change_forensics') {
            const bucket = typeof args.bucket === 'string' ? args.bucket : undefined
            const lookbackHours = typeof args.lookback_hours === 'number' ? args.lookback_hours : 24
            const rep = Array.isArray(args.events)
              ? analyzeCloudTrailEvents(args.events as RawCloudTrailEvent[], {
                  bucket,
                  lookbackHours,
                })
              : await runLiveChangeForensics(deps.broker, {
                  accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
                  bucket,
                  lookbackHours,
                  sessionId: ctx.sessionId,
                  actor: ctx.actor,
                  signal: ctx.signal,
                })
            return wrapEvidence(
              ctx,
              'diagnose',
              rep,
              `Change Forensics (${bucket ?? 'all'}): ${rep.matchingEvents} events, ${rep.criticalChanges} critical`,
            )
          }
          throw new Error(`Unknown diagnose kind "${kind}".`)
        } catch (err) {
          return wrapError(ctx, 'diagnose', err)
        }
      },
    },

    // 4. inspect (Evidence slices, object refs, playbooks, workspace files)
    {
      name: 'inspect',
      readOnly: true,
      schema: {
        name: 'inspect',
        description:
          'Read any slice of stored evidence (`evidence:<id>`), streamed object body (`objects/<id>.bin`), bundled domain playbook (`playbook:<name>`), or workspace file (`workspace:<path>`).',
        parameters: {
          type: 'object',
          required: ['ref'],
          properties: {
            ref: {
              type: 'string',
              description:
                'e.g. "playbook:403-access-denied-triage", "evidence:call_1", "objects/abc.bin", "workspace:notes/prod.md".',
            },
            offset: { type: 'integer', description: 'Character offset (default 0).' },
            length: { type: 'integer', description: 'Characters to read (default 16000).' },
          },
        },
      },
      async execute(args, ctx) {
        const ref = String(args.ref ?? '')
        const offset = typeof args.offset === 'number' ? args.offset : 0
        const length = typeof args.length === 'number' ? args.length : 16_000
        try {
          if (ref.startsWith('playbook:')) {
            const name = ref.slice('playbook:'.length)
            const pb = deps.playbooks.get(name)
            if (!pb) {
              const names = deps.playbooks.list().map((p) => p.name)
              throw new Error(`Playbook "${name}" not found. Available: ${names.join(', ')}.`)
            }
            return {
              modelContent: `# Playbook: ${pb.name}\n\n${pb.body}`,
              status: 'ok',
              evidenceId: ctx.callId,
              summary: `Loaded playbook ${pb.name}`,
            }
          }
          if (ref.startsWith('evidence:')) {
            const part = deps.artifacts.readEvidence(
              ctx.sessionId,
              ref.slice('evidence:'.length),
              offset,
              length,
            )
            return wrapEvidence(
              ctx,
              'evidence',
              part,
              `Read ${part.end - part.offset}/${part.total} chars`,
            )
          }
          if (ref.startsWith('objects/')) {
            const part = deps.artifacts.readObjectRef(ctx.sessionId, ref, offset, length)
            return wrapEvidence(
              ctx,
              'object',
              part,
              `Read ${part.end - part.offset}/${part.total} chars`,
            )
          }
          if (ref.startsWith('workspace:')) {
            const part = deps.artifacts.read(ref.slice('workspace:'.length), offset, length)
            return wrapEvidence(ctx, 'workspace', part, `Read workspace slice`)
          }
          throw new Error(
            `Unsupported ref "${ref}". Use playbook:, evidence:, objects/, or workspace:.`,
          )
        } catch (err) {
          return wrapError(ctx, 'inspect', err)
        }
      },
    },

    // 5. plan_change (L2 Multi-step Control-Plane Plan OR L3 Data-Plane Dry-Run Job)
    {
      name: 'plan_change',
      readOnly: false,
      schema: {
        name: 'plan_change',
        description:
          'Propose a governed mutation for out-of-band human approval. NEVER executes writes itself; ends the turn so the user can review and approve/reject. Supports kind="control_plane" (L2 multi-step reversible bucket configuration plan with automatic snapshots & rollback) and kind="batch_job" (L3 data-plane Dry-Run blast-radius manifest for copy/sync/patch_metadata/re_tier/glacier_restore/cleanup_multipart/cleanup_delete_markers/cleanup_noncurrent).',
        parameters: {
          type: 'object',
          required: ['kind', 'title'],
          properties: {
            kind: { type: 'string', enum: ['control_plane', 'batch_job'] },
            account_id: { type: 'string' },
            title: { type: 'string' },
            summary: {
              type: 'string',
              description: 'Summary of why this change is needed and any risks.',
            },
            // L2 control_plane fields
            steps: {
              type: 'array',
              items: {
                type: 'object',
                required: ['service', 'operation', 'input', 'reason'],
                properties: {
                  service: { type: 'string' },
                  operation: { type: 'string' },
                  input: { type: 'object' },
                  reason: { type: 'string' },
                },
              },
            },
            // L3 batch_job fields
            job_kind: {
              type: 'string',
              enum: [
                'copy',
                'sync',
                'patch_metadata',
                're_tier',
                'glacier_restore',
                'cleanup_multipart',
                'cleanup_delete_markers',
                'cleanup_noncurrent',
                'cleanup_lakehouse_orphans',
              ],
            },
            bucket: { type: 'string' },
            prefix: { type: 'string' },
            target_account_id: {
              type: 'string',
              description:
                'Optional destination account for cross-account/cross-cloud streaming copy/sync.',
            },
            target_bucket: { type: 'string' },
            target_prefix: { type: 'string' },
            verify_checksum: {
              type: 'boolean',
              description:
                'Verify SHA-256 read-back on cross-account streaming transfers (default true).',
            },
            metadata_patch: { type: 'object' },
            storage_class: { type: 'string' },
            restore_days: { type: 'integer' },
            restore_tier: { type: 'string', enum: ['Expedited', 'Standard', 'Bulk'] },
            older_than_days: { type: 'number' },
            orphan_keys: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Exact unreferenced Iceberg/Delta keys for cleanup_lakehouse_orphans (from table_health).',
            },
            min_age_hours: {
              type: 'number',
              description:
                'Safety retention window in hours (default 24) protecting in-flight writers.',
            },
            canary_size: { type: 'integer' },
            concurrency: { type: 'integer' },
          },
        },
      },
      async execute(args, ctx) {
        if (ctx.isChild) {
          return wrapError(
            ctx,
            'plan_change',
            new SecurityPolicyError(
              'CHILD_CANNOT_PROPOSE',
              'Delegated child agents are read-only and cannot propose changes.',
            ),
          )
        }
        const kind = String(args.kind ?? '')
        try {
          if (kind === 'control_plane') {
            const plan = await deps.plans.propose({
              sessionId: ctx.sessionId,
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              title: String(args.title ?? 'Change Plan'),
              summary: String(args.summary ?? ''),
              steps:
                (args.steps as Array<{
                  service: string
                  operation: string
                  input: Record<string, unknown>
                  reason: string
                }>) ?? [],
            })
            ctx.emit?.({
              type: 'plan_proposed',
              sessionId: ctx.sessionId,
              planId: plan.id,
              title: plan.title,
              stepCount: plan.steps.length,
            })
            return wrapEvidence(
              ctx,
              'plan',
              {
                planId: plan.id,
                status: plan.status,
                steps: plan.steps.length,
                preflightNotes: plan.preflightNotes,
                note: 'Waiting for out-of-band human approval. Turn ends here.',
              },
              `Proposed L2 plan "${plan.title}" (${plan.steps.length} step(s))`,
              true,
            )
          }

          if (kind === 'batch_job') {
            const jobInput: CreateJobInput = {
              sessionId: ctx.sessionId,
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              kind: String(args.job_kind ?? '') as BatchJobKind,
              title: String(args.title ?? 'Batch Job'),
              bucket: String(args.bucket ?? ''),
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              targetAccountId:
                typeof args.target_account_id === 'string' ? args.target_account_id : undefined,
              targetBucket: typeof args.target_bucket === 'string' ? args.target_bucket : undefined,
              targetPrefix: typeof args.target_prefix === 'string' ? args.target_prefix : undefined,
              verifyChecksum:
                typeof args.verify_checksum === 'boolean' ? args.verify_checksum : undefined,
              metadataPatch: args.metadata_patch as CreateJobInput['metadataPatch'],
              storageClass: typeof args.storage_class === 'string' ? args.storage_class : undefined,
              restoreDays: typeof args.restore_days === 'number' ? args.restore_days : undefined,
              restoreTier: args.restore_tier as CreateJobInput['restoreTier'],
              olderThanDays:
                typeof args.older_than_days === 'number' ? args.older_than_days : undefined,
              orphanKeys: Array.isArray(args.orphan_keys)
                ? (args.orphan_keys as string[])
                : undefined,
              minAgeHours: typeof args.min_age_hours === 'number' ? args.min_age_hours : undefined,
              canarySize: typeof args.canary_size === 'number' ? args.canary_size : undefined,
              concurrency: typeof args.concurrency === 'number' ? args.concurrency : undefined,
            }
            const job = await deps.jobs.proposeDryRun(jobInput)
            ctx.emit?.({
              type: 'job_proposed',
              sessionId: ctx.sessionId,
              jobId: job.id,
              title: job.title,
              manifest: job.manifest,
            })
            return wrapEvidence(
              ctx,
              'job',
              {
                jobId: job.id,
                status: job.status,
                manifest: job.manifest,
                canarySize: job.canarySize,
                note: 'Dry-Run complete. Waiting for out-of-band human approval. Turn ends here.',
              },
              `Proposed L3 job "${job.title}" (${job.manifest.objectCount} objects)`,
              true,
            )
          }

          throw new Error(`Unknown plan_change kind "${kind}".`)
        } catch (err) {
          return wrapError(ctx, 'plan_change', err)
        }
      },
    },

    // 6. job (Inspect L3 batch job progress and dead-letter queue)
    {
      name: 'job',
      readOnly: true,
      schema: {
        name: 'job',
        description:
          'Inspect L3 data-plane batch jobs: list jobs, get status/progress, or read failed dead-letter keys.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'status', 'dead_letters'] },
            job_id: { type: 'string' },
            limit: { type: 'integer' },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? 'list')
        try {
          if (action === 'list') {
            const list = deps.jobs.list()
            return wrapEvidence(ctx, 'job', list, `${list.length} batch job(s)`)
          }
          const id = String(args.job_id ?? '')
          if (action === 'status') {
            const job = deps.jobs.get(id)
            if (!job) throw new Error(`Batch job "${id}" not found.`)
            return wrapEvidence(
              ctx,
              'job',
              job,
              `Job ${job.status}: ${job.succeeded}/${job.manifest.objectCount}`,
            )
          }
          if (action === 'dead_letters') {
            const dlq = deps.jobs.deadLetters(id, typeof args.limit === 'number' ? args.limit : 50)
            return wrapEvidence(ctx, 'job', dlq, `${dlq.length} dead-letter item(s)`)
          }
          throw new Error(`Unknown job action "${action}".`)
        } catch (err) {
          return wrapError(ctx, 'job', err)
        }
      },
    },

    // 7. workspace (Durable path-jailed notes, queries, exports)
    {
      name: 'workspace',
      readOnly: false,
      schema: {
        name: 'workspace',
        description:
          'Read and manage durable files in the agent workspace (notes/, queries/, playbooks/, exports/). Paths are relative and path-jailed; secrets are redacted on write.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'read', 'write', 'search', 'delete', 'distill_skill'],
            },
            path: { type: 'string' },
            name: { type: 'string', description: 'Skill slug name when action="distill_skill".' },
            description: {
              type: 'string',
              description: 'Short one-line description when action="distill_skill".',
            },
            content: { type: 'string' },
            query: { type: 'string' },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? 'list')
        const path = typeof args.path === 'string' ? args.path : ''
        try {
          if (action === 'list') {
            const list = deps.artifacts.list(path)
            return wrapEvidence(ctx, 'workspace', list, `${list.length} workspace item(s)`)
          }
          if (action === 'read') {
            const res = deps.artifacts.read(path)
            return wrapEvidence(ctx, 'workspace', res, `Read ${path}`)
          }
          if (action === 'search') {
            const hits = deps.artifacts.search(String(args.query ?? ''), path)
            return wrapEvidence(ctx, 'workspace', hits, `${hits.length} match(es)`)
          }
          if (ctx.actor === 'mcp') {
            throw new SecurityPolicyError(
              'MCP_WORKSPACE_READONLY',
              'Workspace mutations are disabled over MCP by default.',
            )
          }
          if (action === 'write') {
            const entry = deps.artifacts.write(path, String(args.content ?? ''))
            return wrapEvidence(ctx, 'workspace', entry, `Wrote ${entry.path}`)
          }
          if (action === 'delete') {
            deps.artifacts.delete(path)
            return wrapEvidence(ctx, 'workspace', { deleted: path }, `Deleted ${path}`)
          }
          if (action === 'distill_skill') {
            const name = String(args.name ?? path ?? '').trim()
            const desc = String(args.description ?? name)
            const body = String(args.content ?? '').trim()
            if (!name || !body) {
              throw new Error(
                'workspace(action="distill_skill") requires name (or path) and content.',
              )
            }
            const saved = deps.playbooks.saveUserSkill(name, desc, body)
            return wrapEvidence(
              ctx,
              'workspace',
              saved,
              `Distilled living skill "${saved.name}" into skills/`,
            )
          }
          throw new Error(`Unknown workspace action "${action}".`)
        } catch (err) {
          return wrapError(ctx, 'workspace', err)
        }
      },
    },

    // 8. delegate (Parallel Specialist Swarm — read-only child sub-agents with live event lanes)
    {
      name: 'delegate',
      readOnly: true,
      schema: {
        name: 'delegate',
        description:
          'Delegate one or more independent read-only investigations concurrently to specialist sub-agents (security_auditor, cost_finops, lakehouse_doctor, log_forensics, general). Sub-agents share read tools & scope, stream live progress lanes, and cannot propose mutations. Pass either { task, title, role } for one sub-agent OR { tasks: [{ role, title, task, max_steps }] } for a parallel swarm.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            role: {
              type: 'string',
              enum: [
                'security_auditor',
                'cost_finops',
                'lakehouse_doctor',
                'log_forensics',
                'general',
              ],
            },
            task: {
              type: 'string',
              description: 'Self-contained investigation prompt (single mode).',
            },
            goal: { type: 'string', description: 'Alias for task (single mode).' },
            max_steps: { type: 'integer', description: 'Step budget per sub-agent (default 10).' },
            tasks: {
              type: 'array',
              description: 'Parallel specialist swarm batch (runs all items concurrently).',
              items: {
                type: 'object',
                required: ['task'],
                properties: {
                  role: { type: 'string' },
                  title: { type: 'string' },
                  task: { type: 'string' },
                  max_steps: { type: 'integer' },
                },
              },
            },
          },
        },
      },
      async execute(args, ctx) {
        if (ctx.isChild || !ctx.delegateRun) {
          return wrapError(
            ctx,
            'delegate',
            new SecurityPolicyError('DELEGATE_UNAVAILABLE', 'Nested delegation is not allowed.'),
          )
        }
        try {
          const ROLE_HINTS: Record<string, string> = {
            security_auditor:
              '[Role: Security Auditor] Focus on 403 multi-layer access evaluation, BPA, KMS key policy, CloudFront OAC, and CloudTrail change forensics. Cite exact policy SIDs and ARNs.',
            cost_finops:
              '[Role: Storage FinOps] Focus on 128KiB IA billing traps, noncurrent versions, stale multipart uploads, DuckDB prefix cost rollups, and quantified $/mo savings.',
            lakehouse_doctor:
              '[Role: Lakehouse Doctor] Focus on Iceberg Avro manifest lineage, Delta checkpoints, Hudi timelines, small-file fragmentation, and fail-closed orphan detection.',
            log_forensics:
              '[Role: Log Forensics] Focus on DuckDB Access Log / CloudTrail SQL attribution for 503 SlowDown hot prefixes, 403 callers, and egress anomalies.',
          }
          const batch =
            Array.isArray(args.tasks) && args.tasks.length > 0
              ? (
                  args.tasks as Array<{
                    role?: string
                    title?: string
                    task?: string
                    goal?: string
                    max_steps?: number
                  }>
                ).slice(0, 6)
              : [
                  {
                    role: typeof args.role === 'string' ? args.role : 'general',
                    title: typeof args.title === 'string' ? args.title : 'Sub-investigation',
                    task: String(args.task ?? args.goal ?? ''),
                    max_steps: typeof args.max_steps === 'number' ? args.max_steps : undefined,
                  },
                ]

          const runs = await Promise.all(
            batch.map(async (item, idx) => {
              const role = item.role || 'general'
              const title = item.title || `${role} #${idx + 1}`
              const rawTask = String(item.task ?? item.goal ?? '').trim()
              const prompt = ROLE_HINTS[role] ? `${ROLE_HINTS[role]}\n\nTask: ${rawTask}` : rawTask
              const maxSteps =
                typeof item.max_steps === 'number' ? Math.max(1, Math.min(item.max_steps, 16)) : 10
              const res = await ctx.delegateRun!(prompt, title, role, maxSteps)
              return { role, title, ...res }
            }),
          )

          const totalCalls = runs.reduce((s, r) => s + r.toolCalls, 0)
          const payload = runs.length === 1 ? runs[0] : { swarmSize: runs.length, results: runs }
          return wrapEvidence(
            ctx,
            'delegate',
            payload,
            runs.length === 1
              ? `Child (${runs[0]!.role}) finished (${totalCalls} call(s))`
              : `Swarm (${runs.length} specialists) finished (${totalCalls} call(s))`,
          )
        } catch (err) {
          return wrapError(ctx, 'delegate', err)
        }
      },
    },

    // 9. ask (Structured user clarification)
    {
      name: 'ask',
      readOnly: true,
      schema: {
        name: 'ask',
        description: 'Ask the user a focused question with optional choices and end the turn.',
        parameters: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      async execute(args, ctx) {
        const question = redactText(String(args.question ?? ''))
        const options = Array.isArray(args.options)
          ? args.options.map((o) => redactText(String(o)))
          : []
        ctx.emit?.({ type: 'ask', sessionId: ctx.sessionId, question, options })
        return {
          modelContent: `Asked user: ${question}`,
          status: 'ok',
          evidenceId: ctx.callId,
          summary: question.slice(0, 120),
          terminateTurn: true,
        }
      },
    },

    // 10. update_investigation_plan (Structured Plan-Act-Verify Hypothesis Checklist)
    {
      name: 'update_investigation_plan',
      readOnly: true,
      schema: {
        name: 'update_investigation_plan',
        description:
          'Publish or update your structured Plan-Act-Verify investigation checklist/hypotheses so the operator sees live diagnostic progress (pending, in_progress, confirmed, ruled_out, done). Use for multi-step troubleshooting, cost audits, or compliance remediation.',
        parameters: {
          type: 'object',
          required: ['steps'],
          properties: {
            steps: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'title', 'status'],
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  status: {
                    type: 'string',
                    enum: ['pending', 'in_progress', 'confirmed', 'ruled_out', 'done'],
                  },
                  evidence_id: { type: 'string' },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async execute(args, ctx) {
        const rawSteps = Array.isArray(args.steps) ? (args.steps as Record<string, unknown>[]) : []
        const validStatuses = new Set(['pending', 'in_progress', 'confirmed', 'ruled_out', 'done'])
        const steps: InvestigationStep[] = rawSteps.slice(0, 12).map((s, idx) => ({
          id: String(s.id ?? `step-${idx + 1}`).slice(0, 40),
          title: redactText(String(s.title ?? `Step ${idx + 1}`)).slice(0, 140),
          status: (validStatuses.has(String(s.status))
            ? String(s.status)
            : 'pending') as InvestigationStep['status'],
          ...(typeof s.evidence_id === 'string' && s.evidence_id
            ? { evidenceId: s.evidence_id.slice(0, 80) }
            : {}),
          ...(typeof s.note === 'string' && s.note
            ? { note: redactText(s.note).slice(0, 200) }
            : {}),
        }))
        ctx.emit?.({ type: 'plan_progress', sessionId: ctx.sessionId, steps })
        const doneCount = steps.filter(
          (s) => s.status === 'done' || s.status === 'confirmed' || s.status === 'ruled_out',
        ).length
        return {
          modelContent: JSON.stringify({ ok: true, total: steps.length, resolved: doneCount }),
          status: 'ok',
          evidenceId: ctx.callId,
          summary: `Investigation plan updated (${doneCount}/${steps.length} resolved)`,
        }
      },
    },

    // 11. sandbox_run (Zero-Credential, Zero-Network Computation Sandbox over Evidence & Workspace)
    {
      name: 'sandbox_run',
      readOnly: true,
      schema: {
        name: 'sandbox_run',
        description:
          'Execute short, pure JavaScript analysis inside a zero-credential, zero-network VM sandbox (3s timeout) over session #ev-* evidence and workspace files. Use for novel JSON/CSV/XML parsing, multi-bucket reconciliation, exact billing math, or custom correlations instead of guessing. Available globals: readEvidence(callId), readEvidenceJson(callId), readWorkspace(relPath), listWorkspace(), writeWorkspace(relPath, content), parseCsv(text), sha256(text), bytesToHuman(n), console.log(...). Return your final value.',
        parameters: {
          type: 'object',
          required: ['code'],
          properties: {
            code: {
              type: 'string',
              description: 'JavaScript function body ending with `return ...`.',
            },
            timeout_ms: {
              type: 'integer',
              description: 'Optional timeout in ms (200-5000, default 3000).',
            },
          },
        },
      },
      async execute(args, ctx) {
        const res = runIsolatedSandbox(
          { artifacts: deps.artifacts, audit: deps.broker.audit },
          {
            code: String(args.code ?? ''),
            sessionId: ctx.sessionId,
            actor: ctx.actor,
            timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
            allowWorkspaceWrite: ctx.actor !== 'mcp',
          },
        )
        if (!res.ok) {
          return {
            modelContent: `Sandbox error (${res.elapsedMs}ms): ${res.error ?? 'Unknown error'}`,
            status: res.error?.includes('blocked') ? 'refused' : 'error',
            evidenceId: ctx.callId,
            summary: `Sandbox failed: ${(res.error ?? '').slice(0, 100)}`,
          }
        }
        return wrapEvidence(
          ctx,
          'sandbox',
          { result: res.result, logs: res.logs, elapsedMs: res.elapsedMs },
          `Sandbox computed result in ${res.elapsedMs}ms`,
        )
      },
    },
  ]

  return tools
}
