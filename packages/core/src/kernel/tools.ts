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
  evaluateAccess,
} from '../diagnose/access-graph.js'
import { type LifecycleSimulationInput, simulateLifecycle } from '../diagnose/cost-sim.js'
import { renderFleetPostureMarkdown, runFleetPostureAudit } from '../diagnose/fleet-audit.js'
import { analyzeAccessLogAttribution } from '../diagnose/log-attribution.js'
import { diagnosePresignedUrl, runNetProbe } from '../diagnose/net-probe.js'
import {
  analyzeTableHealth,
  parseDeltaLogCommits,
  parseIcebergMetadataJson,
} from '../diagnose/table-health.js'
import type { ChangePlanEngine } from '../plans/change-plan.js'
import type { BatchJobEngine, CreateJobInput } from '../plans/job-engine.js'
import { redactText, wrapUntrusted } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'
import type { NativeAdminAction, NativeCloudAdmin } from '../storage/admin-apis.js'
import { type CapabilityBroker, describeAwsError, SUPPORTED_SERVICES } from '../storage/broker.js'
import type { AgentEvent, BatchJobKind } from '../types.js'
import type { ArtifactWorkspace } from './artifacts.js'
import type { PlaybookStore } from './playbooks.js'
import type { LlmToolSchema } from './providers.js'

export interface ToolExecutionContext {
  sessionId: string
  callId: string
  actor: 'agent' | 'mcp' | 'daemon'
  signal?: AbortSignal
  maxResultChars: number
  isChild?: boolean
  emit?: (event: AgentEvent) => void
  delegateRun?: (task: string, title: string) => Promise<{ answer: string; toolCalls: number }>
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
              enum: ['sql', 'bucket_listing', 'access_logs'],
              description: 'Default "sql".',
            },
            sql: {
              type: 'string',
              description: 'Read-only DuckDB SELECT/WITH/DESCRIBE/SUMMARIZE query.',
            },
            account_id: {
              type: 'string',
              description: 'Account id/name when querying s3:// URIs or bucket_listing.',
            },
            bucket: { type: 'string', description: 'Bucket name for mode="bucket_listing".' },
            prefix: { type: 'string', description: 'Optional prefix for mode="bucket_listing".' },
            file_path: {
              type: 'string',
              description: 'Local workspace file path/glob for mode="access_logs".',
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
                'cost_sim',
                'table_health',
                'net_probe',
                'presigned_url',
                'fleet_audit',
                'log_attribution',
              ],
            },
            account_id: { type: 'string' },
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
            // access_graph
            request: { type: 'object', description: 'AccessRequestContext for access_graph.' },
            state: { type: 'object', description: 'AccessStateSnapshot for access_graph.' },
            // cost_sim
            simulation: { type: 'object', description: 'LifecycleSimulationInput for cost_sim.' },
            // table_health
            bucket: { type: 'string', description: 'Bucket for table_health.' },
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
          if (kind === 'cost_sim') {
            const sim = simulateLifecycle(args.simulation as LifecycleSimulationInput)
            return wrapEvidence(
              ctx,
              'diagnose',
              sim,
              `Cost sim: $${sim.currentMonthlyUsd} -> $${sim.projectedMonthlyUsd}/mo (savings $${sim.monthlySavingsUsd}/mo)`,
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

            // Auto-parse Iceberg metadata or Delta Lake commit log when caller didn't pass explicit refs
            if (!referencedDataKeys) {
              const icebergMetas = listed.objects
                .filter((o) => /(?:^|\/)metadata\/.*\.metadata\.json$/i.test(o.key))
                .sort((a, b) => a.key.localeCompare(b.key))
              const deltaLogs = listed.objects
                .filter((o) => /(?:^|\/)_delta_log\/\d+\.json$/i.test(o.key))
                .sort((a, b) => a.key.localeCompare(b.key))

              if (deltaLogs.length > 0) {
                const commits: string[] = []
                for (const logObj of deltaLogs.slice(-50)) {
                  const res = (await deps.broker.read({
                    accountId,
                    service: 's3',
                    operation: 'GetObject',
                    input: { Bucket: bucket, Key: logObj.key },
                    sessionId: ctx.sessionId,
                    actor: ctx.actor,
                    signal: ctx.signal,
                  })) as { Body?: { text?: string } }
                  if (res.Body?.text) commits.push(res.Body.text)
                }
                const parsedDelta = parseDeltaLogCommits(commits)
                referencedDataKeys = parsedDelta.activePaths
                snapshotCount ??= parsedDelta.commitCount
              } else if (icebergMetas.length > 0) {
                const latestMeta = icebergMetas.at(-1)!
                const res = (await deps.broker.read({
                  accountId,
                  service: 's3',
                  operation: 'GetObject',
                  input: { Bucket: bucket, Key: latestMeta.key },
                  sessionId: ctx.sessionId,
                  actor: ctx.actor,
                  signal: ctx.signal,
                })) as { Body?: { text?: string } }
                if (res.Body?.text) {
                  const parsedIce = parseIcebergMetadataJson(res.Body.text)
                  snapshotCount ??= parsedIce.snapshotCount
                  if (parsedIce.referencedPaths.length > 0) {
                    referencedDataKeys = parsedIce.referencedPaths
                  }
                }
              }
            }

            const report = analyzeTableHealth({
              prefix,
              objects: listed.objects,
              referencedDataKeys,
              snapshotCount,
            })
            return wrapEvidence(
              ctx,
              'diagnose',
              report,
              `Table (${report.tableFormat}): ${report.totalDataFiles} files, ${report.findings.length} finding(s)`,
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
            action: { type: 'string', enum: ['list', 'read', 'write', 'search', 'delete'] },
            path: { type: 'string' },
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
          throw new Error(`Unknown workspace action "${action}".`)
        } catch (err) {
          return wrapError(ctx, 'workspace', err)
        }
      },
    },

    // 8. delegate (Parallel read-only child sub-agent)
    {
      name: 'delegate',
      readOnly: true,
      schema: {
        name: 'delegate',
        description:
          'Delegate an independent read-only investigation (e.g., auditing one bucket/region/account in parallel) to a child agent with the same read tools and scope. Child agents cannot propose changes.',
        parameters: {
          type: 'object',
          required: ['task'],
          properties: {
            title: { type: 'string' },
            task: { type: 'string', description: 'Complete, self-contained investigation prompt.' },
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
          const title = String(args.title ?? 'Sub-investigation')
          const res = await ctx.delegateRun(String(args.task ?? ''), title)
          return wrapEvidence(ctx, 'delegate', res, `Child finished (${res.toolCalls} call(s))`)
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
  ]

  return tools
}
