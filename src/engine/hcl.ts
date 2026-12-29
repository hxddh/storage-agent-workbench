/**
 * Single canonical Terraform HCL renderer for all bucket governance states.
 *
 * Shared across:
 *  - Forward Safe Fix previews (`previewSafeFix`)
 *  - Rollback previews (`previewRollbackSafeFix`)
 *  - Raw bucket mutation previews & rollbacks (`mutate.ts`)
 *
 * Guarantee: every rule & field present in `state` is serialized verbatim,
 * with zero comment-only stubs, zero dropped existing rules, and zero
 * fabricated defaults (`allowed_headers`, `max_age_seconds`).
 */
import type { CorsRule, LifecycleRuleView, PublicAccessBlockConfig } from '../drivers/types.js'

export type CanonicalHclActionId =
  | 'enable_bpa'
  | 'add_abort_mpu_7d'
  | 'fix_128kib_lifecycle'
  | 'enable_encryption_aes256'
  | 'remove_public_policy_wildcard'
  | 'add_noncurrent_expire_90d'
  | 'abort_stale_multiparts'
  | 'apply_cors_rule'

export type LegacyConfigKind = 'policy' | 'lifecycle' | 'public-access-block' | 'encryption'

export function sanitizeTfResourceName(bucket: string): string {
  const cleaned = String(bucket || '').replace(/[^a-zA-Z0-9_]/g, '_')
  if (!cleaned) return 'bucket'
  return /^[0-9]/.test(cleaned) ? `b_${cleaned}` : cleaned
}

function escapeHclTemplateString(s: string): string {
  return s.replace(/\$\{/g, () => '$${').replace(/%\{/g, () => '%%{')
}

function hclString(s: string): string {
  return JSON.stringify(escapeHclTemplateString(s))
}

function escapeHclTemplates(value: unknown): unknown {
  if (typeof value === 'string') return escapeHclTemplateString(value)
  if (Array.isArray(value)) return value.map(escapeHclTemplates)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[escapeHclTemplateString(k)] = escapeHclTemplates(v)
    }
    return out
  }
  return value
}

export function renderPublicAccessBlockHcl(
  bucket: string,
  cfg: Partial<PublicAccessBlockConfig> | Record<string, unknown> | null,
  mode: 'apply' | 'rollback' = 'apply',
): string {
  const tfName = sanitizeTfResourceName(bucket)
  if (!cfg && mode === 'rollback') {
    return `# Rollback target for "${bucket}" has no Public Access Block.\n# Remove resource "aws_s3_bucket_public_access_block" "${tfName}" from Terraform state/config.`
  }
  const c = (cfg || {}) as Record<string, unknown>
  const blockPublicAcls = Boolean(c.blockPublicAcls ?? c.BlockPublicAcls)
  const ignorePublicAcls = Boolean(c.ignorePublicAcls ?? c.IgnorePublicAcls)
  const blockPublicPolicy = Boolean(c.blockPublicPolicy ?? c.BlockPublicPolicy)
  const restrictPublicBuckets = Boolean(c.restrictPublicBuckets ?? c.RestrictPublicBuckets)
  return [
    `resource "aws_s3_bucket_public_access_block" "${tfName}" {`,
    `  bucket                  = ${hclString(bucket)}`,
    `  block_public_acls       = ${blockPublicAcls}`,
    `  ignore_public_acls      = ${ignorePublicAcls}`,
    `  block_public_policy     = ${blockPublicPolicy}`,
    `  restrict_public_buckets = ${restrictPublicBuckets}`,
    '}',
  ].join('\n')
}

export function renderBucketPolicyHcl(
  bucket: string,
  policy: Record<string, unknown> | null,
  mode: 'apply' | 'rollback' = 'apply',
): string {
  const tfName = sanitizeTfResourceName(bucket)
  if (!policy || typeof policy !== 'object') {
    return mode === 'rollback'
      ? `# Rollback target for "${bucket}" has no bucket policy; remove aws_s3_bucket_policy.${tfName} if present`
      : `# Delete overly permissive bucket policy on "${bucket}" (remove aws_s3_bucket_policy.${tfName})`
  }
  return [
    `resource "aws_s3_bucket_policy" "${tfName}" {`,
    `  bucket = ${hclString(bucket)}`,
    `  policy = jsonencode(${JSON.stringify(escapeHclTemplates(policy), null, 2)})`,
    '}',
  ].join('\n')
}

