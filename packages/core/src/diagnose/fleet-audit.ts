/**
 * Multi-Account, Cross-Cloud Fleet Posture Audit Engine.
 *
 * Audits every configured account (AWS S3, MinIO, R2, Ceph RGW, OSS, GCS, Azure Blob)
 * through read-only zero-trust brokers, computes a deterministic 0-100 posture score,
 * and exports actionable executive reports in JSON or Markdown.
 */
import { ListBucketsCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3'
import type { NativeCloudAdmin } from '../storage/admin-apis.js'
import type { CapabilityBroker } from '../storage/broker.js'
import type { ProviderKind } from '../types.js'
import { evaluateAccess, type PolicyDocument, type PublicAccessBlock } from './access-graph.js'

export type FleetFindingSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface FleetFinding {
  severity: FleetFindingSeverity
  category: 'public_exposure' | 'encryption' | 'versioning' | 'multipart_waste' | 'connectivity'
  accountId: string
  accountName: string
  provider: ProviderKind
  bucket: string
  title: string
  detail: string
  recommendation: string
}

export interface FleetAccountReport {
  accountId: string
  accountName: string
  provider: ProviderKind
  env: string
  bucketsScanned: number
  findingsCount: number
  status: 'ok' | 'degraded' | 'error'
  error?: string
}

export interface FleetPostureReport {
  generatedAt: string
  elapsedMs: number
  postureScore: number
  grade: 'A' | 'B' | 'C' | 'D' | 'F'
  summary: {
    accountsAudited: number
    bucketsAudited: number
    criticalCount: number
    highCount: number
    mediumCount: number
    lowCount: number
  }
  accounts: FleetAccountReport[]
  findings: FleetFinding[]
}

export interface FleetAuditParams {
  broker: CapabilityBroker
  nativeAdmin?: NativeCloudAdmin
  accountIds?: string[]
  staleMultipartDays?: number
  sessionId?: string
  actor?: 'agent' | 'user' | 'mcp' | 'daemon'
}

export async function runFleetPostureAudit(params: FleetAuditParams): Promise<FleetPostureReport> {
  const started = Date.now()
  const sessionId = params.sessionId ?? 'fleet-audit'
  const actor = params.actor ?? 'daemon'
  const staleDays = Math.max(1, params.staleMultipartDays ?? 7)
  const cutoff = Date.now() - staleDays * 86_400_000

  const allAccounts = params.broker.registry.list()
  const targetAccounts =
    params.accountIds && params.accountIds.length > 0
      ? allAccounts.filter(
          (a) => params.accountIds!.includes(a.id) || params.accountIds!.includes(a.name),
        )
      : allAccounts

  const findings: FleetFinding[] = []
  const accountReports: FleetAccountReport[] = []
  let totalBuckets = 0

  for (const acct of targetAccounts) {
    const startFindings = findings.length
    let scanned = 0
    try {
      if (acct.kind === 'gcs') {
        if (!params.nativeAdmin) throw new Error('NativeCloudAdmin is required for GCS audits.')
        const listed = (await params.nativeAdmin.read({
          accountId: acct.id,
          action: 'gcs_list_buckets',
          sessionId,
          actor,
        })) as { items?: Array<{ name?: string }> }
        const buckets = (listed.items ?? [])
          .map((b) => b.name)
          .filter((n): n is string => Boolean(n))
        for (const bucket of buckets) {
          scanned += 1
          try {
            const iam = (await params.nativeAdmin.read({
              accountId: acct.id,
              action: 'gcs_get_iam_policy',
              bucket,
              sessionId,
              actor,
            })) as {
              _analysis?: { isPublicViaIam?: boolean; publicBindings?: unknown[] }
            }
            if (iam._analysis?.isPublicViaIam) {
              findings.push({
                severity: acct.env === 'prod' ? 'critical' : 'high',
                category: 'public_exposure',
                accountId: acct.id,
                accountName: acct.name,
                provider: acct.kind,
                bucket,
                title: `GCS bucket "${bucket}" has public IAM binding (allUsers/allAuthenticatedUsers)`,
                detail: `Public bindings: ${JSON.stringify(iam._analysis.publicBindings ?? [])}`,
                recommendation:
                  'Enforce Public Access Prevention (PAP) and remove allUsers / allAuthenticatedUsers IAM bindings.',
              })
            }
          } catch {
            // Skip IAM read errors for restricted buckets
          }
        }
      } else if (acct.kind === 'azure-blob') {
        if (!params.nativeAdmin)
          throw new Error('NativeCloudAdmin is required for Azure Blob audits.')
        const listed = (await params.nativeAdmin.read({
          accountId: acct.id,
          action: 'azure_list_containers',
          sessionId,
          actor,
        })) as { containers?: string[] }
        scanned = (listed.containers ?? []).length
      } else {
        // S3 & S3-compatible accounts (AWS S3, MinIO, R2, Ceph RGW, OSS)
        const fullAcct = params.broker.registry.resolve(acct.id)
        const client = params.broker.registry.s3Client(fullAcct, undefined, false)
        let buckets = fullAcct.scope.buckets
        if (buckets.length === 0) {
          const listed = await client.send(new ListBucketsCommand({}))
          buckets = (listed.Buckets ?? []).map((b) => b.Name).filter((n): n is string => Boolean(n))
        }

        for (const bucket of buckets) {
          scanned += 1
          let bpa: PublicAccessBlock | null = null
          let policy: PolicyDocument | null = null

          try {
            const bpaRes = (await params.broker.read({
              accountId: acct.id,
              service: 's3',
              operation: 'GetPublicAccessBlock',
              input: { Bucket: bucket },
              sessionId,
              actor,
            })) as { PublicAccessBlockConfiguration?: PublicAccessBlock }
            bpa = bpaRes.PublicAccessBlockConfiguration ?? null
          } catch {
            // absent
          }

          try {
            const polRes = (await params.broker.read({
              accountId: acct.id,
              service: 's3',
              operation: 'GetBucketPolicy',
              input: { Bucket: bucket },
              sessionId,
              actor,
            })) as { Policy?: PolicyDocument | string }
            if (polRes.Policy) {
              policy =
                typeof polRes.Policy === 'string'
                  ? (JSON.parse(polRes.Policy) as PolicyDocument)
                  : polRes.Policy
            }
          } catch {
            // absent
          }

          const access = evaluateAccess(
            { principalArn: '*', action: 's3:GetObject', bucket, key: '*' },
            { bucketOwnerAccountId: 'self', bucketBpa: bpa, bucketPolicy: policy },
          )
          if (access.isPubliclyReachable) {
            findings.push({
              severity: acct.env === 'prod' ? 'critical' : 'high',
              category: 'public_exposure',
              accountId: acct.id,
              accountName: acct.name,
              provider: acct.kind,
              bucket,
              title: `Bucket "${bucket}" is publicly reachable`,
              detail: `Paths: ${access.publicPaths.join('; ')}. ${access.rootCause}`,
              recommendation:
                'Propose an L2 Change Plan to enable all 4 Block Public Access flags and remove wildcard Principal policies.',
            })
          }

          // Default encryption check
          try {
            await params.broker.read({
              accountId: acct.id,
              service: 's3',
              operation: 'GetBucketEncryption',
              input: { Bucket: bucket },
              sessionId,
              actor,
            })
          } catch {
            findings.push({
              severity: 'low',
              category: 'encryption',
              accountId: acct.id,
              accountName: acct.name,
              provider: acct.kind,
              bucket,
              title: `Bucket "${bucket}" has no explicit default encryption rule`,
              detail: 'GetBucketEncryption returned not found or unavailable.',
              recommendation: 'Configure SSE-S3 or SSE-KMS (with Bucket Key enabled) via L2 plan.',
            })
          }

          // Versioning check on prod buckets
          if (acct.env === 'prod') {
            try {
              const ver = (await params.broker.read({
                accountId: acct.id,
                service: 's3',
                operation: 'GetBucketVersioning',
                input: { Bucket: bucket },
                sessionId,
                actor,
              })) as { Status?: string }
              if (ver.Status !== 'Enabled') {
                findings.push({
                  severity: 'medium',
                  category: 'versioning',
                  accountId: acct.id,
                  accountName: acct.name,
                  provider: acct.kind,
                  bucket,
                  title: `Production bucket "${bucket}" does not have Versioning enabled`,
                  detail: `Current versioning status: ${ver.Status || 'Disabled'}.`,
                  recommendation:
                    'Enable Versioning + NoncurrentVersionExpiration lifecycle to protect against accidental overwrites/deletes.',
                })
              }
            } catch {
              // ignore unsupported
            }
          }

          // Stale multipart uploads check
          try {
            const mpu = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }))
            const stale = (mpu.Uploads ?? []).filter(
              (u) => !u.Initiated || u.Initiated.getTime() <= cutoff,
            )
            if (stale.length > 0) {
              findings.push({
                severity: stale.length >= 20 ? 'high' : 'medium',
                category: 'multipart_waste',
                accountId: acct.id,
                accountName: acct.name,
                provider: acct.kind,
                bucket,
                title: `${stale.length} stale incomplete multipart upload(s) (> ${staleDays}d) in "${bucket}"`,
                detail: `Sample keys: ${stale
                  .slice(0, 3)
                  .map((u) => u.Key)
                  .join(', ')}`,
                recommendation:
                  'Run L3 batch job cleanup_multipart and attach a 7-day AbortIncompleteMultipartUpload lifecycle rule.',
              })
            }
          } catch {
            // ignore unsupported
          }
        }
      }

      totalBuckets += scanned
      const acctFindings = findings.length - startFindings
      accountReports.push({
        accountId: acct.id,
        accountName: acct.name,
        provider: acct.kind,
        env: acct.env,
        bucketsScanned: scanned,
        findingsCount: acctFindings,
        status: acctFindings > 0 ? 'degraded' : 'ok',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      findings.push({
        severity: 'medium',
        category: 'connectivity',
        accountId: acct.id,
        accountName: acct.name,
        provider: acct.kind,
        bucket: '*',
        title: `Failed to audit account "${acct.name}"`,
        detail: msg,
        recommendation: 'Check account credentials, endpoint reachability, and read permissions.',
      })
      accountReports.push({
        accountId: acct.id,
        accountName: acct.name,
        provider: acct.kind,
        env: acct.env,
        bucketsScanned: scanned,
        findingsCount: findings.length - startFindings,
        status: 'error',
        error: msg,
      })
    }
  }

  const criticalCount = findings.filter((f) => f.severity === 'critical').length
  const highCount = findings.filter((f) => f.severity === 'high').length
  const mediumCount = findings.filter((f) => f.severity === 'medium').length
  const lowCount = findings.filter((f) => f.severity === 'low').length

  const penalty = criticalCount * 25 + highCount * 12 + mediumCount * 5 + lowCount * 1
  const postureScore = Math.max(0, 100 - penalty)
  const grade: FleetPostureReport['grade'] =
    postureScore >= 90
      ? 'A'
      : postureScore >= 75
        ? 'B'
        : postureScore >= 60
          ? 'C'
          : postureScore >= 40
            ? 'D'
            : 'F'

  // Sort findings by severity descending
  const order: Record<FleetFindingSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 }
  findings.sort((a, b) => order[a.severity] - order[b.severity])

  params.broker.audit.record({
    sessionId,
    risk: 'L0',
    actor,
    action: 'fleet:posture_audit',
    target: `${targetAccounts.length} accounts`,
    outcome: 'ok',
    detail: `Score ${postureScore}/100 (${grade}), ${findings.length} findings across ${totalBuckets} buckets`,
  })

  return {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    postureScore,
    grade,
    summary: {
      accountsAudited: targetAccounts.length,
      bucketsAudited: totalBuckets,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
    },
    accounts: accountReports,
    findings,
  }
}

