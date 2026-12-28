/**
 * Safe Mutation Protocol for High-Risk Object Storage Bucket Configurations:
 *   - `policy`              (Bucket Policy JSON)
 *   - `lifecycle`           (Lifecycle Configuration — merges by Rule ID, never blind-overwrites)
 *   - `public-access-block` (PublicAccessBlock — relaxing true->false escalates to DESTRUCTIVE)
 *   - `encryption`          (Default Server-Side Encryption)
 *
 * Flow:
 *   1. Fetch live bucket state -> write immutable pre-flight snapshot (~/.sagent/snapshots/<id>.json)
 *   2. Semantic merge + deterministic safety & 128 KiB cost guardrails
 *   3. Unified structural JSON diff + ready-to-PR Terraform HCL export
 *   4. Apply via SigV4 PUT/DELETE (zero aws CLI needed, works on AWS/R2/OSS/COS/MinIO)
 *   5. Post-apply live verification + 1-command `sagent rollback <snapshot-id>`
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RiskLevel } from '../safety/policy.js'
import { parseStrictPascalBpaSpec } from '../safety/url.js'
import { getHomeDir, type StorageProfile } from '../state/files.js'
import {
  hasRestrictiveCondition,
  isWildcardPrincipal,
  normalizePolicyStatements,
} from './policy-eval.js'
import { resolveStorageProfile, signedS3Request, xmlBlocks, xmlTag } from './s3.js'

export type BucketConfigKind = 'policy' | 'lifecycle' | 'public-access-block' | 'encryption'

export interface LifecycleRuleSpec {
  id: string
  status?: 'Enabled' | 'Disabled'
  prefix?: string
  objectSizeGreaterThan?: number
  abortIncompleteMultipartDays?: number
  expirationDays?: number
  noncurrentVersionExpirationDays?: number
  transitions?: Array<{ days: number; storageClass: string }>
}

export interface PublicAccessBlockSpec {
  BlockPublicAcls: boolean
  IgnorePublicAcls: boolean
  BlockPublicPolicy: boolean
  RestrictPublicBuckets: boolean
}

export interface EncryptionSpec {
  SSEAlgorithm: 'AES256' | 'aws:kms'
  KMSMasterKeyID?: string
  BucketKeyEnabled?: boolean
}

export interface BucketSnapshot {
  id: string
  createdAt: string
  profileName: string
  provider: StorageProfile['provider']
  bucket: string
  kind: BucketConfigKind
  existed: boolean
  previousRaw: string | null
  previousParsed: unknown
  proposedRaw: string
  proposedParsed: unknown
  applied: boolean
  appliedAt?: string
  rolledBackAt?: string
}

export interface GuardrailWarning {
  severity: 'critical' | 'warning'
  code: string
  message: string
}

export interface ProposedBucketMutation {
  snapshot: BucketSnapshot
  risk: RiskLevel
  summary: string
  diff: string
  warnings: GuardrailWarning[]
  terraformHcl: string
  rollbackCommand: string
}

export function getSnapshotsDir(): string {
  const dir = join(getHomeDir(), 'snapshots')
  mkdirSync(dir, { recursive: true })
  return dir
}

function snapshotPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{6,80}$/.test(id)) throw new Error(`Invalid snapshot ID: "${id}"`)
  return join(getSnapshotsDir(), `${id}.json`)
}

export function saveSnapshot(snap: BucketSnapshot): void {
  writeFileSync(snapshotPath(snap.id), `${JSON.stringify(snap, null, 2)}\n`, { mode: 0o600 })
}

export function loadSnapshot(id: string): BucketSnapshot | null {
  const p = snapshotPath(id)
  if (!existsSync(p)) return null
  return JSON.parse(readFileSync(p, 'utf8')) as BucketSnapshot
}

export function listSnapshots(limit = 20): BucketSnapshot[] {
  const dir = getSnapshotsDir()
  const out: BucketSnapshot[] = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), 'utf8')) as BucketSnapshot)
    } catch {
      // skip corrupt
    }
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return out.slice(0, limit)
}

function queryForKind(kind: BucketConfigKind): Record<string, string> {
  if (kind === 'policy') return { policy: '' }
  if (kind === 'lifecycle') return { lifecycle: '' }
  if (kind === 'public-access-block') return { publicAccessBlock: '' }
  return { encryption: '' }
}

interface RawLifecycleEntry {
  id: string
  rawBlock: string
  spec: LifecycleRuleSpec
  hasComplexTags: boolean
}

const COMPLEX_LIFECYCLE_TAGS = [
  'Tag',
  'ObjectSizeLessThan',
  'NoncurrentVersionTransition',
  'ExpiredObjectDeleteMarker',
  'Date',
  'NewerNoncurrentVersions',
]

function parseRawLifecycleEntries(xml: string): RawLifecycleEntry[] {
  const out: RawLifecycleEntry[] = []
  const re = /<Rule(?:\s[^>]*)?>([\s\S]*?)<\/Rule>/g
  for (const m of xml.matchAll(re)) {
    const rawBlock = m[0]!
    const inner = m[1]!
    const transitions = xmlBlocks(inner, 'Transition').map((t) => ({
      days: Number(xmlTag(t, 'Days') || 0),
      storageClass: xmlTag(t, 'StorageClass') || 'STANDARD_IA',
    }))
    const abortBlock = xmlBlocks(inner, 'AbortIncompleteMultipartUpload')[0]
    const expBlock = xmlBlocks(inner, 'Expiration')[0]
    const ncBlock = xmlBlocks(inner, 'NoncurrentVersionExpiration')[0]
    const minSize = Number(xmlTag(inner, 'ObjectSizeGreaterThan') || 0)
    const id = xmlTag(inner, 'ID') || `rule-${randomUUID().slice(0, 6)}`
    const hasComplexTags = COMPLEX_LIFECYCLE_TAGS.some((tag) =>
      new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}(?:\\s|>)`).test(inner),
    )
    const spec: LifecycleRuleSpec = {
      id,
      status: (xmlTag(inner, 'Status') as 'Enabled' | 'Disabled') || 'Enabled',
      prefix: xmlTag(inner, 'Prefix') || '',
      ...(minSize > 0 ? { objectSizeGreaterThan: minSize } : {}),
      ...(abortBlock
        ? { abortIncompleteMultipartDays: Number(xmlTag(abortBlock, 'DaysAfterInitiation') || 7) }
        : {}),
      ...(expBlock && xmlTag(expBlock, 'Days')
        ? { expirationDays: Number(xmlTag(expBlock, 'Days')) }
        : {}),
      ...(ncBlock && xmlTag(ncBlock, 'NoncurrentDays')
        ? { noncurrentVersionExpirationDays: Number(xmlTag(ncBlock, 'NoncurrentDays')) }
        : {}),
      ...(transitions.length > 0 ? { transitions } : {}),
    }
    out.push({ id, rawBlock, spec, hasComplexTags })
  }
  return out
}

function parseLifecycleXml(xml: string): LifecycleRuleSpec[] {
  return parseRawLifecycleEntries(xml).map((e) => e.spec)
}

const xmlEsc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function serializeSingleLifecycleRuleXml(r: LifecycleRuleSpec): string {
  const hasMin = Boolean(r.objectSizeGreaterThan && r.objectSizeGreaterThan > 0)
  const prefixXml = `<Prefix>${xmlEsc(r.prefix || '')}</Prefix>`
  const filterXml = hasMin
    ? `<Filter><And>${prefixXml}<ObjectSizeGreaterThan>${r.objectSizeGreaterThan}</ObjectSizeGreaterThan></And></Filter>`
    : `<Filter>${prefixXml}</Filter>`
  const transXml = (r.transitions || [])
    .map(
      (t) =>
        `<Transition><Days>${t.days}</Days><StorageClass>${xmlEsc(t.storageClass)}</StorageClass></Transition>`,
    )
    .join('')
  const abortXml = r.abortIncompleteMultipartDays
    ? `<AbortIncompleteMultipartUpload><DaysAfterInitiation>${r.abortIncompleteMultipartDays}</DaysAfterInitiation></AbortIncompleteMultipartUpload>`
    : ''
  const expXml = r.expirationDays ? `<Expiration><Days>${r.expirationDays}</Days></Expiration>` : ''
  const ncXml = r.noncurrentVersionExpirationDays
    ? `<NoncurrentVersionExpiration><NoncurrentDays>${r.noncurrentVersionExpirationDays}</NoncurrentDays></NoncurrentVersionExpiration>`
    : ''
  return `<Rule><ID>${xmlEsc(r.id)}</ID>${filterXml}<Status>${r.status || 'Enabled'}</Status>${transXml}${abortXml}${expXml}${ncXml}</Rule>`
}

export function serializeLifecycleXml(rules: LifecycleRuleSpec[]): string {
  const ruleXml = rules.map(serializeSingleLifecycleRuleXml).join('')
  return `<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${ruleXml}</LifecycleConfiguration>`
}

/** Lossless merge serializer: preserves untouched live `<Rule>...</Rule>` XML verbatim! */
function serializeMergedLifecycleXml(
  existingEntries: RawLifecycleEntry[],
  incoming: LifecycleRuleSpec[],
): string {
  const incomingById = new Map<string, LifecycleRuleSpec>()
  for (const r of incoming) incomingById.set(r.id, r)

  const blocks: string[] = []
  const handled = new Set<string>()
  for (const entry of existingEntries) {
    const replacement = incomingById.get(entry.id)
    if (replacement) {
      blocks.push(serializeSingleLifecycleRuleXml(replacement))
      handled.add(entry.id)
    } else {
      // Untouched rule: preserve exact raw XML verbatim (never strips Tag / NoncurrentTransition / DeleteMarker)
      blocks.push(entry.rawBlock)
    }
  }
  for (const r of incoming) {
    if (!handled.has(r.id)) blocks.push(serializeSingleLifecycleRuleXml(r))
  }
  return `<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${blocks.join('')}</LifecycleConfiguration>`
}

