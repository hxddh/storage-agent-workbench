/**
 * Bucket configuration sections: how each one is read, compared, versioned and written.
 * The version is a hash of the section's meaning, so equivalent spellings compare equal.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { bosRuleFromFields } from '../drivers/bos.js'
import { serializeCosLifecycleRule } from '../drivers/cos.js'
import { serializeOssLifecycleRules } from '../drivers/oss.js'
import { serializeS3LifecycleRule } from '../drivers/s3.js'
import type {
  BucketGovernance,
  EncryptionConfig,
  LifecycleRuleView,
  StorageDriver,
} from '../drivers/types.js'
import { ChangeError } from './errors.js'
import { CONFIG_SECTIONS, type ConfigSection, type ConfigValues } from './types.js'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** Sorted keys, no undefined, dates as ISO strings. */
export function stable(value: unknown): Json {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(stable)
  if (typeof value === 'object') {
    const out: { [key: string]: Json } = {}
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = stable(v)
    }
    return out
  }
  return value as Json
}

export const sameJson = (a: unknown, b: unknown): boolean =>
  JSON.stringify(stable(a)) === JSON.stringify(stable(b))

const asSet = (v: unknown): string[] =>
  [...new Set((Array.isArray(v) ? v : [v]).map((x) => String(x)))].sort()

function canonicalPrincipal(p: unknown): unknown {
  if (p === '*') return { AWS: ['*'] }
  if (Array.isArray(p)) return asSet(p)
  if (!p || typeof p !== 'object') return p
  return Object.fromEntries(
    Object.entries(p).map(([k, v]) => [
      k,
      // AWS stores a bare account ID as that account's root ARN.
      asSet(v).map((x) => (/^\d{12}$/.test(x) ? `arn:aws:iam::${x}:root` : x)),
    ]),
  )
}

export function canonicalStatement(statement: unknown): Json {
  if (!statement || typeof statement !== 'object') return stable(statement)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(statement)) {
    if (/^(not)?(action|resource)$/i.test(key)) out[key] = asSet(value)
    else if (/^(not)?principal$/i.test(key)) out[key] = canonicalPrincipal(value)
    else if (/^condition$/i.test(key) && value && typeof value === 'object') {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([op, keys]) => [
          op,
          keys && typeof keys === 'object'
            ? Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, asSet(v)]))
            : keys,
        ]),
      )
    } else out[key] = value
  }
  return stable(out)
}

export function policyStatements(policy: unknown): unknown[] {
  const st = (policy as { Statement?: unknown; statement?: unknown } | null) ?? {}
  const list = st.Statement ?? st.statement
  return Array.isArray(list) ? list : list ? [list] : []
}

function canonicalPolicy(policy: Record<string, unknown> | null): Json {
  if (!policy) return null
  const { Statement: _a, statement: _b, ...rest } = policy
  return stable({
    ...rest,
    Statement: policyStatements(policy)
      .map(canonicalStatement)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  })
}

/** The fields we understand, without provider-specific `raw`. */
export function lifecycleFields(r: LifecycleRuleView): Json {
  return stable({
    ...r,
    raw: undefined,
    prefix: r.prefix || '',
    transitions: r.transitions?.length ? r.transitions : undefined,
  })
}

function canonicalLifecycle(v: ConfigValues['lifecycle']): Json {
  return stable({
    transitionMinSize: v.transitionMinSize,
    rules: [...v.rules]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => ({ fields: lifecycleFields(r), raw: r.raw })),
  })
}

const canonical: { [S in ConfigSection]: (v: ConfigValues[S]) => Json } = {
  policy: canonicalPolicy,
  // Rule order decides which CORS rule answers, so it is part of the meaning.
  cors: (rules) =>
    stable(
      rules.map((r) => ({
        id: r.id || undefined,
        allowedOrigins: asSet(r.allowedOrigins),
        allowedMethods: asSet(r.allowedMethods),
        allowedHeaders: r.allowedHeaders?.length ? asSet(r.allowedHeaders) : undefined,
        exposeHeaders: r.exposeHeaders?.length ? asSet(r.exposeHeaders) : undefined,
        maxAgeSeconds: r.maxAgeSeconds,
      })),
    ),
  lifecycle: canonicalLifecycle,
  publicAccessBlock: stable,
  encryption: (v) =>
    v &&
    stable({
      ...v,
      kmsKeyId: v.kmsKeyId || undefined,
      bucketKeyEnabled: v.bucketKeyEnabled || undefined,
    }),
  referer: (v) => v && stable({ ...v, referers: asSet(v.referers) }),
  acl: stable,
}

export function sectionVersion<S extends ConfigSection>(
  section: S,
  value: ConfigValues[S],
): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical[section](value)))
    .digest('hex')
    .slice(0, 16)
}

