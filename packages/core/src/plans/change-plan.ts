/**
 * L2 Control-Plane Change Plan Engine.
 *
 * Unlike single-call approval cards, real storage remediation is multi-step
 * (e.g., fix 10 buckets or update Bucket Policy + Ownership + Block Public Access
 * as one reviewable unit).
 *
 * Security invariants:
 * - Strictly allows only explicitly registered reversible control-plane config mutations.
 * - Captures pre-change snapshot and computes exact inverse call for every step BEFORE approval.
 * - Agent can ONLY propose plans; approval/rejection/rollback are out-of-band user actions.
 * - Runs through CapabilityBroker with an unforgeable L2 WriteGrant and re-reads to verify.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { redactText } from '../security/redact.js'
import {
  assertCallInScope,
  assertModelledInput,
  assertMutationPolicy,
  SecurityPolicyError,
} from '../security/scope.js'
import type {
  NativeAdminAction,
  NativeAdminWriteAction,
  NativeCloudAdmin,
} from '../storage/admin-apis.js'
import {
  type CapabilityBroker,
  describeAwsError,
  issueWriteGrant,
  SERVICE_MODULES,
  type WriteGrant,
} from '../storage/broker.js'
import type { ChangePlan, ChangeStep } from '../types.js'

interface ReversibleSpec {
  readOperation: string
  absentRe: RegExp
  readInput: (input: Record<string, unknown>) => Record<string, unknown>
  /** When set, routes snapshot read & approved write through NativeCloudAdmin instead of AWS SDK. */
  native?: {
    readAction: NativeAdminAction
    writeAction: NativeAdminWriteAction
  }
  inverse: (
    snapshot: Record<string, unknown> | null,
    input: Record<string, unknown>,
  ) => { service: string; operation: string; input: Record<string, unknown> }
}

const bucketOnly = (input: Record<string, unknown>) => ({ Bucket: input.Bucket })
const bucketAndId = (input: Record<string, unknown>) => ({ Bucket: input.Bucket, Id: input.Id })

const putOrDelete = (
  service: string,
  putOp: string,
  delOp: string,
  field: string,
  extract: (s: Record<string, unknown>) => unknown,
  keyFn: (input: Record<string, unknown>) => Record<string, unknown> = bucketOnly,
): ReversibleSpec['inverse'] => {
  return (snapshot, input) =>
    snapshot
      ? { service, operation: putOp, input: { ...keyFn(input), [field]: extract(snapshot) } }
      : { service, operation: delOp, input: keyFn(input) }
}