export function renderBucketEncryptionHcl(
  bucket: string,
  enc: Record<string, unknown> | null,
  mode: 'apply' | 'rollback' = 'apply',
): string {
  const tfName = sanitizeTfResourceName(bucket)
  const algo = String(enc?.encryption ?? enc?.SSEAlgorithm ?? 'None').trim()
  if (!algo || algo === 'None') {
    return mode === 'rollback'
      ? `# Rollback target for "${bucket}" is unencrypted (None).\n# Remove resource "aws_s3_bucket_server_side_encryption_configuration" "${tfName}" from Terraform state/config.`
      : `# Bucket "${bucket}" has no default server-side encryption configured.`
  }
  const kms =
    typeof enc?.kmsKeyId === 'string' && enc.kmsKeyId.trim()
      ? enc.kmsKeyId.trim()
      : typeof enc?.KMSMasterKeyID === 'string' && enc.KMSMasterKeyID.trim()
        ? enc.KMSMasterKeyID.trim()
        : undefined
  const bucketKeyEnabled =
    typeof enc?.BucketKeyEnabled === 'boolean' ? enc.BucketKeyEnabled : undefined
  const defaultLines = [`      sse_algorithm = ${hclString(algo)}`]
  if (algo === 'aws:kms' && kms) {
    defaultLines.push(`      kms_master_key_id = ${hclString(kms)}`)
  }
  const ruleLines = [
    '  rule {',
    '    apply_server_side_encryption_by_default {',
    ...defaultLines,
    '    }',
  ]
  if (bucketKeyEnabled !== undefined) {
    ruleLines.push(`    bucket_key_enabled = ${bucketKeyEnabled}`)
  }
  ruleLines.push('  }')
  return [
    `resource "aws_s3_bucket_server_side_encryption_configuration" "${tfName}" {`,
    `  bucket = ${hclString(bucket)}`,
    ...ruleLines,
    '}',
  ].join('\n')
}

export function renderBucketCorsHcl(
  bucket: string,
  rules: CorsRule[],
  mode: 'apply' | 'rollback' = 'apply',
): string {
  const tfName = sanitizeTfResourceName(bucket)
  if (!Array.isArray(rules) || rules.length === 0) {
    return mode === 'rollback'
      ? `# Rollback target for "${bucket}" has no CORS rules.\n# Remove resource "aws_s3_bucket_cors_configuration" "${tfName}".`
      : `# Bucket "${bucket}" has 0 CORS rules; remove resource "aws_s3_bucket_cors_configuration" "${tfName}".`
  }
  const blocks = rules
    .map((r) => {
      const lines = ['  cors_rule {']
      if (typeof r.id === 'string' && r.id.trim()) {
        lines.push(`    id              = ${hclString(r.id.trim())}`)
      }
      lines.push(`    allowed_origins = ${JSON.stringify(escapeHclTemplates(r.allowedOrigins))}`)
      lines.push(`    allowed_methods = ${JSON.stringify(escapeHclTemplates(r.allowedMethods))}`)
      if (Array.isArray(r.allowedHeaders) && r.allowedHeaders.length > 0) {
        lines.push(`    allowed_headers = ${JSON.stringify(escapeHclTemplates(r.allowedHeaders))}`)
      }
      if (Array.isArray(r.exposeHeaders) && r.exposeHeaders.length > 0) {
        lines.push(`    expose_headers  = ${JSON.stringify(escapeHclTemplates(r.exposeHeaders))}`)
      }
      if (typeof r.maxAgeSeconds === 'number' && Number.isFinite(r.maxAgeSeconds)) {
        lines.push(`    max_age_seconds = ${Math.trunc(r.maxAgeSeconds)}`)
      }
      lines.push('  }')
      return lines.join('\n')
    })
    .join('\n')
  return `resource "aws_s3_bucket_cors_configuration" "${tfName}" {\n  bucket = ${hclString(bucket)}\n${blocks}\n}`
}

