/**
 * Zero-Key Deterministic Object Storage Audit & Shareable Report Engine (`sagent audit`).
 *
 * Delivers immediate, zero-LLM-hallucination security & cost findings in seconds:
 *   - Works with ZERO AI API key (and works offline in CI with `--fail-on critical|high`)
 *   - Uses built-in paginated SigV4 connector (AWS/R2/OSS/COS/MinIO)
 *   - Exports gorgeous terminal scorecard AND self-contained offline HTML report (`--report`)
 */
import { APP_VERSION } from '../generated/assets.js'
import type { StorageProfile } from '../state/files.js'
import { estimateMonthlyWasteUsd, simulateStorageTransition } from './cost.js'
import { resolveStorageProfile, s3List, signedS3Request, xmlBlocks, xmlTag } from './s3.js'

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'info'

export interface AuditFinding {
  bucket: string
  severity: FindingSeverity
  category: 'security' | 'cost' | 'lakehouse' | 'reliability'
  code: string
  title: string
  detail: string
  estimatedMonthlyWasteUsd?: number
  remediation: string
}

export interface AuditedBucketSummary {
  bucket: string
  sampledObjects: number
  truncated: boolean
  sampledBytes: number
  smallUnder128KiB: number
  versioning: string
  encryption: string
  ownership: string
  incompleteMultiparts: number
  lifecycleRulesCount: number
  findings: AuditFinding[]
}

export interface AuditReport {
  generatedAt: string
  version: string
  profile: string
  provider: string
  region: string
  bucketsScanned: number
  summary: {
    critical: number
    high: number
    medium: number
    info: number
    estimatedMonthlyWasteUsd: number
  }
  buckets: AuditedBucketSummary[]
}

function isWildcardPrincipal(principal: unknown): boolean {
  if (principal === '*') return true
  if (typeof principal === 'object' && principal !== null) {
    const aws = (principal as { AWS?: unknown }).AWS
    if (aws === '*') return true
    if (Array.isArray(aws) && aws.includes('*')) return true
  }
  return false
}

function hasRestrictiveCondition(cond: unknown): boolean {
  if (!cond || typeof cond !== 'object') return false
  const text = JSON.stringify(cond)
  return /aws:SourceArn|aws:SourceVpc|aws:SourceVpce|aws:PrincipalOrgID|aws:SourceAccount|aws:SourceIp/i.test(
    text,
  )
}

