/**
 * Shift-Left IaC & PR Storage Security / Cost Review Engine (`sagent ci review`).
 *
 * Deterministically audits Terraform Plan JSON (`terraform show -json`),
 * raw `.tf` HCL files, and AWS CloudFormation YAML/JSON templates BEFORE
 * merge/apply — zero cloud API calls and zero LLM tokens required by default.
 *
 * Catches high-impact storage bugs pre-deploy:
 * - Public bucket policies (`Principal: "*"`, missing `aws:SourceArn` on Service principals)
 * - Missing or disabled S3 Block Public Access / Public ACLs (`public-read`, `public-read-write`)
 * - Missing GCS `uniform_bucket_level_access` or `public_access_prevention = "enforced"`
 * - Azure Blob container `container_access_type != "private"`
 * - Lifecycle 128 KiB Standard-IA / Intelligent-Tiering / Glacier billing trap
 * - Missing `AbortIncompleteMultipartUpload` hygiene rule
 * - Missing Encryption (SSE-S3 / SSE-KMS), Versioning, or Object Lock `COMPLIANCE` irreversibility warning
 *
 * Outputs structured JSON, GitHub PR Markdown with copy-paste fix patches, and SARIF 2.1.0.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

export type IacSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface IacFinding {
  id: string
  ruleId: string
  severity: IacSeverity
  category: 'security' | 'cost' | 'reliability' | 'compliance'
  resource: string
  file?: string
  line?: number
  title: string
  detail: string
  remediation: string
  fixPatch?: string
}

export interface IacReviewReport {
  scannedFiles: number
  resourcesAnalyzed: number
  format: 'terraform-plan' | 'terraform-hcl' | 'cloudformation' | 'mixed'
  summary: {
    critical: number
    high: number
    medium: number
    low: number
    passed: boolean
    score: number
  }
  findings: IacFinding[]
}

const SEVERITY_RANK: Record<IacSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

export function shouldFailOnSeverity(
  report: IacReviewReport,
  threshold: IacSeverity = 'high',
): boolean {
  const minRank = SEVERITY_RANK[threshold]
  return report.findings.some((f) => SEVERITY_RANK[f.severity] >= minRank)
}

/** Review raw IaC content (Terraform Plan JSON, HCL, or CloudFormation JSON/YAML) in memory. */
export function reviewIacContent(content: string, filename = 'input.tf'): IacReviewReport {
  const findings: IacFinding[] = []
  let resourcesAnalyzed = 0
  let format: IacReviewReport['format'] = 'terraform-hcl'

  const trimmed = content.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed.resource_changes || parsed.planned_values || parsed.terraform_version) {
        format = 'terraform-plan'
        resourcesAnalyzed += auditTerraformPlanJson(parsed, filename, findings)
      } else if (parsed.Resources && typeof parsed.Resources === 'object') {
        format = 'cloudformation'
        resourcesAnalyzed += auditCloudFormationObject(parsed, filename, findings)
      } else {
        resourcesAnalyzed += auditRawTextFallback(content, filename, findings)
      }
    } catch {
      resourcesAnalyzed += auditRawTextFallback(content, filename, findings)
    }
  } else if (
    /(^|\n)AWSTemplateFormatVersion\s*:|(^|\n)Resources\s*:\s*(\r?\n|$)/m.test(content) &&
    /AWS::S3::/i.test(content)
  ) {
    format = 'cloudformation'
    resourcesAnalyzed += auditCloudFormationYaml(content, filename, findings)
  } else {
    format = 'terraform-hcl'
    resourcesAnalyzed += auditTerraformHcl(content, filename, findings)
  }

  return finalizeReport(1, resourcesAnalyzed, format, findings)
}

/** Review a single file or recursively scan a directory of `.tf`, `.json`, `.yaml`, `.yml` IaC files. */
export function reviewIacPath(targetPath: string): IacReviewReport {
  const abs = resolve(targetPath)
  const st = statSync(abs)
  const files: string[] = []
  if (st.isFile()) {
    files.push(abs)
  } else if (st.isDirectory()) {
    walkIacFiles(abs, files, 0)
  }

  const allFindings: IacFinding[] = []
  let resourcesAnalyzed = 0
  const formats = new Set<IacReviewReport['format']>()

  // Group `.tf` files by parent directory so cross-file aws_s3_bucket_public_access_block
  // and data "aws_iam_policy_document" definitions resolve accurately across module files.
  const tfByDir = new Map<string, Array<{ file: string; rel: string; content: string }>>()
  const otherFiles: Array<{ file: string; rel: string; content: string }> = []

  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    const rel = st.isDirectory() ? relative(abs, file) : file
    if (extname(file).toLowerCase() === '.tf') {
      const dir = resolve(file, '..')
      const arr = tfByDir.get(dir) ?? []
      arr.push({ file, rel, content })
      tfByDir.set(dir, arr)
    } else {
      otherFiles.push({ file, rel, content })
    }
  }

  for (const group of tfByDir.values()) {
    formats.add('terraform-hcl')
    if (group.length === 1) {
      const sub = reviewIacContent(group[0]!.content, group[0]!.rel)
      resourcesAnalyzed += sub.resourcesAnalyzed
      allFindings.push(...sub.findings)
    } else {
      const moduleHasBpa = new Set<string>()
      const modulePolicyDocs = new Map<string, string>()
      for (const item of group) {
        collectHclModuleSymbols(item.content, moduleHasBpa, modulePolicyDocs)
      }
      for (const item of group) {
        resourcesAnalyzed += auditTerraformHcl(
          item.content,
          item.rel,
          allFindings,
          moduleHasBpa,
          modulePolicyDocs,
        )
      }
    }
  }

  for (const item of otherFiles) {
    const sub = reviewIacContent(item.content, item.rel)
    resourcesAnalyzed += sub.resourcesAnalyzed
    formats.add(sub.format)
    allFindings.push(...sub.findings)
  }

  const format: IacReviewReport['format'] =
    formats.size === 1 ? ([...formats][0] ?? 'mixed') : 'mixed'

  return finalizeReport(files.length, resourcesAnalyzed, format, allFindings)
}