/** Did the read-back show what we wrote? New lifecycle rules come back with provider fields filled in. */
export function matchesWritten<S extends ConfigSection>(
  section: S,
  wrote: ConfigValues[S],
  read: ConfigValues[S],
): boolean {
  if (section !== 'lifecycle')
    return sectionVersion(section, wrote) === sectionVersion(section, read)
  const w = wrote as ConfigValues['lifecycle']
  const r = read as ConfigValues['lifecycle']
  if (w.rules.length !== r.rules.length) return false
  // The size default belongs to a configuration, and without rules there is none.
  if (w.rules.length === 0) return true
  if (w.transitionMinSize && w.transitionMinSize !== r.transitionMinSize) return false
  const byId = new Map(r.rules.map((x) => [x.id, x]))
  return w.rules.every((rule) => {
    const got = byId.get(rule.id)
    if (!got) return false
    return rule.raw
      ? sameJson(rule.raw, got.raw)
      : sameJson(lifecycleFields(rule), lifecycleFields(got))
  })
}

export function sectionFrom<S extends ConfigSection>(
  gov: BucketGovernance,
  section: S,
): ConfigValues[S] {
  if (gov.unsupportedSections?.includes(section)) {
    throw new ChangeError('unsupported', `This storage does not offer ${section} settings.`)
  }
  if (gov.unreadableSections?.includes(section)) {
    throw new ChangeError(
      'unreadable',
      `The current ${section} of "${gov.bucket}" could not be read, so it cannot be changed safely: it may contain settings that would be lost.`,
    )
  }
  if (section === 'acl' && gov.aclHasMore) assertStandardAcl('custom')
  const all: ConfigValues = {
    policy: gov.policy ?? null,
    cors: gov.corsRules,
    lifecycle: { rules: gov.lifecycleRules, transitionMinSize: gov.lifecycleTransitionMinSize },
    publicAccessBlock: gov.publicAccessBlock ?? null,
    encryption:
      !gov.encryption || gov.encryption === 'None'
        ? null
        : {
            algorithm: gov.encryption as EncryptionConfig['algorithm'],
            kmsKeyId: gov.encryptionKmsKeyId,
            bucketKeyEnabled: gov.encryptionBucketKey,
          },
    referer: gov.referer ?? null,
    acl: gov.acl ?? 'private',
  }
  return all[section]
}

export interface BucketView extends BucketGovernance {
  /** Pass back as `baseVersion` when changing a section. Absent when it is unreadable or unsupported. */
  versions: Partial<Record<ConfigSection, string>>
}

export function canWriteSection(driver: StorageDriver, section: ConfigSection): boolean {
  return Boolean(
    {
      policy: driver.putBucketPolicy,
      cors: driver.putBucketCors,
      lifecycle: driver.putBucketLifecycle,
      publicAccessBlock: driver.putBucketPublicAccessBlock,
      encryption: driver.putBucketEncryption,
      referer: driver.putBucketReferer,
      acl: driver.putBucketAcl,
    }[section],
  )
}

export async function readBucket(driver: StorageDriver, bucket: string): Promise<BucketView> {
  const gov = await driver.getBucketGovernance(bucket)
  const versions: BucketView['versions'] = {}
  for (const section of CONFIG_SECTIONS) {
    const unknown =
      gov.unreadableSections?.includes(section) || gov.unsupportedSections?.includes(section)
    const mixed = section === 'acl' && gov.aclHasMore
    if (unknown || mixed || !canWriteSection(driver, section)) continue
    versions[section] = sectionVersion(section, sectionFrom(gov, section))
  }
  return { ...gov, versions }
}

export async function writeSection<S extends ConfigSection>(
  driver: StorageDriver,
  bucket: string,
  section: S,
  value: ConfigValues[S],
): Promise<void> {
  if (!canWriteSection(driver, section)) {
    throw new ChangeError(
      'unsupported',
      `${driver.provider} connections cannot change ${section} here.`,
    )
  }
  const v = value as never
  if (section === 'policy') await driver.putBucketPolicy!(bucket, v)
  else if (section === 'cors') await driver.putBucketCors!(bucket, v)
  else if (section === 'publicAccessBlock') await driver.putBucketPublicAccessBlock!(bucket, v)
  else if (section === 'encryption') await driver.putBucketEncryption!(bucket, v)
  else if (section === 'referer') await driver.putBucketReferer!(bucket, v)
  else if (section === 'acl') await driver.putBucketAcl!(bucket, v)
  else {
    const lc = value as ConfigValues['lifecycle']
    await driver.putBucketLifecycle!(bucket, lc.rules, { transitionMinSize: lc.transitionMinSize })
  }
}

const Days = z.number().int().min(1).max(36_500)
const LifecycleRule = z.strictObject({
  id: z.string().min(1).max(255),
  status: z.enum(['Enabled', 'Disabled']),
  // Required on purpose: an omitted prefix must never quietly mean "the whole bucket".
  prefix: z.string(),
  minObjectSizeBytes: z.number().int().min(0).optional(),
  transitions: z
    .array(
      // Without days it is a dated transition, which only an unchanged existing rule may have.
      z.strictObject({
        days: z.number().int().min(0).optional(),
        storageClass: z.string().min(1),
      }),
    )
    .optional(),
  expirationDays: Days.optional(),
  noncurrentExpirationDays: Days.optional(),
  abortIncompleteMultipartDays: Days.optional(),
})