function serializeBpaXml(spec: PublicAccessBlockSpec): string {
  const safe = parseStrictPascalBpaSpec(spec)
  return `<?xml version="1.0" encoding="UTF-8"?><PublicAccessBlockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><BlockPublicAcls>${safe.BlockPublicAcls ? 'true' : 'false'}</BlockPublicAcls><IgnorePublicAcls>${safe.IgnorePublicAcls ? 'true' : 'false'}</IgnorePublicAcls><BlockPublicPolicy>${safe.BlockPublicPolicy ? 'true' : 'false'}</BlockPublicPolicy><RestrictPublicBuckets>${safe.RestrictPublicBuckets ? 'true' : 'false'}</RestrictPublicBuckets></PublicAccessBlockConfiguration>`
}

function serializeEncryptionXml(spec: EncryptionSpec): string {
  const kms = spec.KMSMasterKeyID
    ? `<KMSMasterKeyID>${xmlEsc(spec.KMSMasterKeyID)}</KMSMasterKeyID>`
    : ''
  const bke =
    spec.BucketKeyEnabled !== undefined
      ? `<BucketKeyEnabled>${spec.BucketKeyEnabled}</BucketKeyEnabled>`
      : ''
  return `<?xml version="1.0" encoding="UTF-8"?><ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>${xmlEsc(spec.SSEAlgorithm)}</SSEAlgorithm>${kms}</ApplyServerSideEncryptionByDefault>${bke}</Rule></ServerSideEncryptionConfiguration>`
}

