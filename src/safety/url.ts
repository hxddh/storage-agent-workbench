/**
 * Single-source URL SSRF, Bucket Name, and Public Access Block runtime validators.
 * Shared across S3/OSS/COS drivers, CORS probe, AI model clients, Safe Mutation, and Web API.
 */
import type { PublicAccessBlockConfig } from '../drivers/types.js'

const METADATA_HOSTNAMES = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'fd00:ec2::254',
])

/**
 * Returns true if the hostname points to a cloud instance metadata endpoint or
 * link-local address (IPv4 169.254.0.0/16, Alibaba 100.100.100.200, IPv6 fe80::/10,
 * IPv4-mapped IPv6 forms, and trailing-dot FQDNs like `metadata.google.internal.`).
 * Deliberately permits localhost / 127.0.0.1 / ::1 for local MinIO, LocalStack, and Ollama.
 */
export function isMetadataOrLinkLocalHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (!host) return false
  if (METADATA_HOSTNAMES.has(host)) return true
  if (host.startsWith('169.254.')) return true
  // Full IPv6 link-local range fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true
  // IPv4-mapped IPv6 forms (dotted-quad & hex pairs)
  if (
    host.startsWith('::ffff:169.254.') ||
    host === '::ffff:100.100.100.200' ||
    /^::ffff:a9fe:/i.test(host) ||
    /^::ffff:6464:64c8$/i.test(host) ||
    /^0:0:0:0:0:ffff:(?:169\.254\.|100\.100\.100\.200|a9fe:|6464:64c8)/i.test(host)
  ) {
    return true
  }
  return false
}

/**
 * Validates that an external endpoint/probe URL uses http:// or https:// and does not
 * target cloud metadata or link-local SSRF hosts.
 */
export function assertSafeExternalUrl(rawUrl: string, label = 'URL'): URL {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid ${label}: "${rawUrl}".`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked ${label}: only http:// or https:// URLs are supported.`)
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (host.includes('{') || host.includes('}') || host.includes('%7b') || host.includes('%7d')) {
    throw new Error(`Blocked ${label}: host template placeholders are not permitted in "${host}".`)
  }
  if (isMetadataOrLinkLocalHost(host)) {
    throw new Error(`Blocked ${label} to link-local/metadata host "${host}".`)
  }
  return parsed
}

/**
 * Validates a Tencent COS endpoint, allowing ONLY `{Bucket}`/`{Region}`/`{AppId}`
 * placeholders scoped to a fixed domain suffix (rejecting unknown `{...}` placeholders,
 * top-level placeholder hosts like `http://{Region}`, and any expanded metadata/link-local host).
 */
export function assertSafeCosEndpoint(
  endpoint: string,
  region: string,
  defaultBucket?: string,
): URL {
  const rawUrl = endpoint.includes('://') ? endpoint.trim() : `https://${endpoint.trim()}`
  const hostPart = rawUrl.replace(/^https?:\/\//i, '').split('/')[0] || ''
  const placeholders = hostPart.match(/\{[^}]*\}/g) || []
  const allowedCosPlaceholder = /^\{\{?(?:Bucket|Region|AppId)\}\}?$/i
  if (placeholders.some((p) => !allowedCosPlaceholder.test(p))) {
    throw new Error(`Blocked COS endpoint with disallowed host placeholder in "${hostPart}".`)
  }
  const strippedHost = hostPart.replace(/\{[^}]*\}/g, '')
  if (placeholders.length > 0 && !strippedHost.replace(/^\.+/, '').includes('.')) {
    throw new Error(
      `Blocked COS endpoint "${hostPart}": template placeholders must be scoped to a fixed domain.`,
    )
  }
  const expanded = rawUrl
    .replace(/\{\{?Bucket\}\}?/gi, defaultBucket || 'bucket')
    .replace(/\{\{?Region\}\}?/gi, region || 'ap-guangzhou')
    .replace(/\{\{?AppId\}\}?/gi, '0')
  const parsed = assertSafeExternalUrl(expanded, 'COS endpoint')
  const cleanStripped = strippedHost.replace(/^\.+/, '')
  if (cleanStripped) {
    assertSafeExternalUrl(`https://${cleanStripped}`, 'COS endpoint')
  }
  return parsed
}