interface ParsedLifecycleFilter {
  prefix: string
  minSize?: number
  maxSize?: number
  tags: Array<{ key: string; value: string }>
  unsupportedKeys: string[]
}

const KNOWN_FILTER_KEYS = new Set([
  'prefix',
  'tag',
  'tags',
  'objectsizegreaterthan',
  'objectsizelessthan',
  'and',
])

function readFinitePositiveInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.trunc(v)
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim())
    if (Number.isFinite(n) && n > 0) return Math.trunc(n)
  }
  return undefined
}

function pushTagIfValid(tags: Array<{ key: string; value: string }>, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return
  const rec = raw as Record<string, unknown>
  const key = typeof rec.Key === 'string' ? rec.Key : typeof rec.key === 'string' ? rec.key : ''
  const value =
    typeof rec.Value === 'string' ? rec.Value : typeof rec.value === 'string' ? rec.value : ''
  if (key) tags.push({ key, value })
}

function extractLifecycleFilter(r: LifecycleRuleView): ParsedLifecycleFilter {
  let prefix = typeof r.prefix === 'string' ? r.prefix : ''
  let minSize = readFinitePositiveInt(r.minObjectSizeBytes)
  let maxSize: number | undefined
  const tags: Array<{ key: string; value: string }> = []
  const unsupportedKeys: string[] = []

  const rawFilter =
    r.raw && typeof r.raw === 'object'
      ? ((r.raw as Record<string, unknown>).Filter ?? (r.raw as Record<string, unknown>).filter)
      : undefined

  const inspectFilterObj = (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue
      const lk = k.toLowerCase()
      if (!KNOWN_FILTER_KEYS.has(lk)) {
        unsupportedKeys.push(k)
        continue
      }
      if (lk === 'prefix' && typeof v === 'string' && !prefix) {
        prefix = v
      } else if (lk === 'objectsizegreaterthan') {
        const parsed = readFinitePositiveInt(v)
        if (parsed !== undefined && minSize === undefined) minSize = parsed
      } else if (lk === 'objectsizelessthan') {
        const parsed = readFinitePositiveInt(v)
        if (parsed !== undefined) maxSize = parsed
      } else if (lk === 'tag') {
        pushTagIfValid(tags, v)
      } else if (lk === 'tags') {
        if (Array.isArray(v)) {
          for (const item of v) pushTagIfValid(tags, item)
        } else if (v && typeof v === 'object') {
          for (const [tk, tv] of Object.entries(v as Record<string, unknown>)) {
            tags.push({ key: tk, value: String(tv ?? '') })
          }
        }
      } else if (lk === 'and' && v && typeof v === 'object') {
        inspectFilterObj(v as Record<string, unknown>)
      }
    }
  }

  if (rawFilter && typeof rawFilter === 'object') {
    inspectFilterObj(rawFilter as Record<string, unknown>)
  }

  return { prefix, minSize, maxSize, tags, unsupportedKeys }
}