function walkIacFiles(dir: string, out: string[], depth: number): void {
  if (depth > 8 || out.length >= 200) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkIacFiles(full, out, depth + 1)
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase()
      if (['.tf', '.json', '.yaml', '.yml'].includes(ext)) {
        out.push(full)
      }
    }
  }
}

function finalizeReport(
  scannedFiles: number,
  resourcesAnalyzed: number,
  format: IacReviewReport['format'],
  findings: IacFinding[],
): IacReviewReport {
  // Deduplicate identical ruleId+resource+file findings
  const seen = new Set<string>()
  const unique: IacFinding[] = []
  for (const f of findings) {
    const k = `${f.ruleId}::${f.resource}::${f.file ?? ''}`
    if (seen.has(k)) continue
    seen.add(k)
    unique.push(f)
  }
  unique.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])

  const critical = unique.filter((f) => f.severity === 'critical').length
  const high = unique.filter((f) => f.severity === 'high').length
  const medium = unique.filter((f) => f.severity === 'medium').length
  const low = unique.filter((f) => f.severity === 'low').length
  const penalty = critical * 25 + high * 15 + medium * 6 + low * 2
  const score = Math.max(0, 100 - penalty)

  return {
    scannedFiles,
    resourcesAnalyzed,
    format,
    summary: {
      critical,
      high,
      medium,
      low,
      passed: critical === 0 && high === 0,
      score,
    },
    findings: unique,
  }
}

// ---------------------------------------------------------------------------
// 1. Terraform Plan JSON (`terraform show -json tfplan`)
// ---------------------------------------------------------------------------

interface TfResourceChange {
  address?: string
  type?: string
  name?: string
  change?: {
    actions?: string[]
    after?: Record<string, unknown> | null
  }
}