/** Real LCS line-level unified diff with collapsed context hunks (`@@ ... @@`). */
export function computeUnifiedDiff(beforeObj: unknown, afterObj: unknown, context = 3): string {
  const aLines = (beforeObj == null ? '(none)' : JSON.stringify(beforeObj, null, 2)).split('\n')
  const bLines = (afterObj == null ? '(none)' : JSON.stringify(afterObj, null, 2)).split('\n')
  const n = aLines.length
  const m = bLines.length

  // Guard DP memory on gigantic documents (>600 lines): trim shared prefix/suffix first
  let start = 0
  while (start < n && start < m && aLines[start] === bLines[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && aLines[endA - 1] === bLines[endB - 1]) {
    endA--
    endB--
  }

  type Op = { type: 'ctx' | 'del' | 'add'; line: string; oldLn: number; newLn: number }
  const ops: Op[] = []
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'ctx', line: aLines[i]!, oldLn: i + 1, newLn: i + 1 })
  }

  const midA = aLines.slice(start, endA)
  const midB = bLines.slice(start, endB)
  if (midA.length * midB.length <= 250_000) {
    const la = midA.length
    const lb = midB.length
    const dp = Array.from({ length: la + 1 }, () => new Uint32Array(lb + 1))
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        dp[i]![j] =
          midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < la || j < lb) {
      if (i < la && j < lb && midA[i] === midB[j]) {
        ops.push({ type: 'ctx', line: midA[i]!, oldLn: start + i + 1, newLn: start + j + 1 })
        i++
        j++
      } else if (i < la && (j >= lb || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
        ops.push({ type: 'del', line: midA[i]!, oldLn: start + i + 1, newLn: start + j + 1 })
        i++
      } else if (j < lb) {
        ops.push({ type: 'add', line: midB[j]!, oldLn: start + i + 1, newLn: start + j + 1 })
        j++
      }
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ type: 'del', line: midA[i]!, oldLn: start + i + 1, newLn: start + 1 })
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ type: 'add', line: midB[j]!, oldLn: start + 1, newLn: start + j + 1 })
    }
  }

  for (let i = endA, j = endB; i < n; i++, j++) {
    ops.push({ type: 'ctx', line: aLines[i]!, oldLn: i + 1, newLn: j + 1 })
  }

  const changedIdx = ops.map((op, idx) => (op.type !== 'ctx' ? idx : -1)).filter((idx) => idx >= 0)
  if (changedIdx.length === 0) return '(no changes)'

  // Group into unified hunks with +/- context lines
  const ranges: Array<[number, number]> = []
  for (const idx of changedIdx) {
    const lo = Math.max(0, idx - context)
    const hi = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev && lo <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], hi)
    } else {
      ranges.push([lo, hi])
    }
  }

  const out: string[] = []
  for (const [lo, hi] of ranges) {
    const slice = ops.slice(lo, hi + 1)
    const oldStart = slice[0]!.oldLn
    const newStart = slice[0]!.newLn
    const oldCount = slice.filter((o) => o.type !== 'add').length
    const newCount = slice.filter((o) => o.type !== 'del').length
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const o of slice) {
      out.push(`${o.type === 'add' ? '+' : o.type === 'del' ? '-' : ' '} ${o.line}`)
    }
  }
  return out.join('\n')
}

