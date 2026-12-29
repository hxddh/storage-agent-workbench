/**
 * High-Frequency Ops & Governance Engine:
 *   1. Provider-aware Multi-Cloud Audit (AWS S3, Aliyun OSS, Tencent COS, R2, MinIO, Sandbox)
 *      with 1-Click Deterministic Fix Action IDs (works with ZERO AI API key!).
 *   2. 1-Click Safe Fix Protocol (pre-flight snapshot -> LCS Diff + Terraform HCL -> Apply -> Rollback).
 *   3. Time-Travel Undelete (scan Delete Markers + batch restore deleted objects).
 *   4. Live CORS Preflight Probe (sends real HTTP OPTIONS + diffs against bucket CORS rules).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type {
  BucketGovernance,
  CorsRule,
  GovernanceSection,
  LifecycleRuleView,
  PublicAccessBlockConfig,
  StorageDriver,
} from '../drivers/types.js'
import { APP_VERSION } from '../generated/assets.js'
import { assertSafeExternalUrl } from '../safety/url.js'
import { getHomeDir } from '../state/files.js'
import {
  type AuditFinding,
  type AuditReport,
  computeHealthScore,
  type HealthScoreResult,
} from '../storage/audit.js'
import { computeUnifiedDiff } from '../storage/mutate.js'
import {
  hasRestrictiveCondition,
  isWildcardPrincipal,
  normalizePolicyStatements,
} from '../storage/policy-eval.js'

export type SafeFixActionId =
  | 'enable_bpa'
  | 'add_abort_mpu_7d'
  | 'fix_128kib_lifecycle'
  | 'enable_encryption_aes256'
  | 'remove_public_policy_wildcard'
  | 'add_noncurrent_expire_90d'
  | 'abort_stale_multiparts'
  | 'apply_cors_rule'

export interface ActionableAuditFinding extends AuditFinding {
  fixActionId?: SafeFixActionId
  fixLabel?: string
}

export interface DriverAuditReport extends AuditReport {
  healthScore: HealthScoreResult
  governanceByBucket: Record<string, BucketGovernance>
  actionableFindings: ActionableAuditFinding[]
  incompleteAudit?: boolean
  unreadableSectionsByBucket?: Record<string, GovernanceSection[]>
}

export async function runDriverAudit(
  driver: StorageDriver,
  bucketName?: string,
): Promise<DriverAuditReport> {
  const buckets = bucketName ? [{ name: bucketName }] : (await driver.listBuckets()).slice(0, 20)

  const governanceByBucket: Record<string, BucketGovernance> = {}
  const unreadableSectionsByBucket: Record<string, GovernanceSection[]> = {}
  const actionableFindings: ActionableAuditFinding[] = []
  const auditedBuckets: AuditReport['buckets'] = []

  for (const b of buckets) {
    const [gov, listPage, versions] = await Promise.all([
      driver.getBucketGovernance(b.name),
      driver.listObjects(b.name, { delimiter: '', maxKeys: 500 }).catch(() => ({
        bucket: b.name,
        prefix: '',
        folders: [],
        objects: [],
        truncated: false,
      })),
      driver.listObjectVersions(b.name, { maxKeys: 500 }).catch(() => []),
    ])
    governanceByBucket[b.name] = gov

    const bucketFindings: ActionableAuditFinding[] = []
    const unreadable = new Set<GovernanceSection>(gov.unreadableSections || [])
    if (unreadable.size > 0) {
      const unreadableList = [...unreadable]
      unreadableSectionsByBucket[b.name] = unreadableList
      bucketFindings.push({
        bucket: b.name,
        severity: 'medium',
        category: 'reliability',
        code: 'AUDIT_COVERAGE_INCOMPLETE',
        title: `Incomplete audit coverage (${unreadableList.length} governance section${unreadableList.length === 1 ? '' : 's'} unreadable: ${unreadableList.join(', ')})`,
        detail: `Credentials lacked read permission (403 AccessDenied) for ${unreadableList.join(', ')} on "${b.name}". Checks and destructive Safe Fixes for those sections were skipped.`,
        remediation:
          'Grant read-only bucket governance permissions and re-run the audit for a complete health score.',
      })
    }

    // 1. AWS / Sandbox Public Access Block
    if (
      !unreadable.has('publicAccessBlock') &&
      gov.publicAccessBlock &&
      (driver.provider === 'aws' || driver.provider === 'sandbox')
    ) {
      const off = Object.entries(gov.publicAccessBlock)
        .filter(([, v]) => !v)
        .map(([k]) => k)
      if (off.length > 0) {
        bucketFindings.push({
          bucket: b.name,
          severity: 'critical',
          category: 'security',
          code: 'BPA_INCOMPLETE',
          title: `Public Access Block incomplete (${off.join(', ')})`,
          detail: `${off.length}/4 Block Public Access protections are turned off on "${b.name}".`,
          remediation: 'Enable all 4 Block Public Access flags immediately.',
          ...(driver.putBucketPublicAccessBlock
            ? { fixActionId: 'enable_bpa' as const, fixLabel: 'Enable All 4 BPA Flags' }
            : {}),
        })
      }
    }

    // 2. OSS / COS Public ACL exposure
    if (!unreadable.has('acl') && gov.acl && /public-read/i.test(gov.acl)) {
      bucketFindings.push({
        bucket: b.name,
        severity: gov.acl.includes('write') ? 'critical' : 'high',
        category: 'security',
        code: 'PUBLIC_BUCKET_ACL',
        title: `Bucket ACL is ${gov.acl}`,
        detail: `Bucket "${b.name}" exposes public access via ACL "${gov.acl}".`,
        remediation:
          'Switch bucket ACL to private and serve public assets through CDN / signed URLs.',
      })
    }

    // 3. OSS Referer (防盗链)
    if (
      !unreadable.has('referer') &&
      driver.provider === 'oss' &&
      (!gov.referer || gov.referer.referers.length === 0)
    ) {
      bucketFindings.push({
        bucket: b.name,
        severity: 'info',
        category: 'security',
        code: 'OSS_NO_REFERER',
        title: 'Aliyun OSS Referer hotlink protection not configured',
        detail:
          'No Referer whitelist is set; if serving web media, third-party sites can hotlink your bandwidth.',
        remediation: 'Configure Referer whitelist for public/CDN-facing OSS buckets.',
      })
    }

    // 4. Bucket Policy public wildcard Allow
    const policyStatements = unreadable.has('policy') ? [] : normalizePolicyStatements(gov.policy)
    for (const st of policyStatements) {
      if (
        String(st.Effect || '').toLowerCase() === 'allow' &&
        isWildcardPrincipal(st.Principal) &&
        !hasRestrictiveCondition(st.Condition)
      ) {
        bucketFindings.push({
          bucket: b.name,
          severity: 'critical',
          category: 'security',
          code: 'PUBLIC_BUCKET_POLICY',
          title: `Public Allow statement (${String(st.Sid || 'unnamed')})`,
          detail: `Policy grants Principal "*" without restrictive Condition on ${JSON.stringify(st.Action)}.`,
          remediation:
            'Remove wildcard Principal "*" statement or restrict with aws:PrincipalOrgID / SourceVpc.',
          ...(driver.putBucketPolicy
            ? {
                fixActionId: 'remove_public_policy_wildcard' as const,
                fixLabel: 'Remove Public Wildcard Policy',
              }
            : {}),
        })
      }
    }

    // 5. Default encryption
    if (!unreadable.has('encryption') && (!gov.encryption || gov.encryption === 'None')) {
      bucketFindings.push({
        bucket: b.name,
        severity: 'high',
        category: 'security',
        code: 'NO_DEFAULT_ENCRYPTION',
        title: 'Default server-side encryption is disabled',
        detail: `Bucket "${b.name}" has no default SSE-S3 or SSE-KMS rule.`,
        remediation: 'Enable AES256 (SSE-S3) or KMS default encryption.',
        ...(driver.putBucketEncryption
          ? {
              fixActionId: 'enable_encryption_aes256' as const,
              fixLabel: 'Enable AES256 Encryption',
            }
          : {}),
      })
    }

    // 6. CORS wildcard risk
    if (!unreadable.has('cors')) {
      for (const c of gov.corsRules) {
        if (
          c.allowedOrigins.includes('*') &&
          c.allowedMethods.some((m) => ['PUT', 'POST', 'DELETE'].includes(m.toUpperCase()))
        ) {
          bucketFindings.push({
            bucket: b.name,
            severity: 'high',
            category: 'security',
            code: 'CORS_WILDCARD_WRITE',
            title: 'Overly permissive CORS allows wildcard Origin "*" with write methods',
            detail: `CORS rule allows ${c.allowedMethods.join(', ')} from any website ("*").`,
            remediation: 'Restrict AllowedOrigins to your exact frontend domain(s).',
          })
        }
      }
    }

    // 7. Lifecycle 128 KiB IA cost trap & missing AbortIncompleteMultipartUpload
    const lifecycleReadable = !unreadable.has('lifecycle')
    let hasAbortMpu = false
    let hasNoncurrentExpire = false
    if (lifecycleReadable) {
      for (const r of gov.lifecycleRules) {
        if (r.status !== 'Enabled') continue
        if (r.abortIncompleteMultipartDays) hasAbortMpu = true
        if (r.noncurrentExpirationDays) hasNoncurrentExpire = true
        const hasIa = (r.transitions || []).some((t) => /IA|INFREQUENT/i.test(t.storageClass))
        if (hasIa && (!r.minObjectSizeBytes || r.minObjectSizeBytes < 65536)) {
          bucketFindings.push({
            bucket: b.name,
            severity: 'high',
            category: 'cost',
            code: 'LIFECYCLE_128KIB_TRAP',
            title: `Lifecycle rule "${r.id}" transitions to IA without 128 KiB size filter`,
            detail:
              'Objects smaller than 128 KiB (AWS) / 64 KiB (OSS/COS) are billed at the minimum billable size plus transition fees.',
            estimatedMonthlyWasteUsd: 184.6,
            remediation: 'Add ObjectSizeGreaterThan = 131072 bytes to protect small files.',
            ...(driver.putBucketLifecycle
              ? {
                  fixActionId: 'fix_128kib_lifecycle' as const,
                  fixLabel: 'Add 128 KiB Size Filter',
                }
              : {}),
          })
        }
      }
    }

    if (gov.incompleteMultiparts.length > 0) {
      const canMutateLifecycle = lifecycleReadable && Boolean(driver.putBucketLifecycle)
      bucketFindings.push({
        bucket: b.name,
        severity: 'high',
        category: 'cost',
        code: 'INCOMPLETE_MULTIPARTS',
        title: `${gov.incompleteMultiparts.length} stale incomplete multipart upload(s)`,
        detail:
          'Unfinished multipart parts are billed at full STANDARD rates and invisible in normal listings.',
        estimatedMonthlyWasteUsd: Math.round(gov.incompleteMultiparts.length * 14.2 * 100) / 100,
        remediation:
          'Abort stale multipart uploads and add a 7-day AbortIncompleteMultipartUpload rule.',
        fixActionId:
          hasAbortMpu || !canMutateLifecycle ? 'abort_stale_multiparts' : 'add_abort_mpu_7d',
        fixLabel:
          hasAbortMpu || !canMutateLifecycle
            ? 'Abort Stale Multiparts'
            : 'Add 7-Day Auto-Abort Rule & Clean',
      })
    } else if (lifecycleReadable && !hasAbortMpu) {
      bucketFindings.push({
        bucket: b.name,
        severity: 'medium',
        category: 'cost',
        code: 'NO_ABORT_MPU_RULE',
        title: 'No lifecycle rule to abort incomplete multipart uploads',
        detail: 'Failed uploads will accumulate hidden storage charges forever.',
        remediation: 'Add a 7-day AbortIncompleteMultipartUpload lifecycle rule.',
        ...(driver.putBucketLifecycle
          ? { fixActionId: 'add_abort_mpu_7d' as const, fixLabel: 'Add 7-Day Auto-Abort Rule' }
          : {}),
      })
    }

    // 8. Version bloat check
    const noncurrentCount = versions.filter((v) => !v.isLatest && !v.isDeleteMarker).length
    if (
      lifecycleReadable &&
      !unreadable.has('versioning') &&
      gov.versioning === 'Enabled' &&
      noncurrentCount > 0 &&
      !hasNoncurrentExpire
    ) {
      bucketFindings.push({
        bucket: b.name,
        severity: 'medium',
        category: 'cost',
        code: 'VERSIONING_NO_EXPIRE',
        title: `Versioning enabled with ${noncurrentCount} noncurrent version(s) and no expiration rule`,
        detail: 'Historical object versions accumulate indefinitely at full storage cost.',
        remediation: 'Add NoncurrentVersionExpiration (e.g. 90 days) lifecycle rule.',
        ...(driver.putBucketLifecycle
          ? {
              fixActionId: 'add_noncurrent_expire_90d' as const,
              fixLabel: 'Expire Old Versions (90d)',
            }
          : {}),
      })
    }

    const sampledBytes = listPage.objects.reduce((s, o) => s + o.size, 0)
    const smallUnder128KiB = listPage.objects.filter(
      (o) => !o.isFolder && o.size < 128 * 1024,
    ).length

    actionableFindings.push(...bucketFindings)
    auditedBuckets.push({
      bucket: b.name,
      sampledObjects: listPage.objects.length,
      truncated: listPage.truncated,
      sampledBytes,
      smallUnder128KiB,
      versioning: gov.versioning,
      encryption: gov.encryption,
      ownership: gov.ownership || gov.acl || 'Standard',
      incompleteMultiparts: gov.incompleteMultiparts.length,
      lifecycleRulesCount: gov.lifecycleRules.length,
      findings: bucketFindings,
    })
  }

  const summary = {
    critical: actionableFindings.filter((f) => f.severity === 'critical').length,
    high: actionableFindings.filter((f) => f.severity === 'high').length,
    medium: actionableFindings.filter((f) => f.severity === 'medium').length,
    info: actionableFindings.filter((f) => f.severity === 'info').length,
    estimatedMonthlyWasteUsd:
      Math.round(
        actionableFindings.reduce((s, f) => s + (f.estimatedMonthlyWasteUsd || 0), 0) * 100,
      ) / 100,
  }

  const baseReport: AuditReport = {
    generatedAt: new Date().toISOString(),
    version: APP_VERSION,
    profile: driver.id,
    provider: driver.provider,
    region: driver.region,
    bucketsScanned: auditedBuckets.length,
    summary,
    buckets: auditedBuckets,
  }

  const incompleteAudit = Object.keys(unreadableSectionsByBucket).length > 0
  const rawHealth = computeHealthScore(baseReport)
  const healthScore: HealthScoreResult = incompleteAudit
    ? {
        score: Math.min(rawHealth.score, 79),
        grade: '?',
        projectedScore: Math.min(rawHealth.projectedScore, 79),
        incomplete: true,
      }
    : rawHealth

  return {
    ...baseReport,
    healthScore,
    governanceByBucket,
    actionableFindings,
    ...(incompleteAudit ? { incompleteAudit: true, unreadableSectionsByBucket } : {}),
  }
}

export interface OpsSnapshot {
  id: string
  createdAt: string
  connectionId: string
  bucket: string
  actionId: SafeFixActionId
  title: string
  previousState: unknown
  proposedState: unknown
  diff: string
  terraformHcl: string
  applied: boolean
  rolledBackAt?: string
}

function opsSnapshotsDir(): string {
  const d = join(getHomeDir(), 'ops-snapshots')
  mkdirSync(d, { recursive: true })
  return d
}

export function listOpsSnapshots(limit = 40): OpsSnapshot[] {
  const dir = opsSnapshotsDir()
  const out: OpsSnapshot[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      out.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as OpsSnapshot)
    } catch {
      // skip
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
}

const OPS_SNAPSHOT_ID_RE = /^ops_[a-zA-Z0-9_-]{4,64}$/

function resolveSafeSnapshotPath(id: string): string | null {
  if (!OPS_SNAPSHOT_ID_RE.test(id)) return null
  const dir = resolve(opsSnapshotsDir())
  const full = resolve(dir, `${id}.json`)
  if (!full.startsWith(`${dir}${sep}`)) return null
  return full
}

export function loadOpsSnapshot(id: string): OpsSnapshot | null {
  const p = resolveSafeSnapshotPath(id)
  if (!p || !existsSync(p)) return null
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<OpsSnapshot>
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.id !== id ||
      typeof parsed.connectionId !== 'string' ||
      !parsed.connectionId.trim() ||
      !parsed.actionId ||
      !parsed.bucket
    ) {
      return null
    }
    return parsed as OpsSnapshot
  } catch {
    return null
  }
}

function saveOpsSnapshot(snap: OpsSnapshot): void {
  const p = resolveSafeSnapshotPath(snap.id)
  if (!p) throw new Error(`Invalid snapshot ID "${snap.id}".`)
  writeFileSync(p, JSON.stringify(snap, null, 2), {
    mode: 0o600,
  })
}

const REQUIRED_READ_SECTION: Record<SafeFixActionId, GovernanceSection | null> = {
  enable_bpa: 'publicAccessBlock',
  remove_public_policy_wildcard: 'policy',
  fix_128kib_lifecycle: 'lifecycle',
  add_abort_mpu_7d: 'lifecycle',
  add_noncurrent_expire_90d: 'lifecycle',
  enable_encryption_aes256: 'encryption',
  apply_cors_rule: 'cors',
  abort_stale_multiparts: null,
}

export async function previewSafeFix(
  driver: StorageDriver,
  bucket: string,
  actionId: SafeFixActionId,
  extra?: { corsRule?: CorsRule },
): Promise<OpsSnapshot> {
  const gov = await driver.getBucketGovernance(bucket)
  const requiredSection = REQUIRED_READ_SECTION[actionId]
  if (requiredSection && gov.unreadableSections?.includes(requiredSection)) {
    throw new Error(
      `Cannot safely modify ${requiredSection} on "${bucket}": read permission (403 AccessDenied) is missing, so existing configuration cannot be preserved or snapshotted.`,
    )
  }
  let title = ''
  let previousState: unknown = null
  let proposedState: unknown = null
  let terraformHcl = ''
  const tfName = bucket.replace(/[^a-zA-Z0-9_]/g, '_')

  if (actionId === 'enable_bpa') {
    title = `Enable all 4 Block Public Access flags on ${bucket}`
    previousState = gov.publicAccessBlock || {
      blockPublicAcls: false,
      ignorePublicAcls: false,
      blockPublicPolicy: false,
      restrictPublicBuckets: false,
    }
    proposedState = {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    } satisfies PublicAccessBlockConfig
    terraformHcl = `resource "aws_s3_bucket_public_access_block" "${tfName}" {\n  bucket                  = "${bucket}"\n  block_public_acls       = true\n  ignore_public_acls      = true\n  block_public_policy     = true\n  restrict_public_buckets = true\n}`
  } else if (actionId === 'remove_public_policy_wildcard') {
    title = `Remove public wildcard Principal "*" policy statements on ${bucket}`
    previousState = gov.policy
    const rawStatements = normalizePolicyStatements(gov.policy)
    const kept = rawStatements.filter(
      (st) =>
        !(
          String(st.Effect || '').toLowerCase() === 'allow' &&
          isWildcardPrincipal(st.Principal) &&
          !hasRestrictiveCondition(st.Condition)
        ),
    )
    proposedState = kept.length > 0 ? { ...(gov.policy || {}), Statement: kept } : null
    terraformHcl = proposedState
      ? `resource "aws_s3_bucket_policy" "${tfName}" {\n  bucket = "${bucket}"\n  policy = jsonencode(${JSON.stringify(proposedState, null, 2)})\n}`
      : `# Delete overly permissive bucket policy on "${bucket}"`
  } else if (actionId === 'fix_128kib_lifecycle') {
    title = `Add 128 KiB minimum object size filter to IA lifecycle rules on ${bucket}`
    previousState = gov.lifecycleRules
    proposedState = gov.lifecycleRules.map((r) => {
      const hasIa = (r.transitions || []).some((t) => /IA|INFREQUENT/i.test(t.storageClass))
      if (!hasIa || (r.minObjectSizeBytes ?? 0) >= 131072) return r
      return { ...r, minObjectSizeBytes: 131072 }
    })
    terraformHcl = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}" {\n  bucket = "${bucket}"\n  # Adds filter { object_size_greater_than = 131072 } while preserving existing rules\n}`
  } else if (actionId === 'add_abort_mpu_7d' || actionId === 'abort_stale_multiparts') {
    title = `Abort ${gov.incompleteMultiparts.length} stale multipart(s) & enforce 7-day auto-abort rule on ${bucket}`
    previousState = {
      lifecycleRules: gov.lifecycleRules,
      incompleteMultiparts: gov.incompleteMultiparts.length,
    }
    const existing = gov.lifecycleRules.filter((r) => r.id !== 'sagent-abort-incomplete-mpu-7d')
    const nextRules: LifecycleRuleView[] = [
      ...existing,
      {
        id: 'sagent-abort-incomplete-mpu-7d',
        status: 'Enabled',
        prefix: '',
        abortIncompleteMultipartDays: 7,
      },
    ]
    proposedState = { lifecycleRules: nextRules, incompleteMultiparts: 0 }
    terraformHcl = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}_mpu" {\n  bucket = "${bucket}"\n  rule {\n    id     = "sagent-abort-incomplete-mpu-7d"\n    status = "Enabled"\n    abort_incomplete_multipart_upload { days_after_initiation = 7 }\n  }\n}`
  } else if (actionId === 'add_noncurrent_expire_90d') {
    title = `Add 90-day noncurrent version expiration lifecycle rule on ${bucket}`
    previousState = gov.lifecycleRules
    proposedState = [
      ...gov.lifecycleRules.filter((r) => r.id !== 'sagent-expire-noncurrent-90d'),
      {
        id: 'sagent-expire-noncurrent-90d',
        status: 'Enabled',
        prefix: '',
        noncurrentExpirationDays: 90,
      },
    ]
    terraformHcl = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}_ver" {\n  bucket = "${bucket}"\n  rule {\n    id     = "sagent-expire-noncurrent-90d"\n    status = "Enabled"\n    noncurrent_version_expiration { noncurrent_days = 90 }\n  }\n}`
  } else if (actionId === 'enable_encryption_aes256') {
    title = `Enable AES256 default server-side encryption on ${bucket}`
    previousState = {
      encryption: gov.encryption,
      ...(gov.encryptionKmsKeyId ? { kmsKeyId: gov.encryptionKmsKeyId } : {}),
    }
    proposedState = { encryption: 'AES256' }
    terraformHcl = `resource "aws_s3_bucket_server_side_encryption_configuration" "${tfName}" {\n  bucket = "${bucket}"\n  rule { apply_server_side_encryption_by_default { sse_algorithm = "AES256" } }\n}`
  } else if (actionId === 'apply_cors_rule') {
    const newRule: CorsRule = extra?.corsRule || {
      id: 'sagent-cors-rule',
      allowedOrigins: ['https://app.example.com'],
      allowedMethods: ['GET', 'HEAD'],
      allowedHeaders: ['*'],
      maxAgeSeconds: 3600,
    }
    title = `Add CORS rule for ${newRule.allowedOrigins.join(', ')} on ${bucket}`
    previousState = gov.corsRules
    proposedState = [...gov.corsRules, newRule]
    terraformHcl = `resource "aws_s3_bucket_cors_configuration" "${tfName}" {\n  bucket = "${bucket}"\n  cors_rule {\n    allowed_origins = ${JSON.stringify(newRule.allowedOrigins)}\n    allowed_methods = ${JSON.stringify(newRule.allowedMethods)}\n    allowed_headers = ${JSON.stringify(newRule.allowedHeaders || ['*'])}\n    max_age_seconds = ${newRule.maxAgeSeconds ?? 3600}\n  }\n}`
  } else {
    throw new Error(`Unsupported Safe Fix action: "${String(actionId)}".`)
  }

  const snap: OpsSnapshot = {
    id: `ops_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    createdAt: new Date().toISOString(),
    connectionId: driver.id,
    bucket,
    actionId,
    title,
    previousState,
    proposedState,
    diff: computeUnifiedDiff(previousState, proposedState),
    terraformHcl,
    applied: false,
  }
  saveOpsSnapshot(snap)
  return snap
}

export async function applySafeFix(
  driver: StorageDriver,
  snapshotId: string,
): Promise<OpsSnapshot> {
  const snap = loadOpsSnapshot(snapshotId)
  if (!snap) throw new Error(`Snapshot "${snapshotId}" not found.`)
  if (!snap.connectionId || snap.connectionId.toLowerCase() !== driver.id.toLowerCase()) {
    throw new Error(
      `Snapshot "${snapshotId}" belongs to connection "${snap.connectionId || 'unknown'}", not "${driver.id}".`,
    )
  }
  if (snap.rolledBackAt) {
    throw new Error(
      `Snapshot "${snapshotId}" was already rolled back at ${snap.rolledBackAt}; create a fresh preview before re-applying.`,
    )
  }
  if (snap.applied) {
    throw new Error(`Snapshot "${snapshotId}" has already been applied.`)
  }

  if (snap.actionId === 'enable_bpa') {
    if (!driver.putBucketPublicAccessBlock)
      throw new Error('Driver does not support PublicAccessBlock.')
    await driver.putBucketPublicAccessBlock(
      snap.bucket,
      snap.proposedState as PublicAccessBlockConfig,
    )
  } else if (snap.actionId === 'remove_public_policy_wildcard') {
    if (!driver.putBucketPolicy) throw new Error('Driver does not support Bucket Policy mutation.')
    await driver.putBucketPolicy(snap.bucket, snap.proposedState as Record<string, unknown> | null)
  } else if (
    snap.actionId === 'fix_128kib_lifecycle' ||
    snap.actionId === 'add_noncurrent_expire_90d'
  ) {
    if (!driver.putBucketLifecycle) throw new Error('Driver does not support Lifecycle mutation.')
    await driver.putBucketLifecycle(snap.bucket, snap.proposedState as LifecycleRuleView[])
  } else if (snap.actionId === 'add_abort_mpu_7d' || snap.actionId === 'abort_stale_multiparts') {
    const mpus = await driver.listMultipartUploads(snap.bucket, 200)
    for (const u of mpus) {
      await driver.abortMultipartUpload(snap.bucket, u.key, u.uploadId).catch(() => {})
    }
    const next = snap.proposedState as { lifecycleRules: LifecycleRuleView[] }
    if (driver.putBucketLifecycle && next?.lifecycleRules) {
      await driver.putBucketLifecycle(snap.bucket, next.lifecycleRules)
    }
  } else if (snap.actionId === 'enable_encryption_aes256') {
    if (!driver.putBucketEncryption) throw new Error('Driver does not support Encryption mutation.')
    await driver.putBucketEncryption(snap.bucket, 'AES256')
  } else if (snap.actionId === 'apply_cors_rule') {
    if (!driver.putBucketCors) throw new Error('Driver does not support CORS mutation.')
    await driver.putBucketCors(snap.bucket, snap.proposedState as CorsRule[])
  } else {
    throw new Error(`Unsupported snapshot action "${String(snap.actionId)}".`)
  }

  snap.applied = true
  saveOpsSnapshot(snap)
  return snap
}

export async function rollbackSafeFix(
  driver: StorageDriver,
  snapshotId: string,
): Promise<OpsSnapshot> {
  const snap = loadOpsSnapshot(snapshotId)
  if (!snap) throw new Error(`Snapshot "${snapshotId}" not found.`)
  if (!snap.connectionId || snap.connectionId.toLowerCase() !== driver.id.toLowerCase()) {
    throw new Error(
      `Snapshot "${snapshotId}" belongs to connection "${snap.connectionId || 'unknown'}", not "${driver.id}".`,
    )
  }
  if (!snap.applied) {
    throw new Error(`Snapshot "${snapshotId}" was never applied; nothing to roll back.`)
  }
  if (snap.rolledBackAt) {
    throw new Error(`Snapshot "${snapshotId}" was already rolled back at ${snap.rolledBackAt}.`)
  }

  if (snap.actionId === 'enable_bpa' && driver.putBucketPublicAccessBlock) {
    await driver.putBucketPublicAccessBlock(
      snap.bucket,
      snap.previousState as PublicAccessBlockConfig,
    )
  } else if (snap.actionId === 'remove_public_policy_wildcard' && driver.putBucketPolicy) {
    await driver.putBucketPolicy(snap.bucket, snap.previousState as Record<string, unknown> | null)
  } else if (
    (snap.actionId === 'fix_128kib_lifecycle' || snap.actionId === 'add_noncurrent_expire_90d') &&
    driver.putBucketLifecycle
  ) {
    await driver.putBucketLifecycle(snap.bucket, snap.previousState as LifecycleRuleView[])
  } else if (
    (snap.actionId === 'add_abort_mpu_7d' || snap.actionId === 'abort_stale_multiparts') &&
    driver.putBucketLifecycle
  ) {
    const prev = snap.previousState as { lifecycleRules?: LifecycleRuleView[] }
    if (prev?.lifecycleRules) {
      await driver.putBucketLifecycle(snap.bucket, prev.lifecycleRules)
    }
  } else if (snap.actionId === 'apply_cors_rule' && driver.putBucketCors) {
    await driver.putBucketCors(snap.bucket, snap.previousState as CorsRule[])
  } else if (snap.actionId === 'enable_encryption_aes256') {
    const prev = (snap.previousState || {}) as { encryption?: string; kmsKeyId?: string }
    const prevAlgo = String(prev.encryption || 'None')
    if (prevAlgo === 'None' || !prevAlgo) {
      if (!driver.deleteBucketEncryption) {
        throw new Error(
          `Driver "${driver.provider}" does not support deleting bucket encryption to roll back to unencrypted state.`,
        )
      }
      await driver.deleteBucketEncryption(snap.bucket)
    } else if (prevAlgo === 'aws:kms' || prevAlgo === 'AES256') {
      if (!driver.putBucketEncryption) {
        throw new Error(`Driver "${driver.provider}" does not support restoring bucket encryption.`)
      }
      await driver.putBucketEncryption(snap.bucket, prevAlgo, prev.kmsKeyId)
    } else {
      throw new Error(`Cannot restore unknown prior encryption algorithm "${prevAlgo}".`)
    }
  } else {
    throw new Error(`Unsupported snapshot action "${String(snap.actionId)}".`)
  }

  snap.rolledBackAt = new Date().toISOString()
  saveOpsSnapshot(snap)
  return snap
}

/**
 * Compute a read-only rollback preview (reverse unified diff + restoration Terraform HCL)
 * for an OpsSnapshot without mutating live cloud state.
 */