function auditTerraformPlanJson(
  plan: Record<string, unknown>,
  file: string,
  findings: IacFinding[],
): number {
  const changes: TfResourceChange[] = []
  if (Array.isArray(plan.resource_changes)) {
    for (const rc of plan.resource_changes) {
      if (rc && typeof rc === 'object') changes.push(rc as TfResourceChange)
    }
  } else if (
    plan.planned_values &&
    typeof plan.planned_values === 'object' &&
    (plan.planned_values as { root_module?: { resources?: unknown[] } }).root_module?.resources
  ) {
    const rootRes = (
      plan.planned_values as { root_module: { resources: Array<Record<string, unknown>> } }
    ).root_module.resources
    for (const r of rootRes) {
      changes.push({
        address: String(r.address ?? `${r.type}.${r.name}`),
        type: String(r.type ?? ''),
        name: String(r.name ?? ''),
        change: { actions: ['create'], after: (r.values ?? {}) as Record<string, unknown> },
      })
    }
  }

  const buckets = new Set<string>()
  const bucketsWithBpa = new Set<string>()
  const bucketsWithVersioning = new Set<string>()
  const bucketsWithEncryption = new Set<string>()
  const bucketsWithLifecycle = new Set<string>()
  let count = 0

  for (const rc of changes) {
    const actions = rc.change?.actions ?? []
    if (actions.length === 1 && actions[0] === 'delete') continue
    const after = rc.change?.after
    if (!after || typeof after !== 'object') continue
    const type = rc.type ?? ''
    const addr = rc.address ?? `${type}.${rc.name ?? 'unknown'}`

    if (type === 'aws_s3_bucket') {
      count++
      const bName = String(after.bucket ?? rc.name ?? addr)
      buckets.add(bName)
      const acl = String(after.acl ?? '')
      if (/public-read|authenticated-read/i.test(acl)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-001',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            title: `S3 bucket has public ACL "${acl}"`,
            detail: `Resource ${addr} sets legacy public ACL "${acl}", exposing objects publicly.`,
            remediation:
              'Remove legacy public ACL, enable BucketOwnerEnforced Ownership Controls, and enforce Block Public Access.',
            fixPatch: `resource "aws_s3_bucket_public_access_block" "${rc.name ?? 'bucket'}" {\n  bucket                  = aws_s3_bucket.${rc.name ?? 'bucket'}.id\n  block_public_acls       = true\n  block_public_policy     = true\n  ignore_public_acls      = true\n  restrict_public_buckets = true\n}`,
          }),
        )
      }
      if (after.object_lock_enabled === true) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-REL-001',
            severity: 'low',
            category: 'reliability',
            resource: addr,
            file,
            title: 'S3 Object Lock enabled — verify Governance vs Compliance retention',
            detail: `Resource ${addr} enables Object Lock. Ensure retention uses GOVERNANCE mode unless irreversible WORM legal lock is required.`,
            remediation:
              'Avoid COMPLIANCE mode in dev/staging; objects locked in COMPLIANCE mode cannot be deleted even by AWS root.',
          }),
        )
      }
    } else if (type === 'aws_s3_bucket_public_access_block') {
      count++
      const bName = String(after.bucket ?? rc.name ?? addr)
      bucketsWithBpa.add(bName)
      const disabled = [
        'block_public_acls',
        'block_public_policy',
        'ignore_public_acls',
        'restrict_public_buckets',
      ].filter((k) => after[k] !== true)
      if (disabled.length > 0) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-002',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            title: `Incomplete S3 Block Public Access (${disabled.join(', ')} not true)`,
            detail: `Resource ${addr} leaves ${disabled.join(', ')} disabled, allowing public ACLs or policies.`,
            remediation: 'Set all four Block Public Access booleans to true.',
            fixPatch: `block_public_acls       = true\nblock_public_policy     = true\nignore_public_acls      = true\nrestrict_public_buckets = true`,
          }),
        )
      }
    } else if (type === 'aws_s3_bucket_policy') {
      count++
      auditPolicyJsonString(after.policy, addr, file, findings)
    } else if (type === 'aws_s3_bucket_acl') {
      count++
      const acl = String(after.acl ?? '')
      if (/public-read|authenticated-read/i.test(acl)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-001',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            title: `S3 bucket ACL resource grants public access ("${acl}")`,
            detail: `Resource ${addr} configures public ACL "${acl}".`,
            remediation: 'Set acl = "private" or switch to BucketOwnerEnforced ownership controls.',
          }),
        )
      }
    } else if (type === 'aws_s3_bucket_versioning') {
      count++
      const bName = String(after.bucket ?? rc.name ?? addr)
      const cfg = Array.isArray(after.versioning_configuration)
        ? (after.versioning_configuration[0] as Record<string, unknown> | undefined)
        : (after.versioning_configuration as Record<string, unknown> | undefined)
      if (String(cfg?.status ?? '') === 'Enabled') {
        bucketsWithVersioning.add(bName)
      }
    } else if (type === 'aws_s3_bucket_server_side_encryption_configuration') {
      count++
      bucketsWithEncryption.add(String(after.bucket ?? rc.name ?? addr))
    } else if (type === 'aws_s3_bucket_lifecycle_configuration') {
      count++
      const bName = String(after.bucket ?? rc.name ?? addr)
      bucketsWithLifecycle.add(bName)
      const rules = Array.isArray(after.rule) ? (after.rule as Array<Record<string, unknown>>) : []
      auditLifecycleRules(rules, addr, file, findings)
    } else if (type === 'aws_s3_bucket_object_lock_configuration') {
      count++
      const rule = Array.isArray(after.rule)
        ? (after.rule[0] as Record<string, unknown> | undefined)
        : (after.rule as Record<string, unknown> | undefined)
      const defRet = Array.isArray(rule?.default_retention)
        ? (rule?.default_retention[0] as Record<string, unknown> | undefined)
        : (rule?.default_retention as Record<string, unknown> | undefined)
      if (String(defRet?.mode ?? '').toUpperCase() === 'COMPLIANCE') {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-REL-002',
            severity: 'high',
            category: 'reliability',
            resource: addr,
            file,
            title: 'Irreversible S3 Object Lock COMPLIANCE mode configured',
            detail: `Resource ${addr} sets Object Lock default retention to COMPLIANCE (${defRet?.days ?? defRet?.years ?? '?'} period). Objects cannot be deleted even by AWS root until expiry.`,
            remediation:
              'Confirm regulatory WORM requirement before merge; otherwise use GOVERNANCE mode.',
          }),
        )
      }
    } else if (type === 'google_storage_bucket') {
      count++
      if (after.uniform_bucket_level_access !== true) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-GCP-001',
            severity: 'high',
            category: 'security',
            resource: addr,
            file,
            title: 'GCS bucket does not enforce Uniform Bucket-Level Access (UBLA)',
            detail: `Resource ${addr} leaves uniform_bucket_level_access disabled, permitting legacy object ACL exposure.`,
            remediation: 'Set uniform_bucket_level_access = true.',
            fixPatch: `uniform_bucket_level_access = true\npublic_access_prevention    = "enforced"`,
          }),
        )
      }
      if (String(after.public_access_prevention ?? '') !== 'enforced') {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-GCP-002',
            severity: 'high',
            category: 'security',
            resource: addr,
            file,
            title: 'GCS bucket missing public_access_prevention = "enforced"',
            detail: `Resource ${addr} has public_access_prevention="${String(after.public_access_prevention ?? 'inherited')}".`,
            remediation: 'Set public_access_prevention = "enforced" unless intentional public CDN.',
            fixPatch: `public_access_prevention = "enforced"`,
          }),
        )
      }
    } else if (
      type === 'google_storage_bucket_iam_member' ||
      type === 'google_storage_bucket_iam_binding'
    ) {
      count++
      const members: string[] = []
      if (typeof after.member === 'string') members.push(after.member)
      if (Array.isArray(after.members)) {
        for (const m of after.members) members.push(String(m))
      }
      if (members.some((m) => m === 'allUsers' || m === 'allAuthenticatedUsers')) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-GCP-003',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            title: `GCS IAM grants public access (${members.filter((m) => m.startsWith('all')).join(', ')})`,
            detail: `Resource ${addr} binds role "${String(after.role ?? '')}" to public principal.`,
            remediation:
              'Remove allUsers / allAuthenticatedUsers and serve via Cloud CDN / signed URLs.',
          }),
        )
      }
    } else if (type === 'azurerm_storage_container') {
      count++
      const accessType = String(after.container_access_type ?? 'private').toLowerCase()
      if (accessType !== 'private') {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-AZ-001',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            title: `Azure Storage Container allows anonymous public access ("${accessType}")`,
            detail: `Resource ${addr} sets container_access_type = "${accessType}".`,
            remediation:
              'Set container_access_type = "private" and use SAS tokens or Entra ID RBAC.',
            fixPatch: `container_access_type = "private"`,
          }),
        )
      }
    }
  }

  // Cross-resource checks for AWS S3 buckets declared in this plan
  for (const b of buckets) {
    if (!bucketsWithBpa.has(b)) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-SEC-003',
          severity: 'high',
          category: 'security',
          resource: `aws_s3_bucket.${b}`,
          file,
          title: `S3 bucket "${b}" has no aws_s3_bucket_public_access_block in plan`,
          detail: `Bucket "${b}" is created/modified without an explicit Block Public Access resource.`,
          remediation: 'Attach aws_s3_bucket_public_access_block with all 4 flags set to true.',
          fixPatch: `resource "aws_s3_bucket_public_access_block" "${sanitizeId(b)}" {\n  bucket                  = "${b}"\n  block_public_acls       = true\n  block_public_policy     = true\n  ignore_public_acls      = true\n  restrict_public_buckets = true\n}`,
        }),
      )
    }
    if (!bucketsWithEncryption.has(b)) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-COMP-001',
          severity: 'medium',
          category: 'compliance',
          resource: `aws_s3_bucket.${b}`,
          file,
          title: `S3 bucket "${b}" has no explicit SSE-KMS/SSE-S3 encryption resource`,
          detail: `No aws_s3_bucket_server_side_encryption_configuration found for "${b}".`,
          remediation:
            'Declare explicit SSE-KMS (with BucketKeyEnabled = true) or AES256 encryption.',
        }),
      )
    }
    if (!bucketsWithLifecycle.has(b)) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-COST-002',
          severity: 'low',
          category: 'cost',
          resource: `aws_s3_bucket.${b}`,
          file,
          title: `S3 bucket "${b}" has no lifecycle rule to abort incomplete multipart uploads`,
          detail: `Without AbortIncompleteMultipartUpload, failed uploads leak hidden storage spend indefinitely.`,
          remediation: 'Add a 7-day abort_incomplete_multipart_upload lifecycle rule.',
        }),
      )
    }
    if (!bucketsWithVersioning.has(b)) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-REL-003',
          severity: 'low',
          category: 'reliability',
          resource: `aws_s3_bucket.${b}`,
          file,
          title: `S3 bucket "${b}" does not explicitly enable Versioning`,
          detail: `No enabled aws_s3_bucket_versioning resource found for "${b}".`,
          remediation: 'Enable Versioning on state, audit, and production data buckets.',
        }),
      )
    }
  }

  return count
}

