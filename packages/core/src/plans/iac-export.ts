/**
 * IaC Patch Exporter for L2 Control-Plane Change Plans.
 *
 * For organizations managing buckets via Infrastructure-as-Code (Terraform or
 * AWS CloudFormation), operators can export any reviewed L2 Change Plan as a
 * clean, PR-ready Terraform HCL or CloudFormation YAML patch instead of (or
 * alongside) mutating the live bucket directly.
 */
import type { ChangePlan, ChangeStep } from '../types.js'

export type IacFormat = 'terraform' | 'cloudformation'

export interface IacExportResult {
  planId: string
  format: IacFormat
  filename: string
  content: string
  warnings: string[]
}

function tfIdent(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'bucket'
  )
}

function cfnIdent(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join('') || 'Bucket'
  )
}

export interface GitOpsPrBundle {
  planId: string
  branchName: string
  commitMessage: string
  prTitle: string
  prBody: string
  files: Array<{ path: string; content: string }>
  warnings: string[]
}

export function exportChangePlanAsIac(
  plan: ChangePlan,
  format: IacFormat,
  options: { includeImports?: boolean } = {},
): IacExportResult {
  const includeImports = options.includeImports !== false
  const warnings: string[] = []

  if (format === 'terraform') {
    const blocks: string[] = [
      `# Storage Agent v52 — Terraform HCL Patch (with Terraform 1.5+ import blocks)`,
      `# Plan: ${plan.title} (${plan.id})`,
      `# Account: ${plan.accountName}`,
      `# Summary: ${plan.summary}`,
      '',
    ]
    for (const step of plan.steps) {
      blocks.push(renderTerraformStep(step, warnings, includeImports))
    }
    return {
      planId: plan.id,
      format,
      filename: `sagent-plan-${plan.id.slice(0, 8)}.tf`,
      content: `${blocks.join('\n').trimEnd()}\n`,
      warnings,
    }
  }

  const blocks: string[] = [
    `# Storage Agent v52 — AWS CloudFormation YAML Patch`,
    `# Plan: ${plan.title} (${plan.id})`,
    `# Account: ${plan.accountName}`,
    `# Summary: ${plan.summary}`,
    `AWSTemplateFormatVersion: '2010-09-09'`,
    `Description: ${JSON.stringify(plan.title)}`,
    `Resources:`,
  ]

  // Merge bucket-level AWS::S3::Bucket properties per bucket so multi-step plans never emit duplicate logical IDs
  const bucketProps = new Map<string, { comments: string[]; props: Record<string, unknown> }>()
  const standaloneSteps: ChangeStep[] = []

  for (const step of plan.steps) {
    const opKey = `${step.service}:${step.operation}`
    const bucket = String(step.input.Bucket ?? 'target-bucket')
    if (
      opKey === 's3:PutPublicAccessBlock' ||
      opKey === 's3:PutBucketVersioning' ||
      opKey === 's3:PutBucketEncryption' ||
      opKey === 's3:PutBucketOwnershipControls'
    ) {
      const entry = bucketProps.get(bucket) ?? {
        comments: [],
        props: { BucketName: bucket },
      }
      entry.comments.push(`Step ${step.index + 1}: ${step.reason}`)
      if (opKey === 's3:PutPublicAccessBlock') {
        const cfg = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, unknown>
        entry.props.PublicAccessBlockConfiguration = {
          BlockPublicAcls: Boolean(cfg.BlockPublicAcls),
          IgnorePublicAcls: Boolean(cfg.IgnorePublicAcls),
          BlockPublicPolicy: Boolean(cfg.BlockPublicPolicy),
          RestrictPublicBuckets: Boolean(cfg.RestrictPublicBuckets),
        }
      } else if (opKey === 's3:PutBucketVersioning') {
        const status = String(
          (step.input.VersioningConfiguration as { Status?: string } | undefined)?.Status ??
            'Enabled',
        )
        entry.props.VersioningConfiguration = { Status: status }
      } else if (opKey === 's3:PutBucketEncryption') {
        const rule = (
          step.input.ServerSideEncryptionConfiguration as {
            Rules?: Array<{
              ApplyServerSideEncryptionByDefault?: {
                SSEAlgorithm?: string
                KMSMasterKeyID?: string
              }
              BucketKeyEnabled?: boolean
            }>
          }
        )?.Rules?.[0]
        const sse = rule?.ApplyServerSideEncryptionByDefault
        const algo = sse?.SSEAlgorithm ?? 'AES256'
        entry.props.BucketEncryption = {
          ServerSideEncryptionConfiguration: [
            {
              ...(algo === 'aws:kms'
                ? { BucketKeyEnabled: Boolean(rule?.BucketKeyEnabled ?? true) }
                : {}),
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: algo,
                ...(sse?.KMSMasterKeyID ? { KMSMasterKeyID: sse.KMSMasterKeyID } : {}),
              },
            },
          ],
        }
      } else if (opKey === 's3:PutBucketOwnershipControls') {
        const ownership =
          (
            step.input.OwnershipControls as {
              Rules?: Array<{ ObjectOwnership?: string }>
            }
          )?.Rules?.[0]?.ObjectOwnership ?? 'BucketOwnerEnforced'
        entry.props.OwnershipControls = { Rules: [{ ObjectOwnership: ownership }] }
      }
      bucketProps.set(bucket, entry)
    } else {
      standaloneSteps.push(step)
    }
  }

  for (const [bucket, entry] of bucketProps) {
    const logical = cfnIdent(bucket)
    for (const c of entry.comments) blocks.push(`  # ${c}`)
    blocks.push(`  ${logical}Bucket:`)
    blocks.push(`    Type: AWS::S3::Bucket`)
    blocks.push(`    Properties:`)
    blocks.push(renderYamlValue(entry.props, 6))
    blocks.push('')
  }

  for (const step of standaloneSteps) {
    blocks.push(renderCloudFormationStep(step, warnings))
  }

  return {
    planId: plan.id,
    format,
    filename: `sagent-plan-${plan.id.slice(0, 8)}.cfn.yaml`,
    content: `${blocks.join('\n').trimEnd()}\n`,
    warnings,
  }
}