/**
 * Validates a bucket name strictly against S3 / OSS / COS DNS-safe bucket naming rules.
 */
export function validateBucketName(
  raw: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Bucket name must be a string.' }
  }
  const name = raw.trim()
  if (!name) {
    return { ok: false, error: 'Bucket name is required.' }
  }
  if (name.length < 3 || name.length > 63) {
    return { ok: false, error: 'Bucket name must be between 3 and 63 characters.' }
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name)) {
    return {
      ok: false,
      error:
        'Invalid bucket name: use only lowercase letters, numbers, hyphens, and dots; start and end with a letter or number.',
    }
  }
  if (name.includes('..') || name.includes('.-') || name.includes('-.')) {
    return {
      ok: false,
      error: 'Invalid bucket name: cannot contain consecutive dots or dot-adjacent hyphens.',
    }
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) {
    return { ok: false, error: 'Invalid bucket name: cannot be formatted as an IPv4 address.' }
  }
  return { ok: true, name }
}

const PASCAL_BPA_KEYS = [
  'BlockPublicAcls',
  'IgnorePublicAcls',
  'BlockPublicPolicy',
  'RestrictPublicBuckets',
] as const

export interface StrictPascalBpaSpec {
  BlockPublicAcls: boolean
  IgnorePublicAcls: boolean
  BlockPublicPolicy: boolean
  RestrictPublicBuckets: boolean
}

/**
 * Strictly validates an AWS PascalCase PublicAccessBlock spec:
 * every one of the 4 keys MUST be a genuine JSON boolean (never `"false"` or omitted).
 */
export function parseStrictPascalBpaSpec(raw: unknown): StrictPascalBpaSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('public-access-block requires a JSON object with 4 boolean flags.')
  }
  const rec = raw as Record<string, unknown>
  for (const key of PASCAL_BPA_KEYS) {
    if (typeof rec[key] !== 'boolean') {
      throw new Error(
        `Invalid public-access-block flag "${key}": expected strict boolean (true/false), got ${typeof rec[key]}.`,
      )
    }
  }
  return {
    BlockPublicAcls: rec.BlockPublicAcls as boolean,
    IgnorePublicAcls: rec.IgnorePublicAcls as boolean,
    BlockPublicPolicy: rec.BlockPublicPolicy as boolean,
    RestrictPublicBuckets: rec.RestrictPublicBuckets as boolean,
  }
}

const CAMEL_BPA_KEYS = [
  'blockPublicAcls',
  'ignorePublicAcls',
  'blockPublicPolicy',
  'restrictPublicBuckets',
] as const

/**
 * Strictly validates a camelCase PublicAccessBlockConfig (used by Web API & drivers):
 * all 4 fields MUST be genuine JSON booleans.
 */
export function parseStrictBpaConfig(raw: unknown): PublicAccessBlockConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('publicAccessBlock must be a JSON object with 4 boolean flags.')
  }
  const rec = raw as Record<string, unknown>
  for (const key of CAMEL_BPA_KEYS) {
    if (typeof rec[key] !== 'boolean') {
      throw new Error(
        `Invalid publicAccessBlock.${key}: expected strict boolean (true/false), got ${typeof rec[key]}.`,
      )
    }
  }
  return {
    blockPublicAcls: rec.blockPublicAcls as boolean,
    ignorePublicAcls: rec.ignorePublicAcls as boolean,
    blockPublicPolicy: rec.blockPublicPolicy as boolean,
    restrictPublicBuckets: rec.restrictPublicBuckets as boolean,
  }
}