// ---------------------------------------------------------------------------
// 2. Raw Terraform `.tf` HCL Parser (zero-dep block extractor)
// ---------------------------------------------------------------------------

function collectHclModuleSymbols(
  hcl: string,
  hasBpa: Set<string>,
  policyDocs: Map<string, string>,
): void {
  const bpaRe = /resource\s+"aws_s3_bucket_public_access_block"\s+"([^"]+)"\s*\{/g
  for (const m of hcl.matchAll(bpaRe)) {
    const name = m[1]!
    const startIdx = m.index ?? 0
    const body = extractBraceBlock(hcl, startIdx + m[0].length - 1)
    hasBpa.add(name)
    const refMatch = body.match(/bucket\s*=\s*aws_s3_bucket\.([a-zA-Z0-9_-]+)/)
    if (refMatch?.[1]) hasBpa.add(refMatch[1])
  }
  const dataDocRe = /data\s+"aws_iam_policy_document"\s+"([^"]+)"\s*\{/g
  for (const m of hcl.matchAll(dataDocRe)) {
    const name = m[1]!
    const startIdx = m.index ?? 0
    const body = extractBraceBlock(hcl, startIdx + m[0].length - 1)
    policyDocs.set(name, body)
  }
}

function auditTerraformHcl(
  hcl: string,
  file: string,
  findings: IacFinding[],
  moduleHasBpa?: Set<string>,
  modulePolicyDocs?: Map<string, string>,
): number {
  const resourceRe = /resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g
  let count = 0
  const s3Buckets = new Map<string, number>()
  const hasBpa = new Set<string>(moduleHasBpa)
  const policyDocs = new Map<string, string>(modulePolicyDocs)
  if (!modulePolicyDocs) {
    collectHclModuleSymbols(hcl, hasBpa, policyDocs)
  }

  for (const m of hcl.matchAll(resourceRe)) {
    const type = m[1]!
    const name = m[2]!
    const startIdx = m.index ?? 0
    const line = hcl.slice(0, startIdx).split('\n').length
    const body = extractBraceBlock(hcl, startIdx + m[0].length - 1)
    const addr = `${type}.${name}`

    if (type === 'aws_s3_bucket') {
      count++
      s3Buckets.set(name, line)
      if (/\bacl\s*=\s*"(public-read|public-read-write|authenticated-read)"/i.test(body)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-001',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            line,
            title: 'S3 bucket defines public ACL in HCL',
            detail: `${addr} sets a public legacy ACL.`,
            remediation: 'Remove public ACL and enforce Block Public Access.',
          }),
        )
      }
    } else if (type === 'aws_s3_bucket_public_access_block') {
      count++
      hasBpa.add(name)
      const refMatch = body.match(/bucket\s*=\s*aws_s3_bucket\.([a-zA-Z0-9_-]+)/)
      if (refMatch?.[1]) hasBpa.add(refMatch[1])
      if (
        /(block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false/i.test(
          body,
        )
      ) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-002',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            line,
            title: 'S3 Block Public Access explicitly sets one or more guards to false',
            detail: `${addr} disables at least one public access block control.`,
            remediation: 'Set all four Block Public Access flags to true.',
            fixPatch: `block_public_acls       = true\nblock_public_policy     = true\nignore_public_acls      = true\nrestrict_public_buckets = true`,
          }),
        )
      }
    } else if (type === 'aws_s3_bucket_policy') {
      count++
      const dataRef = body.match(/data\.aws_iam_policy_document\.([a-zA-Z0-9_-]+)\.json/)
      const effectivePolicyBody =
        dataRef?.[1] && policyDocs.has(dataRef[1])
          ? `${body}\n${policyDocs.get(dataRef[1])!}`
          : body
      const hasAllow =
        /"Effect"\s*:\s*"Allow"|effect\s*=\s*"Allow"/i.test(effectivePolicyBody) ||
        !/("Effect"\s*:\s*"Deny"|effect\s*=\s*"Deny")/i.test(effectivePolicyBody)
      if (
        hasAllow &&
        /"Principal"\s*:\s*"\*"|Principal\s*=\s*"\*"|identifiers\s*=\s*\[\s*"\*"\s*\]/i.test(
          effectivePolicyBody,
        )
      ) {
        const hasCondition = /"Condition"\s*:|\bcondition\s*\{/i.test(effectivePolicyBody)
        if (!hasCondition) {
          findings.push(
            makeFinding({
              ruleId: 'SAGENT-SEC-004',
              severity: 'critical',
              category: 'security',
              resource: addr,
              file,
              line,
              title: 'Unconditioned wildcard Principal "*" in S3 bucket policy',
              detail: `${addr} grants access to Principal "*" without any Condition block.`,
              remediation:
                'Restrict Principal to specific IAM/Service ARNs or add aws:SourceArn / aws:SourceVpce conditions.',
            }),
          )
        }
      }
    } else if (type === 'aws_s3_bucket_lifecycle_configuration') {
      count++
      // Only IA & Glacier Instant Retrieval impose the 128 KiB minimum billable object size.
      // INTELLIGENT_TIERING exempts <128 KiB objects from monitoring/tiering; GLACIER/DEEP_ARCHIVE use 40 KiB metadata overhead.
      const hasIa128kTier = /storage_class\s*=\s*"(STANDARD_IA|ONEZONE_IA|GLACIER_IR)"/i.test(body)
      const hasMinSize = /object_size_greater_than\s*=\s*(\d+)/i.exec(body)
      const minBytes = hasMinSize ? Number(hasMinSize[1]) : 0
      if (hasIa128kTier && minBytes < 131072) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-COST-001',
            severity: 'high',
            category: 'cost',
            resource: addr,
            file,
            line,
            title: '128 KiB Standard-IA / Glacier-IR billing trap in Lifecycle rule',
            detail: `${addr} transitions objects to STANDARD_IA/ONEZONE_IA/GLACIER_IR without object_size_greater_than >= 131072 (128 KiB). Small objects will be billed at 128 KiB minimum + transition request fees.`,
            remediation:
              'Add filter { object_size_greater_than = 131072 } (or inside filter { and { ... } }) to IA/Glacier-IR transition rules.',
            fixPatch: `filter {\n  object_size_greater_than = 131072\n}`,
          }),
        )
      }
      if (!/abort_incomplete_multipart_upload/i.test(body)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-COST-002',
            severity: 'medium',
            category: 'cost',
            resource: addr,
            file,
            line,
            title: 'Lifecycle configuration missing abort_incomplete_multipart_upload',
            detail: `${addr} does not clean up orphaned multipart upload parts.`,
            remediation:
              'Add an abort_incomplete_multipart_upload { days_after_initiation = 7 } rule.',
            fixPatch: `rule {\n  id     = "abort-incomplete-mpu"\n  status = "Enabled"\n  filter {}\n  abort_incomplete_multipart_upload {\n    days_after_initiation = 7\n  }\n}`,
          }),
        )
      }
    } else if (type === 'google_storage_bucket') {
      count++
      if (!/uniform_bucket_level_access\s*=\s*true/i.test(body)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-GCP-001',
            severity: 'high',
            category: 'security',
            resource: addr,
            file,
            line,
            title: 'GCS bucket missing uniform_bucket_level_access = true',
            detail: `${addr} should enable UBLA to prevent object-level ACL leaks.`,
            remediation: 'Set uniform_bucket_level_access = true.',
          }),
        )
      }
      if (!/public_access_prevention\s*=\s*"enforced"/i.test(body)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-GCP-002',
            severity: 'high',
            category: 'security',
            resource: addr,
            file,
            line,
            title: 'GCS bucket missing public_access_prevention = "enforced"',
            detail: `${addr} does not enforce public access prevention.`,
            remediation: 'Set public_access_prevention = "enforced".',
          }),
        )
      }
    } else if (type === 'azurerm_storage_container') {
      count++
      const mAcc = body.match(/container_access_type\s*=\s*"([^"]+)"/i)
      if (mAcc && mAcc[1]!.toLowerCase() !== 'private') {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-AZ-001',
            severity: 'critical',
            category: 'security',
            resource: addr,
            file,
            line,
            title: `Azure container allows public access ("${mAcc[1]}")`,
            detail: `${addr} sets container_access_type = "${mAcc[1]}".`,
            remediation: 'Set container_access_type = "private".',
          }),
        )
      }
    }
  }

  for (const [bName, line] of s3Buckets) {
    if (!hasBpa.has(bName)) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-SEC-003',
          severity: 'high',
          category: 'security',
          resource: `aws_s3_bucket.${bName}`,
          file,
          line,
          title: `S3 bucket "${bName}" has no accompanying Block Public Access block`,
          detail: `aws_s3_bucket.${bName} has no matching aws_s3_bucket_public_access_block in ${file}.`,
          remediation: 'Add aws_s3_bucket_public_access_block with all 4 booleans = true.',
        }),
      )
    }
  }

  return count
}

