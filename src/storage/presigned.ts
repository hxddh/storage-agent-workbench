/**
 * Deterministic Offline Presigned URL X-Ray (`sagent explain-url`).
 *
 * Zero network calls, instant (<5ms) diagnosis of AWS S3 SigV4/SigV2, Cloudflare R2,
 * Alibaba Cloud OSS, Tencent Cloud COS, Baidu BOS, and Google Cloud Storage V4 presigned URLs.
 */
export interface PresignedIssue {
  severity: 'critical' | 'warning' | 'info'
  code: string
  message: string
  fix: string
}

export interface PresignedDiagnosis {
  valid: boolean
  scheme: 'aws-sigv4' | 'aws-sigv2' | 'gcs-v4' | 'oss-v4' | 'oss' | 'cos' | 'bos' | 'unknown'
  host: string
  bucket?: string
  key?: string
  region?: string
  service?: string
  accessKeyPrefix?: string
  isTemporaryStsKey: boolean
  hasSecurityToken: boolean
  signedAt?: string
  expiresAt?: string
  expiresInSeconds?: number
  status: 'active' | 'expired' | 'not-yet-valid' | 'unknown'
  humanTimeDelta?: string
  signedHeaders: string[]
  requiredClientHeaders: string[]
  issues: PresignedIssue[]
}

export function isLikelyPresignedUrl(text: string): boolean {
  const s = text.trim()
  if (!/^https?:\/\/\S+$/i.test(s) || /\s/.test(s)) return false
  if (/[?&]authorization=bce-auth-v/i.test(s)) return true
  return /[?&](?:X-Amz-Signature|X-Amz-Algorithm|X-Goog-Signature|X-Goog-Algorithm|Signature|OSSAccessKeyId|x-oss-signature|x-oss-signature-version|q-signature|q-sign-algorithm)=/i.test(
    s,
  )
}