/** Build a complete GitOps Pull Request bundle (branch, commit, PR markdown, IaC files). */
export function buildGitOpsPrBundle(
  plan: ChangePlan,
  format: IacFormat = 'terraform',
): GitOpsPrBundle {
  const iac = exportChangePlanAsIac(plan, format, { includeImports: true })
  const shortId = plan.id.slice(0, 8)
  const slug = tfIdent(plan.title).slice(0, 32)
  const branchName = `sagent/l2-${shortId}-${slug}`
  const dir = 'infra/storage-agent'
  const stepLines = plan.steps
    .map(
      (s) =>
        `- **Step ${s.index + 1}** (\`${s.service}:${s.operation}\` on \`${String(s.input.Bucket ?? 'account')}\`): ${s.reason}`,
    )
    .join('\n')

  const prBody = [
    `## Storage Agent L2 Remediation Plan`,
    `- **Plan ID**: \`${plan.id}\``,
    `- **Account**: \`${plan.accountName}\``,
    `- **Summary**: ${plan.summary}`,
    `- **Dual-Approval Required**: ${plan.requireDualApproval ? 'Yes' : 'No'}`,
    '',
    `### Proposed Changes`,
    stepLines,
    '',
    `> Generated by Storage Agent v52 GitOps exporter. Run \`terraform plan\` in CI to verify zero unintended drift before merging.`,
  ].join('\n')

  return {
    planId: plan.id,
    branchName,
    commitMessage: `chore(storage): ${plan.title} (${shortId})`,
    prTitle: `[Storage Agent] ${plan.title}`,
    prBody,
    files: [
      { path: `${dir}/${iac.filename}`, content: iac.content },
      { path: `${dir}/sagent-plan-${shortId}.md`, content: `${prBody}\n` },
    ],
    warnings: iac.warnings,
  }
}

function tfImportBlock(resourceAddr: string, importId: string, includeImports: boolean): string[] {
  if (!includeImports) return []
  return [`import {`, `  to = ${resourceAddr}`, `  id = ${JSON.stringify(importId)}`, `}`, '']
}

function escapeTfHeredoc(raw: string): string {
  return raw.replaceAll('${', '$${').replaceAll('%{', '%%{')
}