// ---------------------------------------------------------------------------
// 3. AWS CloudFormation JSON / YAML Analyzer
// ---------------------------------------------------------------------------

function auditCloudFormationObject(
  tpl: Record<string, unknown>,
  file: string,
  findings: IacFinding[],
): number {
  const resources = tpl.Resources as Record<
    string,
    { Type?: string; Properties?: Record<string, unknown> }
  >
  let count = 0
  for (const [logicalId, res] of Object.entries(resources)) {
    const type = res?.Type ?? ''
    const props = res?.Properties ?? {}
    if (type === 'AWS::S3::Bucket') {
      count++
      const acl = String(props.AccessControl ?? '')
      if (/PublicRead|AuthenticatedRead/i.test(acl)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-001',
            severity: 'critical',
            category: 'security',
            resource: logicalId,
            file,
            title: `CloudFormation S3 bucket has public AccessControl "${acl}"`,
            detail: `Resource ${logicalId} sets AccessControl: ${acl}.`,
            remediation: 'Remove AccessControl and enable PublicAccessBlockConfiguration.',
          }),
        )
      }
      const bpa = props.PublicAccessBlockConfiguration as Record<string, unknown> | undefined
      if (
        bpa?.BlockPublicAcls !== true ||
        bpa.BlockPublicPolicy !== true ||
        bpa.IgnorePublicAcls !== true ||
        bpa.RestrictPublicBuckets !== true
      ) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-002',
            severity: 'high',
            category: 'security',
            resource: logicalId,
            file,
            title: 'CloudFormation S3 bucket missing full PublicAccessBlockConfiguration',
            detail: `Resource ${logicalId} does not enable all 4 PublicAccessBlockConfiguration flags.`,
            remediation: 'Set all 4 PublicAccessBlockConfiguration flags to true.',
          }),
        )
      }
      const lc = props.LifecycleConfiguration as
        | { Rules?: Array<Record<string, unknown>> }
        | undefined
      if (lc?.Rules) {
        auditLifecycleRules(lc.Rules, logicalId, file, findings)
      }
    } else if (type === 'AWS::S3::BucketPolicy') {
      count++
      auditPolicyJsonString(props.PolicyDocument, logicalId, file, findings)
    }
  }
  return count
}