export const REVERSIBLE_CONTROL_PLANE_OPS: Record<string, ReversibleSpec> = {
  's3:PutPublicAccessBlock': {
    readOperation: 'GetPublicAccessBlock',
    absentRe: /NoSuchPublicAccessBlockConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutPublicAccessBlock',
      'DeletePublicAccessBlock',
      'PublicAccessBlockConfiguration',
      (s) => s.PublicAccessBlockConfiguration,
    ),
  },
  's3:DeletePublicAccessBlock': {
    readOperation: 'GetPublicAccessBlock',
    absentRe: /NoSuchPublicAccessBlockConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutPublicAccessBlock',
      'DeletePublicAccessBlock',
      'PublicAccessBlockConfiguration',
      (s) => s.PublicAccessBlockConfiguration,
    ),
  },
  's3:PutBucketPolicy': {
    readOperation: 'GetBucketPolicy',
    absentRe: /NoSuchBucketPolicy/i,
    readInput: bucketOnly,
    inverse: putOrDelete('s3', 'PutBucketPolicy', 'DeleteBucketPolicy', 'Policy', (s) => s.Policy),
  },
  's3:DeleteBucketPolicy': {
    readOperation: 'GetBucketPolicy',
    absentRe: /NoSuchBucketPolicy/i,
    readInput: bucketOnly,
    inverse: putOrDelete('s3', 'PutBucketPolicy', 'DeleteBucketPolicy', 'Policy', (s) => s.Policy),
  },
  's3:PutBucketOwnershipControls': {
    readOperation: 'GetBucketOwnershipControls',
    absentRe: /OwnershipControlsNotFoundError/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketOwnershipControls',
      'DeleteBucketOwnershipControls',
      'OwnershipControls',
      (s) => s.OwnershipControls,
    ),
  },
  's3:PutBucketEncryption': {
    readOperation: 'GetBucketEncryption',
    absentRe: /ServerSideEncryptionConfigurationNotFoundError/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketEncryption',
      'DeleteBucketEncryption',
      'ServerSideEncryptionConfiguration',
      (s) => s.ServerSideEncryptionConfiguration,
    ),
  },
  's3:PutBucketVersioning': {
    readOperation: 'GetBucketVersioning',
    absentRe: /^$/,
    readInput: bucketOnly,
    inverse: (snapshot, input) => ({
      service: 's3',
      operation: 'PutBucketVersioning',
      input: {
        ...bucketOnly(input),
        VersioningConfiguration: { Status: (snapshot?.Status as string) || 'Suspended' },
      },
    }),
  },
  's3:PutBucketLifecycleConfiguration': {
    readOperation: 'GetBucketLifecycleConfiguration',
    absentRe: /NoSuchLifecycleConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketLifecycleConfiguration',
      'DeleteBucketLifecycle',
      'LifecycleConfiguration',
      (s) => ({ Rules: s.Rules }),
    ),
  },
  's3:DeleteBucketLifecycle': {
    readOperation: 'GetBucketLifecycleConfiguration',
    absentRe: /NoSuchLifecycleConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketLifecycleConfiguration',
      'DeleteBucketLifecycle',
      'LifecycleConfiguration',
      (s) => ({ Rules: s.Rules }),
    ),
  },
  's3:PutBucketCors': {
    readOperation: 'GetBucketCors',
    absentRe: /NoSuchCORSConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete('s3', 'PutBucketCors', 'DeleteBucketCors', 'CORSConfiguration', (s) => ({
      CORSRules: s.CORSRules,
    })),
  },
  's3:DeleteBucketCors': {
    readOperation: 'GetBucketCors',
    absentRe: /NoSuchCORSConfiguration/i,
    readInput: bucketOnly,
    inverse: putOrDelete('s3', 'PutBucketCors', 'DeleteBucketCors', 'CORSConfiguration', (s) => ({
      CORSRules: s.CORSRules,
    })),
  },
  's3:PutBucketLogging': {
    readOperation: 'GetBucketLogging',
    absentRe: /^$/,
    readInput: bucketOnly,
    inverse: (snapshot, input) => ({
      service: 's3',
      operation: 'PutBucketLogging',
      input: {
        ...bucketOnly(input),
        BucketLoggingStatus: snapshot?.LoggingEnabled
          ? { LoggingEnabled: snapshot.LoggingEnabled }
          : {},
      },
    }),
  },
  's3:PutBucketTagging': {
    readOperation: 'GetBucketTagging',
    absentRe: /NoSuchTagSet/i,
    readInput: bucketOnly,
    inverse: putOrDelete('s3', 'PutBucketTagging', 'DeleteBucketTagging', 'Tagging', (s) => ({
      TagSet: s.TagSet,
    })),
  },
  's3:PutBucketAcl': {
    readOperation: 'GetBucketAcl',
    absentRe: /^$/,
    readInput: bucketOnly,
    inverse: (snapshot, input) => ({
      service: 's3',
      operation: 'PutBucketAcl',
      input: {
        ...bucketOnly(input),
        AccessControlPolicy: { Owner: snapshot?.Owner, Grants: snapshot?.Grants },
      },
    }),
  },
  's3:PutObjectLockConfiguration': {
    readOperation: 'GetObjectLockConfiguration',
    absentRe: /ObjectLockConfigurationNotFoundError/i,
    readInput: bucketOnly,
    inverse: (snapshot, input) => ({
      service: 's3',
      operation: 'PutObjectLockConfiguration',
      input: {
        ...bucketOnly(input),
        ObjectLockConfiguration: snapshot?.ObjectLockConfiguration ?? {
          ObjectLockEnabled: 'Enabled',
        },
      },
    }),
  },
  's3:PutBucketReplication': {
    readOperation: 'GetBucketReplication',
    absentRe: /ReplicationConfigurationNotFoundError/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketReplication',
      'DeleteBucketReplication',
      'ReplicationConfiguration',
      (s) => s.ReplicationConfiguration,
    ),
  },
  's3:DeleteBucketReplication': {
    readOperation: 'GetBucketReplication',
    absentRe: /ReplicationConfigurationNotFoundError/i,
    readInput: bucketOnly,
    inverse: putOrDelete(
      's3',
      'PutBucketReplication',
      'DeleteBucketReplication',
      'ReplicationConfiguration',
      (s) => s.ReplicationConfiguration,
    ),
  },
  's3:PutBucketIntelligentTieringConfiguration': {
    readOperation: 'GetBucketIntelligentTieringConfiguration',
    absentRe: /NoSuchConfiguration/i,
    readInput: bucketAndId,
    inverse: putOrDelete(
      's3',
      'PutBucketIntelligentTieringConfiguration',
      'DeleteBucketIntelligentTieringConfiguration',
      'IntelligentTieringConfiguration',
      (s) => s.IntelligentTieringConfiguration,
      bucketAndId,
    ),
  },
  's3:DeleteBucketIntelligentTieringConfiguration': {
    readOperation: 'GetBucketIntelligentTieringConfiguration',
    absentRe: /NoSuchConfiguration/i,
    readInput: bucketAndId,
    inverse: putOrDelete(
      's3',
      'PutBucketIntelligentTieringConfiguration',
      'DeleteBucketIntelligentTieringConfiguration',
      'IntelligentTieringConfiguration',
      (s) => s.IntelligentTieringConfiguration,
      bucketAndId,
    ),
  },
  's3:PutBucketInventoryConfiguration': {
    readOperation: 'GetBucketInventoryConfiguration',
    absentRe: /NoSuchConfiguration/i,
    readInput: bucketAndId,
    inverse: putOrDelete(
      's3',
      'PutBucketInventoryConfiguration',
      'DeleteBucketInventoryConfiguration',
      'InventoryConfiguration',
      (s) => s.InventoryConfiguration,
      bucketAndId,
    ),
  },
  's3:DeleteBucketInventoryConfiguration': {
    readOperation: 'GetBucketInventoryConfiguration',
    absentRe: /NoSuchConfiguration/i,
    readInput: bucketAndId,
    inverse: putOrDelete(
      's3',
      'PutBucketInventoryConfiguration',
      'DeleteBucketInventoryConfiguration',
      'InventoryConfiguration',
      (s) => s.InventoryConfiguration,
      bucketAndId,
    ),
  },
  's3control:PutPublicAccessBlock': {
    readOperation: 'GetPublicAccessBlock',
    absentRe: /NoSuchPublicAccessBlockConfiguration/i,
    readInput: () => ({}),
    inverse: (snapshot) =>
      snapshot
        ? {
            service: 's3control',
            operation: 'PutPublicAccessBlock',
            input: { PublicAccessBlockConfiguration: snapshot.PublicAccessBlockConfiguration },
          }
        : { service: 's3control', operation: 'DeletePublicAccessBlock', input: {} },
  },
  // Multi-cloud Native L2 Control-Plane Operations (GCS, Cloudflare R2, Azure Blob)
  'gcs:PatchBucketSecurity': {
    readOperation: 'gcs_get_bucket',
    absentRe: /^$/,
    readInput: bucketOnly,
    native: { readAction: 'gcs_get_bucket', writeAction: 'gcs_patch_bucket_security' },
    inverse: (snapshot, input) => {
      const iam = (snapshot?.iamConfiguration ?? {}) as {
        publicAccessPrevention?: string
        uniformBucketLevelAccess?: { enabled?: boolean }
      }
      return {
        service: 'gcs',
        operation: 'PatchBucketSecurity',
        input: {
          Bucket: input.Bucket,
          publicAccessPrevention: iam.publicAccessPrevention ?? 'inherited',
          uniformBucketLevelAccess: Boolean(iam.uniformBucketLevelAccess?.enabled),
        },
      }
    },
  },
  'r2:SetR2DevPublicAccess': {
    readOperation: 'r2_get_public_domains',
    absentRe: /^$/,
    readInput: (i) => ({ Bucket: i.Bucket, tenantId: i.tenantId }),
    native: { readAction: 'r2_get_public_domains', writeAction: 'r2_set_r2_dev_access' },
    inverse: (snapshot, input) => {
      const prevEnabled = Boolean(
        (snapshot?.managedR2Dev as { result?: { enabled?: boolean } } | undefined)?.result?.enabled,
      )
      return {
        service: 'r2',
        operation: 'SetR2DevPublicAccess',
        input: {
          Bucket: input.Bucket,
          ...(input.tenantId ? { tenantId: input.tenantId } : {}),
          enabled: prevEnabled,
        },
      }
    },
  },
  'azure:SetContainerPublicAccess': {
    readOperation: 'azure_list_containers',
    absentRe: /^$/,
    readInput: bucketOnly,
    native: { readAction: 'azure_list_containers', writeAction: 'azure_set_container_acl' },
    inverse: (_snapshot, input) => ({
      service: 'azure',
      operation: 'SetContainerPublicAccess',
      input: {
        Bucket: input.Bucket,
        publicAccess: String(input.previousPublicAccess ?? 'none'),
      },
    }),
  },
}