export async function auditSingleBucket(
  profile: StorageProfile,
  bucket: string,
  maxObjects = 2000,
): Promise<AuditedBucketSummary> {
  const tryGet = async (query: Record<string, string>) => {
    try {
      const r = await signedS3Request({ profile, method: 'GET', bucket, query, timeoutMs: 10_000 })
      if (r.status >= 200 && r.status < 300) return { ok: true, body: r.body, status: r.status }
      return {
        ok: false,
        body: r.body,
        status: r.status,
        code: xmlTag(r.body, 'Code') || `HTTP_${r.status}`,
      }
    } catch (err) {
      return {
        ok: false,
        body: '',
        status: 0,
        code: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const [bpaRes, polRes, encRes, verRes, ownRes, lcRes, mpuRes, listRes] = await Promise.all([
    tryGet({ publicAccessBlock: '' }),
    tryGet({ policy: '' }),
    tryGet({ encryption: '' }),
    tryGet({ versioning: '' }),
    tryGet({ ownershipControls: '' }),
    tryGet({ lifecycle: '' }),
    tryGet({ uploads: '', 'max-uploads': '200' }),
    s3List(profile, `s3://${bucket}/`, maxObjects).catch(() => null),
  ])

  const findings: AuditFinding[] = []

  // 1. Public Access Block
  if (bpaRes.ok) {
    const flags = {
      BlockPublicAcls: xmlTag(bpaRes.body, 'BlockPublicAcls') === 'true',
      IgnorePublicAcls: xmlTag(bpaRes.body, 'IgnorePublicAcls') === 'true',
      BlockPublicPolicy: xmlTag(bpaRes.body, 'BlockPublicPolicy') === 'true',
      RestrictPublicBuckets: xmlTag(bpaRes.body, 'RestrictPublicBuckets') === 'true',
    }
    const disabled = Object.entries(flags)
      .filter(([, v]) => !v)
      .map(([k]) => k)
    if (disabled.length > 0) {
      findings.push({
        bucket,
        severity: 'critical',
        category: 'security',
        code: 'BPA_INCOMPLETE',
        title: `Public Access Block disabled (${disabled.join(', ')})`,
        detail: `Bucket "${bucket}" allows public ACLs or public bucket policies because ${disabled.length}/4 BPA flags are off.`,
        remediation: `Enable all 4 Block Public Access flags via Safe Mutation Protocol or Terraform aws_s3_bucket_public_access_block.`,
      })
    }
  } else if (profile.provider === 'aws' && bpaRes.status === 404) {
    findings.push({
      bucket,
      severity: 'critical',
      category: 'security',
      code: 'BPA_MISSING',
      title: 'No Public Access Block configured',
      detail: `Bucket "${bucket}" has no bucket-level Public Access Block configuration.`,
      remediation:
        'Enable all 4 Block Public Access flags unless intentionally serving public web assets.',
    })
  }

  // 2. Bucket Policy wildcard principal without restrictive Condition
  if (polRes.ok) {
    try {
      const pol = JSON.parse(polRes.body) as { Statement?: Array<Record<string, unknown>> }
      const stmts = Array.isArray(pol.Statement) ? pol.Statement : []
      for (const st of stmts) {
        if (
          String(st.Effect || '').toLowerCase() === 'allow' &&
          isWildcardPrincipal(st.Principal) &&
          !hasRestrictiveCondition(st.Condition)
        ) {
          findings.push({
            bucket,
            severity: 'critical',
            category: 'security',
            code: 'PUBLIC_BUCKET_POLICY',
            title: `Public Allow statement (${String(st.Sid || 'unnamed')})`,
            detail: `Bucket policy allows Principal "*" without restrictive Condition (SourceArn/SourceVpc/PrincipalOrgID).`,
            remediation:
              'Restrict Principal to specific IAM roles/accounts or add aws:SourceArn / aws:PrincipalOrgID Condition.',
          })
        }
      }
    } catch {
      // ignore non-JSON policy
    }
  }

  // 3. Default Encryption
  const encryption = encRes.ok
    ? xmlTag(encRes.body, 'SSEAlgorithm') || 'Configured'
    : encRes.status === 404
      ? 'None'
      : encRes.code || 'Unknown'
  if (encryption === 'None') {
    findings.push({
      bucket,
      severity: 'high',
      category: 'security',
      code: 'MISSING_DEFAULT_ENCRYPTION',
      title: 'Default Server-Side Encryption not configured',
      detail: `Bucket "${bucket}" does not declare default SSE-S3 or SSE-KMS encryption.`,
      remediation: 'Configure default SSE-S3 (AES256) or SSE-KMS with BucketKeyEnabled=true.',
    })
  }

  // 4. Object Ownership (AWS S3 ObjectWriter ACL 403 trap — skip on non-AWS endpoints that don't support ?ownershipControls)
  const ownership = ownRes.ok
    ? xmlTag(ownRes.body, 'ObjectOwnership') || 'Unknown'
    : ownRes.status === 404 && profile.provider === 'aws'
      ? 'ObjectWriter (legacy default)'
      : ownRes.status === 404 || ownRes.status === 501
        ? 'N/A'
        : ownRes.code || 'Unknown'
  if (profile.provider === 'aws' && ownership.includes('ObjectWriter')) {
    findings.push({
      bucket,
      severity: 'high',
      category: 'security',
      code: 'OBJECT_WRITER_OWNERSHIP',
      title: 'Legacy ObjectWriter ownership enabled (cross-account 403 risk)',
      detail: `Objects uploaded by partner accounts without bucket-owner-full-control ACL cannot be read by bucket policy.`,
      remediation:
        'Migrate to BucketOwnerEnforced (ACLs disabled) once ACL dependencies are cleared.',
    })
  }

  // 5. Lifecycle rules analysis (MPU abort, noncurrent expiry, 128 KiB IA trap)
  const lifecycleBlocks = lcRes.ok ? xmlBlocks(lcRes.body, 'Rule') : []
  const enabledRules = lifecycleBlocks.filter((r) => xmlTag(r, 'Status') === 'Enabled')
  const hasAbortMpu = enabledRules.some((r) => r.includes('AbortIncompleteMultipartUpload'))
  const hasNoncurrentExp = enabledRules.some((r) => r.includes('NoncurrentVersionExpiration'))

  for (const ruleXml of enabledRules) {
    const id = xmlTag(ruleXml, 'ID') || 'unnamed-rule'
    const storageClass = xmlTag(ruleXml, 'StorageClass') || ''
    const minSize = Number(xmlTag(ruleXml, 'ObjectSizeGreaterThan') || 0)
    if (['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'].includes(storageClass) && minSize < 131_072) {
      findings.push({
        bucket,
        severity: 'high',
        category: 'cost',
        code: 'LIFECYCLE_128KIB_TRAP',
        title: `Lifecycle rule "${id}" transitions to ${storageClass} without 128 KiB size filter`,
        detail: `Objects smaller than 128 KiB are still billed as 128 KiB on ${storageClass} plus $0.01-$0.02/1k transition PUT fees.`,
        remediation: `Add Filter.ObjectSizeGreaterThan = 131072 to lifecycle rule "${id}" (auto-enforced by sagent safe mutation).`,
      })
    }
  }

  // 6. Incomplete Multipart Uploads
  const uploads = mpuRes.ok ? xmlBlocks(mpuRes.body, 'Upload') : []
  if (uploads.length > 0 || !hasAbortMpu) {
    if (uploads.length > 0) {
      findings.push({
        bucket,
        severity: 'high',
        category: 'cost',
        code: 'INCOMPLETE_MULTIPARTS',
        title: `${uploads.length}${uploads.length >= 200 ? '+' : ''} incomplete multipart upload(s) accumulating cost`,
        detail: `Aborted/stalled multipart parts are billed at full STANDARD rates and invisible in normal ls listings.`,
        remediation:
          'Add a 7-day AbortIncompleteMultipartUpload lifecycle rule (preserving existing rules via sagent).',
      })
    } else if (lifecycleBlocks.length === 0) {
      findings.push({
        bucket,
        severity: 'medium',
        category: 'cost',
        code: 'MISSING_ABORT_MPU_RULE',
        title: 'No AbortIncompleteMultipartUpload lifecycle safeguard',
        detail: `Bucket "${bucket}" has no lifecycle rule to automatically clean up failed multipart uploads.`,
        remediation: 'Add AbortIncompleteMultipartUpload (DaysAfterInitiation: 7).',
      })
    }
  }

  // 7. Versioning without NoncurrentVersionExpiration + hidden noncurrent version/delete-marker bloat probe
  const versioning = verRes.ok
    ? xmlTag(verRes.body, 'Status') || 'Unversioned'
    : verRes.code || 'Unknown'
  if (versioning === 'Enabled' && !hasNoncurrentExp) {
    findings.push({
      bucket,
      severity: 'medium',
      category: 'cost',
      code: 'VERSIONING_UNBOUNDED_RETENTION',
      title: 'Versioning enabled with no NoncurrentVersionExpiration rule',
      detail: `Overwritten/deleted object versions accumulate forever at full storage cost.`,
      remediation:
        'Add NoncurrentVersionExpiration (e.g., 30 or 90 days) unless compliance retention requires indefinite history.',
    })
  }
  if (versioning === 'Enabled') {
    const versionsRes = await tryGet({ versions: '', 'max-keys': '500' })
    if (versionsRes.ok) {
      const versionBlocks = xmlBlocks(versionsRes.body, 'Version')
      const deleteMarkers = xmlBlocks(versionsRes.body, 'DeleteMarker').length
      let noncurrentCount = 0
      let noncurrentBytes = 0
      for (const vb of versionBlocks) {
        if (xmlTag(vb, 'IsLatest') === 'false') {
          noncurrentCount++
          noncurrentBytes += Number(xmlTag(vb, 'Size') || 0)
        }
      }
      if (noncurrentCount > 0 || deleteMarkers > 0) {
        const ncWaste = estimateMonthlyWasteUsd(noncurrentBytes)
        const bloatRatio =
          versionBlocks.length > 0
            ? Math.round(
                ((noncurrentCount + deleteMarkers) / (versionBlocks.length + deleteMarkers)) * 100,
              )
            : 0
        if (noncurrentCount >= 10 || deleteMarkers >= 10 || bloatRatio >= 30) {
          findings.push({
            bucket,
            severity: bloatRatio >= 50 || noncurrentCount >= 100 ? 'high' : 'medium',
            category: 'cost',
            code: 'VERSIONING_NONCURRENT_BLOAT',
            title: `Hidden versioned bloat: ${noncurrentCount} noncurrent version(s) + ${deleteMarkers} delete marker(s) in first 500 entries (${bloatRatio}%)`,
            detail: `Normal s3 ls hides noncurrent versions (${(noncurrentBytes / (1024 * 1024)).toFixed(1)} MiB sampled) and expired delete markers that continue incurring storage & LIST costs.`,
            ...(ncWaste > 0 ? { estimatedMonthlyWasteUsd: ncWaste } : {}),
            remediation:
              'Add NoncurrentVersionExpiration and ExpiredObjectDeleteMarker cleanup via Safe Mutation Protocol.',
          })
        }
      }
    }
  }

  // 8. Object sampling: small-file IA trap & Lakehouse detection
  const sampledObjects = (listRes && 'objects' in listRes ? listRes.objects : undefined) ?? []
  const sampledBytes = (listRes && 'totalBytes' in listRes ? listRes.totalBytes : undefined) ?? 0
  const smallUnder128KiB =
    (listRes && 'smallObjectsUnder128KiB' in listRes
      ? listRes.smallObjectsUnder128KiB
      : undefined) ?? 0
  const truncated = (listRes && 'truncated' in listRes ? listRes.truncated : undefined) ?? false

  const iaSmall = sampledObjects.filter(
    (o) =>
      o.size < 131_072 &&
      ['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'].includes(o.storageClass || ''),
  )
  if (iaSmall.length > 0) {
    const avg = iaSmall.reduce((s, o) => s + o.size, 0) / iaSmall.length
    const sim = simulateStorageTransition({
      objectCount: iaSmall.length,
      avgObjectBytes: avg,
      fromTier: 'STANDARD',
      toTier: 'STANDARD_IA',
    })
    const waste = Math.max(0, -sim.monthlySavingsUsd)
    findings.push({
      bucket,
      severity: 'high',
      category: 'cost',
      code: 'ACTIVE_SMALL_FILES_IN_IA',
      title: `${iaSmall.length} sampled objects (<128 KiB) currently billed in IA/Glacier IR`,
      detail: `Average size ${Math.round(avg / 1024)} KiB is inflated to 128 KiB minimum billing per object.`,
      estimatedMonthlyWasteUsd: waste,
      remediation:
        'Move small files back to STANDARD or compact into >= 16 MiB Parquet/tar archives.',
    })
  }

  const lakehouseMarkers = new Set<string>()
  for (const o of sampledObjects) {
    if (o.key.includes('_delta_log/')) lakehouseMarkers.add('Delta Lake')
    if (/metadata\/v?\d+.*\.metadata\.json$/i.test(o.key)) lakehouseMarkers.add('Apache Iceberg')
    if (o.key.includes('.hoodie/')) lakehouseMarkers.add('Apache Hudi')
  }
  if (lakehouseMarkers.size > 0) {
    findings.push({
      bucket,
      severity: 'info',
      category: 'lakehouse',
      code: 'LAKEHOUSE_TABLE_DETECTED',
      title: `Lakehouse metadata detected (${[...lakehouseMarkers].join(', ')})`,
      detail: `Use "sagent inspect-table" (fail-closed) before cleaning any suspected orphan files — never run raw s3 rm on table prefixes.`,
      remediation:
        'Run engine-native OPTIMIZE / expire_snapshots and verify lineage with sagent inspect-table.',
    })
  }

  // Fallback waste hint if MPU count > 0 (conservative 50 MiB/upload estimate if part sizes unknown)
  if (uploads.length > 0) {
    const mpuFinding = findings.find((f) => f.code === 'INCOMPLETE_MULTIPARTS')
    if (mpuFinding && !mpuFinding.estimatedMonthlyWasteUsd) {
      mpuFinding.estimatedMonthlyWasteUsd = estimateMonthlyWasteUsd(
        uploads.length * 50 * 1024 * 1024,
      )
    }
  }

  return {
    bucket,
    sampledObjects: sampledObjects.length,
    truncated,
    sampledBytes,
    smallUnder128KiB,
    versioning,
    encryption,
    ownership,
    incompleteMultiparts: uploads.length,
    lifecycleRulesCount: lifecycleBlocks.length,
    findings,
  }
}

export async function runStorageAudit(opts: {
  profileName?: string
  profile?: StorageProfile
  bucket?: string
  maxObjects?: number
  concurrency?: number
  onProgress?: (done: number, total: number, bucket: string) => void
}): Promise<AuditReport> {
  const profile = opts.profile ?? resolveStorageProfile(opts.profileName)
  let bucketNames: string[] = []
  if (opts.bucket) {
    bucketNames = [opts.bucket.replace(/^s3:\/\//i, '').split('/')[0]!]
  } else if (profile.defaultBucket) {
    bucketNames = [profile.defaultBucket]
  } else {
    const listed = await s3List(profile)
    bucketNames = ('buckets' in listed && listed.buckets ? listed.buckets : [])
      .map((b) => b.name)
      .filter(Boolean)
  }

  const targets = bucketNames.slice(0, 30)
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 5, targets.length || 1))
  const buckets: AuditedBucketSummary[] = new Array(targets.length)
  let cursor = 0
  let completed = 0

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++
        const name = targets[idx]!
        buckets[idx] = await auditSingleBucket(profile, name, opts.maxObjects ?? 2000)
        completed++
        opts.onProgress?.(completed, targets.length, name)
      }
    }),
  )

  const allFindings = buckets.flatMap((b) => b.findings)
  const summary = {
    critical: allFindings.filter((f) => f.severity === 'critical').length,
    high: allFindings.filter((f) => f.severity === 'high').length,
    medium: allFindings.filter((f) => f.severity === 'medium').length,
    info: allFindings.filter((f) => f.severity === 'info').length,
    estimatedMonthlyWasteUsd:
      Math.round(allFindings.reduce((s, f) => s + (f.estimatedMonthlyWasteUsd || 0), 0) * 100) /
      100,
  }

  return {
    generatedAt: new Date().toISOString(),
    version: APP_VERSION,
    profile: profile.name,
    provider: profile.provider,
    region: profile.region,
    bucketsScanned: buckets.length,
    summary,
    buckets,
  }
}