function auditCloudFormationYaml(yaml: string, file: string, findings: IacFinding[]): number {
  let count = 0
  const bucketBlocks = yaml.matchAll(
    /^\s{2}([A-Za-z0-9_]+)\s*:\s*\n\s{4}Type\s*:\s*AWS::S3::(Bucket|BucketPolicy)/gm,
  )
  for (const m of bucketBlocks) {
    count++
    const logicalId = m[1]!
    const kind = m[2]!
    const startIdx = m.index ?? 0
    const line = yaml.slice(0, startIdx).split('\n').length
    const rest = yaml.slice(startIdx + m[0].length)
    const nextRes = rest.search(/^\s{2}[A-Za-z0-9_]+\s*:\s*\n\s{4}Type\s*:/m)
    const block = nextRes >= 0 ? rest.slice(0, nextRes) : rest

    if (kind === 'Bucket') {
      if (/AccessControl\s*:\s*(PublicRead|PublicReadWrite|AuthenticatedRead)/i.test(block)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-001',
            severity: 'critical',
            category: 'security',
            resource: logicalId,
            file,
            line,
            title: 'CloudFormation S3 bucket defines public AccessControl',
            detail: `Resource ${logicalId} sets a public AccessControl ACL.`,
            remediation: 'Remove public AccessControl and enforce PublicAccessBlockConfiguration.',
          }),
        )
      }
      if (!/PublicAccessBlockConfiguration/i.test(block)) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-002',
            severity: 'high',
            category: 'security',
            resource: logicalId,
            file,
            line,
            title: 'CloudFormation S3 bucket missing PublicAccessBlockConfiguration',
            detail: `Resource ${logicalId} does not define PublicAccessBlockConfiguration.`,
            remediation: 'Add PublicAccessBlockConfiguration with all 4 booleans true.',
          }),
        )
      }
      if (/StorageClass\s*:\s*(STANDARD_IA|ONEZONE_IA|GLACIER_IR)/i.test(block)) {
        const minSizeMatch = /ObjectSizeGreaterThan\s*:\s*(\d+)/i.exec(block)
        const minSize = minSizeMatch ? Number(minSizeMatch[1]) : 0
        if (minSize < 131072) {
          findings.push(
            makeFinding({
              ruleId: 'SAGENT-COST-001',
              severity: 'high',
              category: 'cost',
              resource: logicalId,
              file,
              line,
              title: 'CloudFormation Lifecycle 128 KiB IA/Glacier-IR billing trap',
              detail: `Resource ${logicalId} transitions objects to STANDARD_IA/ONEZONE_IA/GLACIER_IR without ObjectSizeGreaterThan >= 131072.`,
              remediation: 'Add ObjectSizeGreaterThan: 131072 to Lifecycle Rule.',
            }),
          )
        }
      }
    } else if (kind === 'BucketPolicy') {
      const hasAllow =
        /Effect\s*:\s*['"]?Allow['"]?/i.test(block) || !/Effect\s*:\s*['"]?Deny['"]?/i.test(block)
      if (
        hasAllow &&
        /Principal\s*:\s*['"]?\*['"]?/i.test(block) &&
        !/Condition\s*:/i.test(block)
      ) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-SEC-004',
            severity: 'critical',
            category: 'security',
            resource: logicalId,
            file,
            line,
            title: 'CloudFormation S3 BucketPolicy has unconditioned wildcard Principal "*"',
            detail: `Resource ${logicalId} allows Principal "*" with no Condition.`,
            remediation: 'Restrict Principal or add aws:SourceArn / aws:SourceVpce condition.',
          }),
        )
      }
    }
  }
  return count
}