function renderTerraformStep(
  step: ChangeStep,
  warnings: string[],
  includeImports: boolean,
): string {
  const opKey = `${step.service}:${step.operation}`
  const bucket = String(step.input.Bucket ?? 'target-bucket')
  const id = tfIdent(bucket)

  switch (opKey) {
    case 's3:PutPublicAccessBlock': {
      const cfg = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, unknown>
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`aws_s3_bucket_public_access_block.${id}`, bucket, includeImports),
        `resource "aws_s3_bucket_public_access_block" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        '',
        `  block_public_acls       = ${Boolean(cfg.BlockPublicAcls)}`,
        `  ignore_public_acls      = ${Boolean(cfg.IgnorePublicAcls)}`,
        `  block_public_policy     = ${Boolean(cfg.BlockPublicPolicy)}`,
        `  restrict_public_buckets = ${Boolean(cfg.RestrictPublicBuckets)}`,
        `}`,
        '',
      ].join('\n')
    }

    case 's3:PutBucketPolicy': {
      const rawPol = step.input.Policy
      const formatted = escapeTfHeredoc(
        typeof rawPol === 'string'
          ? formatJsonPretty(rawPol)
          : JSON.stringify(rawPol ?? {}, null, 2),
      )
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`aws_s3_bucket_policy.${id}`, bucket, includeImports),
        `resource "aws_s3_bucket_policy" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  policy = <<-EOF`,
        formatted,
        `  EOF`,
        `}`,
        '',
      ].join('\n')
    }

    case 's3:DeleteBucketPolicy':
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        `# Remove any aws_s3_bucket_policy resource targeting "${bucket}" (or run \`terraform state rm\`).`,
        '',
      ].join('\n')

    case 's3:PutBucketVersioning': {
      const status = String(
        (step.input.VersioningConfiguration as { Status?: string } | undefined)?.Status ??
          'Enabled',
      )
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`aws_s3_bucket_versioning.${id}`, bucket, includeImports),
        `resource "aws_s3_bucket_versioning" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  versioning_configuration {`,
        `    status = ${JSON.stringify(status)}`,
        `  }`,
        `}`,
        '',
      ].join('\n')
    }

    case 's3:PutBucketEncryption': {
      const rules = (
        step.input.ServerSideEncryptionConfiguration as {
          Rules?: Array<{
            ApplyServerSideEncryptionByDefault?: {
              SSEAlgorithm?: string
              KMSMasterKeyID?: string
            }
            BucketKeyEnabled?: boolean
          }>
        }
      )?.Rules?.[0]
      const sse = rules?.ApplyServerSideEncryptionByDefault
      const algo = sse?.SSEAlgorithm ?? 'AES256'
      const isKms = algo === 'aws:kms' || algo === 'aws:kms:dsse'
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(
          `aws_s3_bucket_server_side_encryption_configuration.${id}`,
          bucket,
          includeImports,
        ),
        `resource "aws_s3_bucket_server_side_encryption_configuration" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  rule {`,
        ...(isKms ? [`    bucket_key_enabled = ${Boolean(rules?.BucketKeyEnabled ?? true)}`] : []),
        `    apply_server_side_encryption_by_default {`,
        `      sse_algorithm = ${JSON.stringify(algo)}`,
        ...(sse?.KMSMasterKeyID
          ? [`      kms_master_key_id = ${JSON.stringify(sse.KMSMasterKeyID)}`]
          : []),
        `    }`,
        `  }`,
        `}`,
        '',
      ].join('\n')
    }

    case 's3:PutBucketOwnershipControls': {
      const ownership =
        (
          step.input.OwnershipControls as {
            Rules?: Array<{ ObjectOwnership?: string }>
          }
        )?.Rules?.[0]?.ObjectOwnership ?? 'BucketOwnerEnforced'
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`aws_s3_bucket_ownership_controls.${id}`, bucket, includeImports),
        `resource "aws_s3_bucket_ownership_controls" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  rule {`,
        `    object_ownership = ${JSON.stringify(ownership)}`,
        `  }`,
        `}`,
        '',
      ].join('\n')
    }

    case 's3:PutObjectLockConfiguration': {
      const rule = (
        step.input.ObjectLockConfiguration as {
          Rule?: { DefaultRetention?: { Mode?: string; Days?: number; Years?: number } }
        }
      )?.Rule?.DefaultRetention
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`aws_s3_bucket_object_lock_configuration.${id}`, bucket, includeImports),
        `resource "aws_s3_bucket_object_lock_configuration" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        ...(rule
          ? [
              `  rule {`,
              `    default_retention {`,
              `      mode = ${JSON.stringify(rule.Mode ?? 'GOVERNANCE')}`,
              ...(rule.Days ? [`      days = ${rule.Days}`] : []),
              ...(rule.Years ? [`      years = ${rule.Years}`] : []),
              `    }`,
              `  }`,
            ]
          : []),
        `}`,
        '',
      ].join('\n')
    }

    case 's3:PutBucketIntelligentTieringConfiguration': {
      const cfgId = String(step.input.Id ?? 'default')
      const cfg = (step.input.IntelligentTieringConfiguration ?? {}) as {
        Status?: string
        Tierings?: Array<{ AccessTier?: string; Days?: number }>
      }
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(
          `aws_s3_bucket_intelligent_tiering_configuration.${id}_${tfIdent(cfgId)}`,
          `${bucket}:${cfgId}`,
          includeImports,
        ),
        `resource "aws_s3_bucket_intelligent_tiering_configuration" "${id}_${tfIdent(cfgId)}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  name   = ${JSON.stringify(cfgId)}`,
        `  status = ${JSON.stringify(cfg.Status ?? 'Enabled')}`,
        ...(cfg.Tierings ?? []).flatMap((t) => [
          `  tiering {`,
          `    access_tier = ${JSON.stringify(t.AccessTier ?? 'ARCHIVE_ACCESS')}`,
          `    days        = ${Number(t.Days ?? 90)}`,
          `  }`,
        ]),
        `}`,
        '',
      ].join('\n')
    }

    case 'gcs:PatchBucketSecurity': {
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        ...tfImportBlock(`google_storage_bucket.${id}`, bucket, includeImports),
        `resource "google_storage_bucket" "${id}" {`,
        `  name                        = ${JSON.stringify(bucket)}`,
        `  public_access_prevention    = ${JSON.stringify(String(step.input.publicAccessPrevention ?? 'enforced'))}`,
        `  uniform_bucket_level_access = ${Boolean(step.input.uniformBucketLevelAccess ?? true)}`,
        `}`,
        '',
      ].join('\n')
    }

    case 'r2:SetR2DevPublicAccess': {
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        `resource "cloudflare_r2_managed_domain" "${id}" {`,
        `  account_id  = ${JSON.stringify(String(step.input.tenantId ?? 'YOUR_CF_ACCOUNT_ID'))}`,
        `  bucket_name = ${JSON.stringify(bucket)}`,
        `  enabled     = ${Boolean(step.input.enabled)}`,
        `}`,
        '',
      ].join('\n')
    }

    case 'azure:SetContainerPublicAccess': {
      const access = String(step.input.publicAccess ?? 'none')
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        `resource "azurerm_storage_container" "${id}" {`,
        `  name                  = ${JSON.stringify(bucket)}`,
        `  container_access_type = ${JSON.stringify(access === 'none' ? 'private' : access)}`,
        `}`,
        '',
      ].join('\n')
    }

    default:
      warnings.push(`Step ${step.index + 1} (${opKey}) emitted as commented Terraform guidance.`)
      return [
        `# Step ${step.index + 1}: ${opKey} on "${bucket}" — ${step.reason}`,
        `# Input payload: ${JSON.stringify(step.input)}`,
        '',
      ].join('\n')
  }
}