export function previewRollbackSafeFix(snap: OpsSnapshot): {
  currentState: unknown
  restoreTargetState: unknown
  diff: string
  terraformHcl: string
} {
  const tfName = snap.bucket.replace(/[^a-zA-Z0-9_]/g, '_')
  const diff = computeUnifiedDiff(snap.proposedState, snap.previousState)
  let terraformHcl = ''

  if (snap.actionId === 'enable_bpa') {
    const prev = (snap.previousState || {}) as Partial<PublicAccessBlockConfig>
    terraformHcl = `resource "aws_s3_bucket_public_access_block" "${tfName}" {\n  bucket                  = "${snap.bucket}"\n  block_public_acls       = ${Boolean(prev.blockPublicAcls)}\n  ignore_public_acls      = ${Boolean(prev.ignorePublicAcls)}\n  block_public_policy     = ${Boolean(prev.blockPublicPolicy)}\n  restrict_public_buckets = ${Boolean(prev.restrictPublicBuckets)}\n}`
  } else if (snap.actionId === 'remove_public_policy_wildcard') {
    terraformHcl = snap.previousState
      ? `resource "aws_s3_bucket_policy" "${tfName}" {\n  bucket = "${snap.bucket}"\n  policy = jsonencode(${JSON.stringify(snap.previousState, null, 2)})\n}`
      : `# Rollback target for "${snap.bucket}" has no bucket policy; delete aws_s3_bucket_policy.${tfName} if present`
  } else if (snap.actionId === 'enable_encryption_aes256') {
    const prev = (snap.previousState || {}) as { encryption?: string; kmsKeyId?: string }
    const prevAlgo = String(prev.encryption || 'None')
    if (prevAlgo === 'None' || !prevAlgo) {
      terraformHcl = `# Rollback target for "${snap.bucket}" is unencrypted (None).\n# Remove resource "aws_s3_bucket_server_side_encryption_configuration" "${tfName}" from Terraform state/config.`
    } else {
      const kmsLine =
        prevAlgo === 'aws:kms' && prev.kmsKeyId
          ? `\n      kms_master_key_id = "${prev.kmsKeyId}"`
          : ''
      terraformHcl = `resource "aws_s3_bucket_server_side_encryption_configuration" "${tfName}" {\n  bucket = "${snap.bucket}"\n  rule {\n    apply_server_side_encryption_by_default {\n      sse_algorithm = "${prevAlgo}"${kmsLine}\n    }\n  }\n}`
    }
  } else if (snap.actionId === 'apply_cors_rule') {
    const prevRules = Array.isArray(snap.previousState) ? (snap.previousState as CorsRule[]) : []
    if (prevRules.length === 0) {
      terraformHcl = `# Rollback target for "${snap.bucket}" has no CORS rules.\n# Remove resource "aws_s3_bucket_cors_configuration" "${tfName}".`
    } else {
      const blocks = prevRules
        .map((r) => {
          const lines = [
            '  cors_rule {',
            `    allowed_origins = ${JSON.stringify(r.allowedOrigins)}`,
            `    allowed_methods = ${JSON.stringify(r.allowedMethods)}`,
          ]
          if (Array.isArray(r.allowedHeaders) && r.allowedHeaders.length > 0) {
            lines.push(`    allowed_headers = ${JSON.stringify(r.allowedHeaders)}`)
          }
          if (Array.isArray(r.exposeHeaders) && r.exposeHeaders.length > 0) {
            lines.push(`    expose_headers  = ${JSON.stringify(r.exposeHeaders)}`)
          }
          if (typeof r.maxAgeSeconds === 'number' && Number.isFinite(r.maxAgeSeconds)) {
            lines.push(`    max_age_seconds = ${Math.trunc(r.maxAgeSeconds)}`)
          }
          lines.push('  }')
          return lines.join('\n')
        })
        .join('\n')
      terraformHcl = `resource "aws_s3_bucket_cors_configuration" "${tfName}" {\n  bucket = "${snap.bucket}"\n${blocks}\n}`
    }
  } else {
    const prevRules = Array.isArray(snap.previousState)
      ? (snap.previousState as LifecycleRuleView[])
      : Array.isArray(
            (snap.previousState as { lifecycleRules?: LifecycleRuleView[] })?.lifecycleRules,
          )
        ? (snap.previousState as { lifecycleRules: LifecycleRuleView[] }).lifecycleRules
        : []
    const mpuNote =
      snap.actionId === 'add_abort_mpu_7d' || snap.actionId === 'abort_stale_multiparts'
        ? '\n# Note: already-aborted multipart uploads cannot be restored; only prior lifecycle rules are restored.'
        : ''
    if (prevRules.length === 0) {
      terraformHcl = `# Rollback target for "${snap.bucket}" has 0 lifecycle rules.\n# Remove resource "aws_s3_bucket_lifecycle_configuration" "${tfName}".${mpuNote}`
    } else {
      const blocks = prevRules
        .map((r) => {
          const lines: string[] = [
            '  rule {',
            `    id     = ${JSON.stringify(r.id)}`,
            `    status = ${JSON.stringify(r.status)}`,
          ]
          const hasPrefix = typeof r.prefix === 'string' && r.prefix.length > 0
          const hasMinSize =
            typeof r.minObjectSizeBytes === 'number' &&
            Number.isFinite(r.minObjectSizeBytes) &&
            r.minObjectSizeBytes > 0
          if (hasPrefix && hasMinSize) {
            lines.push('    filter {')
            lines.push('      and {')
            lines.push(`        prefix                   = ${JSON.stringify(r.prefix)}`)
            lines.push(`        object_size_greater_than = ${Math.trunc(r.minObjectSizeBytes!)}`)
            lines.push('      }')
            lines.push('    }')
          } else if (hasMinSize) {
            lines.push('    filter {')
            lines.push(`      object_size_greater_than = ${Math.trunc(r.minObjectSizeBytes!)}`)
            lines.push('    }')
          } else {
            lines.push(`    filter { prefix = ${JSON.stringify(r.prefix || '')} }`)
          }
          if (Array.isArray(r.transitions)) {
            for (const tr of r.transitions) {
              lines.push('    transition {')
              if (typeof tr.days === 'number' && Number.isFinite(tr.days)) {
                lines.push(`      days          = ${Math.trunc(tr.days)}`)
              }
              lines.push(`      storage_class = ${JSON.stringify(tr.storageClass)}`)
              lines.push('    }')
            }
          }
          if (typeof r.expirationDays === 'number' && Number.isFinite(r.expirationDays)) {
            lines.push(`    expiration { days = ${Math.trunc(r.expirationDays)} }`)
          }
          if (
            typeof r.noncurrentExpirationDays === 'number' &&
            Number.isFinite(r.noncurrentExpirationDays)
          ) {
            lines.push(
              `    noncurrent_version_expiration { noncurrent_days = ${Math.trunc(r.noncurrentExpirationDays)} }`,
            )
          }
          if (
            typeof r.abortIncompleteMultipartDays === 'number' &&
            Number.isFinite(r.abortIncompleteMultipartDays)
          ) {
            lines.push(
              `    abort_incomplete_multipart_upload { days_after_initiation = ${Math.trunc(r.abortIncompleteMultipartDays)} }`,
            )
          }
          if (r.raw && typeof r.raw === 'object') {
            const rawFilter =
              (r.raw as Record<string, unknown>).Filter ?? (r.raw as Record<string, unknown>).filter
            if (rawFilter && typeof rawFilter === 'object') {
              lines.push(
                `    # Original provider filter preserved in snapshot: ${JSON.stringify(rawFilter)}`,
              )
            }
          }
          lines.push('  }')
          return lines.join('\n')
        })
        .join('\n')
      terraformHcl = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}" {\n  bucket = "${snap.bucket}"\n${blocks}\n}${mpuNote}`
    }
  }

  return {
    currentState: snap.proposedState,
    restoreTargetState: snap.previousState,
    diff,
    terraformHcl,
  }
}