export function renderFleetPostureMarkdown(report: FleetPostureReport): string {
  const lines: string[] = [
    '# Storage Fleet Posture Executive Report',
    '',
    `- **Generated**: ${report.generatedAt}`,
    `- **Posture Score**: **${report.postureScore}/100 (Grade ${report.grade})**`,
    `- **Coverage**: ${report.summary.accountsAudited} account(s), ${report.summary.bucketsAudited} bucket(s) in ${report.elapsedMs}ms`,
    `- **Findings**: ${report.summary.criticalCount} critical · ${report.summary.highCount} high · ${report.summary.mediumCount} medium · ${report.summary.lowCount} low`,
    '',
    '## Account Summary',
    '',
    '| Account | Provider | Env | Buckets | Findings | Status |',
    '| --- | --- | --- | ---: | ---: | --- |',
    ...report.accounts.map(
      (a) =>
        `| ${a.accountName} | \`${a.provider}\` | \`${a.env}\` | ${a.bucketsScanned} | ${a.findingsCount} | ${a.status} |`,
    ),
    '',
    '## Prioritized Findings',
    '',
  ]

  if (report.findings.length === 0) {
    lines.push('No security or cost-hygiene findings detected across the audited fleet.')
  } else {
    for (const f of report.findings) {
      lines.push(
        `### [${f.severity.toUpperCase()}] ${f.title}`,
        `- **Account / Bucket**: \`${f.accountName}\` (\`${f.provider}\`) / \`${f.bucket}\``,
        `- **Detail**: ${f.detail}`,
        `- **Recommended Remediation**: ${f.recommendation}`,
        '',
      )
    }
  }
  return lines.join('\n')
}