function renderCloudFormationStep(step: ChangeStep, warnings: string[]): string {
  const opKey = `${step.service}:${step.operation}`
  const bucket = String(step.input.Bucket ?? 'target-bucket')
  const logical = cfnIdent(bucket)

  switch (opKey) {
    case 's3:PutBucketPolicy': {
      const rawPol = step.input.Policy
      let polObj: unknown = {}
      if (typeof rawPol === 'string') {
        try {
          polObj = JSON.parse(rawPol)
        } catch {
          polObj = rawPol
        }
      } else if (rawPol && typeof rawPol === 'object') {
        polObj = rawPol
      }
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  ${logical}BucketPolicy:`,
        `    Type: AWS::S3::BucketPolicy`,
        `    Properties:`,
        `      Bucket: ${JSON.stringify(bucket)}`,
        `      PolicyDocument:`,
        renderYamlValue(polObj, 8),
        '',
      ].join('\n')
    }

    case 's3:DeleteBucketPolicy':
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  # Remove AWS::S3::BucketPolicy resource targeting "${bucket}" from your CloudFormation stack.`,
        '',
      ].join('\n')

    default:
      warnings.push(
        `Step ${step.index + 1} (${opKey}) emitted as commented CloudFormation guidance.`,
      )
      return [
        `  # Step ${step.index + 1}: ${opKey} on "${bucket}" — ${step.reason}`,
        `  # Input payload: ${JSON.stringify(step.input)}`,
        '',
      ].join('\n')
  }
}

function renderYamlValue(val: unknown, indent: number): string {
  const pad = ' '.repeat(indent)
  if (val === null || val === undefined) return `${pad}null`
  if (typeof val === 'boolean' || typeof val === 'number') return `${pad}${String(val)}`
  if (typeof val === 'string') return `${pad}${JSON.stringify(val)}`
  if (Array.isArray(val)) {
    if (val.length === 0) return `${pad}[]`
    return val
      .map((item) => {
        if (item !== null && typeof item === 'object') {
          const nested = renderYamlValue(item, indent + 2)
          return `${pad}- ${nested.slice(indent + 2)}`
        }
        return `${pad}- ${renderYamlValue(item, 0)}`
      })
      .join('\n')
  }
  const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return `${pad}{}`
  return entries
    .map(([k, v]) => {
      const safeKey = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k)
      if (v !== null && typeof v === 'object') {
        const isEmpty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0
        if (isEmpty) return `${pad}${safeKey}: ${Array.isArray(v) ? '[]' : '{}'}`
        return `${pad}${safeKey}:\n${renderYamlValue(v, indent + 2)}`
      }
      return `${pad}${safeKey}: ${renderYamlValue(v, 0)}`
    })
    .join('\n')
}

function formatJsonPretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}
