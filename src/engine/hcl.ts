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
    typeof enc?.BucketKeyEnabled === 'boolean'
      ? enc.BucketKeyEnabled
      : typeof enc?.bucketKeyEnabled === 'boolean'
        ? enc.bucketKeyEnabled
        : undefined
  const defaultLines = [`      sse_algorithm = ${hclString(algo)}`]
  if ((algo === 'aws:kms' || algo === 'aws:kms:dsse') && kms) {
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

function readFiniteNonNegInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.trunc(v)
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim())
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n)
  }
  return undefined
}

function pushTagIfValid(
  tags: Array<{ key: string; value: string }>,
  raw: unknown,
  unsupportedKeys: string[],
): void {
  if (!raw || typeof raw !== 'object') {
    unsupportedKeys.push('Tag')
    return
  }
  const rec = raw as Record<string, unknown>
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || v === null) continue
    const lk = k.toLowerCase()
    if (lk !== 'key' && lk !== 'value') unsupportedKeys.push(`Tag.${k}`)
  }
  const key = typeof rec.Key === 'string' ? rec.Key : typeof rec.key === 'string' ? rec.key : ''
  const value =
    typeof rec.Value === 'string' ? rec.Value : typeof rec.value === 'string' ? rec.value : ''
  if (!key) {
    unsupportedKeys.push('Tag.Key')
    return
  }
  tags.push({ key, value })
}

function extractLifecycleFilter(r: LifecycleRuleView): ParsedLifecycleFilter {
  let prefix = typeof r.prefix === 'string' ? r.prefix : ''
  let minSize = readFiniteNonNegInt(r.minObjectSizeBytes)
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
      if (lk === 'prefix') {
        if (typeof v !== 'string') {
          unsupportedKeys.push(k)
        } else if (!prefix) {
          prefix = v
        }
      } else if (lk === 'objectsizegreaterthan') {
        const parsed = readFiniteNonNegInt(v)
        if (parsed === undefined) {
          unsupportedKeys.push(k)
        } else if (minSize === undefined) {
          minSize = parsed
        }
      } else if (lk === 'objectsizelessthan') {
        const parsed = readFiniteNonNegInt(v)
        if (parsed === undefined) {
          unsupportedKeys.push(k)
        } else {
          maxSize = parsed
        }
      } else if (lk === 'tag') {
        if (Array.isArray(v)) {
          for (const item of v) pushTagIfValid(tags, item, unsupportedKeys)
        } else {
          pushTagIfValid(tags, v, unsupportedKeys)
        }
      } else if (lk === 'tags') {
        if (Array.isArray(v)) {
          for (const item of v) pushTagIfValid(tags, item, unsupportedKeys)
        } else if (v && typeof v === 'object') {
          for (const [tk, tv] of Object.entries(v as Record<string, unknown>)) {
            tags.push({ key: tk, value: String(tv ?? '') })
          }
        } else {
          unsupportedKeys.push(k)
        }
      } else if (lk === 'and') {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          inspectFilterObj(v as Record<string, unknown>)
        } else {
          unsupportedKeys.push(k)
        }
      }
    }
  }

  if (rawFilter && typeof rawFilter === 'object') {
    inspectFilterObj(rawFilter as Record<string, unknown>)
  }

  return { prefix, minSize, maxSize, tags, unsupportedKeys }
}

const KNOWN_RULE_RAW_KEYS = new Set([
  'id',
  'status',
  'prefix',
  'filter',
  'transition',
  'transitions',
  'expiration',
  'days',
  'noncurrentversionexpiration',
  'noncurrentversiontransition',
  'noncurrentversiontransitions',
  'abortincompletemultipartupload',
  'abortmultipartupload',
])

const KNOWN_TRANSITION_KEYS = new Set(['days', 'date', 'storageclass'])
const KNOWN_EXPIRATION_KEYS = new Set(['days', 'date', 'expiredobjectdeletemarker'])
const KNOWN_NC_EXPIRATION_KEYS = new Set(['noncurrentdays', 'newernoncurrentversions'])
const KNOWN_NC_TRANSITION_KEYS = new Set([
  'noncurrentdays',
  'newernoncurrentversions',
  'storageclass',
])
const KNOWN_ABORT_MPU_KEYS = new Set(['daysafterinitiation', 'days'])