function auditRawTextFallback(content: string, file: string, findings: IacFinding[]): number {
  if (/"Principal"\s*:\s*"\*"/.test(content) && !/"Condition"/.test(content)) {
    findings.push(
      makeFinding({
        ruleId: 'SAGENT-SEC-004',
        severity: 'critical',
        category: 'security',
        resource: file,
        file,
        title: 'Unconditioned wildcard Principal "*" detected in policy JSON',
        detail: `${file} grants permissions to "*" without conditions.`,
        remediation: 'Restrict Principal or add strict IAM conditions.',
      }),
    )
    return 1
  }
  return 0
}

// ---------------------------------------------------------------------------
// Shared Policy & Lifecycle Auditors
// ---------------------------------------------------------------------------

function auditPolicyJsonString(
  rawPolicy: unknown,
  resource: string,
  file: string,
  findings: IacFinding[],
): void {
  let doc: Record<string, unknown> | null = null
  if (typeof rawPolicy === 'string') {
    try {
      doc = JSON.parse(rawPolicy) as Record<string, unknown>
    } catch {
      return
    }
  } else if (rawPolicy && typeof rawPolicy === 'object') {
    doc = rawPolicy as Record<string, unknown>
  }
  if (!doc) return

  const stmts = Array.isArray(doc.Statement) ? doc.Statement : doc.Statement ? [doc.Statement] : []

  for (const s of stmts) {
    if (!s || typeof s !== 'object') continue
    const stmt = s as Record<string, unknown>
    if (String(stmt.Effect ?? '').toLowerCase() !== 'allow') continue

    const principal = stmt.Principal
    const hasCondition =
      stmt.Condition && typeof stmt.Condition === 'object' && Object.keys(stmt.Condition).length > 0
    const isWildcardPrincipal =
      principal === '*' ||
      (typeof principal === 'object' &&
        principal !== null &&
        ((principal as { AWS?: unknown }).AWS === '*' ||
          (Array.isArray((principal as { AWS?: unknown }).AWS) &&
            (principal as { AWS: unknown[] }).AWS.includes('*'))))

    if (isWildcardPrincipal && !hasCondition) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-SEC-004',
          severity: 'critical',
          category: 'security',
          resource,
          file,
          title: `Unconditioned Allow for Principal "*" in bucket policy (${String(stmt.Sid ?? 'unnamed')})`,
          detail: `Policy statement allows ${JSON.stringify(stmt.Action)} to everyone without Condition constraints.`,
          remediation:
            'Replace Principal "*" with specific IAM/CloudFront OAC principals and require aws:SourceArn / aws:SourceVpce.',
        }),
      )
    }

    // CloudFront / Service Principal without aws:SourceArn confused deputy check
    const servicePrincipal =
      typeof principal === 'object' && principal !== null
        ? (principal as { Service?: unknown }).Service
        : undefined
    if (servicePrincipal && !hasCondition) {
      findings.push(
        makeFinding({
          ruleId: 'SAGENT-SEC-005',
          severity: 'high',
          category: 'security',
          resource,
          file,
          title: `Service principal (${JSON.stringify(servicePrincipal)}) missing aws:SourceArn confused-deputy guard`,
          detail: `Allowing AWS service principal without Condition aws:SourceArn/aws:SourceAccount enables cross-account confused deputy access.`,
          remediation:
            'Add Condition: { StringEquals: { "AWS:SourceArn": "<distribution-or-account-arn>" } }.',
        }),
      )
    }
  }
}

