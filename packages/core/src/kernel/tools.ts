/**
 * Purified Agent-Native Tool Registry (v51).
 *
 * 7 Orthogonal High-Leverage Primitives + 3 Native Canvas/Harness Signals:
 *   1. `storage_read`   — Universal read-only multi-cloud API & parallel listing
 *   2. `sql_query`      — Zero-copy hardened multi-cloud DuckDB SQL analytics
 *   3. `sandbox_run`    — Zero-credential, zero-network JS VM over #ev-* & workspace
 *   4. `verify_truth`   — Strictly non-hallucinable deterministic kernels:
 *                         `access_graph` | `iac_review` | `table_health` | `net_probe`
 *   5. `propose_change` — Unified L2 Control-Plane Plan + L3 Data-Plane Batch Job governance
 *   6. `delegate`       — Unrestricted dynamic parallel read-only sub-agent swarm (NO hardcoded roles)
 *   7. `workspace`      — Evidence slicing (`#ev-*`), workspace files & Living Skills (`/learn`)
 *   + `render_view`     — True Agent-Native Generative UI (metrics, table, bar_chart, diff, access_graph, timeline)
 *   + `ask`             — Interactive human decision card
 *   + `update_plan`     — Live investigation checklist
 *
 * Notice what is structurally ABSENT:
 * - NO raw `shell` with cloud credentials in env.
 * - NO direct mutation tool outside human-approved `propose_change`.
 * - NO bloated 11-way hardcoded workflow switches or rigid sub-agent role enums.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DuckDbEngine } from '../analytics/duckdb.js'
import {
  type AccessRequestContext,
  type AccessStateSnapshot,
  diagnoseLiveAccess,
  evaluateAccess,
  type PolicyDocument,
} from '../diagnose/access-graph.js'
import { reviewIacContent } from '../diagnose/iac-review.js'
import { diagnosePresignedUrl, runNetProbe } from '../diagnose/net-probe.js'
import { inspectLiveTableHealth } from '../diagnose/table-health.js'
import type { ChangePlanEngine } from '../plans/change-plan.js'
import { exportChangePlanAsIac } from '../plans/iac-export.js'
import type { BatchJobEngine, CreateJobInput } from '../plans/job-engine.js'
import { redactText, wrapUntrusted } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'
import type { GlobalEventBus } from '../server/event-bus.js'
import type { NativeAdminAction, NativeCloudAdmin } from '../storage/admin-apis.js'
import { type CapabilityBroker, describeAwsError, SUPPORTED_SERVICES } from '../storage/broker.js'
import type { AgentEvent, BatchJobKind, GenerativeViewSpec, InvestigationStep } from '../types.js'
import type { ArtifactWorkspace } from './artifacts.js'
import type { MemoryCategory, TopologyMemoryStore } from './memory.js'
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
  ) => Promise<{ answer: string; toolCalls: number; evidenceIds?: string[] }>
}

export interface ToolExecutionResult {
  modelContent: string
  status: 'ok' | 'refused' | 'error'
  evidenceId?: string
  summary: string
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
  memory?: TopologyMemoryStore
  events?: GlobalEventBus
}

export function createToolRegistry(deps: ToolRegistryDeps): AgentTool[] {
  const wrapEvidence = (
    ctx: ToolExecutionContext,
    source: string,
    payload: unknown,
    summary: string,
    terminateTurn = false,
    status: 'ok' | 'error' = 'ok',
  ): ToolExecutionResult => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    const stored = deps.artifacts.storeEvidence(ctx.sessionId, ctx.callId, text, ctx.maxResultChars)
    return {
      modelContent: wrapUntrusted(source, stored.slice, ctx.callId),
      status,
      evidenceId: ctx.callId,
      summary,
      terminateTurn,
      raw: payload,
    }
  }

  /** Lightweight redacted untrusted wrapper for workspace/evidence inspection (avoids recursive evidence-of-evidence files). */
  const wrapDirect = (
    ctx: ToolExecutionContext,
    source: string,
    payload: unknown,
    summary: string,
  ): ToolExecutionResult => {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    const clean = redactText(raw)
    const slice =
      clean.length <= ctx.maxResultChars
        ? clean
        : `${clean.slice(0, ctx.maxResultChars)}\n… (${clean.length - ctx.maxResultChars} more chars truncated; pass offset/length to read more)`
    return {
      modelContent: wrapUntrusted(source, slice),
      status: 'ok',
      summary,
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

  return [
    // 1. storage_read — Universal read-only multi-cloud API & parallel listing
    {
      name: 'storage_read',
      readOnly: true,
      schema: {
        name: 'storage_read',
        description: `Read-only multi-cloud storage API across AWS S3 (${SUPPORTED_SERVICES.join(', ')}), MinIO, Cloudflare R2, Ceph RGW, Alibaba OSS, Google Cloud Storage (GCS), and Azure Blob. Actions: "call" (one read operation; optional region override), "list_parallel" (prefix-split listing), "native_admin" (ops: gcs_list_buckets, gcs_get_bucket, gcs_get_iam_policy, gcs_list_objects, azure_list_containers, azure_get_container_acl, azure_list_blobs, r2_list_buckets, r2_get_public_domains, minio_health, ceph_rgw_info; pass tenant_id for GCP project ID or Cloudflare account ID), "discover".`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['call', 'list_parallel', 'native_admin', 'discover'],
            },
            account_id: { type: 'string' },
            region: {
              type: 'string',
              description: 'Optional AWS region override for cross-region S3/KMS/CloudTrail reads.',
            },
            tenant_id: {
              type: 'string',
              description: 'Optional GCP project ID or Cloudflare account ID for native_admin.',
            },
            service: { type: 'string' },
            operation: { type: 'string' },
            params: { type: 'object' },
            bucket: { type: 'string' },
            prefix: { type: 'string' },
            max_objects: { type: 'integer' },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? 'call')
        const accountId = typeof args.account_id === 'string' ? args.account_id : undefined
        const region =
          typeof args.region === 'string' && args.region.trim() ? args.region.trim() : undefined
        try {
          if (action === 'discover') {
            return wrapEvidence(
              ctx,
              'storage',
              {
                services: SUPPORTED_SERVICES,
                accounts: deps.broker.registry.list().map((a) => ({
                  id: a.id,
                  name: a.name,
                  kind: a.kind,
                  env: a.env,
                  region: a.region,
                  scope: a.scope,
                })),
              },
              'Discovered supported storage services and configured accounts',
            )
          }
          if (action === 'list_parallel') {
            const listed = await deps.broker.listObjectsParallel({
              accountId,
              bucket: String(args.bucket ?? ''),
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              maxKeys: typeof args.max_objects === 'number' ? args.max_objects : 5000,
              sessionId: ctx.sessionId,
              signal: ctx.signal,
            })
            return wrapEvidence(
              ctx,
              'storage',
              listed,
              `Listed ${listed.objects.length} objects in ${String(args.bucket ?? '')}`,
            )
          }
          if (action === 'native_admin') {
            if (!deps.nativeAdmin) throw new Error('Native cloud admin client unavailable.')
            const op = String(args.operation ?? '') as NativeAdminAction
            const res = await deps.nativeAdmin.read({
              accountId,
              action: op,
              tenantId: typeof args.tenant_id === 'string' ? args.tenant_id : undefined,
              bucket: typeof args.bucket === 'string' ? args.bucket : undefined,
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              maxResults: typeof args.max_objects === 'number' ? args.max_objects : undefined,
              sessionId: ctx.sessionId,
              actor: ctx.actor,
              signal: ctx.signal,
            })
            return wrapEvidence(ctx, 'native_admin', res, `native:${op}`)
          }
          if (action !== 'call') {
            throw new Error(
              `Unknown storage_read action "${action}". Valid actions: call, list_parallel, native_admin, discover.`,
            )
          }
          const service = String(args.service ?? 's3')
          const operation = String(args.operation ?? 'ListBuckets')
          const result = await deps.broker.read({
            accountId,
            region,
            service,
            operation,
            input: (args.params as Record<string, unknown>) ?? {},
            sessionId: ctx.sessionId,
            actor: ctx.actor,
            signal: ctx.signal,
          })
          return wrapEvidence(ctx, 'storage', result, `${service}:${operation}`)
        } catch (err) {
          return wrapError(ctx, 'storage', err)
        }
      },
    },

    // 2. sql_query — Hardened zero-copy multi-cloud DuckDB SQL
    {
      name: 'sql_query',
      readOnly: true,
      schema: {
        name: 'sql_query',
        description:
          'Run read-only DuckDB SQL directly over s3://, s3a://, gs://, az:// Parquet/CSV/JSONL/Access Logs/S3 Inventory, workspace files (`workspace://file.csv` or relative `file.csv`), current-session evidence (`evidence://<callId>`), or live bucket object metadata (`bucket` param registers an `objects` table with columns: key VARCHAR, size BIGINT, last_modified VARCHAR, storage_class VARCHAR, etag VARCHAR). Enforces memory/thread/timeout caps and bucket scope.',
        parameters: {
          type: 'object',
          required: ['sql'],
          properties: {
            sql: { type: 'string' },
            account_id: { type: 'string' },
            bucket: {
              type: 'string',
              description:
                'Optional bucket to materialize as `objects(key, size, last_modified, storage_class, etag)` table.',
            },
            prefix: { type: 'string' },
            max_rows: { type: 'integer' },
          },
        },
      },
      async execute(args, ctx) {
        const sql = String(args.sql ?? '')
        const accountId = typeof args.account_id === 'string' ? args.account_id : undefined
        const maxRows = typeof args.max_rows === 'number' ? args.max_rows : 200
        const sessionEvidenceDir = join(deps.artifacts.sessionDir(ctx.sessionId, false), 'evidence')
        try {
          if (typeof args.bucket === 'string' && args.bucket) {
            const listed = await deps.broker.listObjectsParallel({
              accountId,
              bucket: args.bucket,
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              maxKeys: 25_000,
              sessionId: ctx.sessionId,
              signal: ctx.signal,
            })
            const res = await deps.duckdb.queryObjectsListing({
              objects: listed.objects,
              sql,
              sessionId: ctx.sessionId,
              maxRows,
            })
            return wrapEvidence(ctx, 'duckdb', res, `${res.rowCount} row(s) (${res.elapsedMs}ms)`)
          }
          const res = await deps.duckdb.query({
            sql,
            accountId,
            sessionId: ctx.sessionId,
            maxRows,
            sessionEvidenceDir,
          })
          return wrapEvidence(ctx, 'duckdb', res, `${res.rowCount} row(s) (${res.elapsedMs}ms)`)
        } catch (err) {
          return wrapError(ctx, 'duckdb', err)
        }
      },
    },

    // 3. sandbox_run — Zero-credential, zero-network analytical JS VM
    {
      name: 'sandbox_run',
      readOnly: true,
      schema: {
        name: 'sandbox_run',
        description:
          'Run pure JavaScript inside an OS-isolated, zero-credential, zero-network VM sandbox (3s CPU cap) over session #ev-* evidence and workspace files for ANY custom cost math, log correlation, CloudTrail attribution, JSON/CSV/XML reconciliation, or lifecycle synthesis. Globals: listEvidence(), readEvidence(callId), readEvidenceJson(callId), readWorkspace(path), listWorkspace(), writeWorkspace(path, content), parseCsv(text), sha256(text), bytesToHuman(n), storageCost({ objectCount, avgObjectBytes, targetClass, retentionDays?, minSizeFilterBytes? }), parsePresignedUrl(url), summarizeCloudTrail(events), console.log(...).',
        parameters: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', description: 'JS function body ending with `return ...`.' },
            timeout_ms: { type: 'integer' },
          },
        },
      },
      async execute(args, ctx) {
        const res = await runIsolatedSandbox(
          { artifacts: deps.artifacts, audit: deps.broker.audit },
          {
            code: String(args.code ?? ''),
            sessionId: ctx.sessionId,
            actor: ctx.actor,
            timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
            allowWorkspaceWrite: ctx.actor !== 'mcp' && !ctx.isChild,
            signal: ctx.signal,
          },
        )
        if (!res.ok) {
          return {
            modelContent: `Sandbox error (${res.elapsedMs}ms): ${res.error ?? 'Execution failed'}`,
            status: 'error',
            summary: `sandbox_run failed: ${(res.error ?? '').slice(0, 100)}`,
          }
        }
        return wrapEvidence(
          ctx,
          'sandbox',
          { result: res.result, logs: res.logs, elapsedMs: res.elapsedMs },
          `sandbox_run ok (${res.elapsedMs}ms)`,
        )
      },
    },

    // 4. verify_truth — Strictly the 4 deterministic non-hallucinable truth engines
    {
      name: 'verify_truth',
      readOnly: true,
      schema: {
        name: 'verify_truth',
        description:
          'Invoke a deterministic zero-hallucination storage truth engine. ONLY 4 engines exist (compose everything else via storage_read + sql_query + sandbox_run): "access_graph" (9-layer AWS S3/KMS/BPA/SCP/OAC/AccessPoint evaluator — pass live=true + bucket to auto-collect), "iac_review" (Terraform Plan JSON/HCL/CloudFormation security & cost audit), "table_health" (binary Apache Iceberg Avro OCF / Delta Lake Parquet checkpoint / Hudi lineage parser), "net_probe" (DNS-pinned SSRF-safe HTTP/CORS/TLS probe or SigV4 presigned URL decoder).',
        parameters: {
          type: 'object',
          required: ['engine'],
          properties: {
            engine: {
              type: 'string',
              enum: ['access_graph', 'iac_review', 'table_health', 'net_probe'],
            },
            account_id: { type: 'string' },
            bucket: { type: 'string' },
            key: {
              type: 'string',
              description: 'Optional object key for live HeadObject KMS & GetObjectAcl collection.',
            },
            prefix: { type: 'string' },
            live: { type: 'boolean' },
            request: { type: 'object' },
            state: { type: 'object' },
            content: { type: 'string' },
            filename: { type: 'string' },
            url: { type: 'string' },
            method: { type: 'string', enum: ['HEAD', 'GET', 'OPTIONS'] },
            headers: { type: 'object' },
            decode_presigned: { type: 'boolean' },
            referenced_data_keys: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      async execute(args, ctx) {
        const engine = String(args.engine ?? args.kind ?? '')
        const accountId = typeof args.account_id === 'string' ? args.account_id : undefined
        try {
          if (engine === 'access_graph') {
            const stateObj = (args.state as Record<string, unknown> | undefined) ?? undefined
            if (args.live && typeof args.bucket === 'string') {
              const liveRes = await diagnoseLiveAccess(deps.broker, {
                accountId,
                bucket: args.bucket,
                key: typeof args.key === 'string' ? args.key : undefined,
                request: (args.request as Partial<AccessRequestContext>) ?? {},
                identityPolicy: stateObj?.identityPolicy as PolicyDocument | undefined,
                permissionBoundary: stateObj?.permissionBoundary as PolicyDocument | undefined,
                sessionPolicy: stateObj?.sessionPolicy as PolicyDocument | undefined,
                scpPolicy: stateObj?.scpPolicy as PolicyDocument | undefined,
                vpcePolicy: stateObj?.vpcePolicy as PolicyDocument | undefined,
                sessionId: ctx.sessionId,
                actor: ctx.actor,
                signal: ctx.signal,
              })
              return wrapEvidence(
                ctx,
                'verify_truth',
                liveRes,
                `Live 9-layer access: ${liveRes.evaluation.decision}`,
              )
            }
            if (!args.request || typeof args.request !== 'object') {
              throw new Error(
                'verify_truth(engine="access_graph") requires `request` (e.g. { principalArn, action, bucket, key? }) or `live: true` + `bucket`.',
              )
            }
            const evalRes = evaluateAccess(
              args.request as AccessRequestContext,
              ((stateObj as unknown as AccessStateSnapshot) ?? {}) as AccessStateSnapshot,
            )
            return wrapEvidence(
              ctx,
              'verify_truth',
              evalRes,
              `Access graph: ${evalRes.decision} (public=${evalRes.isPubliclyReachable})`,
            )
          }

          if (engine === 'iac_review') {
            const report = reviewIacContent(
              String(args.content ?? ''),
              typeof args.filename === 'string' ? args.filename : 'main.tf',
            )
            return wrapEvidence(
              ctx,
              'verify_truth',
              report,
              `IaC review: score=${report.summary.score}, critical=${report.summary.critical}, high=${report.summary.high}`,
            )
          }

          if (engine === 'table_health') {
            const report = await inspectLiveTableHealth(
              {
                broker: deps.broker,
                duckdb: deps.duckdb,
                workspaceDir: deps.artifacts.workspaceDir,
              },
              {
                accountId,
                bucket: String(args.bucket ?? ''),
                prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
                referencedDataKeys: Array.isArray(args.referenced_data_keys)
                  ? (args.referenced_data_keys as string[])
                  : undefined,
                sessionId: ctx.sessionId,
                actor: ctx.actor,
                signal: ctx.signal,
              },
            )
            return wrapEvidence(
              ctx,
              'verify_truth',
              report,
              `Table (${report.tableFormat}, ${report.lineageSource}): ${report.totalDataFiles} files, ${report.findings.length} finding(s)`,
            )
          }

          if (engine === 'net_probe') {
            const url = String(args.url ?? '')
            const shouldDecode =
              args.decode_presigned === true ||
              (args.decode_presigned !== false && url.includes('X-Amz-Signature='))
            if (shouldDecode) {
              const decoded = diagnosePresignedUrl(url)
              return wrapEvidence(
                ctx,
                'verify_truth',
                decoded,
                `Presigned URL (${decoded.scheme}): ${decoded.issues.length} issue(s)`,
              )
            }
            let allowedPrivateHost: string | undefined
            try {
              const acct = deps.broker.registry.resolve(accountId)
              if (acct.endpoint) allowedPrivateHost = new URL(acct.endpoint).hostname
            } catch {
              // optional
            }
            const probe = await runNetProbe({
              url,
              method: (args.method as 'HEAD' | 'GET' | 'OPTIONS') ?? 'HEAD',
              headers: args.headers as Record<string, string> | undefined,
              allowedPrivateHost,
              signal: ctx.signal,
            })
            return wrapEvidence(
              ctx,
              'verify_truth',
              probe,
              `HTTP ${probe.status} (${probe.timingMs.total}ms)`,
            )
          }

          throw new Error(
            `Unknown verify_truth engine "${engine}". Valid engines: access_graph, iac_review, table_health, net_probe.`,
          )
        } catch (err) {
          return wrapError(ctx, 'verify_truth', err)
        }
      },
    },

    // 5. propose_change — Unified L2 Control-Plane Plan + L3 Data-Plane Batch Job governance
    {
      name: 'propose_change',
      readOnly: false,
      schema: {
        name: 'propose_change',
        description:
          'Propose or inspect out-of-band human-approved mutations. Actions: "propose_plan" (reversible L2 bucket/policy/lifecycle/KMS plan with pre-change snapshot + automatic pre-apply impact simulation), "propose_job" (L3 data-plane dry-run batch job with canary & manifest), "simulate_plan" (read-only blast-radius impact check), "export_iac" (read-only Terraform HCL or CloudFormation YAML export), "list_plans", "list_jobs", "job_dlq". NEVER executes mutations directly — human approval out-of-band is mandatory.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: [
                'propose_plan',
                'propose_job',
                'simulate_plan',
                'export_iac',
                'list_plans',
                'list_jobs',
                'job_dlq',
              ],
            },
            account_id: { type: 'string' },
            plan_id: { type: 'string' },
            format: { type: 'string', enum: ['terraform', 'cloudformation'] },
            title: { type: 'string' },
            summary: { type: 'string' },
            steps: { type: 'array', items: { type: 'object' } },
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
            dest_bucket: { type: 'string' },
            dest_prefix: { type: 'string' },
            dest_account_id: { type: 'string' },
            target_storage_class: { type: 'string' },
            content_type: { type: 'string' },
            cache_control: { type: 'string' },
            content_encoding: { type: 'string' },
            metadata: { type: 'object' },
            restore_days: { type: 'integer' },
            restore_tier: { type: 'string', enum: ['Expedited', 'Standard', 'Bulk'] },
            older_than_days: { type: 'number' },
            min_age_hours: { type: 'number' },
            orphan_keys: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Explicit orphan object keys returned by verify_truth(engine="table_health") for cleanup_lakehouse_orphans. NEVER pass live referenced keys.',
            },
            job_id: { type: 'string' },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? args.kind ?? '')
        try {
          if (action === 'list_plans') {
            const plans = deps.plans.list()
            return wrapEvidence(ctx, 'propose_change', plans, `${plans.length} L2 plan(s)`)
          }
          if (action === 'list_jobs') {
            const jobs = deps.jobs.list()
            return wrapEvidence(ctx, 'propose_change', jobs, `${jobs.length} L3 job(s)`)
          }
          if (action === 'job_dlq') {
            const dlq = deps.jobs.deadLetters(String(args.job_id ?? ''))
            return wrapEvidence(ctx, 'propose_change', dlq, `${dlq.length} dead-letter item(s)`)
          }
          if (action === 'simulate_plan') {
            const sim = deps.plans.simulateImpact(String(args.plan_id ?? ''))
            return wrapEvidence(
              ctx,
              'propose_change',
              sim,
              `Simulation (${sim.overallRisk}): ${sim.warnings.length} warning(s)`,
            )
          }
          if (action === 'export_iac') {
            const plan = deps.plans.get(String(args.plan_id ?? ''))
            if (!plan) throw new Error(`Change plan "${String(args.plan_id ?? '')}" not found.`)
            const fmt = args.format === 'cloudformation' ? 'cloudformation' : 'terraform'
            const iac = exportChangePlanAsIac(plan, fmt)
            return wrapEvidence(ctx, 'propose_change', iac, `Exported ${fmt} for plan ${plan.id}`)
          }
          if (ctx.actor === 'mcp' || ctx.isChild) {
            throw new SecurityPolicyError(
              'MUTATION_PROPOSAL_FORBIDDEN',
              'Mutation proposals are disabled in read-only MCP and sub-agent contexts.',
            )
          }
          if (action === 'propose_plan') {
            const plan = await deps.plans.propose({
              sessionId: ctx.sessionId,
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              title: String(args.title ?? 'Storage change plan'),
              summary: String(args.summary ?? ''),
              steps:
                (args.steps as Array<{
                  service: string
                  operation: string
                  input: Record<string, unknown>
                  reason: string
                }>) ?? [],
            })
            const simulation = deps.plans.simulateImpact(plan.id)
            deps.events?.publish('plan_status', {
              planId: plan.id,
              status: plan.status,
              title: plan.title,
              risk: simulation.overallRisk,
            })
            ctx.emit?.({
              type: 'plan_proposed',
              sessionId: ctx.sessionId,
              planId: plan.id,
              title: plan.title,
              stepCount: plan.steps.length,
            })
            // Let the agent inspect simulation warnings & explain the proposed plan clearly to the human
            return wrapEvidence(
              ctx,
              'propose_change',
              { plan, simulation },
              `Proposed L2 plan ${plan.id} (${plan.steps.length} step(s), risk=${simulation.overallRisk}) — awaiting human approval`,
            )
          }
          if (action === 'propose_job') {
            const hasMetaPatch =
              typeof args.content_type === 'string' ||
              typeof args.cache_control === 'string' ||
              typeof args.content_encoding === 'string' ||
              Boolean(args.metadata)
            const jobInput: CreateJobInput = {
              sessionId: ctx.sessionId,
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              kind: String(args.job_kind ?? 'copy') as BatchJobKind,
              title: String(args.title ?? 'Batch storage job'),
              bucket: String(args.bucket ?? ''),
              prefix: typeof args.prefix === 'string' ? args.prefix : undefined,
              targetBucket: typeof args.dest_bucket === 'string' ? args.dest_bucket : undefined,
              targetPrefix: typeof args.dest_prefix === 'string' ? args.dest_prefix : undefined,
              targetAccountId:
                typeof args.dest_account_id === 'string' ? args.dest_account_id : undefined,
              storageClass:
                typeof args.target_storage_class === 'string'
                  ? args.target_storage_class
                  : undefined,
              metadataPatch: hasMetaPatch
                ? {
                    contentType:
                      typeof args.content_type === 'string' ? args.content_type : undefined,
                    cacheControl:
                      typeof args.cache_control === 'string' ? args.cache_control : undefined,
                    contentEncoding:
                      typeof args.content_encoding === 'string' ? args.content_encoding : undefined,
                    metadata:
                      args.metadata && typeof args.metadata === 'object'
                        ? (args.metadata as Record<string, string>)
                        : undefined,
                  }
                : undefined,
              restoreDays: typeof args.restore_days === 'number' ? args.restore_days : undefined,
              restoreTier:
                args.restore_tier === 'Expedited' ||
                args.restore_tier === 'Standard' ||
                args.restore_tier === 'Bulk'
                  ? args.restore_tier
                  : undefined,
              olderThanDays:
                typeof args.older_than_days === 'number' ? args.older_than_days : undefined,
              minAgeHours: typeof args.min_age_hours === 'number' ? args.min_age_hours : undefined,
              orphanKeys: Array.isArray(args.orphan_keys)
                ? (args.orphan_keys as string[])
                : undefined,
            }
            const job = await deps.jobs.proposeDryRun(jobInput)
            deps.events?.publish('job_progress', {
              jobId: job.id,
              status: job.status,
              title: job.title,
            })
            ctx.emit?.({
              type: 'job_proposed',
              sessionId: ctx.sessionId,
              jobId: job.id,
              title: job.title,
              manifest: job.manifest,
            })
            // Let the agent inspect the dry-run manifest & warnings and summarize them for human approval
            return wrapEvidence(
              ctx,
              'propose_change',
              job,
              `Proposed L3 job ${job.id} (${job.manifest.objectCount} objs) — awaiting human approval`,
            )
          }
          throw new Error(`Unknown propose_change action "${action}".`)
        } catch (err) {
          return wrapError(ctx, 'propose_change', err)
        }
      },
    },

    // 6. delegate — Unrestricted Dynamic Parallel Sub-Agent Swarm (ZERO hardcoded role enums)
    {
      name: 'delegate',
      readOnly: true,
      schema: {
        name: 'delegate',
        description:
          'Spawn one or more concurrent read-only specialist sub-agents with ANY custom role name, objective, and optional Living Skill names. Sub-agents inherit read-only scope and stream live progress lanes. Pass `{ role, title, task, skills }` or `{ tasks: [{ role, title, task, skills, max_steps }] }`.',
        parameters: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              description:
                'Free-form specialist role (e.g. "kms-policy-tracer", "iceberg-analyst").',
            },
            title: { type: 'string' },
            task: { type: 'string' },
            skills: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional Living Skill names to preload into this sub-agent.',
            },
            max_steps: { type: 'integer' },
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                required: ['task'],
                properties: {
                  role: { type: 'string' },
                  title: { type: 'string' },
                  task: { type: 'string' },
                  skills: { type: 'array', items: { type: 'string' } },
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
          const batch =
            Array.isArray(args.tasks) && args.tasks.length > 0
              ? (
                  args.tasks as Array<{
                    role?: string
                    title?: string
                    task?: string
                    goal?: string
                    skills?: string[]
                    max_steps?: number
                  }>
                ).slice(0, 6)
              : [
                  {
                    role: typeof args.role === 'string' ? args.role : 'specialist',
                    title: typeof args.title === 'string' ? args.title : 'Sub-investigation',
                    task: String(args.task ?? args.goal ?? ''),
                    skills: Array.isArray(args.skills) ? (args.skills as string[]) : undefined,
                    max_steps: typeof args.max_steps === 'number' ? args.max_steps : undefined,
                  },
                ]

          const validBatch = batch
            .map((item) => ({ ...item, task: String(item.task ?? item.goal ?? '').trim() }))
            .filter((item) => item.task.length > 0)
          if (validBatch.length === 0) {
            throw new Error('delegate requires at least one non-empty `task` objective.')
          }

          const settled = await Promise.allSettled(
            validBatch.map(async (item, idx) => {
              const role = (item.role || 'specialist').trim()
              const title = item.title || `${role} #${idx + 1}`
              const skillContext = (item.skills ?? [])
                .map((name) => deps.playbooks.get(name))
                .filter(Boolean)
                .map((pb) => `### Living Skill: ${pb!.name}\n${pb!.body}`)
                .join('\n\n')
              const prompt = [
                `[Dynamic Specialist Role: ${role}]`,
                skillContext ? `\n${skillContext}\n` : '',
                `Objective: ${String(item.task ?? '').trim()}`,
              ]
                .filter(Boolean)
                .join('\n')
              const maxSteps =
                typeof item.max_steps === 'number' ? Math.max(1, Math.min(item.max_steps, 16)) : 10
              const res = await ctx.delegateRun!(prompt, title, role, maxSteps)
              return { role, title, status: 'ok' as const, ...res }
            }),
          )

          const runs = settled.map((s, idx) => {
            const item = validBatch[idx]!
            const role = (item.role || 'specialist').trim()
            const title = item.title || `${role} #${idx + 1}`
            if (s.status === 'fulfilled') return s.value
            return {
              role,
              title,
              status: 'error' as const,
              answer: '',
              toolCalls: 0,
              evidenceIds: [] as string[],
              error: s.reason instanceof Error ? s.reason.message : String(s.reason),
            }
          })
          const totalCalls = runs.reduce((s, r) => s + r.toolCalls, 0)
          const failedCount = runs.filter((r) => r.status === 'error').length
          const allFailed = failedCount === runs.length
          return wrapEvidence(
            ctx,
            'delegate',
            runs.length === 1 ? runs[0] : { swarmSize: runs.length, failedCount, results: runs },
            runs.length === 1
              ? `Child (${runs[0]!.role}) ${runs[0]!.status} (${totalCalls} call(s))`
              : `Swarm (${runs.length} specialists, ${failedCount} failed) finished (${totalCalls} call(s))`,
            false,
            allFailed ? 'error' : 'ok',
          )
        } catch (err) {
          return wrapError(ctx, 'delegate', err)
        }
      },
    },

    // 7. workspace — Unified #ev-* evidence, workspace files, Topology Memory & Living Skills
    {
      name: 'workspace',
      readOnly: true,
      schema: {
        name: 'workspace',
        description:
          'Inspect session evidence (`read_evidence`), manage workspace files (`list`/`read`/`write`/`search`/`delete`), manage persistent Topology Memory & compliance exemptions (`memory_list`/`memory_set`/`memory_delete`), and load or evolve Living Skills (`skill_list`/`skill_read`/`distill_skill`). Writes are refused over MCP and inside read-only sub-agents.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: {
              type: 'string',
              enum: [
                'read_evidence',
                'list',
                'read',
                'write',
                'search',
                'delete',
                'skill_list',
                'skill_read',
                'distill_skill',
                'memory_list',
                'memory_set',
                'memory_delete',
              ],
            },
            call_id: { type: 'string' },
            ref: { type: 'string', description: 'Optional alias for call_id (e.g. #ev-123).' },
            offset: { type: 'integer' },
            length: { type: 'integer' },
            path: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            content: { type: 'string' },
            pattern: { type: 'string' },
            account_id: { type: 'string' },
            bucket: { type: 'string' },
            category: {
              type: 'string',
              enum: ['bucket_profile', 'cost_baseline', 'exemption', 'note'],
            },
            key: { type: 'string' },
            value: { type: 'string' },
            reason: { type: 'string' },
            id: { type: 'string' },
            memory_id: { type: 'string', description: 'Optional alias for id on memory_delete.' },
          },
        },
      },
      async execute(args, ctx) {
        const action = String(args.action ?? 'list')
        try {
          if (action === 'read_evidence') {
            const callId = String(args.call_id ?? args.ref ?? '').replace(/^(evidence:|#?ev-)/, '')
            const part = deps.artifacts.readEvidence(
              ctx.sessionId,
              callId,
              typeof args.offset === 'number' ? args.offset : 0,
              typeof args.length === 'number' ? args.length : 8000,
            )
            return wrapDirect(ctx, 'workspace', part, `Read #ev-${callId} slice`)
          }
          if (action === 'skill_list') {
            const list = deps.playbooks.listSummaries()
            return wrapDirect(ctx, 'workspace', list, `${list.length} Living Skill(s)`)
          }
          if (action === 'skill_read') {
            const name = String(args.name ?? args.path ?? '')
            const pb = deps.playbooks.get(name)
            if (!pb) throw new Error(`Skill "${name}" not found.`)
            return wrapDirect(ctx, 'workspace', pb, `Loaded skill ${pb.name}`)
          }
          if (action === 'memory_list') {
            const items = deps.memory
              ? deps.memory.list({
                  accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
                  bucket: typeof args.bucket === 'string' ? args.bucket : undefined,
                })
              : []
            return wrapDirect(ctx, 'workspace', items, `${items.length} memory item(s)`)
          }
          if (action === 'list') {
            const list = deps.artifacts.list()
            return wrapDirect(ctx, 'workspace', list, `${list.length} workspace file(s)`)
          }
          if (action === 'read') {
            const path = String(args.path ?? '')
            const part = deps.artifacts.read(
              path,
              typeof args.offset === 'number' ? args.offset : 0,
              typeof args.length === 'number' ? args.length : 32_000,
            )
            return wrapDirect(ctx, 'workspace', part, `Read ${path}`)
          }
          if (action === 'search') {
            const hits = deps.artifacts.search(String(args.pattern ?? ''))
            return wrapDirect(ctx, 'workspace', hits, `${hits.length} match(es)`)
          }
          if (ctx.actor === 'mcp' || ctx.isChild) {
            throw new SecurityPolicyError(
              'WORKSPACE_WRITE_FORBIDDEN',
              'Workspace, memory, and skill writes are disabled in read-only MCP and sub-agent contexts.',
            )
          }
          if (action === 'memory_set') {
            if (!deps.memory) throw new Error('TopologyMemoryStore unavailable.')
            const saved = deps.memory.upsert({
              accountId: typeof args.account_id === 'string' ? args.account_id : undefined,
              bucket: typeof args.bucket === 'string' ? args.bucket : undefined,
              category: String(args.category ?? 'note') as MemoryCategory,
              key: String(args.key ?? args.name ?? ''),
              value: redactText(String(args.value ?? args.content ?? '')),
              reason: typeof args.reason === 'string' ? args.reason : undefined,
            })
            return wrapEvidence(
              ctx,
              'workspace',
              saved,
              `Saved memory ${saved.category}:${saved.key}`,
            )
          }
          if (action === 'memory_delete') {
            if (!deps.memory) throw new Error('TopologyMemoryStore unavailable.')
            const memId = String(args.id ?? args.memory_id ?? '').trim()
            if (!memId) throw new Error('workspace(action="memory_delete") requires id.')
            const deleted = deps.memory.remove(memId)
            return wrapEvidence(ctx, 'workspace', { deleted, id: memId }, `Deleted memory ${memId}`)
          }
          if (action === 'write') {
            const entry = deps.artifacts.write(
              String(args.path ?? ''),
              redactText(String(args.content ?? '')),
            )
            return wrapEvidence(ctx, 'workspace', entry, `Wrote ${entry.path}`)
          }
          if (action === 'delete') {
            const path = String(args.path ?? '')
            deps.artifacts.delete(path)
            return wrapEvidence(ctx, 'workspace', { deleted: path }, `Deleted ${path}`)
          }
          if (action === 'distill_skill') {
            const name = String(args.name ?? args.path ?? '').trim()
            const content = redactText(String(args.content ?? '')).trim()
            if (!name || !content) {
              throw new Error('workspace(action="distill_skill") requires name and content.')
            }
            const saved = deps.playbooks.saveUserSkill(
              name,
              String(args.description ?? `Living Skill: ${name}`).slice(0, 160),
              content,
            )
            return wrapEvidence(
              ctx,
              'workspace',
              { skill: saved.name, path: `${saved.name}/SKILL.md`, source: saved.source },
              `Distilled Living Skill "${saved.name}"`,
            )
          }
          throw new Error(`Unknown workspace action "${action}".`)
        } catch (err) {
          return wrapError(ctx, 'workspace', err)
        }
      },
    },

    // 8. render_view — True Agent-Native Generative UI inside the live Canvas stream
    {
      name: 'render_view',
      readOnly: true,
      schema: {
        name: 'render_view',
        description:
          'Render a rich interactive visual artifact directly inside the user conversation stream. Kinds: "metrics" ({ items: [{ label, value, status? }] }), "bar_chart" ({ columns: [labelCol, valueCol], rows: [...] }), "table" ({ columns: [...], rows: [...] }), "diff" ({ before, after, label? }), "access_graph" ({ decision, decidingLayer, layers: [{ name, decision, detail }] }), "timeline" ({ events: [{ time, actor, action, risk? }] }).',
        parameters: {
          type: 'object',
          required: ['kind', 'title', 'data'],
          properties: {
            kind: {
              type: 'string',
              enum: ['metrics', 'table', 'bar_chart', 'diff', 'access_graph', 'timeline'],
            },
            title: { type: 'string' },
            subtitle: { type: 'string' },
            data: { type: 'object' },
          },
        },
      },
      async execute(args, ctx) {
        const VALID_VIEW_KINDS = new Set([
          'metrics',
          'table',
          'bar_chart',
          'diff',
          'access_graph',
          'timeline',
        ])
        const rawKind = String(args.kind ?? 'metrics')
        const kind = (
          VALID_VIEW_KINDS.has(rawKind) ? rawKind : 'metrics'
        ) as GenerativeViewSpec['kind']
        const view: GenerativeViewSpec = {
          id: `view_${randomUUID().slice(0, 8)}`,
          kind,
          title: String(args.title ?? 'Storage Insight'),
          subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
          data: (args.data as Record<string, unknown>) ?? {},
        }
        ctx.emit?.({ type: 'ui_view', sessionId: ctx.sessionId, view })
        return {
          modelContent: `Rendered interactive ${view.kind} view "${view.title}" (${view.id}) in user canvas.`,
          status: 'ok',
          summary: `Rendered ${view.kind}: ${view.title}`,
          raw: view,
        }
      },
    },

    // 9. ask — Interactive decision prompt
    {
      name: 'ask',
      readOnly: true,
      schema: {
        name: 'ask',
        description:
          'Ask the operator one concise clarifying question with selectable choices when ambiguous before proposing a mutation.',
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
        const question = String(args.question ?? '').trim()
        const options = Array.isArray(args.options) ? args.options.map(String) : []
        ctx.emit?.({ type: 'ask', sessionId: ctx.sessionId, question, options })
        return {
          modelContent: `Asked operator: ${question}`,
          status: 'ok',
          summary: `Waiting for operator: ${question.slice(0, 80)}`,
          terminateTurn: true,
        }
      },
    },

    // 10. update_plan — Concise live investigation checklist
    {
      name: 'update_plan',
      readOnly: true,
      schema: {
        name: 'update_plan',
        description: 'Publish or update a short live investigation checklist (3-6 steps).',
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
                    enum: ['pending', 'in_progress', 'confirmed', 'ruled_out', 'done', 'blocked'],
                  },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async execute(args, ctx) {
        const VALID_STEP_STATUS = new Set([
          'pending',
          'in_progress',
          'confirmed',
          'ruled_out',
          'done',
          'blocked',
        ])
        const rawSteps = Array.isArray(args.steps) ? (args.steps as InvestigationStep[]) : []
        const steps = rawSteps.slice(0, 10).map((s, idx) => ({
          id: String(s.id ?? idx + 1),
          title: String(s.title ?? '').slice(0, 120),
          status: (VALID_STEP_STATUS.has(String(s.status))
            ? s.status
            : 'pending') as InvestigationStep['status'],
          note: typeof s.note === 'string' ? s.note.slice(0, 160) : undefined,
        }))
        ctx.emit?.({ type: 'plan_progress', sessionId: ctx.sessionId, steps })
        const completed = steps.filter(
          (s) => s.status === 'done' || s.status === 'confirmed' || s.status === 'ruled_out',
        ).length
        return {
          modelContent: `Investigation checklist updated (${completed}/${steps.length} complete).`,
          status: 'ok',
          summary: `Plan: ${completed}/${steps.length} complete`,
        }
      },
    },
  ]
}