export function renderTerraformResource(
  bucket: string,
  kind: BucketConfigKind,
  parsed: unknown,
): string {
  const resName = bucket.replace(/[^a-zA-Z0-9_]/g, '_')
  if (kind === 'public-access-block') {
    const p = parsed as PublicAccessBlockSpec
    return `resource "aws_s3_bucket_public_access_block" "${resName}" {
  bucket                  = "${bucket}"
  block_public_acls       = ${p.BlockPublicAcls}
  ignore_public_acls      = ${p.IgnorePublicAcls}
  block_public_policy     = ${p.BlockPublicPolicy}
  restrict_public_buckets = ${p.RestrictPublicBuckets}
}`
  }
  if (kind === 'policy') {
    return `resource "aws_s3_bucket_policy" "${resName}" {
  bucket = "${bucket}"
  policy = <<-JSON
${JSON.stringify(parsed, null, 2)}
  JSON
}`
  }
  if (kind === 'encryption') {
    const e = parsed as EncryptionSpec
    return `resource "aws_s3_bucket_server_side_encryption_configuration" "${resName}" {
  bucket = "${bucket}"
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "${e.SSEAlgorithm}"${e.KMSMasterKeyID ? `\n      kms_master_key_id = "${e.KMSMasterKeyID}"` : ''}
    }${e.BucketKeyEnabled !== undefined ? `\n    bucket_key_enabled = ${e.BucketKeyEnabled}` : ''}
  }
}`
  }
  const rules = (parsed as LifecycleRuleSpec[]) || []
  const blocks = rules
    .map((r) => {
      const parts: string[] = [
        `  rule {`,
        `    id     = "${r.id}"`,
        `    status = "${r.status || 'Enabled'}"`,
        `    filter {`,
        ...(r.prefix ? [`      prefix = "${r.prefix}"`] : []),
        ...(r.objectSizeGreaterThan
          ? [`      object_size_greater_than = ${r.objectSizeGreaterThan}`]
          : []),
        `    }`,
      ]
      for (const t of r.transitions || []) {
        parts.push(
          `    transition {\n      days          = ${t.days}\n      storage_class = "${t.storageClass}"\n    }`,
        )
      }
      if (r.abortIncompleteMultipartDays) {
        parts.push(
          `    abort_incomplete_multipart_upload {\n      days_after_initiation = ${r.abortIncompleteMultipartDays}\n    }`,
        )
      }
      if (r.expirationDays) {
        parts.push(`    expiration {\n      days = ${r.expirationDays}\n    }`)
      }
      if (r.noncurrentVersionExpirationDays) {
        parts.push(
          `    noncurrent_version_expiration {\n      noncurrent_days = ${r.noncurrentVersionExpirationDays}\n    }`,
        )
      }
      parts.push(`  }`)
      return parts.join('\n')
    })
    .join('\n\n')
  return `resource "aws_s3_bucket_lifecycle_configuration" "${resName}" {\n  bucket = "${bucket}"\n\n${blocks}\n}`
}