/** Zero-credential offline demo audit showcasing real-world S3/Lakehouse security & cost traps in 5ms. */
export function runDemoStorageAudit(): AuditReport {
  const demoFindings: AuditFinding[] = [
    {
      bucket: 'demo-prod-datalake',
      severity: 'critical',
      category: 'security',
      code: 'BPA_INCOMPLETE',
      title: 'Public Access Block disabled (BlockPublicPolicy, RestrictPublicBuckets)',
      detail:
        'Bucket "demo-prod-datalake" allows public bucket policies because 2/4 Public Access Block flags are off.',
      remediation:
        'Enable all 4 Block Public Access flags via Safe Mutation Protocol (auto-snapshot + Terraform HCL).',
    },
    {
      bucket: 'demo-prod-datalake',
      severity: 'critical',
      category: 'security',
      code: 'PUBLIC_BUCKET_POLICY',
      title: 'Public Allow statement (LegacyPartnerRead)',
      detail:
        'Bucket policy allows Principal "*" on s3:GetObject without restrictive Condition (SourceArn/SourceVpc/PrincipalOrgID).',
      remediation:
        'Restrict Principal to explicit IAM roles or add aws:PrincipalOrgID / aws:SourceArn Condition.',
    },
    {
      bucket: 'demo-prod-datalake',
      severity: 'high',
      category: 'cost',
      code: 'LIFECYCLE_128KIB_TRAP',
      title:
        'Lifecycle rule "archive-events" transitions to STANDARD_IA without 128 KiB size filter',
      detail:
        'Objects smaller than 128 KiB are still billed as 128 KiB on STANDARD_IA plus $0.01/1k transition PUT fees.',
      estimatedMonthlyWasteUsd: 428.5,
      remediation:
        'Add Filter.ObjectSizeGreaterThan = 131072 (losslessly merged via sagent Safe Mutation Protocol).',
    },
    {
      bucket: 'demo-prod-datalake',
      severity: 'high',
      category: 'cost',
      code: 'INCOMPLETE_MULTIPARTS',
      title: '37 incomplete multipart upload(s) accumulating cost',
      detail:
        'Stalled multipart parts are billed at full STANDARD rates and invisible in normal s3 ls listings.',
      estimatedMonthlyWasteUsd: 42.6,
      remediation:
        'Add a 7-day AbortIncompleteMultipartUpload lifecycle rule while preserving existing rules verbatim.',
    },
    {
      bucket: 'demo-prod-datalake',
      severity: 'info',
      category: 'lakehouse',
      code: 'LAKEHOUSE_TABLE_DETECTED',
      title: 'Lakehouse metadata detected (Delta Lake, Apache Iceberg)',
      detail:
        'Use "sagent inspect-table" (fail-closed) before cleaning suspected orphan files — never run raw s3 rm on table prefixes.',
      remediation: 'Run engine-native OPTIMIZE / expire_snapshots and verify lineage first.',
    },
  ]

  return {
    generatedAt: new Date().toISOString(),
    version: APP_VERSION,
    profile: 'demo-sandbox',
    provider: 'aws',
    region: 'us-east-1',
    bucketsScanned: 2,
    summary: {
      critical: 2,
      high: 2,
      medium: 0,
      info: 1,
      estimatedMonthlyWasteUsd: 471.1,
    },
    buckets: [
      {
        bucket: 'demo-prod-datalake',
        sampledObjects: 2000,
        truncated: true,
        sampledBytes: 184 * 1024 * 1024,
        smallUnder128KiB: 1640,
        versioning: 'Enabled',
        encryption: 'AES256',
        ownership: 'BucketOwnerEnforced',
        incompleteMultiparts: 37,
        lifecycleRulesCount: 2,
        findings: demoFindings,
      },
      {
        bucket: 'demo-encrypted-backups',
        sampledObjects: 412,
        truncated: false,
        sampledBytes: 860 * 1024 * 1024,
        smallUnder128KiB: 8,
        versioning: 'Enabled',
        encryption: 'aws:kms',
        ownership: 'BucketOwnerEnforced',
        incompleteMultiparts: 0,
        lifecycleRulesCount: 3,
        findings: [],
      },
    ],
  }
}