function auditLifecycleRules(
  rules: Array<Record<string, unknown>>,
  resource: string,
  file: string,
  findings: IacFinding[],
): void {
  let hasMpuAbort = false
  for (const r of rules) {
    const status = String(r.status ?? r.Status ?? 'Enabled').toLowerCase()
    if (status === 'disabled') continue
    if (r.abort_incomplete_multipart_upload || r.AbortIncompleteMultipartUpload) {
      hasMpuAbort = true
    }

    const transitions = [
      ...(Array.isArray(r.transition) ? r.transition : []),
      ...(Array.isArray(r.Transitions) ? r.Transitions : []),
    ] as Array<Record<string, unknown>>

    const filterObj = Array.isArray(r.filter)
      ? (r.filter[0] as Record<string, unknown> | undefined)
      : (r.filter as Record<string, unknown> | undefined)
    const andObj = Array.isArray(filterObj?.and)
      ? (filterObj.and[0] as Record<string, unknown> | undefined)
      : ((filterObj?.and ?? filterObj?.And) as Record<string, unknown> | undefined)
    const minSize = Number(
      filterObj?.object_size_greater_than ??
        andObj?.object_size_greater_than ??
        andObj?.ObjectSizeGreaterThan ??
        r.ObjectSizeGreaterThan ??
        0,
    )

    for (const tr of transitions) {
      const cls = String(tr.storage_class ?? tr.StorageClass ?? '').toUpperCase()
      const days = Number(tr.days ?? tr.TransitionInDays ?? 0)
      if (['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'].includes(cls) && minSize < 131072) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-COST-001',
            severity: 'high',
            category: 'cost',
            resource,
            file,
            title: `Lifecycle rule "${String(r.id ?? r.Id ?? 'unnamed')}" triggers 128 KiB ${cls} billing trap`,
            detail: `Transitions all objects to ${cls} after ${days}d without ObjectSizeGreaterThan >= 131072 (128 KiB). Small files pay 128 KiB minimum charge + transition API fee.`,
            remediation: 'Add object_size_greater_than = 131072 (128 KiB) filter to the rule.',
            fixPatch: `filter {\n  object_size_greater_than = 131072\n}`,
          }),
        )
      }
      if ((cls === 'STANDARD_IA' || cls === 'ONEZONE_IA') && days > 0 && days < 30) {
        findings.push(
          makeFinding({
            ruleId: 'SAGENT-COST-003',
            severity: 'medium',
            category: 'cost',
            resource,
            file,
            title: `Invalid/premature transition to ${cls} at ${days} days (< 30d S3 minimum)`,
            detail: `AWS S3 requires objects to remain at least 30 days in STANDARD before transitioning to ${cls}.`,
            remediation: 'Set transition days >= 30.',
          }),
        )
      }
    }
  }

  if (!hasMpuAbort) {
    findings.push(
      makeFinding({
        ruleId: 'SAGENT-COST-002',
        severity: 'medium',
        category: 'cost',
        resource,
        file,
        title: 'Lifecycle configuration lacks AbortIncompleteMultipartUpload rule',
        detail: `Resource ${resource} has active lifecycle rules but no incomplete multipart cleanup.`,
        remediation: 'Add an AbortIncompleteMultipartUpload rule with DaysAfterInitiation = 7.',
      }),
    )
  }
}

// ---------------------------------------------------------------------------
// Formatters: Markdown PR Comment & SARIF 2.1.0
// ---------------------------------------------------------------------------

export function formatIacReviewMarkdown(report: IacReviewReport): string {
  const icon = report.summary.passed ? 'PASS' : 'BLOCKED'
  const lines = [
    `## Storage Agent Shift-Left IaC Review — \`${icon}\` (Score: ${report.summary.score}/100)`,
    '',
    `- **Format**: \`${report.format}\` | **Files**: ${report.scannedFiles} | **Resources**: ${report.resourcesAnalyzed}`,
    `- **Findings**: ${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.medium} medium, ${report.summary.low} low`,
    '',
  ]

  if (report.findings.length === 0) {
    lines.push('No storage security, lifecycle cost-trap, or compliance issues detected.')
    return lines.join('\n')
  }

  lines.push('| Severity | Rule | Resource | Issue |')
  lines.push('| :--- | :--- | :--- | :--- |')
  for (const f of report.findings) {
    lines.push(
      `| **${f.severity.toUpperCase()}** | \`${f.ruleId}\` | \`${f.resource}\` | ${f.title} |`,
    )
  }

  lines.push('', '### Remediation Details')
  for (const f of report.findings) {
    lines.push(
      '',
      `#### [${f.severity.toUpperCase()}] ${f.ruleId} — ${f.title}`,
      `- **Resource**: \`${f.resource}\`${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}`,
      `- **Why**: ${f.detail}`,
      `- **Fix**: ${f.remediation}`,
    )
    if (f.fixPatch) {
      lines.push('', '```hcl', f.fixPatch, '```')
    }
  }
  return lines.join('\n')
}

export function formatIacReviewSarif(report: IacReviewReport): Record<string, unknown> {
  const rulesMap = new Map<string, Record<string, unknown>>()
  for (const f of report.findings) {
    if (!rulesMap.has(f.ruleId)) {
      rulesMap.set(f.ruleId, {
        id: f.ruleId,
        name: f.ruleId,
        shortDescription: { text: f.title },
        fullDescription: { text: f.remediation },
        properties: { category: f.category, severity: f.severity },
      })
    }
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Storage Agent (sagent ci review)',
            version: '52.0.0',
            informationUri: 'https://github.com/hxddh/storage-agent-workbench',
            rules: [...rulesMap.values()],
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level:
            f.severity === 'critical' || f.severity === 'high'
              ? 'error'
              : f.severity === 'medium'
                ? 'warning'
                : 'note',
          message: { text: `${f.title} — ${f.detail} Remediation: ${f.remediation}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file || f.resource },
                region: { startLine: f.line ?? 1 },
              },
            },
          ],
        })),
      },
    ],
  }
}

function makeFinding(input: Omit<IacFinding, 'id'>): IacFinding {
  return {
    id: `${input.ruleId}-${sanitizeId(input.resource)}`,
    ...input,
  }
}

function sanitizeId(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
}

function extractBraceBlock(src: string, openBraceIdx: number): string {
  let depth = 0
  let inString = false
  for (let i = openBraceIdx; i < src.length; i++) {
    const ch = src[i]!
    if (ch === '"' && src[i - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(openBraceIdx + 1, i)
    }
  }
  return src.slice(openBraceIdx + 1)
}