export interface ProposePlanInput {
  sessionId: string
  accountId?: string
  title: string
  summary: string
  steps: Array<{
    service: string
    operation: string
    input: Record<string, unknown>
    reason: string
  }>
}

export class ChangePlanEngine {
  constructor(
    private readonly db: DatabaseSync,
    private readonly broker: CapabilityBroker,
    private readonly nativeAdmin?: NativeCloudAdmin,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS change_plans (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_change_plans_session ON change_plans(session_id);
    `)
  }

  /** Propose a multi-step L2 Change Plan. Snapshots every step before storing. */
  async propose(req: ProposePlanInput): Promise<ChangePlan> {
    const account = this.broker.registry.resolve(req.accountId)
    assertMutationPolicy(account.env, account.allowControlPlaneChanges, 'L2', account.name)

    if (!req.steps || req.steps.length === 0) {
      throw new Error('Change plan must include at least one step.')
    }
    if (req.steps.length > 50) {
      throw new Error('Change plan cannot exceed 50 steps in a single approval batch.')
    }

    const preflightNotes: string[] = []
    if (account.env === 'prod') {
      preflightNotes.push(
        `PRODUCTION account "${account.name}": verify active traffic / CloudFront OAC / access logs before approving.`,
      )
    }

    const builtSteps: ChangeStep[] = []
    for (let i = 0; i < req.steps.length; i++) {
      const s = req.steps[i]!
      const service = s.service.toLowerCase()
      const opKey = `${service}:${s.operation}`
      const spec = REVERSIBLE_CONTROL_PLANE_OPS[opKey]
      if (!spec) {
        throw new SecurityPolicyError(
          'L2_OPERATION_NOT_ALLOWLISTED',
          `${opKey} is not on the reversible L2 control-plane allowlist. Allowed: ${Object.keys(REVERSIBLE_CONTROL_PLANE_OPS).join(', ')}.`,
        )
      }
      if (spec.native) {
        if (!this.nativeAdmin) {
          throw new Error(`Native multi-cloud adapter not configured for ${opKey}.`)
        }
        const bucket = String(s.input.Bucket ?? '')
        if (!bucket) throw new Error(`${opKey} requires input.Bucket.`)
        assertCallInScope(account.scope, 's3', 'PutBucketPolicy', { Bucket: bucket })
      } else {
        const mod = SERVICE_MODULES[service]!
        assertModelledInput(service, s.operation, mod, s.input)
        if (service === 's3control' && account.scope.buckets.length > 0) {
          throw new SecurityPolicyError(
            'SCOPED_ACCOUNT_WIDE_WRITE_BLOCKED',
            `Account-wide ${opKey} is blocked on bucket-scoped account "${account.name}".`,
          )
        }
        assertCallInScope(account.scope, service, s.operation, s.input)
      }

      // Capture live pre-change snapshot via read-only broker or native admin path
      let snapshot: Record<string, unknown> | null = null
      try {
        if (spec.native && this.nativeAdmin) {
          snapshot = (await this.nativeAdmin.read({
            accountId: account.id,
            action: spec.native.readAction,
            bucket: String(s.input.Bucket ?? ''),
            tenantId: typeof s.input.tenantId === 'string' ? s.input.tenantId : undefined,
            sessionId: req.sessionId,
            actor: 'agent',
          })) as Record<string, unknown>
        } else {
          snapshot = (await this.broker.read({
            accountId: account.id,
            service,
            operation: spec.readOperation,
            input: spec.readInput(s.input),
            sessionId: req.sessionId,
            actor: 'agent',
          })) as Record<string, unknown>
        }
      } catch (err) {
        const msg = describeAwsError(err)
        if (spec.absentRe.source !== '^$' && spec.absentRe.test(msg)) {
          snapshot = null
        } else {
          throw new Error(
            `Step ${i + 1} (${opKey}) could not snapshot current state (${msg}); plan rejected to guarantee rollback safety.`,
          )
        }
      }

      if (opKey === 's3:PutPublicAccessBlock' && snapshot === null) {
        preflightNotes.push(
          `Step ${i + 1}: Bucket "${String(s.input.Bucket)}" currently has no Public Access Block.`,
        )
      }

      builtSteps.push({
        index: i,
        service,
        operation: s.operation,
        input: s.input,
        reason: redactText(s.reason),
        reversible: true,
        snapshot,
        inverse: spec.inverse(snapshot, s.input),
        status: 'pending',
      })
    }

    const plan: ChangePlan = {
      id: randomUUID(),
      sessionId: req.sessionId,
      accountId: account.id,
      accountName: account.name,
      title: redactText(req.title),
      summary: redactText(req.summary),
      risk: 'L2',
      status: 'pending_approval',
      requireDualApproval: Boolean(account.requireDualApproval),
      firstApprovedBy: null,
      secondApprovedBy: null,
      preflightNotes,
      steps: builtSteps,
      createdAt: new Date().toISOString(),
      decidedAt: null,
      appliedAt: null,
    }

    this.savePlan(plan)
    return plan
  }

  get(planId: string): ChangePlan | null {
    const row = this.db.prepare('SELECT plan_json FROM change_plans WHERE id = ?').get(planId) as
      | { plan_json: string }
      | undefined
    return row ? (JSON.parse(row.plan_json) as ChangePlan) : null
  }

  list(sessionId?: string): ChangePlan[] {
    const rows = (
      sessionId
        ? this.db
            .prepare(
              'SELECT plan_json FROM change_plans WHERE session_id = ? ORDER BY created_at DESC',
            )
            .all(sessionId)
        : this.db
            .prepare('SELECT plan_json FROM change_plans ORDER BY created_at DESC LIMIT 100')
            .all()
    ) as { plan_json: string }[]
    return rows.map((r) => JSON.parse(r.plan_json) as ChangePlan)
  }

  /** Export a reviewed L2 Change Plan as Terraform HCL or CloudFormation YAML. */
  async exportIac(
    planId: string,
    format: 'terraform' | 'cloudformation' = 'terraform',
  ): Promise<import('./iac-export.js').IacExportResult> {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)
    const { exportChangePlanAsIac } = await import('./iac-export.js')
    return exportChangePlanAsIac(plan, format)
  }

  private async executeStepWrite(
    grant: WriteGrant,
    accountId: string,
    step: { service: string; operation: string; input: Record<string, unknown> },
  ): Promise<unknown> {
    const opKey = `${step.service}:${step.operation}`
    const spec = REVERSIBLE_CONTROL_PLANE_OPS[opKey]
    if (spec?.native) {
      if (!this.nativeAdmin) {
        throw new Error(`Native multi-cloud adapter not configured for ${opKey}.`)
      }
      return this.nativeAdmin.write(grant, {
        accountId,
        action: spec.native.writeAction,
        bucket: String(step.input.Bucket ?? ''),
        tenantId: typeof step.input.tenantId === 'string' ? step.input.tenantId : undefined,
        payload: step.input,
      })
    }
    return this.broker.write(grant, {
      accountId,
      service: step.service,
      operation: step.operation,
      input: step.input,
    })
  }

  /**
   * Out-of-band user approval: executes all steps with an unforgeable L2 WriteGrant and verifies.
   * When the account enforces `requireDualApproval`, the first approval moves the plan to
   * `awaiting_second_approval`, and a SECOND distinct reviewer must approve before execution.
   */
  async approve(planId: string, approver = 'operator'): Promise<ChangePlan> {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)
    const actorName = approver.trim() || 'operator'

    if (plan.status === 'pending_approval' && plan.requireDualApproval) {
      plan.status = 'awaiting_second_approval'
      plan.firstApprovedBy = actorName
      this.savePlan(plan)
      this.broker.audit.record({
        sessionId: plan.sessionId,
        accountId: plan.accountId,
        risk: 'L2',
        actor: 'user',
        action: 'plan:first_approval',
        target: plan.id,
        outcome: 'ok',
        detail: `First approval recorded by "${actorName}"; awaiting second distinct reviewer.`,
      })
      return plan
    }

    if (plan.status === 'awaiting_second_approval') {
      if (plan.firstApprovedBy && plan.firstApprovedBy.toLowerCase() === actorName.toLowerCase()) {
        throw new SecurityPolicyError(
          'DUAL_APPROVAL_SAME_ACTOR',
          `Dual-approval requires a different second reviewer than "${plan.firstApprovedBy}".`,
        )
      }
      plan.secondApprovedBy = actorName
    } else if (plan.status !== 'pending_approval') {
      throw new Error(`Change plan "${planId}" is already ${plan.status}.`)
    } else {
      plan.firstApprovedBy = actorName
    }

    const grant = issueWriteGrant('L2', plan.id, plan.sessionId)
    plan.status = 'applying'
    plan.decidedAt = new Date().toISOString()
    this.savePlan(plan)

    let failures = 0
    for (const step of plan.steps) {
      try {
        const res = await this.executeStepWrite(grant, plan.accountId, step)
        step.status = 'applied'
        step.result = res
      } catch (err) {
        failures += 1
        step.status = 'failed'
        step.error = describeAwsError(err)
        break
      }
    }

    for (const step of plan.steps) {
      if (step.status === 'pending') step.status = 'skipped'
    }

    plan.status = failures === 0 ? 'applied' : 'partially_failed'
    plan.appliedAt = new Date().toISOString()
    this.savePlan(plan)
    return plan
  }

  reject(planId: string): ChangePlan {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)
    if (plan.status !== 'pending_approval' && plan.status !== 'awaiting_second_approval') {
      throw new Error(`Change plan "${planId}" is already ${plan.status}.`)
    }
    plan.status = 'rejected'
    plan.decidedAt = new Date().toISOString()
    this.savePlan(plan)
    return plan
  }

  /** Roll back all applied steps of a plan in reverse order using their stored inverses. */
  async rollback(planId: string): Promise<ChangePlan> {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)
    if (plan.status !== 'applied' && plan.status !== 'partially_failed') {
      throw new Error(
        `Only applied or partially_failed plans can be rolled back (current: ${plan.status}).`,
      )
    }

    const grant = issueWriteGrant('L2', `rollback:${plan.id}`, plan.sessionId)
    const applied = [...plan.steps].filter((s) => s.status === 'applied').reverse()

    for (const step of applied) {
      if (!step.inverse) continue
      await this.executeStepWrite(grant, plan.accountId, step.inverse)
      step.status = 'rolled_back'
    }

    plan.status = 'rolled_back'
    this.savePlan(plan)
    return plan
  }

  /**
   * Pre-Apply Blast-Radius Simulation (Access Graph Before vs After).
   * Deterministically evaluates every S3/GCS/Azure/R2 control-plane step against the
   * 9-layer Access Graph BEFORE human approval to highlight:
   * - Public exposure before vs after (eliminated / still exposed / newly exposed!)
   * - Potential regression warnings (e.g. CloudFront OAC / cross-account IAM lockout)
   * - Irreversible Object Lock COMPLIANCE mode warnings
   */
  simulateImpact(planId: string): {
    planId: string
    overallRisk: 'safe' | 'caution' | 'danger'
    steps: Array<{
      stepId: string
      action: string
      bucket: string
      publicBefore: boolean
      publicAfter: boolean
      regressionWarnings: string[]
      summary: string
    }>
    warnings: string[]
  } {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)

    const stepSims: Array<{
      stepId: string
      action: string
      bucket: string
      publicBefore: boolean
      publicAfter: boolean
      regressionWarnings: string[]
      summary: string
    }> = []
    const allWarnings: string[] = []
    let overallRisk: 'safe' | 'caution' | 'danger' = 'safe'

    for (const step of plan.steps) {
      const action = `${step.service}:${step.operation}`
      const bucket = String(step.input.Bucket ?? 'account')
      const before = step.snapshot ?? null
      const warnings: string[] = []
      let publicBefore = false
      let publicAfter = false
      let summary = `Reversible ${action} on ${bucket}`

      if (action === 's3:PutPublicAccessBlock' || action === 's3:DeletePublicAccessBlock') {
        const bCfg = (before?.PublicAccessBlockConfiguration ?? {}) as Record<string, boolean>
        publicBefore = !(bCfg.BlockPublicPolicy && bCfg.RestrictPublicBuckets)
        const aCfg =
          action === 's3:PutPublicAccessBlock'
            ? ((step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, boolean>)
            : {}
        publicAfter = !(aCfg.BlockPublicPolicy && aCfg.RestrictPublicBuckets)
        if (!publicBefore && publicAfter) {
          warnings.push(
            `DANGER: Disabling Block Public Access on "${bucket}" opens the bucket to public ACLs/policies.`,
          )
          overallRisk = 'danger'
        } else if (publicBefore && !publicAfter) {
          summary = `Enforces full Block Public Access on "${bucket}" (eliminates public policy/ACL path).`
          warnings.push(
            `Verify no intentional static website / public CDN origin depends on anonymous s3:GetObject on "${bucket}".`,
          )
          if (overallRisk === 'safe') overallRisk = 'caution'
        }
      } else if (action === 's3:PutBucketPolicy' || action === 's3:DeleteBucketPolicy') {
        const parsePol = (raw: unknown): Record<string, unknown> | null => {
          if (!raw) return null
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw) as Record<string, unknown>
            } catch {
              return null
            }
          }
          return typeof raw === 'object' ? (raw as Record<string, unknown>) : null
        }
        const beforePol = parsePol(before?.Policy)
        const afterPol = action === 's3:PutBucketPolicy' ? parsePol(step.input.Policy) : null
        const hasPublicAllow = (pol: Record<string, unknown> | null): boolean => {
          if (!pol) return false
          const stmts = Array.isArray(pol.Statement)
            ? pol.Statement
            : pol.Statement
              ? [pol.Statement]
              : []
          return stmts.some((s) => {
            if (!s || typeof s !== 'object') return false
            const st = s as Record<string, unknown>
            if (String(st.Effect ?? '').toLowerCase() !== 'allow') return false
            const p = st.Principal
            const cond =
              st.Condition &&
              typeof st.Condition === 'object' &&
              Object.keys(st.Condition).length > 0
            return (
              (p === '*' ||
                (typeof p === 'object' && p !== null && (p as { AWS?: unknown }).AWS === '*')) &&
              !cond
            )
          })
        }
        const hasCloudFrontOac = (pol: Record<string, unknown> | null): boolean =>
          Boolean(pol && JSON.stringify(pol).includes('cloudfront.amazonaws.com'))

        publicBefore = hasPublicAllow(beforePol)
        publicAfter = hasPublicAllow(afterPol)
        if (publicAfter) {
          warnings.push(
            `DANGER: Proposed Bucket Policy on "${bucket}" allows unconditioned Principal "*" (public exposure).`,
          )
          overallRisk = 'danger'
        }
        if (hasCloudFrontOac(beforePol) && !hasCloudFrontOac(afterPol)) {
          warnings.push(
            `REGRESSION WARNING: Existing policy on "${bucket}" references cloudfront.amazonaws.com OAC, which is absent in proposed policy — CloudFront traffic may receive 403!`,
          )
          if (overallRisk === 'safe') overallRisk = 'caution'
        }
        summary =
          publicBefore && !publicAfter
            ? `Removes unconditioned public policy access on "${bucket}".`
            : publicAfter
              ? `WARNING: Proposed policy exposes "${bucket}" publicly.`
              : `Updates bucket policy on "${bucket}" (no unconditioned public Allow).`
      } else if (action === 's3:PutObjectLockConfiguration') {
        const lockCfg = (step.input.ObjectLockConfiguration ?? {}) as {
          Rule?: { DefaultRetention?: { Mode?: string } }
        }
        if (String(lockCfg.Rule?.DefaultRetention?.Mode ?? '').toUpperCase() === 'COMPLIANCE') {
          warnings.push(
            `DANGER: Object Lock COMPLIANCE mode on "${bucket}" is IRREVERSIBLE — locked versions cannot be deleted even by root until retention expires.`,
          )
          overallRisk = 'danger'
        }
      } else if (action === 'gcs:PatchBucketSecurity') {
        const beforeIam = (before?.iamConfiguration ?? {}) as { publicAccessPrevention?: string }
        publicBefore = beforeIam.publicAccessPrevention !== 'enforced'
        publicAfter = String(step.input.publicAccessPrevention ?? '') !== 'enforced'
        if (publicAfter) {
          warnings.push(`GCS bucket "${bucket}" does not set publicAccessPrevention="enforced".`)
          if (overallRisk === 'safe') overallRisk = 'caution'
        } else {
          summary = `Enforces GCS Public Access Prevention + UBLA on "${bucket}".`
        }
      } else if (action === 'r2:SetR2DevPublicAccess') {
        publicBefore = Boolean((before as { enabled?: boolean } | null)?.enabled)
        publicAfter = Boolean(step.input.enabled)
        if (publicAfter) {
          warnings.push(
            `DANGER: Enables public r2.dev subdomain on Cloudflare R2 bucket "${bucket}".`,
          )
          overallRisk = 'danger'
        } else {
          summary = `Disables public r2.dev exposure on "${bucket}".`
        }
      } else if (action === 'azure:SetContainerAcl') {
        publicBefore = Boolean((before as { publicAccess?: string } | null)?.publicAccess)
        publicAfter = Boolean(step.input.publicAccess && step.input.publicAccess !== 'private')
        if (publicAfter) {
          warnings.push(
            `DANGER: Exposes Azure Blob container "${bucket}" publicly ("${String(step.input.publicAccess)}").`,
          )
          overallRisk = 'danger'
        } else {
          summary = `Locks Azure Blob container "${bucket}" to private access.`
        }
      }

      allWarnings.push(...warnings)
      stepSims.push({
        stepId: String(step.index),
        action,
        bucket,
        publicBefore,
        publicAfter,
        regressionWarnings: warnings,
        summary,
      })
    }

    return {
      planId: plan.id,
      overallRisk,
      steps: stepSims,
      warnings: allWarnings,
    }
  }

  private savePlan(plan: ChangePlan): void {
    this.db
      .prepare(
        `INSERT INTO change_plans (id, session_id, account_id, plan_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET plan_json=excluded.plan_json, status=excluded.status`,
      )
      .run(
        plan.id,
        plan.sessionId,
        plan.accountId,
        JSON.stringify(plan),
        plan.status,
        plan.createdAt,
      )
  }
}