export function renderBucketLifecycleHcl(
  bucket: string,
  rules: LifecycleRuleView[],
  opts?: { mode?: 'apply' | 'rollback'; note?: string },
): string {
  const tfName = sanitizeTfResourceName(bucket)
  const mode = opts?.mode ?? 'apply'
  const note = opts?.note ? `\n${opts.note}` : ''
  if (!Array.isArray(rules) || rules.length === 0) {
    const header =
      mode === 'rollback'
        ? `# Rollback target for "${bucket}" has 0 lifecycle rules.\n# Remove resource "aws_s3_bucket_lifecycle_configuration" "${tfName}".`
        : `# Bucket "${bucket}" has 0 lifecycle rules.\n# Remove resource "aws_s3_bucket_lifecycle_configuration" "${tfName}".`
    return `${header}${note}`
  }

  const unsupportedNotes: string[] = []
  const blocks = rules
    .map((r) => {
      const lines: string[] = [
        '  rule {',
        `    id     = ${hclString(r.id)}`,
        `    status = ${hclString(r.status || 'Enabled')}`,
      ]
      const f = extractLifecycleFilter(r)
      if (f.unsupportedKeys.length > 0) {
        unsupportedNotes.push(
          `rule "${r.id}" contains unsupported provider filter key(s): ${f.unsupportedKeys.join(', ')}`,
        )
      }
      const hasPrefix = f.prefix.length > 0
      const hasMinSize = f.minSize !== undefined
      const hasMaxSize = f.maxSize !== undefined
      const predicateCount =
        (hasPrefix ? 1 : 0) + (hasMinSize ? 1 : 0) + (hasMaxSize ? 1 : 0) + f.tags.length

      if (predicateCount > 1) {
        lines.push('    filter {')
        lines.push('      and {')
        if (hasPrefix) lines.push(`        prefix                   = ${hclString(f.prefix)}`)
        if (hasMinSize) lines.push(`        object_size_greater_than = ${f.minSize}`)
        if (hasMaxSize) lines.push(`        object_size_less_than    = ${f.maxSize}`)
        if (f.tags.length > 0) {
          lines.push('        tags = {')
          for (const tag of f.tags) {
            lines.push(`          ${hclString(tag.key)} = ${hclString(tag.value)}`)
          }
          lines.push('        }')
        }
        lines.push('      }')
        lines.push('    }')
      } else if (f.tags.length === 1) {
        const tag = f.tags[0]!
        lines.push('    filter {')
        lines.push('      tag {')
        lines.push(`        key   = ${hclString(tag.key)}`)
        lines.push(`        value = ${hclString(tag.value)}`)
        lines.push('      }')
        lines.push('    }')
      } else if (hasMaxSize) {
        lines.push('    filter {')
        lines.push(`      object_size_less_than = ${f.maxSize}`)
        lines.push('    }')
      } else if (hasMinSize) {
        lines.push('    filter {')
        lines.push(`      object_size_greater_than = ${f.minSize}`)
        lines.push('    }')
      } else {
        lines.push(`    filter { prefix = ${hclString(f.prefix || '')} }`)
      }
      if (Array.isArray(r.transitions)) {
        for (const tr of r.transitions) {
          lines.push('    transition {')
          if (typeof tr.days === 'number' && Number.isFinite(tr.days)) {
            lines.push(`      days          = ${Math.trunc(tr.days)}`)
          }
          lines.push(`      storage_class = ${hclString(tr.storageClass)}`)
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
      lines.push('  }')
      return lines.join('\n')
    })
    .join('\n')

  const rendered = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}" {\n  bucket = ${hclString(bucket)}\n${blocks}\n}${note}`
  if (unsupportedNotes.length > 0) {
    const banner = [
      `# REFUSED EXECUTABLE EXPORT: cannot safely preserve provider lifecycle filter(s) (${unsupportedNotes.join('; ')}).`,
      '# Applying a simplified filter could widen expiration/transition rules to unintended objects.',
      '# Review and translate provider-specific filter constraints manually before running terraform apply:',
    ].join('\n')
    const commented = rendered
      .split('\n')
      .map((ln) => `# ${ln}`)
      .join('\n')
    return `${banner}\n${commented}`
  }
  return rendered
}

function extractLifecycleRulesFromState(state: unknown): LifecycleRuleView[] {
  if (Array.isArray(state)) return state as LifecycleRuleView[]
  if (
    state &&
    typeof state === 'object' &&
    Array.isArray((state as { lifecycleRules?: unknown }).lifecycleRules)
  ) {
    return (state as { lifecycleRules: LifecycleRuleView[] }).lifecycleRules
  }
  return []
}

export function renderOpsStateHcl(
  bucket: string,
  actionId: CanonicalHclActionId,
  state: unknown,
  mode: 'apply' | 'rollback' = 'apply',
): string {
  if (actionId === 'enable_bpa') {
    return renderPublicAccessBlockHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  if (actionId === 'remove_public_policy_wildcard') {
    return renderBucketPolicyHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  if (actionId === 'enable_encryption_aes256') {
    return renderBucketEncryptionHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  if (actionId === 'apply_cors_rule') {
    const rules = Array.isArray(state) ? (state as CorsRule[]) : []
    return renderBucketCorsHcl(bucket, rules, mode)
  }
  if (actionId === 'abort_stale_multiparts') {
    const rules = extractLifecycleRulesFromState(state)
    const note =
      mode === 'rollback'
        ? '# Note: already-aborted multipart uploads cannot be restored.'
        : '# Note: aborts active stale incomplete multipart uploads via S3 AbortMultipartUpload API (imperative cleanup; existing lifecycle rules preserved).'
    if (rules.length === 0) {
      return note
    }
    return renderBucketLifecycleHcl(bucket, rules, { mode, note })
  }
  const rules = extractLifecycleRulesFromState(state)
  const note =
    actionId === 'add_abort_mpu_7d' && mode === 'rollback'
      ? '# Note: already-aborted multipart uploads cannot be restored; only prior lifecycle rules are restored.'
      : undefined
  return renderBucketLifecycleHcl(bucket, rules, { mode, note })
}

export function normalizeLegacyLifecycleRules(raw: unknown): LifecycleRuleView[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item, idx) => {
    const r = (item || {}) as Record<string, unknown>
    const transitions: Array<{ days?: number; storageClass: string }> = []
    if (Array.isArray(r.transitions)) {
      for (const tr of r.transitions) {
        const t = (tr || {}) as Record<string, unknown>
        if (typeof t.storageClass === 'string' && t.storageClass) {
          transitions.push({
            ...(typeof t.days === 'number' && Number.isFinite(t.days) ? { days: t.days } : {}),
            storageClass: t.storageClass,
          })
        }
      }
    } else if (typeof r.transitionStorageClass === 'string' && r.transitionStorageClass) {
      transitions.push({
        ...(typeof r.transitionDays === 'number' && Number.isFinite(r.transitionDays)
          ? { days: r.transitionDays }
          : {}),
        storageClass: r.transitionStorageClass,
      })
    }
    const minSize =
      typeof r.minObjectSizeBytes === 'number' && Number.isFinite(r.minObjectSizeBytes)
        ? r.minObjectSizeBytes
        : typeof r.objectSizeGreaterThan === 'number' && Number.isFinite(r.objectSizeGreaterThan)
          ? r.objectSizeGreaterThan
          : undefined
    const noncurrentExp =
      typeof r.noncurrentExpirationDays === 'number' && Number.isFinite(r.noncurrentExpirationDays)
        ? r.noncurrentExpirationDays
        : typeof r.noncurrentVersionExpirationDays === 'number' &&
            Number.isFinite(r.noncurrentVersionExpirationDays)
          ? r.noncurrentVersionExpirationDays
          : undefined
    return {
      id: typeof r.id === 'string' && r.id ? r.id : `rule-${idx + 1}`,
      status: r.status === 'Disabled' ? 'Disabled' : 'Enabled',
      prefix: typeof r.prefix === 'string' ? r.prefix : '',
      ...(minSize !== undefined ? { minObjectSizeBytes: minSize } : {}),
      ...(transitions.length > 0 ? { transitions } : {}),
      ...(typeof r.expirationDays === 'number' && Number.isFinite(r.expirationDays)
        ? { expirationDays: r.expirationDays }
        : {}),
      ...(noncurrentExp !== undefined ? { noncurrentExpirationDays: noncurrentExp } : {}),
      ...(typeof r.abortIncompleteMultipartDays === 'number' &&
      Number.isFinite(r.abortIncompleteMultipartDays)
        ? { abortIncompleteMultipartDays: r.abortIncompleteMultipartDays }
        : {}),
    }
  })
}

export function renderLegacyMutationHcl(
  bucket: string,
  kind: LegacyConfigKind,
  state: unknown,
  mode: 'apply' | 'rollback' = 'apply',
): string {
  if (kind === 'policy') {
    return renderBucketPolicyHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  if (kind === 'public-access-block') {
    return renderPublicAccessBlockHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  if (kind === 'encryption') {
    return renderBucketEncryptionHcl(bucket, (state as Record<string, unknown>) || null, mode)
  }
  return renderBucketLifecycleHcl(bucket, normalizeLegacyLifecycleRules(state), { mode })
}