function readRawField(obj: Record<string, unknown>, ...names: string[]): unknown {
  const lower = new Set(names.map((n) => n.toLowerCase()))
  for (const [k, v] of Object.entries(obj)) {
    if (lower.has(k.toLowerCase()) && v !== undefined && v !== null) return v
  }
  return undefined
}

function readIsoDate(v: unknown): string | undefined {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString()
  if (typeof v === 'string' && v.trim()) return v.trim()
  return undefined
}

function readStrictBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true') return true
    if (s === 'false') return false
  }
  return undefined
}

function toRecordArray(v: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(v)) {
    return v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  }
  if (v && typeof v === 'object') return [v as Record<string, unknown>]
  return []
}

function collectUnknownKeys(
  obj: Record<string, unknown>,
  known: Set<string>,
  scope: string,
  out: string[],
): void {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue
    if (!known.has(k.toLowerCase())) {
      out.push(`${scope}.${k}`)
    }
  }
}

interface ParsedLifecycleExtras {
  transitions: Array<{ days?: number; date?: string; storageClass: string }>
  expirationDays?: number
  expirationDate?: string
  expiredObjectDeleteMarker?: boolean
  noncurrentDays?: number
  newerNoncurrentVersions?: number
  noncurrentTransitions: Array<{
    noncurrentDays?: number
    newerNoncurrentVersions?: number
    storageClass: string
  }>
  abortIncompleteMultipartDays?: number
  unsupportedFields: string[]
}