export interface HealthScoreResult {
  score: number
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | '?'
  projectedScore: number
  incomplete?: boolean
}

/** Deterministic 0–100 Storage Health Score & A–F grade (plus projected score after Critical/High remediation). */
export function computeHealthScore(report: AuditReport): HealthScoreResult {
  const penalty = report.summary.critical * 20 + report.summary.high * 8 + report.summary.medium * 3
  const score = Math.max(0, Math.min(100, 100 - penalty))
  const projectedScore = Math.max(0, Math.min(100, 100 - report.summary.medium * 3))
  const grade: HealthScoreResult['grade'] =
    score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 55 ? 'D' : 'F'
  return { score, grade, projectedScore }
}

export function formatAuditTerminal(report: AuditReport): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  const red = (s: string) => `\x1b[31m${s}\x1b[0m`
  const yel = (s: string) => `\x1b[33m${s}\x1b[0m`
  const cyn = (s: string) => `\x1b[36m${s}\x1b[0m`
  const grn = (s: string) => `\x1b[32m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
  const hs = computeHealthScore(report)
  const scoreColor = hs.score >= 85 ? grn : hs.score >= 65 ? yel : red

  const lines: string[] = [
    '',
    `${b(`Storage Agent Audit Scorecard  v${report.version}`)}   ${scoreColor(b(`Health: ${hs.score}/100 (${hs.grade})`))}${hs.projectedScore > hs.score ? dim(` → ${hs.projectedScore}/100 after Critical/High fixes`) : ''}`,
    dim(
      `  Profile: ${report.profile} (${report.provider} / ${report.region}) · Buckets scanned: ${report.bucketsScanned}`,
    ),
    `  Summary: ${red(`${report.summary.critical} critical`)} · ${yel(`${report.summary.high} high`)} · ${cyn(`${report.summary.medium} medium`)} · ${dim(`${report.summary.info} info`)}${report.summary.estimatedMonthlyWasteUsd > 0 ? ` · Est. waste: ${yel(`$${report.summary.estimatedMonthlyWasteUsd}/mo`)}` : ''}`,
    '',
  ]

  if (report.buckets.length === 0) {
    lines.push(dim('  No buckets found for this profile.'))
    return lines.join('\n')
  }

  let anyTruncated = false
  for (const bk of report.buckets) {
    if (bk.truncated) anyTruncated = true
    const sizeMb = (bk.sampledBytes / (1024 * 1024)).toFixed(1)
    lines.push(
      `${b(`s3://${bk.bucket}`)}  ${dim(`(${bk.sampledObjects}${bk.truncated ? '+ [sampled]' : ''} objs, ${sizeMb} MiB sampled, enc:${bk.encryption}, ver:${bk.versioning}, mpu:${bk.incompleteMultiparts})`)}`,
    )
    if (bk.findings.length === 0) {
      lines.push(`  ${grn('✓')} No security or cost issues detected.`)
    } else {
      for (const f of bk.findings) {
        const badge =
          f.severity === 'critical'
            ? red('[CRITICAL]')
            : f.severity === 'high'
              ? yel('[HIGH]    ')
              : f.severity === 'medium'
                ? cyn('[MEDIUM]  ')
                : dim('[INFO]    ')
        lines.push(`  ${badge} ${b(f.title)}`)
        lines.push(`             ${dim(f.detail)}`)
        lines.push(`             ${grn('→')} ${f.remediation}`)
      }
    }
    lines.push('')
  }

  if (anyTruncated) {
    lines.push(
      dim(
        'Note: Object stats marked [sampled] cover only the first lexicographic keys; use S3 Inventory / Storage Lens + DuckDB for full multi-million-object totals.',
      ),
    )
  }
  lines.push(
    dim(
      'Next: ask Storage Agent to fix findings with Safe Mutation & Terraform export, or use "--report audit.html" to share/print PDF.',
    ),
  )
  return lines.join('\n')
}

export function renderAuditHtml(report: AuditReport): string {
  const esc = (s: unknown) =>
    String(s ?? '').replace(
      /[&<>"]/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!,
    )
  const hs = computeHealthScore(report)
  const gradeColor = hs.score >= 85 ? '#34d399' : hs.score >= 65 ? '#fbbf24' : '#f87171'
  const anyTruncated = report.buckets.some((bk) => bk.truncated)

  const rows = report.buckets
    .flatMap((bk) =>
      bk.findings.length
        ? bk.findings.map(
            (
              f,
            ) => `<tr data-sev="${esc(f.severity)}" data-search="${esc(`${bk.bucket} ${f.code} ${f.title} ${f.category}`).toLowerCase()}">
              <td><code>s3://${esc(bk.bucket)}</code>${bk.truncated ? `<div class="sub">[sampled ${bk.sampledObjects}+]</div>` : ''}</td>
              <td><span class="sev ${esc(f.severity)}">${esc(f.severity.toUpperCase())}</span></td>
              <td>${esc(f.category)}</td>
              <td><strong>${esc(f.title)}</strong><div class="sub">${esc(f.detail)}</div></td>
              <td><div>${esc(f.remediation)}</div>${f.estimatedMonthlyWasteUsd ? `<div class="sub">Est. waste: <strong>$${f.estimatedMonthlyWasteUsd}/mo</strong></div>` : ''}</td>
            </tr>`,
          )
        : [
            `<tr data-sev="pass" data-search="${esc(bk.bucket).toLowerCase()} pass"><td><code>s3://${esc(bk.bucket)}</code></td><td><span class="sev ok">PASS</span></td><td>all</td><td>No issues detected (${bk.sampledObjects}${bk.truncated ? '+ [sampled]' : ''} objects)</td><td>—</td></tr>`,
          ],
    )
    .join('\n')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Storage Agent Audit Report — ${esc(report.profile)} (${hs.score}/100 · ${hs.grade})</title>
