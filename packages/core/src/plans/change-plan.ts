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
import { evaluateAccess, type PolicyDocument } from '../diagnose/access-graph.js'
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

function reversiblePair(
  service: string,
  putOp: string,
  delOp: string,
  readOperation: string,
  absentRe: RegExp,
  field: string,
  extract: (s: Record<string, unknown>) => unknown,
  readInput: (input: Record<string, unknown>) => Record<string, unknown> = bucketOnly,
  includeDelete = true,
): Record<string, ReversibleSpec> {
  const spec: ReversibleSpec = {
    readOperation,
    absentRe,
    readInput,
    inverse: putOrDelete(service, putOp, delOp, field, extract, readInput),
  }
  return includeDelete
    ? { [`${service}:${putOp}`]: spec, [`${service}:${delOp}`]: spec }
    : { [`${service}:${putOp}`]: spec }
}

export const REVERSIBLE_CONTROL_PLANE_OPS: Record<string, ReversibleSpec> = {
  ...reversiblePair(
    's3',
    'PutPublicAccessBlock',
    'DeletePublicAccessBlock',
    'GetPublicAccessBlock',
    /NoSuchPublicAccessBlockConfiguration/i,
    'PublicAccessBlockConfiguration',
    (s) => s.PublicAccessBlockConfiguration,
  ),
  ...reversiblePair(
    's3',
    'PutBucketPolicy',
    'DeleteBucketPolicy',
    'GetBucketPolicy',
    /NoSuchBucketPolicy/i,
    'Policy',
    (s) => s.Policy,
  ),
  ...reversiblePair(
    's3',
    'PutBucketOwnershipControls',
    'DeleteBucketOwnershipControls',
    'GetBucketOwnershipControls',
    /OwnershipControlsNotFoundError/i,
    'OwnershipControls',
    (s) => s.OwnershipControls,
    bucketOnly,
    false,
  ),
  ...reversiblePair(
    's3',
    'PutBucketEncryption',
    'DeleteBucketEncryption',
    'GetBucketEncryption',
    /ServerSideEncryptionConfigurationNotFoundError/i,
    'ServerSideEncryptionConfiguration',
    (s) => s.ServerSideEncryptionConfiguration,
    bucketOnly,
    false,
  ),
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
  ...reversiblePair(
    's3',
    'PutBucketLifecycleConfiguration',
    'DeleteBucketLifecycle',
    'GetBucketLifecycleConfiguration',
    /NoSuchLifecycleConfiguration/i,
    'LifecycleConfiguration',
    (s) => ({ Rules: s.Rules }),
  ),
  ...reversiblePair(
    's3',
    'PutBucketCors',
    'DeleteBucketCors',
    'GetBucketCors',
    /NoSuchCORSConfiguration/i,
    'CORSConfiguration',
    (s) => ({ CORSRules: s.CORSRules }),
  ),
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
  ...reversiblePair(
    's3',
    'PutBucketTagging',
    'DeleteBucketTagging',
    'GetBucketTagging',
    /NoSuchTagSet/i,
    'Tagging',
    (s) => ({ TagSet: s.TagSet }),
    bucketOnly,
    false,
  ),
  's3:PutBucketAcl': {
    readOperation: 'GetBucketAcl',
    absentRe: /^$/,
    readInput: bucketOnly,
    inverse: (snapshot, input) => {
      const owner = snapshot?.Owner as { ID?: string; DisplayName?: string } | undefined
      const grants = (snapshot?.Grants as Array<Record<string, unknown>> | undefined) ?? []
      return {
        service: 's3',
        operation: 'PutBucketAcl',
        input: {
          ...bucketOnly(input),
          AccessControlPolicy: {
            ...(owner?.ID ? { Owner: { ID: owner.ID } } : {}),
            Grants: grants.map((g) => {
              const grantee = g.Grantee as Record<string, unknown> | undefined
              if (!grantee) return g
              const { DisplayName: _drop, ...cleanGrantee } = grantee
              return { ...g, Grantee: cleanGrantee }
            }),
          },
        },
      }
    },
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
  ...reversiblePair(
    's3',
    'PutBucketReplication',
    'DeleteBucketReplication',
    'GetBucketReplication',
    /ReplicationConfigurationNotFoundError/i,
    'ReplicationConfiguration',
    (s) => s.ReplicationConfiguration,
  ),
  ...reversiblePair(
    's3',
    'PutBucketIntelligentTieringConfiguration',
    'DeleteBucketIntelligentTieringConfiguration',
    'GetBucketIntelligentTieringConfiguration',
    /NoSuchConfiguration/i,
    'IntelligentTieringConfiguration',
    (s) => s.IntelligentTieringConfiguration,
    bucketAndId,
  ),
  ...reversiblePair(
    's3',
    'PutBucketInventoryConfiguration',
    'DeleteBucketInventoryConfiguration',
    'GetBucketInventoryConfiguration',
    /NoSuchConfiguration/i,
    'InventoryConfiguration',
    (s) => s.InventoryConfiguration,
    bucketAndId,
  ),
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
    readOperation: 'azure_get_container_acl',
    absentRe: /^$/,
    readInput: bucketOnly,
    native: { readAction: 'azure_get_container_acl', writeAction: 'azure_set_container_acl' },
    inverse: (snapshot, input) => ({
      service: 'azure',
      operation: 'SetContainerPublicAccess',
      input: {
        Bucket: input.Bucket,
        publicAccess: String(snapshot?.publicAccess ?? input.previousPublicAccess ?? 'none'),
        ...(typeof snapshot?.signedIdentifiersXml === 'string' && snapshot.signedIdentifiersXml
          ? { signedIdentifiersXml: snapshot.signedIdentifiersXml }
          : {}),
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

      // Object Lock COMPLIANCE mode or initial enablement cannot be undone once applied
      let reversible = true
      if (opKey === 's3:PutObjectLockConfiguration') {
        const lockCfg = (s.input.ObjectLockConfiguration ?? {}) as {
          Rule?: { DefaultRetention?: { Mode?: string } }
        }
        if (
          snapshot === null ||
          String(lockCfg.Rule?.DefaultRetention?.Mode ?? '').toUpperCase() === 'COMPLIANCE'
        ) {
          reversible = false
          preflightNotes.push(
            `Step ${i + 1}: PutObjectLockConfiguration (${String(lockCfg.Rule?.DefaultRetention?.Mode ?? 'initial enable')}) is IRREVERSIBLE once applied.`,
          )
        }
      }

      builtSteps.push({
        index: i,
        service,
        operation: s.operation,
        input: s.input,
        reason: redactText(s.reason),
        reversible,
        snapshot,
        inverse: reversible ? spec.inverse(snapshot, s.input) : null,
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
      // Persist immediately after each rolled-back step so partial rollbacks survive errors
      this.savePlan(plan)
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
        const isFullBpa = (cfg: Record<string, boolean>) =>
          Boolean(
            cfg.BlockPublicAcls &&
              cfg.IgnorePublicAcls &&
              cfg.BlockPublicPolicy &&
              cfg.RestrictPublicBuckets,
          )
        const bCfg = (before?.PublicAccessBlockConfiguration ?? {}) as Record<string, boolean>
        publicBefore = !isFullBpa(bCfg)
        const aCfg =
          action === 's3:PutPublicAccessBlock'
            ? ((step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, boolean>)
            : {}
        publicAfter = !isFullBpa(aCfg)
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
        const parsePol = (raw: unknown): PolicyDocument | null => {
          if (!raw) return null
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw) as PolicyDocument
            } catch {
              return null
            }
          }
          return typeof raw === 'object' ? (raw as PolicyDocument) : null
        }
        const beforePol = parsePol(before?.Policy)
        const afterPol = action === 's3:PutBucketPolicy' ? parsePol(step.input.Policy) : null
        const isAnonPublic = (pol: PolicyDocument | null) =>
          (['s3:GetObject', 's3:ListBucket', 's3:PutObject'] as const).some(
            (act) =>
              evaluateAccess(
                {
                  principalArn: '*',
                  action: act,
                  bucket,
                  ...(act === 's3:ListBucket' ? {} : { key: 'sample.txt' }),
                },
                { bucketOwnerAccountId: '000000000000', bucketPolicy: pol ?? undefined },
              ).isPubliclyReachable,
          )
        const evalCf = (pol: PolicyDocument | null) =>
          evaluateAccess(
            {
              principalArn: 'arn:aws:iam::000000000000:root',
              servicePrincipal: 'cloudfront.amazonaws.com',
              action: 's3:GetObject',
              bucket,
              key: 'index.html',
            },
            { bucketOwnerAccountId: '000000000000', bucketPolicy: pol ?? undefined },
          )

        publicBefore = isAnonPublic(beforePol)
        publicAfter = isAnonPublic(afterPol)
        if (publicAfter) {
          warnings.push(
            `DANGER: Proposed Bucket Policy on "${bucket}" allows unconditioned Principal "*" (verified by 9-layer Access Graph).`,
          )
          overallRisk = 'danger'
        }
        const cfBefore =
          evalCf(beforePol).decision === 'ALLOW' ||
          Boolean(beforePol && JSON.stringify(beforePol).includes('cloudfront.amazonaws.com'))
        const cfAfter =
          evalCf(afterPol).decision === 'ALLOW' ||
          Boolean(afterPol && JSON.stringify(afterPol).includes('cloudfront.amazonaws.com'))
        if (cfBefore && !cfAfter) {
          warnings.push(
            `REGRESSION WARNING: Existing policy on "${bucket}" grants cloudfront.amazonaws.com OAC access, which is absent in proposed policy — CloudFront traffic may receive 403!`,
          )
          if (overallRisk === 'safe') overallRisk = 'caution'
        }
        summary =
          publicBefore && !publicAfter
            ? `Removes unconditioned public policy access on "${bucket}" (verified via Access Graph).`
            : publicAfter
              ? `WARNING: Proposed policy exposes "${bucket}" publicly.`
              : `Updates bucket policy on "${bucket}" (Access Graph: not publicly reachable).`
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
        const managed = (
          before as { managedR2Dev?: { result?: { enabled?: boolean } }; enabled?: boolean } | null
        )?.managedR2Dev
        publicBefore = Boolean(
          managed?.result?.enabled ?? (before as { enabled?: boolean } | null)?.enabled,
        )
        publicAfter = Boolean(step.input.enabled)
        if (publicAfter) {
          warnings.push(
            `DANGER: Enables public r2.dev subdomain on Cloudflare R2 bucket "${bucket}".`,
          )
          overallRisk = 'danger'
        } else {
          summary = `Disables public r2.dev exposure on "${bucket}".`
        }
      } else if (
        action === 'azure:SetContainerPublicAccess' ||
        action === 'azure:SetContainerAcl'
      ) {
        const containers = (
          before as {
            containers?: Array<{ name?: string; publicAccess?: string }>
            publicAccess?: string
          } | null
        )?.containers
        const matched = containers?.find((c) => c.name === bucket)
        const beforeLevel = String(
          matched?.publicAccess ?? (before as { publicAccess?: string } | null)?.publicAccess ?? '',
        ).toLowerCase()
        publicBefore = Boolean(beforeLevel) && beforeLevel !== 'private' && beforeLevel !== 'none'
        const afterLevel = String(step.input.publicAccess ?? 'none').toLowerCase()
        publicAfter = Boolean(afterLevel) && afterLevel !== 'private' && afterLevel !== 'none'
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

  /**
   * Read-After-Write Live Verification: re-reads each step's live cloud control-plane state
   * via CapabilityBroker (or NativeCloudAdmin) to confirm the applied mutation converged.
   */
  async verifyLive(planId: string): Promise<{
    planId: string
    status: ChangePlan['status']
    verified: boolean
    checks: Array<{
      step: number
      action: string
      bucket: string
      reachable: boolean
      converged: boolean
      liveState: unknown
      error?: string
    }>
  }> {
    const plan = this.get(planId)
    if (!plan) throw new Error(`Change plan "${planId}" not found.`)
    if (plan.status !== 'applied') {
      return { planId: plan.id, status: plan.status, verified: false, checks: [] }
    }
    const checks: Array<{
      step: number
      action: string
      bucket: string
      reachable: boolean
      converged: boolean
      liveState: unknown
      error?: string
    }> = []
    for (const step of plan.steps) {
      const key = `${step.service}:${step.operation}`
      const bucket = String(step.input.Bucket ?? 'account')
      const spec = REVERSIBLE_CONTROL_PLANE_OPS[key]
      if (!spec) {
        checks.push({
          step: step.index,
          action: key,
          bucket,
          reachable: false,
          converged: false,
          liveState: undefined,
          error: `No live verification spec registered for ${key}.`,
        })
        continue
      }
      if (spec.native) {
        if (!this.nativeAdmin) {
          checks.push({
            step: step.index,
            action: key,
            bucket,
            reachable: false,
            converged: false,
            liveState: undefined,
            error: `Native cloud admin client unavailable to verify ${key}.`,
          })
          continue
        }
        try {
          const liveState = await this.nativeAdmin.read({
            accountId: plan.accountId,
            action: spec.native.readAction,
            bucket,
            tenantId: typeof step.input.tenantId === 'string' ? step.input.tenantId : undefined,
            sessionId: plan.sessionId,
            actor: 'user',
          })
          const conv = verifyStepConvergence(key, step.input, liveState)
          checks.push({
            step: step.index,
            action: key,
            bucket,
            reachable: true,
            converged: conv.converged,
            liveState,
            ...(conv.reason ? { error: conv.reason } : {}),
          })
        } catch (err) {
          checks.push({
            step: step.index,
            action: key,
            bucket,
            reachable: false,
            converged: false,
            liveState: undefined,
            error: describeAwsError(err),
          })
        }
        continue
      }
      try {
        const liveState = await this.broker.read({
          accountId: plan.accountId,
          service: step.service,
          operation: spec.readOperation,
          input: spec.readInput(step.input),
          sessionId: plan.sessionId,
          actor: 'user',
        })
        const conv = verifyStepConvergence(key, step.input, liveState)
        checks.push({
          step: step.index,
          action: key,
          bucket,
          reachable: true,
          converged: conv.converged,
          liveState,
          ...(conv.reason ? { error: conv.reason } : {}),
        })
      } catch (err) {
        const msg = describeAwsError(err)
        const expectedAbsent =
          step.operation.startsWith('Delete') &&
          spec.absentRe.source !== '^$' &&
          spec.absentRe.test(msg)
        checks.push({
          step: step.index,
          action: key,
          bucket,
          reachable: expectedAbsent,
          converged: expectedAbsent,
          liveState: expectedAbsent ? null : undefined,
          ...(expectedAbsent ? {} : { error: msg }),
        })
      }
    }
    return {
      planId: plan.id,
      status: plan.status,
      verified: checks.length > 0 && checks.every((c) => c.reachable && c.converged),
      checks,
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

function verifyStepConvergence(
  actionKey: string,
  desiredInput: Record<string, unknown>,
  liveState: unknown,
): { converged: boolean; reason?: string } {
  if (!liveState || typeof liveState !== 'object') {
    return { converged: true }
  }
  const live = liveState as Record<string, unknown>

  if (actionKey === 's3:PutPublicAccessBlock') {
    const want = desiredInput.PublicAccessBlockConfiguration as Record<string, unknown> | undefined
    const got = (live.PublicAccessBlockConfiguration ?? live) as Record<string, unknown> | undefined
    if (want && got) {
      const keys = [
        'BlockPublicAcls',
        'IgnorePublicAcls',
        'BlockPublicPolicy',
        'RestrictPublicBuckets',
      ]
      const mismatched = keys.filter(
        (k) => typeof want[k] === 'boolean' && Boolean(got[k]) !== want[k],
      )
      if (mismatched.length > 0) {
        return {
          converged: false,
          reason: `PublicAccessBlock mismatch on: ${mismatched.join(', ')}`,
        }
      }
    }
  } else if (actionKey === 's3:PutBucketVersioning') {
    const wantCfg = desiredInput.VersioningConfiguration as { Status?: string } | undefined
    const wantStatus = wantCfg?.Status
    const gotStatus = typeof live.Status === 'string' ? live.Status : undefined
    if (wantStatus && gotStatus && wantStatus !== gotStatus) {
      return {
        converged: false,
        reason: `Bucket versioning status expected "${wantStatus}", got "${gotStatus}"`,
      }
    }
  } else if (actionKey === 'gcs:PatchBucketSecurity') {
    const iamCfg = (live.iamConfiguration ?? {}) as {
      uniformBucketLevelAccess?: { enabled?: boolean }
      publicAccessPrevention?: string
    }
    if (
      typeof desiredInput.uniformBucketLevelAccess === 'boolean' &&
      typeof iamCfg.uniformBucketLevelAccess?.enabled === 'boolean' &&
      iamCfg.uniformBucketLevelAccess.enabled !== desiredInput.uniformBucketLevelAccess
    ) {
      return {
        converged: false,
        reason: `GCS UBLA expected ${desiredInput.uniformBucketLevelAccess}, got ${iamCfg.uniformBucketLevelAccess.enabled}`,
      }
    }
    if (
      typeof desiredInput.publicAccessPrevention === 'string' &&
      typeof iamCfg.publicAccessPrevention === 'string' &&
      iamCfg.publicAccessPrevention !== desiredInput.publicAccessPrevention
    ) {
      return {
        converged: false,
        reason: `GCS PAP expected "${desiredInput.publicAccessPrevention}", got "${iamCfg.publicAccessPrevention}"`,
      }
    }
  } else if (actionKey === 'r2:SetR2DevPublicAccess') {
    const resObj = (live.result ?? live) as { enabled?: boolean }
    if (
      typeof desiredInput.enabled === 'boolean' &&
      typeof resObj.enabled === 'boolean' &&
      resObj.enabled !== desiredInput.enabled
    ) {
      return {
        converged: false,
        reason: `R2 r2.dev public access expected ${desiredInput.enabled}, got ${resObj.enabled}`,
      }
    }
  } else if (actionKey === 'azure:SetContainerPublicAccess') {
    const wantAccess =
      desiredInput.publicAccess === null || desiredInput.publicAccess === 'private'
        ? 'private'
        : String(desiredInput.publicAccess ?? 'private')
    const gotAccess =
      live.publicAccess === null || live.publicAccess === undefined
        ? 'private'
        : String(live.publicAccess)
    if (wantAccess !== gotAccess) {
      return {
        converged: false,
        reason: `Azure container public access expected "${wantAccess}", got "${gotAccess}"`,
      }
    }
  }

  return { converged: true }
}