function extractLifecycleExtras(r: LifecycleRuleView): ParsedLifecycleExtras {
  const unsupportedFields: string[] = []
  const raw = r.raw && typeof r.raw === 'object' ? (r.raw as Record<string, unknown>) : undefined

  if (raw) {
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined || v === null) continue
      if (!KNOWN_RULE_RAW_KEYS.has(k.toLowerCase())) {
        unsupportedFields.push(k)
      }
    }
  }

  // Transitions (prefer raw when present so Date & extra keys are inspected faithfully)
  const transitions: Array<{ days?: number; date?: string; storageClass: string }> = []
  const rawTransitions = raw ? toRecordArray(readRawField(raw, 'Transitions', 'Transition')) : []
  if (rawTransitions.length > 0) {
    for (const t of rawTransitions) {
      collectUnknownKeys(t, KNOWN_TRANSITION_KEYS, 'Transition', unsupportedFields)
      const sc = String(readRawField(t, 'StorageClass') ?? '').trim()
      const days = readFiniteNonNegInt(readRawField(t, 'Days'))
      const date = readIsoDate(readRawField(t, 'Date'))
      if (sc) {
        transitions.push({
          ...(days !== undefined ? { days } : {}),
          ...(date ? { date } : {}),
          storageClass: sc,
        })
      }
    }
  } else if (Array.isArray(r.transitions)) {
    for (const tr of r.transitions) {
      transitions.push({
        ...(typeof tr.days === 'number' && Number.isFinite(tr.days)
          ? { days: Math.trunc(tr.days) }
          : {}),
        storageClass: tr.storageClass,
      })
    }
  }

  // Expiration
  let expirationDays =
    typeof r.expirationDays === 'number' && Number.isFinite(r.expirationDays)
      ? Math.trunc(r.expirationDays)
      : undefined
  let expirationDate: string | undefined
  let expiredObjectDeleteMarker: boolean | undefined
  const rawExp = raw ? readRawField(raw, 'Expiration') : undefined
  if (rawExp && typeof rawExp === 'object') {
    const expObj = rawExp as Record<string, unknown>
    collectUnknownKeys(expObj, KNOWN_EXPIRATION_KEYS, 'Expiration', unsupportedFields)
    if (expirationDays === undefined) {
      expirationDays = readFiniteNonNegInt(readRawField(expObj, 'Days'))
    }
    expirationDate = readIsoDate(readRawField(expObj, 'Date'))
    expiredObjectDeleteMarker = readStrictBool(readRawField(expObj, 'ExpiredObjectDeleteMarker'))
  }

  // NoncurrentVersionExpiration
  let noncurrentDays =
    typeof r.noncurrentExpirationDays === 'number' && Number.isFinite(r.noncurrentExpirationDays)
      ? Math.trunc(r.noncurrentExpirationDays)
      : undefined
  let newerNoncurrentVersions: number | undefined
  const rawNcExp = raw ? readRawField(raw, 'NoncurrentVersionExpiration') : undefined
  if (rawNcExp && typeof rawNcExp === 'object') {
    const ncObj = rawNcExp as Record<string, unknown>
    collectUnknownKeys(
      ncObj,
      KNOWN_NC_EXPIRATION_KEYS,
      'NoncurrentVersionExpiration',
      unsupportedFields,
    )
    if (noncurrentDays === undefined) {
      noncurrentDays = readFiniteNonNegInt(readRawField(ncObj, 'NoncurrentDays'))
    }
    newerNoncurrentVersions = readFiniteNonNegInt(readRawField(ncObj, 'NewerNoncurrentVersions'))
  }

  // NoncurrentVersionTransitions
  const noncurrentTransitions: Array<{
    noncurrentDays?: number
    newerNoncurrentVersions?: number
    storageClass: string
  }> = []
  const rawNcTransitions = raw
    ? toRecordArray(
        readRawField(raw, 'NoncurrentVersionTransitions', 'NoncurrentVersionTransition'),
      )
    : []
  for (const nt of rawNcTransitions) {
    collectUnknownKeys(
      nt,
      KNOWN_NC_TRANSITION_KEYS,
      'NoncurrentVersionTransition',
      unsupportedFields,
    )
    const sc = String(readRawField(nt, 'StorageClass') ?? '').trim()
    const ncDays = readFiniteNonNegInt(readRawField(nt, 'NoncurrentDays'))
    const newer = readFiniteNonNegInt(readRawField(nt, 'NewerNoncurrentVersions'))
    if (sc) {
      noncurrentTransitions.push({
        ...(ncDays !== undefined ? { noncurrentDays: ncDays } : {}),
        ...(newer !== undefined ? { newerNoncurrentVersions: newer } : {}),
        storageClass: sc,
      })
    }
  }

  // AbortIncompleteMultipartUpload
  let abortIncompleteMultipartDays =
    typeof r.abortIncompleteMultipartDays === 'number' &&
    Number.isFinite(r.abortIncompleteMultipartDays)
      ? Math.trunc(r.abortIncompleteMultipartDays)
      : undefined
  const rawAbort = raw
    ? readRawField(raw, 'AbortIncompleteMultipartUpload', 'AbortMultipartUpload')
    : undefined
  if (rawAbort && typeof rawAbort === 'object') {
    const abObj = rawAbort as Record<string, unknown>
    collectUnknownKeys(
      abObj,
      KNOWN_ABORT_MPU_KEYS,
      'AbortIncompleteMultipartUpload',
      unsupportedFields,
    )
    if (abortIncompleteMultipartDays === undefined) {
      abortIncompleteMultipartDays = readFiniteNonNegInt(
        readRawField(abObj, 'DaysAfterInitiation', 'Days'),
      )
    }
  }

  return {
    transitions,
    expirationDays,
    expirationDate,
    expiredObjectDeleteMarker,
    noncurrentDays,
    newerNoncurrentVersions,
    noncurrentTransitions,
    abortIncompleteMultipartDays,
    unsupportedFields,
  }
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
      const ex = extractLifecycleExtras(r)
      if (ex.unsupportedFields.length > 0) {
        unsupportedNotes.push(
          `rule "${r.id}" contains unsupported provider lifecycle field(s): ${ex.unsupportedFields.join(', ')}`,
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
      for (const tr of ex.transitions) {
        lines.push('    transition {')
        if (tr.days !== undefined) {
          lines.push(`      days          = ${tr.days}`)
        }
        if (tr.date) {
          lines.push(`      date          = ${hclString(tr.date)}`)
        }
        lines.push(`      storage_class = ${hclString(tr.storageClass)}`)
        lines.push('    }')
      }
      if (
        ex.expirationDays !== undefined ||
        ex.expirationDate !== undefined ||
        ex.expiredObjectDeleteMarker !== undefined
      ) {
        const expFields: string[] = []
        if (ex.expirationDays !== undefined) expFields.push(`days = ${ex.expirationDays}`)
        if (ex.expirationDate !== undefined) {
          expFields.push(`date = ${hclString(ex.expirationDate)}`)
        }
        if (ex.expiredObjectDeleteMarker !== undefined) {
          expFields.push(`expired_object_delete_marker = ${ex.expiredObjectDeleteMarker}`)
        }
        if (expFields.length === 1) {
          lines.push(`    expiration { ${expFields[0]} }`)
        } else {
          lines.push('    expiration {')
          for (const ef of expFields) lines.push(`      ${ef}`)
          lines.push('    }')
        }
      }
      if (ex.noncurrentDays !== undefined || ex.newerNoncurrentVersions !== undefined) {
        if (ex.noncurrentDays !== undefined && ex.newerNoncurrentVersions === undefined) {
          lines.push(`    noncurrent_version_expiration { noncurrent_days = ${ex.noncurrentDays} }`)
        } else {
          lines.push('    noncurrent_version_expiration {')
          if (ex.noncurrentDays !== undefined) {
            lines.push(`      noncurrent_days           = ${ex.noncurrentDays}`)
          }
          if (ex.newerNoncurrentVersions !== undefined) {
            lines.push(`      newer_noncurrent_versions = ${ex.newerNoncurrentVersions}`)
          }
          lines.push('    }')
        }
      }
      for (const nt of ex.noncurrentTransitions) {
        lines.push('    noncurrent_version_transition {')
        if (nt.noncurrentDays !== undefined) {
          lines.push(`      noncurrent_days           = ${nt.noncurrentDays}`)
        }
        if (nt.newerNoncurrentVersions !== undefined) {
          lines.push(`      newer_noncurrent_versions = ${nt.newerNoncurrentVersions}`)
        }
        lines.push(`      storage_class             = ${hclString(nt.storageClass)}`)
        lines.push('    }')
      }
      if (ex.abortIncompleteMultipartDays !== undefined) {
        lines.push(
          `    abort_incomplete_multipart_upload { days_after_initiation = ${ex.abortIncompleteMultipartDays} }`,
        )
      }
      lines.push('  }')
      return lines.join('\n')
    })
    .join('\n')

  const rendered = `resource "aws_s3_bucket_lifecycle_configuration" "${tfName}" {\n  bucket = ${hclString(bucket)}\n${blocks}\n}${note}`
  if (unsupportedNotes.length > 0) {
    const banner = [
      `# REFUSED EXECUTABLE EXPORT: cannot safely preserve provider lifecycle rule attribute(s) (${unsupportedNotes.join('; ')}).`,
      '# Applying a simplified rule could widen expiration/transition scope or drop version retention protections.',
      '# Review and translate provider-specific attributes manually before running terraform apply:',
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

interface XmlNode {
  name: string
  children: XmlNode[]
  text: string
}

function decodeXmlEntities(str: string): string {
  return str.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#\d+);/g, (match, ent: string) => {
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    if (ent === 'amp') return '&'
    const cp = ent.startsWith('#x') ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
  })
}