async function fetchLiveBucketConfig(
  profile: StorageProfile,
  bucket: string,
  kind: BucketConfigKind,
): Promise<{ existed: boolean; raw: string | null; parsed: unknown }> {
  const r = await signedS3Request({
    profile,
    method: 'GET',
    bucket,
    query: queryForKind(kind),
    timeoutMs: 10_000,
  })
  if (r.status === 404) {
    return { existed: false, raw: null, parsed: kind === 'lifecycle' ? [] : null }
  }
  if (r.status >= 400) {
    throw new Error(
      `Failed to fetch live ${kind} on s3://${bucket} (HTTP ${r.status}): ${xmlTag(r.body, 'Code') || r.body.slice(0, 160)}`,
    )
  }
  if (kind === 'policy') {
    return { existed: true, raw: r.body, parsed: JSON.parse(r.body) }
  }
  if (kind === 'lifecycle') {
    return { existed: true, raw: r.body, parsed: parseLifecycleXml(r.body) }
  }
  if (kind === 'public-access-block') {
    return {
      existed: true,
      raw: r.body,
      parsed: {
        BlockPublicAcls: xmlTag(r.body, 'BlockPublicAcls') === 'true',
        IgnorePublicAcls: xmlTag(r.body, 'IgnorePublicAcls') === 'true',
        BlockPublicPolicy: xmlTag(r.body, 'BlockPublicPolicy') === 'true',
        RestrictPublicBuckets: xmlTag(r.body, 'RestrictPublicBuckets') === 'true',
      },
    }
  }
  return {
    existed: true,
    raw: r.body,
    parsed: {
      SSEAlgorithm: (xmlTag(r.body, 'SSEAlgorithm') as 'AES256' | 'aws:kms') || 'AES256',
      ...(xmlTag(r.body, 'KMSMasterKeyID')
        ? { KMSMasterKeyID: xmlTag(r.body, 'KMSMasterKeyID') }
        : {}),
      ...(xmlTag(r.body, 'BucketKeyEnabled')
        ? { BucketKeyEnabled: xmlTag(r.body, 'BucketKeyEnabled') === 'true' }
        : {}),
    },
  }
}

