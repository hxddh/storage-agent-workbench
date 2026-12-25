/**
 * Deterministic Truth Engine #4:
 * 1. DNS-Pinned Unsigned HTTP / CORS / TLS / Latency Probe (SSRF-hardened).
 * 2. SigV4 & Presigned URL Decoder + Diagnostics (detects expiry, clock skew,
 *    region/host/path-style mismatch, and missing X-Amz-Security-Token for STS keys).
 */
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { redactValue } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'

const PRIVATE_RANGES = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_RANGES.addSubnet(net, bits, 'ipv4')
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE_RANGES.addSubnet(net, bits, 'ipv6')
}

const FORBIDDEN_CRED_HEADERS =
  /^(authorization|cookie|proxy-authorization|x-amz-security-token|x-amz-credential|x-amz-signature|x-amz-date|x-amz-content-sha256)$/i

export function isPublicIp(address: string): boolean {
  const family = isIP(address)
  if (!family) return false
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (mapped) return !PRIVATE_RANGES.check(mapped, 'ipv4')
  return !PRIVATE_RANGES.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

export interface NetProbeResult {
  url: string
  method: 'HEAD' | 'GET' | 'OPTIONS'
  addresses: string[]
  status: number
  headers: Record<string, string | string[] | undefined>
  tls: {
    protocol: string | null
    subject: unknown
    issuer: unknown
    subjectAltName?: string
    validFrom?: string
    validTo?: string
    authorized: boolean
    authorizationError: string | null
  } | null
  bodyPreview?: string
  timingMs: { dns: number; ttfb: number; total: number }
}

/**
 * Send one unsigned, DNS-pinned, non-redirecting HTTP probe.
 * Private network addresses are refused unless explicitly matching the configured
 * custom endpoint host (e.g. local MinIO / VPC Ceph RGW).
 */
export async function runNetProbe(params: {
  url: string
  method?: 'HEAD' | 'GET' | 'OPTIONS'
  headers?: Record<string, string>
  allowedPrivateHost?: string
  signal?: AbortSignal
}): Promise<NetProbeResult> {
  const parsed = new URL(params.url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityPolicyError('PROBE_SCHEME', 'Probe supports only http:// and https:// URLs.')
  }
  if (parsed.username || parsed.password) {
    throw new SecurityPolicyError(
      'PROBE_CREDENTIALS',
      'Probe URL must not contain user:pass credentials.',
    )
  }
  const headers = params.headers ?? {}
  const badHeaders = Object.keys(headers).filter((h) => FORBIDDEN_CRED_HEADERS.test(h))
  if (badHeaders.length > 0) {
    throw new SecurityPolicyError(
      'PROBE_CREDENTIAL_HEADER',
      `Probe refuses credential-bearing headers: ${badHeaders.join(', ')}.`,
    )
  }

  const method = params.method ?? 'HEAD'
  const started = Date.now()
  const resolved = await lookup(parsed.hostname.replace(/^\[|\]$/g, ''), { all: true })
  const dnsMs = Date.now() - started
  const addresses = resolved.map((r) => r.address)

  const allowPrivate =
    Boolean(params.allowedPrivateHost) &&
    (parsed.hostname === params.allowedPrivateHost ||
      parsed.hostname.endsWith(`.${params.allowedPrivateHost}`))

  if (!allowPrivate && !resolved.every((r) => isPublicIp(r.address))) {
    throw new SecurityPolicyError(
      'PROBE_PRIVATE_IP_BLOCKED',
      `Host "${parsed.hostname}" resolves to non-public IP (${addresses.join(', ')}). Blocked to prevent SSRF.`,
    )
  }

  const pinned = resolved[0]!
  return new Promise<NetProbeResult>((resolvePromise, reject) => {
    const fn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = fn(
      parsed,
      {
        method,
        headers,
        signal: params.signal,
        lookup: (_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) =>
          opts?.all
            ? cb(null, [{ address: pinned.address, family: pinned.family }])
            : cb(null, pinned.address, pinned.family),
      } as never,
      (res) => {
        const ttfbMs = Date.now() - started
        const socket = res.socket as TLSSocket
        const cert =
          typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate() : null
        const chunks: Buffer[] = []
        let size = 0
        let settled = false
        const MAX_BODY = 4096

        const finish = () => {
          if (settled) return
          settled = true
          const out: NetProbeResult = {
            url: parsed.toString(),
            method,
            addresses,
            status: res.statusCode ?? 0,
            headers: redactValue(res.headers) as Record<string, string | string[] | undefined>,
            tls:
              cert && Object.keys(cert).length > 0
                ? {
                    protocol: socket.getProtocol?.() ?? null,
                    subject: cert.subject,
                    issuer: cert.issuer,
                    subjectAltName: cert.subjectaltname,
                    validFrom: cert.valid_from,
                    validTo: cert.valid_to,
                    authorized: socket.authorized,
                    authorizationError: socket.authorizationError
                      ? String(socket.authorizationError)
                      : null,
                  }
                : null,
            ...(method === 'GET' ? { bodyPreview: Buffer.concat(chunks).toString('utf8') } : {}),
            timingMs: { dns: dnsMs, ttfb: ttfbMs, total: Date.now() - started },
          }
          resolvePromise(out)
        }

        res.on('data', (chunk: Buffer) => {
          if (method !== 'GET') return
          const take = chunk.subarray(0, MAX_BODY - size)
          if (take.length > 0) {
            chunks.push(take)
            size += take.length
          }
          if (size >= MAX_BODY) {
            finish()
            res.destroy()
          }
        })
        res.on('end', finish)
        res.on('close', finish)
      },
    )
    req.on('error', reject)
    req.end()
  })
}

export interface PresignedUrlDiagnosis {
  validFormat: boolean
  scheme: string
  host: string
  path: string
  algorithm: string | null
  accessKeyId: string | null
  credentialDate: string | null
  region: string | null
  service: string | null
  signedAtIso: string | null
  expiresSeconds: number | null
  expiresAtIso: string | null
  isExpired: boolean | null
  signedHeaders: string[]
  hasSecurityToken: boolean
  issues: string[]
}

/**
 * Decode and diagnose an S3 SigV4 presigned URL (without ever returning the signature itself).
 */
export function diagnosePresignedUrl(rawUrl: string, now = new Date()): PresignedUrlDiagnosis {
  const issues: string[] = []
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return {
      validFormat: false,
      scheme: '',
      host: '',
      path: '',
      algorithm: null,
      accessKeyId: null,
      credentialDate: null,
      region: null,
      service: null,
      signedAtIso: null,
      expiresSeconds: null,
      expiresAtIso: null,
      isExpired: null,
      signedHeaders: [],
      hasSecurityToken: false,
      issues: ['Invalid URL syntax.'],
    }
  }

  const q = url.searchParams
  const algorithm = q.get('X-Amz-Algorithm')
  const credential = q.get('X-Amz-Credential')
  const amzDate = q.get('X-Amz-Date')
  const expiresRaw = q.get('X-Amz-Expires')
  const signedHeadersRaw = q.get('X-Amz-SignedHeaders')
  const hasSecurityToken = q.has('X-Amz-Security-Token')
  const hasSignature = q.has('X-Amz-Signature')

  if (algorithm !== 'AWS4-HMAC-SHA256') {
    issues.push(
      `Unexpected or missing X-Amz-Algorithm (${algorithm ?? 'missing'}). Expected AWS4-HMAC-SHA256.`,
    )
  }
  if (!hasSignature) {
    issues.push('Missing X-Amz-Signature query parameter.')
  }

  const credParts = credential?.split('/') ?? []
  const accessKeyId = credParts[0] ?? null
  const credentialDate = credParts[1] ?? null
  const region = credParts[2] ?? null
  const service = credParts[3] ?? null

  if (credParts.length !== 5 || credParts[4] !== 'aws4_request') {
    issues.push(
      'X-Amz-Credential does not follow "<AccessKey>/<YYYYMMDD>/<region>/<service>/aws4_request".',
    )
  }
  if (service && service !== 's3') {
    issues.push(`Credential scope service is "${service}", expected "s3".`)
  }
  if (accessKeyId?.startsWith('ASIA') && !hasSecurityToken) {
    issues.push(
      'Access key starts with ASIA (temporary STS credential), but X-Amz-Security-Token is missing! S3 will reject with InvalidAccessKeyId / ExpiredToken.',
    )
  }

  // Check host region mismatch for AWS standard virtual-hosted or regional endpoints
  const hostRegionMatch = /\.s3[.-]([a-z0-9-]+)\.amazonaws\.com$/i.exec(url.hostname)
  if (hostRegionMatch && region && hostRegionMatch[1] !== region) {
    issues.push(
      `Region mismatch: host points to "${hostRegionMatch[1]}" but X-Amz-Credential is signed for "${region}".`,
    )
  }

  let signedAtIso: string | null = null
  let expiresAtIso: string | null = null
  let isExpired: boolean | null = null
  const expiresSeconds = expiresRaw ? Number(expiresRaw) : null

  if (amzDate && /^\d{8}T\d{6}Z$/.test(amzDate)) {
    const iso = `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`
    const signedAt = new Date(iso)
    signedAtIso = signedAt.toISOString()
    if (expiresSeconds !== null && Number.isFinite(expiresSeconds)) {
      if (expiresSeconds > 604800) {
        issues.push(`X-Amz-Expires is ${expiresSeconds}s (> 7 days / 604800s S3 SigV4 maximum).`)
      }
      const expiresAt = new Date(signedAt.getTime() + expiresSeconds * 1000)
      expiresAtIso = expiresAt.toISOString()
      isExpired = now.getTime() > expiresAt.getTime()
      if (isExpired) {
        issues.push(`Presigned URL EXPIRED at ${expiresAtIso} (current time ${now.toISOString()}).`)
      }
    }
    if (signedAt.getTime() - now.getTime() > 15 * 60_000) {
      issues.push(`Clock skew detected: X-Amz-Date (${signedAtIso}) is >15 minutes in the future.`)
    }
  } else {
    issues.push('Missing or malformed X-Amz-Date (expected YYYYMMDDTHHMMSSZ).')
  }

  const signedHeaders = signedHeadersRaw ? signedHeadersRaw.split(';').filter(Boolean) : []
  if (signedHeaders.length === 0 || !signedHeaders.includes('host')) {
    issues.push('X-Amz-SignedHeaders must include "host".')
  }
  const extraSigned = signedHeaders.filter((h) => h !== 'host')
  if (extraSigned.length > 0) {
    issues.push(
      `Client MUST send exact matching headers for signed headers: ${extraSigned.join(', ')} (missing or altered values trigger SignatureDoesNotMatch).`,
    )
  }

  return {
    validFormat: true,
    scheme: url.protocol.replace(':', ''),
    host: url.host,
    path: url.pathname,
    algorithm,
    accessKeyId,
    credentialDate,
    region,
    service,
    signedAtIso,
    expiresSeconds,
    expiresAtIso,
    isExpired,
    signedHeaders,
    hasSecurityToken,
    issues,
  }
}