function parseXmlDocument(xml: string): XmlNode | null {
  const cleaned = xml.trim()
  if (!cleaned) return null

  const root: XmlNode = { name: '__root__', children: [], text: '' }
  const stack: XmlNode[] = [root]
  const tokenRe =
    /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?(?:[^>"']|"[^"]*"|'[^']*')+>|[^<]+/g
  let lastIndex = 0

  for (const m of cleaned.matchAll(tokenRe)) {
    if (m.index !== lastIndex) return null
    lastIndex = m.index + m[0].length
    const tok = m[0]
    const top = stack[stack.length - 1]
    if (!top) return null

    if (tok.startsWith('<![CDATA[')) {
      if (stack.length <= 1) return null
      top.text += tok.slice(9, -3)
    } else if (tok.startsWith('<!--') || tok.startsWith('<?')) {
    } else if (tok.startsWith('</')) {
      const closeName = tok
        .slice(2, -1)
        .trim()
        .replace(/^[a-zA-Z0-9_-]+:/, '')
      if (stack.length <= 1 || top.name !== closeName) return null
      stack.pop()
    } else if (tok.startsWith('<')) {
      const selfClosing = tok.endsWith('/>')
      const inner = tok.slice(1, selfClosing ? -2 : -1).trim()
      const nameMatch = /^(?:[a-zA-Z0-9_-]+:)?([a-zA-Z0-9_.-]+)/.exec(inner)
      if (!nameMatch) return null
      const node: XmlNode = { name: nameMatch[1]!, children: [], text: '' }
      top.children.push(node)
      if (!selfClosing) stack.push(node)
    } else {
      if (stack.length === 1) {
        if (tok.trim().length > 0) return null
        continue
      }
      top.text += decodeXmlEntities(tok)
    }
  }

  if (stack.length !== 1 || lastIndex !== cleaned.length) return null
  return root.children.length === 1 ? root.children[0]! : null
}

function xmlNodeToRawValue(node: XmlNode): unknown {
  if (node.children.length === 0) {
    return node.text
  }
  const obj: Record<string, unknown> = {}
  for (const child of node.children) {
    const val = xmlNodeToRawValue(child)
    if (Object.hasOwn(obj, child.name)) {
      const prev = obj[child.name]
      obj[child.name] = Array.isArray(prev) ? [...prev, val] : [prev, val]
    } else {
      obj[child.name] = val
    }
  }
  return obj
}

export function parseLifecycleXmlToViews(
  xml: string,
): { ok: true; rules: LifecycleRuleView[] } | { ok: false; reason: string } {
  const doc = parseXmlDocument(xml)
  if (!doc) return { ok: false, reason: 'malformed lifecycle XML document' }
  if (doc.name.toLowerCase() !== 'lifecycleconfiguration') {
    return { ok: false, reason: `unexpected root element <${doc.name}>` }
  }
  const rules: LifecycleRuleView[] = []
  for (let i = 0; i < doc.children.length; i++) {
    const child = doc.children[i]!
    if (child.name.toLowerCase() !== 'rule') {
      return { ok: false, reason: `unexpected LifecycleConfiguration child <${child.name}>` }
    }
    const rawVal = xmlNodeToRawValue(child)
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
      return { ok: false, reason: `malformed <Rule> entry at index ${i}` }
    }
    const rawObj = rawVal as Record<string, unknown>
    const rawId = readRawField(rawObj, 'ID')
    const rawStatus = readRawField(rawObj, 'Status')
    const rawPrefix = readRawField(rawObj, 'Prefix')
    rules.push({
      id: typeof rawId === 'string' && rawId.length > 0 ? rawId : `rule-${i + 1}`,
      status: String(rawStatus || 'Enabled').trim() === 'Disabled' ? 'Disabled' : 'Enabled',
      prefix: typeof rawPrefix === 'string' ? rawPrefix : '',
      raw: rawObj,
    })
  }
  return { ok: true, rules }
}

export function renderLegacyMutationHcl(
  bucket: string,
  kind: LegacyConfigKind,
  state: unknown,
  mode: 'apply' | 'rollback' = 'apply',
  rawXml?: string | null,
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
  if (typeof rawXml === 'string' && rawXml.trim().length > 0) {
    const parsedXml = parseLifecycleXmlToViews(rawXml)
    if (!parsedXml.ok) {
      return [
        `# REFUSED EXECUTABLE EXPORT: cannot safely translate raw lifecycle XML for "${bucket}" (${parsedXml.reason}).`,
        '# Review the original snapshot XML manually before running terraform apply.',
      ].join('\n')
    }
    return renderBucketLifecycleHcl(bucket, parsedXml.rules, { mode })
  }
  return renderBucketLifecycleHcl(bucket, normalizeLegacyLifecycleRules(state), { mode })
}