export async function proposeBucketMutation(opts: {
  profileName?: string
  profile?: StorageProfile
  bucket: string
  kind: BucketConfigKind
  proposed: unknown
  /** For lifecycle: default true (losslessly merges by ID so untouched live rules are preserved verbatim). */
  merge?: boolean
}): Promise<ProposedBucketMutation> {
  const profile = opts.profile ?? resolveStorageProfile(opts.profileName)
  const bucket = opts.bucket.replace(/^s3:\/\//i, '').split('/')[0]!
  const live = await fetchLiveBucketConfig(profile, bucket, opts.kind)
  const warnings: GuardrailWarning[] = []
  let risk: RiskLevel = 'write'
  let proposedParsed: unknown = opts.proposed
  let proposedRaw = ''
  let summary = `Update ${opts.kind} on s3://${bucket}`

  if (opts.kind === 'lifecycle') {
    const incoming = Array.isArray(opts.proposed)
      ? (opts.proposed as LifecycleRuleSpec[])
      : [opts.proposed as LifecycleRuleSpec]
    const existingEntries = live.raw ? parseRawLifecycleEntries(live.raw) : []
    const existing = existingEntries.map((e) => e.spec)
    let merged: LifecycleRuleSpec[]
    if (opts.merge !== false && existingEntries.length > 0) {
      const existingById = new Map(existingEntries.map((e) => [e.id, e]))
      for (const r of incoming) {
        const hit = existingById.get(r.id)
        if (hit?.hasComplexTags) {
          risk = 'destructive'
          warnings.push({
            severity: 'critical',
            code: 'LIFECYCLE_COMPLEX_RULE_OVERWRITE',
            message: `Existing rule "${r.id}" contains advanced XML tags (Tag/NoncurrentVersionTransition/ExpiredObjectDeleteMarker/Date). Updating this same ID would drop those tags — prefer creating a new distinct rule ID instead.`,
          })
        }
      }
      const byId = new Map<string, LifecycleRuleSpec>()
      for (const r of existing) byId.set(r.id, r)
      for (const r of incoming) byId.set(r.id, r)
      merged = [...byId.values()]
      proposedRaw = serializeMergedLifecycleXml(existingEntries, incoming)
      summary = `Losslessly merge lifecycle on s3://${bucket} (${existingEntries.length} existing rule(s) preserved verbatim, ${merged.length} total)`
    } else {
      merged = incoming
      proposedRaw = serializeLifecycleXml(merged)
      if (existing.length > 0) {
        risk = 'destructive'
        warnings.push({
          severity: 'warning',
          code: 'LIFECYCLE_REPLACE',
          message: `Replacing all ${existing.length} existing lifecycle rule(s) (merge=false).`,
        })
      }
    }

    for (const r of merged) {
      for (const t of r.transitions || []) {
        if (
          ['STANDARD_IA', 'ONEZONE_IA', 'GLACIER_IR'].includes(t.storageClass) &&
          (!r.objectSizeGreaterThan || r.objectSizeGreaterThan < 131_072)
        ) {
          warnings.push({
            severity: 'critical',
            code: 'LIFECYCLE_128KIB_TRAP',
            message: `Rule "${r.id}" transitions to ${t.storageClass} WITHOUT ObjectSizeGreaterThan >= 131072 (128 KiB trap: small objects will cost MORE!).`,
          })
        }
      }
    }
    proposedParsed = merged
  } else if (opts.kind === 'policy') {
    const stmts = normalizePolicyStatements(opts.proposed)
    for (const st of stmts) {
      const eff = String(st.Effect || '').toLowerCase()
      const isWild = isWildcardPrincipal(st.Principal)
      const hasAnyCond = Boolean(
        st.Condition &&
          typeof st.Condition === 'object' &&
          !Array.isArray(st.Condition) &&
          Object.keys(st.Condition as object).length > 0,
      )
      const hasRestrictive = hasRestrictiveCondition(st.Condition)
      if (eff === 'allow' && isWild && !hasRestrictive) {
        risk = 'destructive'
        warnings.push({
          severity: 'critical',
          code: 'PUBLIC_EXPOSURE',
          message: `Statement "${String(st.Sid || 'unnamed')}" grants unrestricted public Principal "*" with no restrictive Condition!`,
        })
      }
      if (eff === 'deny' && isWild && !hasAnyCond && !st.NotPrincipal) {
        const acts = JSON.stringify(st.Action ?? '')
        if (acts.includes('"s3:*"') || acts.includes('"*"') || acts.includes('PutBucketPolicy')) {
          risk = 'destructive'
          warnings.push({
            severity: 'critical',
            code: 'POLICY_SELF_LOCKOUT',
            message: `Statement "${String(st.Sid || 'unnamed')}" denies s3:* for Principal "*" with no Condition/NotPrincipal — WILL LOCK YOU OUT of the bucket!`,
          })
        }
      }
    }
    proposedRaw = JSON.stringify(opts.proposed, null, 2)
  } else if (opts.kind === 'public-access-block') {
    const next = parseStrictPascalBpaSpec(opts.proposed)
    proposedParsed = next
    const prev = live.parsed as PublicAccessBlockSpec | null
    const relaxed: string[] = []
    if (prev) {
      for (const k of [
        'BlockPublicAcls',
        'IgnorePublicAcls',
        'BlockPublicPolicy',
        'RestrictPublicBuckets',
      ] as const) {
        if (prev[k] === true && next[k] === false) relaxed.push(k)
      }
    } else {
      for (const k of [
        'BlockPublicAcls',
        'IgnorePublicAcls',
        'BlockPublicPolicy',
        'RestrictPublicBuckets',
      ] as const) {
        if (next[k] === false) relaxed.push(k)
      }
    }
    if (relaxed.length > 0) {
      risk = 'destructive'
      warnings.push({
        severity: 'critical',
        code: 'BPA_RELAXED',
        message: `Relaxing Public Access Block flag(s): ${relaxed.join(', ')} — exposes bucket to public access.`,
      })
    }
    proposedRaw = serializeBpaXml(next)
  } else {
    const enc = opts.proposed as EncryptionSpec
    proposedRaw = serializeEncryptionXml(enc)
  }

  const snapId = `snap_${bucket.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 18)}_${opts.kind.slice(0, 4)}_${Date.now().toString(36)}`
  const snapshot: BucketSnapshot = {
    id: snapId,
    createdAt: new Date().toISOString(),
    profileName: profile.name,
    provider: profile.provider,
    bucket,
    kind: opts.kind,
    existed: live.existed,
    previousRaw: live.raw,
    previousParsed: live.parsed,
    proposedRaw,
    proposedParsed,
    applied: false,
  }
  saveSnapshot(snapshot)

  return {
    snapshot,
    risk,
    summary,
    diff: computeUnifiedDiff(live.parsed, proposedParsed),
    warnings,
    terraformHcl: renderTerraformResource(bucket, opts.kind, proposedParsed),
    rollbackCommand: `sagent rollback ${snapId}`,
  }
}

function verifyLiveConvergence(
  kind: BucketConfigKind,
  proposedParsed: unknown,
  live: { existed: boolean; parsed: unknown },
): boolean {
  if (!live.existed) return false
  if (kind === 'policy') {
    return JSON.stringify(live.parsed) === JSON.stringify(proposedParsed)
  }
  if (kind === 'public-access-block') {
    const a = live.parsed as PublicAccessBlockSpec | null
    const b = proposedParsed as PublicAccessBlockSpec
    return Boolean(
      a &&
        a.BlockPublicAcls === b.BlockPublicAcls &&
        a.IgnorePublicAcls === b.IgnorePublicAcls &&
        a.BlockPublicPolicy === b.BlockPublicPolicy &&
        a.RestrictPublicBuckets === b.RestrictPublicBuckets,
    )
  }
  if (kind === 'encryption') {
    const a = live.parsed as EncryptionSpec | null
    const b = proposedParsed as EncryptionSpec
    return Boolean(a && a.SSEAlgorithm === b.SSEAlgorithm)
  }
  const liveIds = new Set(((live.parsed as LifecycleRuleSpec[]) || []).map((r) => r.id))
  const expectedIds = ((proposedParsed as LifecycleRuleSpec[]) || []).map((r) => r.id)
  return expectedIds.every((id) => liveIds.has(id))
}

export async function applyBucketMutation(
  snapshotId: string,
  profileOverride?: StorageProfile,
): Promise<{ ok: boolean; snapshotId: string; verified: boolean; rollbackCommand: string }> {
  const snap = loadSnapshot(snapshotId)
  if (!snap) throw new Error(`Snapshot "${snapshotId}" not found.`)
  const profile = profileOverride ?? resolveStorageProfile(snap.profileName)

  // Optimistic concurrency guard: abort if live bucket config drifted since proposal!
  const preApplyLive = await fetchLiveBucketConfig(profile, snap.bucket, snap.kind)
  if (
    preApplyLive.existed !== snap.existed ||
    (preApplyLive.raw ?? null) !== (snap.previousRaw ?? null)
  ) {
    throw new Error(
      `Concurrent drift detected on s3://${snap.bucket} (${snap.kind}): live configuration changed after snapshot ${snap.id} was created. Re-run proposal to avoid overwriting another engineer's changes.`,
    )
  }

  const contentType = snap.kind === 'policy' ? 'application/json' : 'application/xml'
  const r = await signedS3Request({
    profile,
    method: 'PUT',
    bucket: snap.bucket,
    query: queryForKind(snap.kind),
    body: snap.proposedRaw,
    contentType,
    includeContentMd5: snap.kind !== 'policy',
  })
  if (r.status >= 400) {
    throw new Error(
      `Apply ${snap.kind} on s3://${snap.bucket} failed (HTTP ${r.status}): ${xmlTag(r.body, 'Code') || ''} ${xmlTag(r.body, 'Message') || r.body.slice(0, 200)}`.trim(),
    )
  }

  // Real post-apply structural convergence check
  const check = await fetchLiveBucketConfig(profile, snap.bucket, snap.kind)
  const verified = verifyLiveConvergence(snap.kind, snap.proposedParsed, check)
  snap.applied = true
  snap.appliedAt = new Date().toISOString()
  saveSnapshot(snap)

  return {
    ok: true,
    snapshotId: snap.id,
    verified,
    rollbackCommand: `sagent rollback ${snap.id}`,
  }
}

export async function rollbackBucketSnapshot(
  snapshotId: string,
  profileOverride?: StorageProfile,
): Promise<{ ok: boolean; snapshotId: string; action: 'restored' | 'deleted'; bucket: string }> {
  const snap = loadSnapshot(snapshotId)
  if (!snap) throw new Error(`Snapshot "${snapshotId}" not found.`)
  const profile = profileOverride ?? resolveStorageProfile(snap.profileName)

  if (!snap.existed || snap.previousRaw === null) {
    const r = await signedS3Request({
      profile,
      method: 'DELETE',
      bucket: snap.bucket,
      query: queryForKind(snap.kind),
    })
    if (r.status >= 400 && r.status !== 404) {
      throw new Error(
        `Rollback DELETE ${snap.kind} failed (HTTP ${r.status}): ${r.body.slice(0, 200)}`,
      )
    }
    snap.rolledBackAt = new Date().toISOString()
    saveSnapshot(snap)
    return { ok: true, snapshotId: snap.id, action: 'deleted', bucket: snap.bucket }
  }

  const contentType = snap.kind === 'policy' ? 'application/json' : 'application/xml'
  const r = await signedS3Request({
    profile,
    method: 'PUT',
    bucket: snap.bucket,
    query: queryForKind(snap.kind),
    body: snap.previousRaw,
    contentType,
    includeContentMd5: snap.kind !== 'policy',
  })
  if (r.status >= 400) {
    throw new Error(`Rollback PUT ${snap.kind} failed (HTTP ${r.status}): ${r.body.slice(0, 200)}`)
  }
  snap.rolledBackAt = new Date().toISOString()
  saveSnapshot(snap)
  return { ok: true, snapshotId: snap.id, action: 'restored', bucket: snap.bucket }
}