<style>
  body { margin:0; padding:32px; font:14px/1.6 system-ui,-apple-system,Segoe UI,sans-serif; background:#090d16; color:#e6edf7; }
  .wrap { max-width:1120px; margin:0 auto; }
  .top { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; flex-wrap:wrap; margin-bottom:20px; }
  h1 { margin:0 0 4px; font-size:24px; }
  .meta { color:#8fa0bd; font-size:13px; }
  .score-box { display:flex; align-items:center; gap:14px; background:#101726; border:1px solid #24314a; border-radius:12px; padding:12px 18px; }
  .grade { width:48px; height:48px; border-radius:12px; display:flex; align-items:center; justify-content:center; font-size:24px; font-weight:800; color:#090d16; background:${gradeColor}; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:18px; }
  .kpi { background:#101726; border:1px solid #24314a; border-radius:10px; padding:14px 16px; }
  .kpi .v { font-size:26px; font-weight:700; }
  .kpi .l { font-size:11.5px; color:#8fa0bd; text-transform:uppercase; letter-spacing:.04em; }
  .toolbar { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:14px; }
  .filters { display:flex; gap:6px; flex-wrap:wrap; }
  .fbtn { background:#101726; color:#cbd5e1; border:1px solid #24314a; border-radius:999px; padding:5px 12px; cursor:pointer; font:12px system-ui,sans-serif; }
  .fbtn.active, .fbtn:hover { border-color:#38bdf8; color:#38bdf8; }
  .pbtn { background:#38bdf8; color:#06131f; border:none; border-radius:8px; padding:7px 14px; font-weight:600; cursor:pointer; font-size:12.5px; }
  .search { background:#101726; color:#e6edf7; border:1px solid #24314a; border-radius:8px; padding:6px 11px; font-size:13px; min-width:220px; }
  table { width:100%; border-collapse:collapse; background:#101726; border:1px solid #24314a; border-radius:10px; overflow:hidden; }
  th, td { padding:11px 14px; border-bottom:1px solid #1e2a40; text-align:left; vertical-align:top; }
  th { background:#162033; color:#38bdf8; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  code { font:12.5px ui-monospace,Menlo,monospace; color:#7dd3fc; }
  .sub { font-size:12.5px; color:#8fa0bd; margin-top:3px; }
  .sev { font:700 11px ui-monospace,Menlo,monospace; padding:3px 8px; border-radius:999px; display:inline-block; }
  .sev.critical { background:rgba(248,113,113,.15); color:#f87171; border:1px solid rgba(248,113,113,.4); }
  .sev.high { background:rgba(251,191,36,.15); color:#fbbf24; border:1px solid rgba(251,191,36,.4); }
  .sev.medium { background:rgba(56,189,248,.15); color:#38bdf8; border:1px solid rgba(56,189,248,.4); }
  .sev.info { background:rgba(143,160,189,.15); color:#9fb0cc; }
  .sev.ok { background:rgba(52,211,153,.15); color:#34d399; border:1px solid rgba(52,211,153,.4); }
  .foot { margin-top:16px; color:#8fa0bd; font-size:12px; }
  @media print {
    body { background:#ffffff; color:#111827; padding:16px; }
    .toolbar { display:none !important; }
    .score-box, .kpi, table { background:#ffffff; border-color:#d1d5db; }
    th { background:#f3f4f6; color:#111827; }
    td, th { border-bottom-color:#e5e7eb; }
    .meta, .sub, .kpi .l, .foot { color:#4b5563; }
    code { color:#0369a1; }
    .sev.critical { color:#b91c1c; background:#fee2e2; border-color:#fca5a5; }
    .sev.high { color:#b45309; background:#fef3c7; border-color:#fcd34d; }
    .sev.medium { color:#0369a1; background:#e0f2fe; border-color:#7dd3fc; }
    .sev.ok { color:#047857; background:#d1fae5; border-color:#6ee7b7; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h1>Storage Agent Audit Report</h1>
      <div class="meta">Profile: <code>${esc(report.profile)}</code> (${esc(report.provider)} / ${esc(report.region)}) · Generated: ${esc(report.generatedAt)} · sagent v${esc(report.version)}</div>
    </div>
    <div class="score-box">
      <div class="grade">${hs.grade}</div>
      <div>
        <div style="font-size:20px;font-weight:700">${hs.score} / 100</div>
        <div class="sub" style="margin-top:0">Storage Health Score${hs.projectedScore > hs.score ? ` · ${hs.projectedScore}/100 after fixes` : ''}</div>
      </div>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="v">${report.bucketsScanned}</div><div class="l">Buckets Scanned</div></div>
    <div class="kpi"><div class="v" style="color:#f87171">${report.summary.critical}</div><div class="l">Critical</div></div>
    <div class="kpi"><div class="v" style="color:#fbbf24">${report.summary.high}</div><div class="l">High</div></div>
    <div class="kpi"><div class="v" style="color:#38bdf8">${report.summary.medium}</div><div class="l">Medium</div></div>
    <div class="kpi"><div class="v" style="color:#34d399">$${report.summary.estimatedMonthlyWasteUsd}</div><div class="l">Est. Monthly Waste</div></div>
  </div>
  <div class="toolbar">
    <div class="filters">
      <button class="fbtn active" data-f="all">All</button>
      <button class="fbtn" data-f="critical">Critical (${report.summary.critical})</button>
      <button class="fbtn" data-f="high">High (${report.summary.high})</button>
      <button class="fbtn" data-f="medium">Medium (${report.summary.medium})</button>
      <button class="fbtn" data-f="info">Info (${report.summary.info})</button>
      <button class="fbtn" data-f="pass">Pass</button>
    </div>
    <div style="display:flex;gap:8px;align-items:center">
      <input class="search" id="q" placeholder="Filter bucket or rule..." />
      <button class="pbtn" onclick="window.print()">Print / Save PDF</button>
    </div>
  </div>
  <table>
    <thead><tr><th>Bucket</th><th>Severity</th><th>Category</th><th>Finding</th><th>Remediation</th></tr></thead>
    <tbody id="rows">${rows}</tbody>
  </table>
  <div class="foot">${anyTruncated ? 'Note: Buckets marked [sampled] inspect the first lexicographic keys; use S3 Inventory / Storage Lens + DuckDB for full multi-million-object totals. ' : ''}Generated 100% locally by Storage Agent (sagent) — zero cloud secrets included.</div>
</div>
<script>
(() => {
  let activeSev = 'all';
  const qEl = document.getElementById('q');
  const apply = () => {
    const q = (qEl.value || '').trim().toLowerCase();
    document.querySelectorAll('#rows tr').forEach((tr) => {
      const okSev = activeSev === 'all' || tr.dataset.sev === activeSev;
      const okQ = !q || (tr.dataset.search || '').includes(q);
      tr.style.display = okSev && okQ ? '' : 'none';
    });
  };
  document.querySelectorAll('.fbtn').forEach((b) => {
    b.onclick = () => {
      activeSev = b.dataset.f;
      document.querySelectorAll('.fbtn').forEach((x) => x.classList.toggle('active', x === b));
      apply();
    };
  });
  qEl.oninput = apply;
})();
</script>
</body>
</html>`
}