function parseAmzDate(raw: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw.trim())
  if (!m) return null
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatDuration(secAbs: number): string {
  const s = Math.floor(secAbs)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h`
}

const MISSING_SIGNATURE: PresignedIssue = {
  severity: 'critical',
  code: 'MISSING_SIGNATURE',
  message: 'Signature query parameter is missing.',
  fix: 'Ensure the full URL was not truncated by a terminal/chat wrap.',
}
const MISSING_TOKEN: PresignedIssue = {
  severity: 'critical',
  code: 'MISSING_STS_SECURITY_TOKEN',
  message: 'The URL was signed with a temporary key, but the security token parameter is missing.',
  fix: 'Sign with the session token of the temporary credentials.',
}

/** Like decodeURIComponent, but a stray "%" stays as it is instead of failing. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Undefined for a time no Date can hold, which counts as a missing expiry. */
function toIso(ms: number): string | undefined {
  return Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined
}

export function explainPresignedUrl(rawUrl: string, now = new Date()): PresignedDiagnosis {
  const u = new URL(rawUrl.trim())
  const q = u.searchParams
  const issues: PresignedIssue[] = []

  const getCI = (name: string): string | undefined => {
    const low = name.toLowerCase()
    for (const [k, v] of q.entries()) {
      if (k.toLowerCase() === low) return v
    }
    return undefined
  }

  // Extract bucket & key from virtual-host or path-style URL
  let bucket: string | undefined
  let key: string | undefined
  const vhMatch =
    /^(.+?)\.(?:s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com(?:\.cn)?|oss-[a-z0-9-]+\.aliyuncs\.com|cos\.[a-z0-9-]+\.(?:myqcloud\.com|tencentcos\.cn)|storage\.googleapis\.com|[0-9a-f]{32}(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com|(?:s3\.)?[a-z]{2,4}(?:-[a-z]+)?\.bcebos\.com)$/i.exec(
      u.hostname,
    )
  // "s3.bj.bcebos.com" is the whole address of a region, not a bucket.
  if (vhMatch && !/^s3$/i.test(vhMatch[1]!)) {
    bucket = vhMatch[1]
    key = decodePath(u.pathname.replace(/^\/+/, ''))
  } else {
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    bucket = parts[0] || undefined
    key = parts.length > 1 ? decodePath(parts.slice(1).join('/')) : undefined
  }

  let scheme: PresignedDiagnosis['scheme'] = 'unknown'
  if (/^bce-auth-v/i.test(getCI('authorization') ?? '')) scheme = 'bos'
  else if (getCI('X-Amz-Algorithm')) scheme = 'aws-sigv4'
  else if (getCI('X-Goog-Algorithm')) scheme = 'gcs-v4'
  else if (getCI('q-sign-algorithm')) scheme = 'cos'
  else if (getCI('x-oss-signature-version')) scheme = 'oss-v4'
  else if (getCI('OSSAccessKeyId')) scheme = 'oss'
  else if (getCI('AWSAccessKeyId')) scheme = 'aws-sigv2'

  let region: string | undefined
  let service: string | undefined
  let accessKeyPrefix: string | undefined
  let isTemporaryStsKey = false
  let signedAt: string | undefined
  let expiresAt: string | undefined
  let expiresInSeconds: number | undefined
  let status: PresignedDiagnosis['status'] = 'unknown'
  let humanTimeDelta: string | undefined
  let endless = false
  let signedHeaders: string[] = []
  const hasSecurityToken = Boolean(
    getCI('X-Amz-Security-Token') ||
      getCI('x-oss-security-token') ||
      getCI('security-token') ||
      getCI('x-cos-security-token') ||
      getCI('x-bce-security-token'),
  )

  if (scheme === 'aws-sigv4' || scheme === 'gcs-v4' || scheme === 'oss-v4') {
    // The three V4 schemes share one layout and differ in the parameter prefix.
    const p = { 'aws-sigv4': 'X-Amz-', 'gcs-v4': 'X-Goog-', 'oss-v4': 'x-oss-' }[scheme]
    const cred = getCI(`${p}Credential`) || ''
    const credParts = cred.split('/')
    if (credParts.length >= 4) {
      const ak = credParts[0]!
      accessKeyPrefix = ak.length > 8 ? `${ak.slice(0, 4)}...${ak.slice(-4)}` : ak
      isTemporaryStsKey = /^(ASIA|STS\.)/i.test(ak)
      region = credParts[2]
      service = credParts[3]
    } else {
      issues.push({
        severity: 'critical',
        code: 'MALFORMED_CREDENTIAL',
        message: 'Credential query parameter is missing or malformed.',
        fix: 'Generate the URL again with an official SDK.',
      })
    }

    const rawDate = getCI(`${p}Date`)
    const rawExp = getCI(`${p}Expires`)
    const parsedDate = rawDate ? parseAmzDate(rawDate) : null
    const expSec = rawExp ? Number(rawExp) : Number.NaN

    if (parsedDate) {
      signedAt = parsedDate.toISOString()
      if (parsedDate.getTime() - now.getTime() > 5 * 60 * 1000) {
        status = 'not-yet-valid'
        humanTimeDelta = `signed ${formatDuration((parsedDate.getTime() - now.getTime()) / 1000)} in the future`
        issues.push({
          severity: 'critical',
          code: 'FUTURE_CLOCK_SKEW',
          message: `Signing timestamp is in the future (${humanTimeDelta}) — triggers RequestTimeTooSkewed.`,
          fix: 'Sync system clock (NTP) on the signing host.',
        })
      }
      if (Number.isFinite(expSec)) {
        expiresInSeconds = expSec
        if (expSec <= 0) {
          status = 'expired'
          issues.push({
            severity: 'critical',
            code: 'INVALID_EXPIRES',
            message: `Expires (${expSec}s) must be greater than 0.`,
            fix: 'Set expires to a positive number of seconds between 1 and 604800.',
          })
        } else if (expSec > 604_800) {
          issues.push({
            severity: 'critical',
            code: 'EXPIRES_EXCEEDS_7_DAYS',
            message: `Expires (${expSec}s) exceeds the V4 maximum of 604800s (7 days).`,
            fix: 'Reduce expires to <= 604800 seconds (or use CloudFront signed URLs for longer TTLs).',
          })
        }
        const expMs = parsedDate.getTime() + expSec * 1000
        expiresAt = toIso(expMs)
        const deltaSec = (expMs - now.getTime()) / 1000
        if (expSec > 0 && deltaSec <= 0) {
          status = 'expired'
          humanTimeDelta = `expired ${formatDuration(-deltaSec)} ago`
          issues.push({
            severity: 'critical',
            code: 'URL_EXPIRED',
            message: `Presigned URL ${humanTimeDelta} (expired at ${expiresAt}).`,
            fix: 'Generate a fresh presigned URL (remember STS role credentials cap effective TTL to role session remaining lifetime).',
          })
        } else if (expSec > 0 && status !== 'not-yet-valid') {
          status = 'active'
          humanTimeDelta = `valid for ${formatDuration(deltaSec)}`
        }
      }
    }

    const rawHeaders =
      getCI(scheme === 'oss-v4' ? 'x-oss-additional-headers' : `${p}SignedHeaders`) || ''
    signedHeaders = rawHeaders
      .split(';')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)

    if (isTemporaryStsKey && !hasSecurityToken) {
      issues.push(MISSING_TOKEN)
    }

    // Host region vs credential scope region check
    const hostRegionMatch =
      scheme === 'oss-v4'
        ? /(?:^|\.)oss-(?!accelerate)([a-z0-9-]+?)(?:-internal)?\.aliyuncs\.com$/i.exec(u.hostname)
        : /(?:^|\.)s3(?:-(?:fips|accesspoint))?(?:\.dualstack)?[.-]([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$/i.exec(
            u.hostname,
          )
    if (hostRegionMatch && region && hostRegionMatch[1]!.toLowerCase() !== region.toLowerCase()) {
      issues.push({
        severity: 'critical',
        code: 'REGION_MISMATCH',
        message: `Host region "${hostRegionMatch[1]}" does not match Credential scope region "${region}"!`,
        fix: `Sign the URL using region "${hostRegionMatch[1]}" (or point to the regional endpoint for "${region}").`,
      })
    }

    if (!getCI(`${p}Signature`)) {
      issues.push(MISSING_SIGNATURE)
    }
  } else if (scheme === 'aws-sigv2' || scheme === 'oss') {
    const ak = getCI(scheme === 'oss' ? 'OSSAccessKeyId' : 'AWSAccessKeyId') || ''
    accessKeyPrefix = ak.length > 8 ? `${ak.slice(0, 4)}...${ak.slice(-4)}` : ak || undefined
    isTemporaryStsKey = /^(ASIA|STS\.)/i.test(ak)
    const expUnix = Number(getCI('Expires') || Number.NaN)
    expiresAt = toIso(expUnix * 1000)
    if (expiresAt) {
      const deltaSec = expUnix - now.getTime() / 1000
      if (deltaSec <= 0) {
        status = 'expired'
        humanTimeDelta = `expired ${formatDuration(-deltaSec)} ago`
        issues.push({
          severity: 'critical',
          code: 'URL_EXPIRED',
          message: `Presigned URL ${humanTimeDelta}.`,
          fix: 'Re-sign the URL with a future expiration timestamp.',
        })
      } else {
        status = 'active'
        humanTimeDelta = `valid for ${formatDuration(deltaSec)}`
      }
    }
    if (isTemporaryStsKey && !hasSecurityToken) issues.push(MISSING_TOKEN)
    if (!getCI('Signature')) issues.push(MISSING_SIGNATURE)
    if (scheme === 'aws-sigv2') {
      issues.push({
        severity: 'warning',
        code: 'DEPRECATED_SIGV2',
        message: 'Uses legacy SigV2 signing (rejected in newer AWS regions).',
        fix: 'Upgrade signer to AWS Signature Version 4 (AWS4-HMAC-SHA256).',
      })
    }
  } else if (scheme === 'cos') {
    const ak = getCI('q-ak') || ''
    accessKeyPrefix = ak.length > 8 ? `${ak.slice(0, 4)}...${ak.slice(-4)}` : ak || undefined
    isTemporaryStsKey = hasSecurityToken
    region = /\.cos\.([a-z0-9-]+)\.(?:myqcloud\.com|tencentcos\.cn)$/i.exec(u.hostname)?.[1]
    signedHeaders = (getCI('q-header-list') || '')
      .split(';')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    // Both hold "start;end" in Unix seconds. The signature works only while both are in range.
    const windows = ['q-sign-time', 'q-key-time'].map((p) =>
      /^(\d{1,11});(\d{1,11})$/.exec(getCI(p)?.trim() ?? ''),
    )
    if (windows.every((w) => w !== null)) {
      const start = Math.max(...windows.map((w) => Number(w![1])))
      const end = Math.min(...windows.map((w) => Number(w![2])))
      const nowSec = now.getTime() / 1000
      signedAt = new Date(start * 1000).toISOString()
      expiresAt = new Date(end * 1000).toISOString()
      expiresInSeconds = end - start
      if (end <= nowSec) {
        status = 'expired'
        humanTimeDelta = `expired ${formatDuration(nowSec - end)} ago`
        issues.push({
          severity: 'critical',
          code: 'URL_EXPIRED',
          message: `Presigned URL ${humanTimeDelta} (expired at ${expiresAt}).`,
          fix: 'Generate a fresh presigned URL.',
        })
      } else if (start > nowSec) {
        status = 'not-yet-valid'
        humanTimeDelta = `starts in ${formatDuration(start - nowSec)}`
        issues.push({
          severity: 'critical',
          code: 'NOT_YET_VALID',
          message: `The signature ${humanTimeDelta} (at ${signedAt}).`,
          fix: 'Sync the clock (NTP) on the signing host, or wait until the start time.',
        })
      } else {
        status = 'active'
        humanTimeDelta = `valid for ${formatDuration(end - nowSec)}`
      }
    }
    if (!getCI('q-signature')) {
      issues.push(MISSING_SIGNATURE)
    }
  } else if (scheme === 'bos') {
    // https://cloud.baidu.com/doc/Reference/s/njwvz1yfu
    const [, ak = '', time = '', period = '', headers = '', signature = ''] =
      getCI('authorization')!.split('/')
    accessKeyPrefix = ak.length > 8 ? `${ak.slice(0, 4)}...${ak.slice(-4)}` : ak || undefined
    isTemporaryStsKey = hasSecurityToken
    region = /(?:^|\.)([a-z]{2,4}(?:-[a-z]+)?)\.bcebos\.com$/i.exec(u.hostname)?.[1]?.toLowerCase()
    signedHeaders = headers
      .split(';')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    const start = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(time) ? Date.parse(time) : Number.NaN
    if (Number.isFinite(start) && /^(-1|\d{1,10})$/.test(period)) {
      signedAt = toIso(start)
      const age = (now.getTime() - start) / 1000
      // Links made in the console of BOS can be valid for ever, which is written as -1.
      endless = period === '-1'
      expiresInSeconds = endless ? undefined : Number(period)
      expiresAt = endless ? undefined : toIso(start + Number(period) * 1000)
      if (!endless && age >= Number(period)) {
        status = 'expired'
        humanTimeDelta = `expired ${formatDuration(age - Number(period))} ago`
        issues.push({
          severity: 'critical',
          code: 'URL_EXPIRED',
          message: `Presigned URL ${humanTimeDelta} (expired at ${expiresAt}).`,
          fix: 'Generate a fresh presigned URL.',
        })
      } else if (age < -300) {
        status = 'not-yet-valid'
        humanTimeDelta = `signed ${formatDuration(-age)} in the future`
        issues.push({
          severity: 'critical',
          code: 'FUTURE_CLOCK_SKEW',
          message: `Signing timestamp is in the future (${humanTimeDelta}).`,
          fix: 'Sync system clock (NTP) on the signing host.',
        })
      } else {
        status = 'active'
        humanTimeDelta = endless
          ? 'never expires'
          : `valid for ${formatDuration(Number(period) - age)}`
      }
    }
    if (endless) {
      issues.push({
        severity: 'warning',
        code: 'NEVER_EXPIRES',
        message:
          'This URL never expires: whoever has it can use it until the access key is removed.',
        fix: 'Generate a URL with an expiry time.',
      })
    }
    if (!signature) issues.push(MISSING_SIGNATURE)
  } else if (scheme === 'unknown') {
    issues.push({
      severity: 'warning',
      code: 'NOT_PRESIGNED',
      message: 'No presigned authentication query parameters detected (public/unsigned URL).',
      fix: 'If bucket is private, generate a SigV4 presigned URL.',
    })
  }

  if (scheme !== 'unknown' && !expiresAt && !endless) {
    issues.push({
      severity: 'critical',
      code: 'MISSING_EXPIRY',
      message: 'The signing or expiry time is missing or malformed, so the URL cannot be valid.',
      fix: 'Copy the complete URL again, or generate a fresh one.',
    })
  }

  const requiredClientHeaders = signedHeaders.filter((h) => h !== 'host')
  if (requiredClientHeaders.length > 0) {
    issues.push({
      severity: 'info',
      code: 'REQUIRED_SIGNED_HEADERS',
      message: `Client MUST send exact signed header(s): ${requiredClientHeaders.join(', ')} (omitting or altering any causes 403 SignatureDoesNotMatch).`,
      fix: `Pass matching ${requiredClientHeaders.join(', ')} header(s) in curl/browser/SDK request, or remove them from the signer.`,
    })
  }

  const hasCritical = issues.some((i) => i.severity === 'critical')
  return {
    valid: !hasCritical && scheme !== 'unknown',
    scheme,
    host: u.hostname,
    bucket,
    key,
    region,
    service,
    accessKeyPrefix,
    isTemporaryStsKey,
    hasSecurityToken,
    signedAt,
    expiresAt,
    expiresInSeconds,
    status,
    humanTimeDelta,
    signedHeaders,
    requiredClientHeaders,
    issues,
  }
}

export function formatPresignedReport(d: PresignedDiagnosis): string {
  const lines = [
    `Presigned URL X-Ray  [${d.scheme.toUpperCase()}]  Verdict: ${d.valid ? 'VALID' : 'LIKELY 403 / INVALID'}`,
    `  Target : ${d.bucket ? `s3://${d.bucket}/${d.key || ''}` : d.host}`,
    `  Host   : ${d.host}${d.region ? `  ·  Region: ${d.region}` : ''}`,
    `  Status : ${d.status}${d.humanTimeDelta ? ` (${d.humanTimeDelta})` : ''}`,
  ]
  if (d.signedAt || d.expiresAt) {
    lines.push(`  Window : ${d.signedAt || '?'} -> ${d.expiresAt || '?'}`)
  }
  if (d.accessKeyPrefix) {
    lines.push(
      `  Key    : ${d.accessKeyPrefix} (${d.isTemporaryStsKey ? 'Temporary STS' : 'Long-lived IAM'})${d.hasSecurityToken ? ' + SecurityToken' : ''}`,
    )
  }
  if (d.signedHeaders.length > 0) {
    lines.push(`  Headers: ${d.signedHeaders.join('; ')}`)
  }
  if (d.issues.length > 0) {
    lines.push('')
    for (const iss of d.issues) {
      const icon = iss.severity === 'critical' ? '✗' : iss.severity === 'warning' ? '!' : 'i'
      lines.push(`  [${icon} ${iss.severity.toUpperCase()}] ${iss.code}: ${iss.message}`)
      lines.push(`    Fix: ${iss.fix}`)
    }
  }
  return lines.join('\n')
}