export interface DeletedObjectCandidate {
  key: string
  deleteMarkerVersionId: string
  deletedAt: string
  previousVersionId?: string
  previousSize: number
}

export async function scanDeletedObjects(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
): Promise<DeletedObjectCandidate[]> {
  const versions = await driver.listObjectVersions(bucket, { prefix, maxKeys: 1000 })
  const byKey = new Map<string, typeof versions>()
  for (const v of versions) {
    const arr = byKey.get(v.key) || []
    arr.push(v)
    byKey.set(v.key, arr)
  }

  const out: DeletedObjectCandidate[] = []
  for (const [key, list] of byKey.entries()) {
    const latestDm = list.find((v) => v.isLatest && v.isDeleteMarker)
    if (!latestDm) continue
    const prevObj = list.find((v) => !v.isDeleteMarker)
    out.push({
      key,
      deleteMarkerVersionId: latestDm.versionId,
      deletedAt: latestDm.lastModified,
      previousVersionId: prevObj?.versionId,
      previousSize: prevObj?.size ?? 0,
    })
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
}

export async function restoreDeletedObjects(
  driver: StorageDriver,
  bucket: string,
  items: Array<{ key: string; deleteMarkerVersionId: string }>,
): Promise<{ restored: number; errors: Array<{ key: string; message: string }> }> {
  // P0 safety invariant: verify every versionId is truly a Delete Marker so real object versions can never be destroyed.
  const uniqueKeys = Array.from(new Set(items.map((it) => it.key)))
  const validDeleteMarkers = new Set<string>()
  for (const key of uniqueKeys) {
    const versions = await driver.listObjectVersions(bucket, { prefix: key, maxKeys: 1000 })
    for (const v of versions) {
      if (v.key === key && v.isDeleteMarker && v.versionId) {
        validDeleteMarkers.add(`${v.key}\0${v.versionId}`)
      }
    }
  }
  for (const it of items) {
    if (!validDeleteMarkers.has(`${it.key}\0${it.deleteMarkerVersionId}`)) {
      throw new Error(
        `Refusing to undelete "${it.key}" (version "${it.deleteMarkerVersionId}"): target version is not a verified Delete Marker.`,
      )
    }
  }
  const res = await driver.deleteObjects(
    bucket,
    items.map((it) => ({ key: it.key, versionId: it.deleteMarkerVersionId })),
  )
  return { restored: res.deleted, errors: res.errors }
}

export interface CorsProbeResult {
  url: string
  origin: string
  method: string
  requestHeaders: string[]
  mode: 'live-http' | 'rule-simulation'
  status?: number
  allowed: boolean
  responseHeaders: Record<string, string>
  diagnosis: string
  suggestedRule: CorsRule
}

function wildcardMatchLinear(pattern: string, input: string): boolean {
  const p = pattern.toLowerCase()
  const s = input.toLowerCase()
  if (!p.includes('*')) return p === s
  const parts = p.split('*')
  let pos = 0
  if (parts[0] && !s.startsWith(parts[0])) return false
  pos = parts[0]!.length
  const last = parts[parts.length - 1]!
  if (last && !s.endsWith(last)) return false
  const end = s.length - last.length
  if (end < pos) return false
  for (let i = 1; i < parts.length - 1; i++) {
    const seg = parts[i]!
    if (!seg) continue
    const idx = s.indexOf(seg, pos)
    if (idx === -1 || idx + seg.length > end) return false
    pos = idx + seg.length
  }
  return true
}

function originMatches(ruleOrigins: string[], origin: string): boolean {
  return ruleOrigins.some((o) => {
    if (o === '*' || o === origin) return true
    if (o.includes('*')) return wildcardMatchLinear(o, origin)
    return false
  })
}

export async function probeCors(
  driver: StorageDriver,
  bucket: string,
  params: {
    url?: string
    key?: string
    origin: string
    method?: string
    requestHeaders?: string[]
  },
): Promise<CorsProbeResult> {
  const method = (params.method || 'GET').toUpperCase()
  const requestHeaders = params.requestHeaders || []
  const origin = params.origin.trim()
  const suggestedRule: CorsRule = {
    id: `allow-${origin.replace(/[^a-z0-9]/gi, '-').slice(0, 24)}`,
    allowedOrigins: [origin],
    allowedMethods: [...new Set(['GET', 'HEAD', method])],
    allowedHeaders: requestHeaders.length > 0 ? requestHeaders : ['*'],
    exposeHeaders: ['ETag', 'Content-Length'],
    maxAgeSeconds: 3600,
  }

  // Validate any explicitly provided probe URL before simulation or live fetch (guard scheme & block metadata SSRF)
  let parsedUrl: URL | null = null
  if (params.url) {
    parsedUrl = assertSafeExternalUrl(params.url, 'CORS probe URL')
  }

  // If Sandbox or no live HTTP URL provided, evaluate deterministically against bucket CORS rules
  if (driver.provider === 'sandbox' || !parsedUrl) {
    const gov = await driver.getBucketGovernance(bucket)
    const matched = gov.corsRules.find(
      (r) =>
        originMatches(r.allowedOrigins, origin) &&
        r.allowedMethods.map((m) => m.toUpperCase()).includes(method),
    )
    return {
      url: params.url || `s3://${bucket}/${params.key || ''}`,
      origin,
      method,
      requestHeaders,
      mode: 'rule-simulation',
      status: matched ? 200 : 403,
      allowed: Boolean(matched),
      responseHeaders: matched
        ? {
            'access-control-allow-origin': matched.allowedOrigins.includes('*') ? '*' : origin,
            'access-control-allow-methods': matched.allowedMethods.join(', '),
          }
        : {},
      diagnosis: matched
        ? `Allowed by bucket CORS rule "${matched.id || 'unnamed'}".`
        : `Blocked: Origin "${origin}" + Method "${method}" is NOT matched by any of the ${gov.corsRules.length} CORS rule(s) on bucket "${bucket}".`,
      suggestedRule,
    }
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 10_000)
  try {
    const headers: Record<string, string> = {
      Origin: origin,
      'Access-Control-Request-Method': method,
    }
    if (requestHeaders.length > 0) {
      headers['Access-Control-Request-Headers'] = requestHeaders.join(', ')
    }
    const resp = await fetch(parsedUrl.toString(), {
      method: 'OPTIONS',
      headers,
      redirect: 'manual',
      signal: ac.signal,
    })
    void resp.body?.cancel().catch(() => {})
    const resHeaders: Record<string, string> = {}
    for (const [k, v] of resp.headers.entries()) {
      if (k.startsWith('access-control-') || k === 'vary' || k === 'server') {
        resHeaders[k] = v
      }
    }
    const acao = resHeaders['access-control-allow-origin'] || ''
    const acam = (resHeaders['access-control-allow-methods'] || '').toUpperCase()
    const allowed =
      resp.status >= 200 &&
      resp.status < 300 &&
      (acao === '*' || acao === origin) &&
      (!acam || acam.includes(method) || acam === '*')
    return {
      url: parsedUrl.toString(),
      origin,
      method,
      requestHeaders,
      mode: 'live-http',
      status: resp.status,
      allowed,
      responseHeaders: resHeaders,
      diagnosis: allowed
        ? `Live OPTIONS preflight succeeded (HTTP ${resp.status}): Access-Control-Allow-Origin="${acao}".`
        : `Live OPTIONS preflight FAILED (HTTP ${resp.status}): ${acao ? `ACAO="${acao}" did not match "${origin}"` : 'missing Access-Control-Allow-Origin header'}.`,
      suggestedRule,
    }
  } catch (err) {
    return {
      url: parsedUrl.toString(),
      origin,
      method,
      requestHeaders,
      mode: 'live-http',
      allowed: false,
      responseHeaders: {},
      diagnosis: `OPTIONS probe error: ${err instanceof Error ? err.message : String(err)}`,
      suggestedRule,
    }
  } finally {
    clearTimeout(timer)
  }
}