export const configInput = {
  policy: z.record(z.string(), z.unknown()).nullable(),
  cors: z.array(
    z.strictObject({
      id: z.string().optional(),
      allowedOrigins: z.array(z.string().min(1)).min(1),
      allowedMethods: z.array(z.enum(['GET', 'HEAD', 'PUT', 'POST', 'DELETE'])).min(1),
      allowedHeaders: z.array(z.string()).optional(),
      exposeHeaders: z.array(z.string()).optional(),
      maxAgeSeconds: z.number().int().min(0).optional(),
    }),
  ),
  /** The complete list. Keep a rule by repeating its fields; leave it out to remove it. */
  lifecycle: z.strictObject({ rules: z.array(LifecycleRule) }),
  publicAccessBlock: z
    .strictObject({
      blockPublicAcls: z.boolean(),
      ignorePublicAcls: z.boolean(),
      blockPublicPolicy: z.boolean(),
      restrictPublicBuckets: z.boolean(),
    })
    .nullable(),
  encryption: z
    .strictObject({
      algorithm: z.enum(['AES256', 'aws:kms', 'aws:kms:dsse']),
      kmsKeyId: z.string().optional(),
      bucketKeyEnabled: z.boolean().optional(),
    })
    .nullable(),
  referer: z
    .strictObject({ allowEmpty: z.boolean(), referers: z.array(z.string().min(1)) })
    .nullable(),
  acl: z.enum(['private', 'public-read', 'public-read-write', 'authenticated-read']),
} satisfies Record<ConfigSection, z.ZodType>

/** True when our fields say everything the provider's own rule says. */
export function fullyDescribed(rule: LifecycleRuleView): boolean {
  if (!rule.raw) return true
  try {
    // Each provider has its own shape. Parsed XML has text for numbers and no list for one item.
    const text = (v: unknown) =>
      JSON.parse(JSON.stringify(v), (_k, x) =>
        typeof x === 'number' ? String(x) : Array.isArray(x) && x.length === 1 ? x[0] : x,
      )
    const plain = { ...rule, raw: undefined }
    // BOS names its bucket in each rule and refuses what it cannot express.
    if (Array.isArray((rule.raw as { resource?: unknown }).resource)) {
      return sameJson(text(bosRuleFromFields(rule)), text(rule.raw))
    }
    return [
      serializeS3LifecycleRule(plain),
      serializeCosLifecycleRule(plain),
      ...serializeOssLifecycleRules([plain]),
    ].some((own) => sameJson(text(own), text(rule.raw)))
  } catch {
    return false
  }
}

function withDays(rule: LifecycleRuleView): LifecycleRuleView {
  if (rule.transitions?.some((t) => t.days === undefined)) {
    throw new ChangeError('invalid', `Lifecycle rule "${rule.id}": every transition needs days.`)
  }
  return rule
}

/** Writing a standard ACL drops every other grant, and we do not know which those are. */
export function assertStandardAcl(current: string): void {
  if (configInput.acl.safeParse(current).success) return
  throw new ChangeError(
    'unsupported',
    'The bucket ACL has grants of its own, which would be lost. Edit it in the provider console.',
  )
}

/** Turn a caller's edited section into the exact value to write, keeping what the caller cannot see. */
export function parseSection<S extends ConfigSection>(
  section: S,
  input: unknown,
  current: ConfigValues[S],
): ConfigValues[S] {
  const parsed = configInput[section].safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new ChangeError(
      'invalid',
      `Invalid ${section}: ${issue?.path.join('.') || 'value'}: ${issue?.message ?? 'not valid'}`,
    )
  }
  if (section === 'acl') assertStandardAcl(String(current))
  if (section !== 'lifecycle') return parsed.data as ConfigValues[S]
  const cur = current as ConfigValues['lifecycle']
  const seen = new Set<string>()
  const rules = (parsed.data as { rules: LifecycleRuleView[] }).rules.map((rule) => {
    if (seen.has(rule.id))
      throw new ChangeError('invalid', `Duplicate lifecycle rule ID "${rule.id}".`)
    seen.add(rule.id)
    const existing = cur.rules.find((r) => r.id === rule.id)
    if (!existing) return withDays(rule)
    if (sameJson(lifecycleFields(existing), lifecycleFields(rule))) return existing
    if (!fullyDescribed(existing)) {
      throw new ChangeError(
        'unsupported',
        `Lifecycle rule "${rule.id}" has settings that cannot be edited here (tags, dates, version counts or provider-specific fields) and would be lost. Edit it in the provider console, or remove it and add a new rule with another ID.`,
      )
    }
    return withDays(rule)
  })
  return {
    rules,
    ...(rules.length > 0 ? { transitionMinSize: cur.transitionMinSize } : {}),
  } as ConfigValues[S]
}
