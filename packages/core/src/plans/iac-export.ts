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

export function exportChangePlanAsIac(plan: ChangePlan, format: IacFormat): IacExportResult {
  const warnings: string[] = []
  const blocks: string[] =
    format === 'terraform'
      ? [
          `# Storage Agent v2 — Terraform HCL Patch`,
          `# Plan: ${plan.title} (${plan.id})`,
          `# Account: ${plan.accountName}`,
          `# Summary: ${plan.summary}`,
          '',
        ]
      : [
          `# Storage Agent v2 — AWS CloudFormation YAML Patch`,
          `# Plan: ${plan.title} (${plan.id})`,
          `# Account: ${plan.accountName}`,
          `# Summary: ${plan.summary}`,
          `AWSTemplateFormatVersion: '2010-09-09'`,
          `Description: ${JSON.stringify(plan.title)}`,
          `Resources:`,
        ]

  for (const step of plan.steps) {
    if (format === 'terraform') {
      blocks.push(renderTerraformStep(step, warnings))
    } else {
      blocks.push(renderCloudFormationStep(step, warnings))
    }
  }

  return {
    planId: plan.id,
    format,
    filename:
      format === 'terraform'
        ? `sagent-plan-${plan.id.slice(0, 8)}.tf`
        : `sagent-plan-${plan.id.slice(0, 8)}.cfn.yaml`,
    content: `${blocks.join('\n').trimEnd()}\n`,
    warnings,
  }
}

function renderTerraformStep(step: ChangeStep, warnings: string[]): string {
  const opKey = `${step.service}:${step.operation}`
  const bucket = String(step.input.Bucket ?? 'target-bucket')
  const id = tfIdent(bucket)

  switch (opKey) {
    case 's3:PutPublicAccessBlock': {
      const cfg = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, unknown>
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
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
      const formatted =
        typeof rawPol === 'string'
          ? formatJsonPretty(rawPol)
          : JSON.stringify(rawPol ?? {}, null, 2)
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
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
      return [
        `# Step ${step.index + 1}: ${step.reason}`,
        `resource "aws_s3_bucket_server_side_encryption_configuration" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  rule {`,
        `    bucket_key_enabled = ${Boolean(rules?.BucketKeyEnabled ?? true)}`,
        `    apply_server_side_encryption_by_default {`,
        `      sse_algorithm = ${JSON.stringify(sse?.SSEAlgorithm ?? 'AES256')}`,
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
        `resource "aws_s3_bucket_ownership_controls" "${id}" {`,
        `  bucket = ${JSON.stringify(bucket)}`,
        `  rule {`,
        `    object_ownership = ${JSON.stringify(ownership)}`,
        `  }`,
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
    case 's3:PutPublicAccessBlock': {
      const cfg = (step.input.PublicAccessBlockConfiguration ?? {}) as Record<string, unknown>
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  ${logical}Bucket:`,
        `    Type: AWS::S3::Bucket`,
        `    Properties:`,
        `      BucketName: ${JSON.stringify(bucket)}`,
        `      PublicAccessBlockConfiguration:`,
        `        BlockPublicAcls: ${Boolean(cfg.BlockPublicAcls)}`,
        `        IgnorePublicAcls: ${Boolean(cfg.IgnorePublicAcls)}`,
        `        BlockPublicPolicy: ${Boolean(cfg.BlockPublicPolicy)}`,
        `        RestrictPublicBuckets: ${Boolean(cfg.RestrictPublicBuckets)}`,
        '',
      ].join('\n')
    }

    case 's3:PutBucketPolicy': {
      const rawPol = step.input.Policy
      const formatted =
        typeof rawPol === 'string'
          ? formatJsonPretty(rawPol)
          : JSON.stringify(rawPol ?? {}, null, 2)
      const indented = formatted
        .split('\n')
        .map((l) => `        ${l}`)
        .join('\n')
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  ${logical}BucketPolicy:`,
        `    Type: AWS::S3::BucketPolicy`,
        `    Properties:`,
        `      Bucket: ${JSON.stringify(bucket)}`,
        `      PolicyDocument: |`,
        indented,
        '',
      ].join('\n')
    }

    case 's3:DeleteBucketPolicy':
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  # Remove AWS::S3::BucketPolicy resource targeting "${bucket}" from your CloudFormation stack.`,
        '',
      ].join('\n')

    case 's3:PutBucketVersioning': {
      const status = String(
        (step.input.VersioningConfiguration as { Status?: string } | undefined)?.Status ??
          'Enabled',
      )
      return [
        `  # Step ${step.index + 1}: ${step.reason}`,
        `  ${logical}VersioningPatch:`,
        `    Type: AWS::S3::Bucket`,
        `    Properties:`,
        `      BucketName: ${JSON.stringify(bucket)}`,
        `      VersioningConfiguration:`,
        `        Status: ${status}`,
        '',
      ].join('\n')
    }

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

function formatJsonPretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}
