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
import {
  type CapabilityBroker,
  describeAwsError,
  issueWriteGrant,
  SERVICE_MODULES,
} from '../storage/broker.js'
import type { ChangePlan, ChangeStep } from '../types.js'

interface ReversibleSpec {
  readOperation: string
  absentRe: RegExp
  readInput: (input: Record<string, unknown>) => Record<string, unknown>
  inverse: (
    snapshot: Record<string, unknown> | null,
    input: Record<string, unknown>,
  ) => { service: string; operation: string; input: Record<string, unknown> }
}

const bucketOnly = (input: Record<string, unknown>) => ({ Bucket: input.Bucket })

const putOrDelete = (
  service: string,
  putOp: string,
  delOp: string,
  field: string,
  extract: (s: Record<string, unknown>) => unknown,
): ReversibleSpec['inverse'] => {
  return (snapshot, input) =>
    snapshot
      ? { service, operation: putOp, input: { ...bucketOnly(input), [field]: extract(snapshot) } }
      : { service, operation: delOp, input: bucketOnly(input) }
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
      const mod = SERVICE_MODULES[service]!
      assertModelledInput(service, s.operation, mod, s.input)
      if (service === 's3control' && account.scope.buckets.length > 0) {
        throw new SecurityPolicyError(
          'SCOPED_ACCOUNT_WIDE_WRITE_BLOCKED',
          `Account-wide ${opKey} is blocked on bucket-scoped account "${account.name}".`,
        )
      }
      assertCallInScope(account.scope, service, s.operation, s.input)

      // Capture live pre-change snapshot via read-only broker path
      let snapshot: Record<string, unknown> | null = null
      try {
        snapshot = (await this.broker.read({
          accountId: account.id,
          service,
          operation: spec.readOperation,
          input: spec.readInput(s.input),
          sessionId: req.sessionId,
          actor: 'agent',
        })) as Record<string, unknown>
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
        const res = await this.broker.write(grant, {
          accountId: plan.accountId,
          service: step.service,
          operation: step.operation,
          input: step.input,
        })
        step.status = 'applied'
        step.result = res
      } catch (err) {
        failures += 1
        step.status = 'failed'
        step.error = describeAwsError(err)
        // Stop on first failure so user can inspect or roll back applied steps cleanly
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
      await this.broker.write(grant, {
        accountId: plan.accountId,
        service: step.inverse.service,
        operation: step.inverse.operation,
        input: step.inverse.input,
      })
      step.status = 'rolled_back'
    }

    plan.status = 'rolled_back'
    this.savePlan(plan)
    return plan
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
