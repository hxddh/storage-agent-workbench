/**
 * Zero-Dependency S3-Compatible (AWS Signature Version 4) Read-Only Client.
 *
 * Works out-of-the-box with ZERO external CLIs (`aws`/`rclone`/`mc`) against:
 *   - AWS S3 (also auto-reads ~/.aws/credentials & AWS_* env vars)
 *   - Cloudflare R2
 *   - Alibaba Cloud OSS (S3-compatible endpoint)
 *   - Tencent Cloud COS (S3-compatible endpoint)
 *   - MinIO / Ceph RGW / Backblaze B2 / Wasabi / Custom S3
 *
 * Strictly read-only (GET / HEAD only) — safe for autonomous Agent inspection.
 */
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerRuntimeSecret } from '../safety/redact.js'
import { assertSafeExternalUrl } from '../safety/url.js'
import { readUserConfig, type StorageProfile } from '../state/files.js'

const bucketRegionCache = new Map<string, string>()
const exportedAwsCredCache = new Map<
  string,
  { profile: StorageProfile | null; expiresAt: number }
>()

/** Clear cached bucket regions & exported STS credentials (useful in tests). */
export function clearS3RuntimeCaches(): void {
  bucketRegionCache.clear()
  exportedAwsCredCache.clear()
}

export interface StorageProviderPreset {
  id: StorageProfile['provider']
  label: string
  defaultRegion: string
  endpointHint: string
  forcePathStyle: boolean
}

export const STORAGE_PRESETS: readonly StorageProviderPreset[] = [
  {
    id: 'aws',
    label: 'AWS S3',
    defaultRegion: 'us-east-1',
    endpointHint: '(leave empty for standard AWS S3)',
    forcePathStyle: false,
  },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    defaultRegion: 'auto',
    endpointHint: 'https://<account-id>.r2.cloudflarestorage.com',
    forcePathStyle: true,
  },
  {
    id: 'oss',
    label: 'Alibaba Cloud OSS (S3-compatible)',
    defaultRegion: 'cn-hangzhou',
    endpointHint: 'https://oss-cn-hangzhou.aliyuncs.com',
    forcePathStyle: false,
  },
  {
    id: 'cos',
    label: 'Tencent Cloud COS (S3-compatible)',
    defaultRegion: 'ap-guangzhou',
    endpointHint: 'https://cos.ap-guangzhou.myqcloud.com',
    forcePathStyle: false,
  },
  {
    id: 'minio',
    label: 'MinIO / Ceph RGW / Self-Hosted S3',
    defaultRegion: 'us-east-1',
    endpointHint: 'http://127.0.0.1:9000',
    forcePathStyle: true,
  },
  {
    id: 's3-compatible',
    label: 'Other S3-Compatible (Backblaze B2 / Wasabi / DigitalOcean)',
    defaultRegion: 'us-east-1',
    endpointHint: 'https://s3.us-west-004.backblazeb2.com',
    forcePathStyle: true,
  },
]

const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data, 'utf8').digest()

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function encodePath(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/')
}

function xmlDecode(str: string): string {
  const unwrapped = str.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
  return unwrapped
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

export function xmlTag(xml: string, tag: string): string | undefined {
  const m = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tag}>`,
  ).exec(xml)
  return m ? xmlDecode(m[1]!.trim()) : undefined
}

export function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = []
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tag}>`,
    'g',
  )
  for (const m of xml.matchAll(re)) out.push(m[1]!)
  return out
}

function tryExportAwsCliCredentials(
  target: string,
  cfg?: Record<string, string>,
): StorageProfile | null {
  const cached = exportedAwsCredCache.get(target)
  if (cached && cached.expiresAt > Date.now()) return cached.profile

  try {
    const args = ['configure', 'export-credentials', '--format', 'env-no-export']
    if (target && target !== 'default') args.push('--profile', target)
    const out = execFileSync('aws', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
    })
    const vars: Record<string, string> = {}
    for (const line of out.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq > 0) vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
    }
    if (!vars.AWS_ACCESS_KEY_ID || !vars.AWS_SECRET_ACCESS_KEY) {
      exportedAwsCredCache.set(target, { profile: null, expiresAt: Date.now() + 30_000 })
      return null
    }
    registerRuntimeSecret(vars.AWS_SECRET_ACCESS_KEY)
    registerRuntimeSecret(vars.AWS_SESSION_TOKEN)
    const profile: StorageProfile = {
      name: `aws:${target}`,
      provider: 'aws',
      region:
        cfg?.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint:
        cfg?.endpoint_url ||
        process.env.AWS_ENDPOINT_URL_S3 ||
        process.env.AWS_ENDPOINT_URL ||
        undefined,
      accessKeyId: vars.AWS_ACCESS_KEY_ID,
      secretAccessKey: vars.AWS_SECRET_ACCESS_KEY,
      sessionToken: vars.AWS_SESSION_TOKEN || undefined,
    }
    exportedAwsCredCache.set(target, { profile, expiresAt: Date.now() + 60_000 })
    return profile
  } catch {
    exportedAwsCredCache.set(target, { profile: null, expiresAt: Date.now() + 30_000 })
    return null
  }
}

function readAmbientAwsProfile(profileName?: string): StorageProfile | null {
  if (
    (!profileName || profileName === 'aws-env') &&
    process.env.AWS_ACCESS_KEY_ID &&
    process.env.AWS_SECRET_ACCESS_KEY
  ) {
    registerRuntimeSecret(process.env.AWS_SECRET_ACCESS_KEY)
    registerRuntimeSecret(process.env.AWS_SESSION_TOKEN)
    return {
      name: 'aws-env',
      provider: 'aws',
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint: process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL || undefined,
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
    }
  }

  const rawTarget = profileName || process.env.AWS_PROFILE || 'default'
  const target = rawTarget.startsWith('aws:') ? rawTarget.slice(4) || 'default' : rawTarget
  const parseIni = (filePath: string): Record<string, Record<string, string>> => {
    if (!existsSync(filePath)) return {}
    const sections: Record<string, Record<string, string>> = {}
    let cur = ''
    for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
      const sec = /^\[(?:profile\s+)?([^\]]+)\]$/.exec(line)
      if (sec) {
        cur = sec[1]!.trim()
        sections[cur] ||= {}
        continue
      }
      const eq = line.indexOf('=')
      if (eq > 0 && cur) {
        sections[cur]![line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim()
      }
    }
    return sections
  }

  const credsFile =
    process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), '.aws', 'credentials')
  const configFile = process.env.AWS_CONFIG_FILE || join(homedir(), '.aws', 'config')
  const creds = parseIni(credsFile)[target]
  const cfg = parseIni(configFile)[target]
  if (creds?.aws_access_key_id && creds?.aws_secret_access_key) {
    registerRuntimeSecret(creds.aws_secret_access_key)
    registerRuntimeSecret(creds.aws_session_token)
    return {
      name: `aws:${target}`,
      provider: 'aws',
      region: cfg?.region || process.env.AWS_REGION || 'us-east-1',
      endpoint: cfg?.endpoint_url || process.env.AWS_ENDPOINT_URL || undefined,
      accessKeyId: creds.aws_access_key_id,
      secretAccessKey: creds.aws_secret_access_key,
      sessionToken: creds.aws_session_token || undefined,
    }
  }
  // Transparently support AWS SSO, IAM AssumeRole, credential_process & MFA via aws CLI
  if (cfg || profileName || process.env.AWS_PROFILE) {
    return tryExportAwsCliCredentials(target, cfg)
  }
  return null
}

export function resolveStorageProfile(name?: string): StorageProfile {
  const cfg = readUserConfig()
  const profiles = cfg.storageProfiles || []
  if (name) {
    const exact = profiles.find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (exact) return exact
    const aws = readAmbientAwsProfile(name)
    if (aws) return aws
    throw new Error(
      `Storage profile "${name}" not found. Run "sagent setup" or "/storage" to connect a storage endpoint.`,
    )
  }
  if (cfg.defaultStorageProfile) {
    const def = profiles.find((p) => p.name === cfg.defaultStorageProfile)
    if (def) return def
  }
  if (profiles.length > 0) return profiles[0]!
  const aws = readAmbientAwsProfile()
  if (aws) return aws
  throw new Error(
    'No storage profile or AWS credentials found. Run "/storage" (or "sagent connect-storage") to connect AWS S3, Cloudflare R2, Aliyun OSS, Tencent COS, or MinIO.',
  )
}

export function listSafeStorageProfiles(): Array<{
  name: string
  provider: StorageProfile['provider']
  region: string
  endpoint?: string
  defaultBucket?: string
  isDefault: boolean
  source: 'sagent-config' | 'aws-ambient'
}> {
  const cfg = readUserConfig()
  const out: Array<{
    name: string
    provider: StorageProfile['provider']
    region: string
    endpoint?: string
    defaultBucket?: string
    isDefault: boolean
    source: 'sagent-config' | 'aws-ambient'
  }> = []
  for (const p of cfg.storageProfiles || []) {
    out.push({
      name: p.name,
      provider: p.provider,
      region: p.region,
      endpoint: p.endpoint,
      defaultBucket: p.defaultBucket,
      isDefault: p.name === cfg.defaultStorageProfile || cfg.storageProfiles?.length === 1,
      source: 'sagent-config',
    })
  }
  const ambient = readAmbientAwsProfile()
  if (ambient) {
    out.push({
      name: ambient.name,
      provider: ambient.provider,
      region: ambient.region,
      endpoint: ambient.endpoint,
      isDefault: out.length === 0,
      source: 'aws-ambient',
    })
  }
  return out
}

function buildS3Url(
  profile: StorageProfile,
  bucket?: string,
  key?: string,
  query?: Record<string, string>,
): URL {
  const region = profile.region || 'us-east-1'
  const rawEndpoint = profile.endpoint?.trim()
  let base: URL
  let pathStyle = profile.forcePathStyle

  if (
    !bucket &&
    profile.provider === 'cos' &&
    (!rawEndpoint || rawEndpoint.includes('myqcloud.com'))
  ) {
    base = new URL('https://service.cos.myqcloud.com')
    pathStyle = true
  } else if (rawEndpoint) {
    base = assertSafeExternalUrl(
      rawEndpoint.includes('://') ? rawEndpoint : `https://${rawEndpoint}`,
      'storage endpoint',
    )
    if (pathStyle === undefined) {
      const host = base.hostname.toLowerCase()
      const isIpOrLocal =
        host === 'localhost' ||
        /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
        host.endsWith('.r2.cloudflarestorage.com')
      pathStyle = isIpOrLocal || profile.provider === 'minio' || profile.provider === 'r2'
    }
  } else {
    base = new URL(
      region === 'us-east-1' ? 'https://s3.amazonaws.com' : `https://s3.${region}.amazonaws.com`,
    )
    if (pathStyle === undefined) pathStyle = false
  }

  // Virtual-host style only when bucket is DNS-safe (no dots with HTTPS wildcard cert issues)
  const useVirtualHost =
    Boolean(bucket) &&
    !pathStyle &&
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket!) &&
    !base.hostname.startsWith(`${bucket}.`)

  const url = new URL(base.toString())
  if (useVirtualHost && bucket) {
    url.hostname = `${bucket}.${url.hostname}`
    url.pathname = key ? `/${encodePath(key.replace(/^\/+/, ''))}` : '/'
  } else if (bucket) {
    const cleanKey = key ? `/${encodePath(key.replace(/^\/+/, ''))}` : ''
    url.pathname = `/${encodeRfc3986(bucket)}${cleanKey}`
  } else {
    url.pathname = '/'
  }

  if (query) {
    const sorted = Object.entries(query).sort(([a], [b]) => a.localeCompare(b))
    url.search = sorted.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&')
  }
  return url
}

async function executeSignedS3Once(opts: {
  profile: StorageProfile
  region: string
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE'
  bucket?: string
  key?: string
  query?: Record<string, string>
  body?: string
  contentType?: string
  includeContentMd5?: boolean
  extraHeaders?: Record<string, string>
  timeoutMs?: number
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const { profile, region, method, bucket, key, query, extraHeaders } = opts
  const effectiveProfile = region === profile.region ? profile : { ...profile, region }
  const url = buildS3Url(effectiveProfile, bucket, key, query)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const bodyBuf = opts.body !== undefined ? Buffer.from(opts.body, 'utf8') : Buffer.alloc(0)
  const payloadHash = sha256Hex(bodyBuf)

  const headersToSign: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  if (opts.contentType) {
    headersToSign['content-type'] = opts.contentType
  }
  if (opts.includeContentMd5 && bodyBuf.length > 0) {
    headersToSign['content-md5'] = createHash('md5').update(bodyBuf).digest('base64')
  }
  if (profile.sessionToken) {
    headersToSign['x-amz-security-token'] = profile.sessionToken
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headersToSign[k.toLowerCase()] = v
    }
  }

  const sortedKeys = Object.keys(headersToSign).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]!.trim()}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalQuery = query
    ? Object.entries(query)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
        .join('&')
    : ''

  const canonicalRequest = [
    method,
    url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmac(`AWS4${profile.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  const fetchHeaders: Record<string, string> = {
    ...headersToSign,
    authorization: `AWS4-HMAC-SHA256 Credential=${profile.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
  delete fetchHeaders.host

  const res = await fetch(url.toString(), {
    method,
    headers: fetchHeaders,
    redirect: 'manual',
    ...(method === 'PUT' && opts.body !== undefined ? { body: bodyBuf } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  })
  const respHeaders: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    respHeaders[k.toLowerCase()] = v
  })
  const body = method === 'HEAD' ? '' : await res.text()
  return { status: res.status, headers: respHeaders, body }
}

export async function signedS3Request(opts: {
  profile: StorageProfile
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE'
  bucket?: string
  key?: string
  query?: Record<string, string>
  body?: string
  contentType?: string
  includeContentMd5?: boolean
  extraHeaders?: Record<string, string>
  timeoutMs?: number
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const cacheKey = opts.bucket ? `${opts.profile.name}:${opts.bucket}` : ''
  const initialRegion =
    (cacheKey ? bucketRegionCache.get(cacheKey) : undefined) || opts.profile.region || 'us-east-1'

  const first = await executeSignedS3Once({ ...opts, region: initialRegion })

  // Automatic cross-region S3 redirect handling (301/307 or AuthorizationHeaderMalformed with x-amz-bucket-region)
  if (
    opts.bucket &&
    (first.status === 301 ||
      first.status === 307 ||
      (first.status === 400 && /AuthorizationHeaderMalformed|PermanentRedirect/i.test(first.body)))
  ) {
    const discovered =
      first.headers['x-amz-bucket-region']?.trim() || xmlTag(first.body, 'Region')?.trim()
    if (discovered && discovered !== initialRegion) {
      bucketRegionCache.set(cacheKey, discovered)
      return executeSignedS3Once({ ...opts, region: discovered })
    }
  }
  return first
}

export function parseS3Uri(uri?: string): { bucket?: string; key?: string } {
  if (!uri?.trim()) return {}
  const cleaned = uri
    .trim()
    .replace(/^s3:\/\//i, '')
    .replace(/^\/+/, '')
  if (!cleaned) return {}
  const slash = cleaned.indexOf('/')
  if (slash < 0) return { bucket: cleaned }
  return { bucket: cleaned.slice(0, slash), key: cleaned.slice(slash + 1) }
}

export async function testStorageProfile(profile: StorageProfile): Promise<{
  ok: boolean
  latencyMs: number
  buckets?: string[]
  checkedBucket?: string
  error?: string
  hint?: string
}> {
  const started = Date.now()
  try {
    if (profile.defaultBucket) {
      const r = await signedS3Request({
        profile,
        method: 'HEAD',
        bucket: profile.defaultBucket,
        timeoutMs: 10_000,
      })
      const latencyMs = Date.now() - started
      if (r.status >= 200 && r.status < 300) {
        return { ok: true, latencyMs, checkedBucket: profile.defaultBucket }
      }
      const errCode = xmlTag(r.body, 'Code') || `HTTP ${r.status}`
      return {
        ok: false,
        latencyMs,
        error: `${errCode} on bucket "${profile.defaultBucket}"`,
        hint:
          r.status === 403
            ? 'Check Access Key, Secret Key, Region, and bucket read permissions.'
            : r.status === 404
              ? `Bucket "${profile.defaultBucket}" not found in region "${profile.region}".`
              : 'Verify endpoint URL and network reachability.',
      }
    }

    const r = await signedS3Request({ profile, method: 'GET', timeoutMs: 10_000 })
    const latencyMs = Date.now() - started
    if (r.status >= 200 && r.status < 300) {
      const buckets = xmlBlocks(r.body, 'Bucket')
        .map((b) => xmlTag(b, 'Name') || '')
        .filter(Boolean)
      return { ok: true, latencyMs, buckets }
    }
    const errCode = xmlTag(r.body, 'Code') || `HTTP ${r.status}`
    const errMsg = xmlTag(r.body, 'Message') || ''
    return {
      ok: false,
      latencyMs,
      error: `${errCode}${errMsg ? `: ${errMsg}` : ''}`,
      hint:
        r.status === 403
          ? 'Credentials rejected or lacking s3:ListAllMyBuckets — try specifying a default bucket name if scoped to one bucket.'
          : 'Check endpoint URL, region, and clock sync.',
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
      hint: 'Check endpoint URL, DNS, TLS, or firewall/proxy settings.',
    }
  }
}

export async function s3List(profile: StorageProfile, uri?: string, limit = 100) {
  const { bucket, key } = parseS3Uri(uri)
  if (!bucket) {
    const r = await signedS3Request({ profile, method: 'GET' })
    if (r.status >= 400) {
      throw new Error(
        `ListBuckets failed (HTTP ${r.status}): ${xmlTag(r.body, 'Code') || ''} ${xmlTag(r.body, 'Message') || r.body.slice(0, 200)}`.trim(),
      )
    }
    const buckets = xmlBlocks(r.body, 'Bucket').map((b) => ({
      name: xmlTag(b, 'Name') || '',
      createdAt: xmlTag(b, 'CreationDate') || '',
    }))
    return {
      profile: profile.name,
      provider: profile.provider,
      bucketCount: buckets.length,
      buckets,
    }
  }

  const maxTotal = Math.min(Math.max(1, limit), 50_000)
  const objects: Array<{
    key: string
    size: number
    lastModified: string
    storageClass: string
    etag: string
  }> = []
  let continuationToken: string | undefined
  let truncated = false
  let pages = 0

  while (objects.length < maxTotal && pages < 50) {
    pages++
    const remaining = maxTotal - objects.length
    const query: Record<string, string> = {
      'list-type': '2',
      'max-keys': String(Math.min(remaining, 1000)),
    }
    if (key) query.prefix = key
    if (continuationToken) query['continuation-token'] = continuationToken

    const r = await signedS3Request({ profile, method: 'GET', bucket, query })
    if (r.status >= 400) {
      throw new Error(
        `ListObjectsV2 failed on "${bucket}" (HTTP ${r.status}): ${xmlTag(r.body, 'Code') || ''} ${xmlTag(r.body, 'Message') || ''}`.trim(),
      )
    }

    for (const c of xmlBlocks(r.body, 'Contents')) {
      objects.push({
        key: xmlTag(c, 'Key') || '',
        size: Number(xmlTag(c, 'Size') || 0),
        lastModified: xmlTag(c, 'LastModified') || '',
        storageClass: xmlTag(c, 'StorageClass') || 'STANDARD',
        etag: (xmlTag(c, 'ETag') || '').replace(/"/g, ''),
      })
    }

    const isTrunc = xmlTag(r.body, 'IsTruncated') === 'true'
    const nextTok = xmlTag(r.body, 'NextContinuationToken')
    if (isTrunc && nextTok && objects.length < maxTotal) {
      continuationToken = nextTok
    } else {
      truncated = isTrunc
      break
    }
  }

  const totalBytes = objects.reduce((s, o) => s + o.size, 0)
  const smallUnder128KiB = objects.filter((o) => o.size < 131_072).length
  const storageClasses: Record<string, { count: number; bytes: number }> = {}
  for (const o of objects) {
    const sc = o.storageClass || 'STANDARD'
    storageClasses[sc] ||= { count: 0, bytes: 0 }
    storageClasses[sc]!.count++
    storageClasses[sc]!.bytes += o.size
  }

  return {
    profile: profile.name,
    bucket,
    prefix: key || '',
    count: objects.length,
    pagesScanned: pages,
    truncated,
    totalBytes,
    smallObjectsUnder128KiB: smallUnder128KiB,
    storageClasses,
    objects,
  }
}

export async function s3Stat(profile: StorageProfile, uri: string) {
  const { bucket, key } = parseS3Uri(uri)
  if (!bucket || !key) throw new Error('Expected s3://<bucket>/<key>')
  const r = await signedS3Request({ profile, method: 'HEAD', bucket, key })
  if (r.status >= 400) {
    throw new Error(`HeadObject failed (HTTP ${r.status}) on s3://${bucket}/${key}`)
  }
  return {
    profile: profile.name,
    bucket,
    key,
    size: Number(r.headers['content-length'] || 0),
    contentType: r.headers['content-type'],
    etag: r.headers.etag?.replace(/"/g, ''),
    lastModified: r.headers['last-modified'],
    storageClass: r.headers['x-amz-storage-class'] || 'STANDARD',
    sse: r.headers['x-amz-server-side-encryption'],
    kmsKeyId: r.headers['x-amz-server-side-encryption-aws-kms-key-id'],
    versionId: r.headers['x-amz-version-id'],
  }
}

export async function s3HeadBytes(profile: StorageProfile, uri: string, maxBytes = 4096) {
  const { bucket, key } = parseS3Uri(uri)
  if (!bucket || !key) throw new Error('Expected s3://<bucket>/<key>')
  const end = Math.max(0, Math.min(maxBytes, 65_536) - 1)
  const r = await signedS3Request({
    profile,
    method: 'GET',
    bucket,
    key,
    extraHeaders: { range: `bytes=0-${end}` },
  })
  if (r.status >= 400) {
    throw new Error(`GetObject failed (HTTP ${r.status}) on s3://${bucket}/${key}`)
  }
  return {
    profile: profile.name,
    bucket,
    key,
    contentRange: r.headers['content-range'],
    preview: r.body,
  }
}

export async function s3InspectBucket(profile: StorageProfile, bucketRaw: string) {
  const bucket = parseS3Uri(bucketRaw).bucket || bucketRaw.trim()
  if (!bucket) throw new Error('Bucket name is required')

  const tryQuery = async (query: Record<string, string>) => {
    try {
      const r = await signedS3Request({ profile, method: 'GET', bucket, query, timeoutMs: 10_000 })
      if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status, body: r.body }
      return {
        ok: false,
        status: r.status,
        code: xmlTag(r.body, 'Code') || `HTTP_${r.status}`,
      }
    } catch (err) {
      return { ok: false, status: 0, code: err instanceof Error ? err.message : String(err) }
    }
  }

  const [policy, versioning, encryption, lifecycle, publicAccessBlock, uploads, sample] =
    await Promise.all([
      tryQuery({ policy: '' }),
      tryQuery({ versioning: '' }),
      tryQuery({ encryption: '' }),
      tryQuery({ lifecycle: '' }),
      tryQuery({ publicAccessBlock: '' }),
      tryQuery({ uploads: '', 'max-uploads': '50' }),
      s3List(profile, `s3://${bucket}/`, 50).catch((e) => ({
        error: e instanceof Error ? e.message : String(e),
      })),
    ])

  return {
    profile: profile.name,
    provider: profile.provider,
    bucket,
    versioning: versioning.ok
      ? xmlTag(versioning.body!, 'Status') || 'Unversioned'
      : versioning.code,
    encryption: encryption.ok
      ? xmlTag(encryption.body!, 'SSEAlgorithm') || 'Configured'
      : encryption.code,
    publicAccessBlock: publicAccessBlock.ok
      ? {
          blockPublicAcls: xmlTag(publicAccessBlock.body!, 'BlockPublicAcls') === 'true',
          ignorePublicAcls: xmlTag(publicAccessBlock.body!, 'IgnorePublicAcls') === 'true',
          blockPublicPolicy: xmlTag(publicAccessBlock.body!, 'BlockPublicPolicy') === 'true',
          restrictPublicBuckets:
            xmlTag(publicAccessBlock.body!, 'RestrictPublicBuckets') === 'true',
        }
      : publicAccessBlock.code,
    policy: policy.ok
      ? (() => {
          try {
            return JSON.parse(policy.body!)
          } catch {
            return policy.body
          }
        })()
      : policy.code,
    lifecycleRulesCount: lifecycle.ok ? xmlBlocks(lifecycle.body!, 'Rule').length : 0,
    lifecycleStatus: lifecycle.ok ? 'configured' : lifecycle.code,
    incompleteMultipartUploadsSample: uploads.ok ? xmlBlocks(uploads.body!, 'Upload').length : 0,
    objectSample: sample,
  }
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

export function formatS3ProfilesTerminal(
  profiles: ReturnType<typeof listSafeStorageProfiles>,
): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  const grn = (s: string) => `\x1b[32m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
  if (profiles.length === 0) {
    return dim('No storage profiles connected. Run "sagent storage" or "/storage" to connect.')
  }
  return [
    b('Connected Object Storage Profiles'),
    ...profiles.map(
      (p) =>
        `  ${p.isDefault ? grn('★') : ' '} ${b(p.name.padEnd(16))} ${p.provider.padEnd(10)} ${p.region.padEnd(14)} ${dim(p.endpoint || '(default AWS)')}${p.defaultBucket ? `  bucket=${p.defaultBucket}` : ''}  ${dim(`[${p.source}]`)}`,
    ),
  ].join('\n')
}

export function formatS3ListTerminal(result: Awaited<ReturnType<typeof s3List>>): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  const cyn = (s: string) => `\x1b[36m${s}\x1b[0m`
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
  if ('buckets' in result && result.buckets) {
    const lines = [
      b(`Buckets (${result.bucketCount}) — ${result.profile} [${result.provider}]`),
      ...result.buckets.map(
        (bk) =>
          `  ${cyn(`s3://${bk.name}`)}  ${dim(bk.createdAt ? bk.createdAt.slice(0, 19) : '')}`,
      ),
    ]
    return lines.join('\n')
  }
  if (!('objects' in result)) return JSON.stringify(result, null, 2)
  const lines = [
    b(
      `s3://${result.bucket}/${result.prefix}  (${result.count}${result.truncated ? '+ [truncated]' : ''} objects · ${fmtBytes(result.totalBytes)} · <128KiB: ${result.smallObjectsUnder128KiB})`,
    ),
    ...result.objects
      .slice(0, 60)
      .map(
        (o) =>
          `  ${fmtBytes(o.size).padStart(10)}  ${dim(o.storageClass.padEnd(12))}  ${dim(o.lastModified.slice(0, 19))}  ${o.key}`,
      ),
  ]
  if (result.objects.length > 60) {
    lines.push(dim(`  ... and ${result.objects.length - 60} more (pass --json for full output)`))
  }
  return lines.join('\n')
}

export function formatS3StatTerminal(res: Awaited<ReturnType<typeof s3Stat>>): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  return [
    b(`s3://${res.bucket}/${res.key}`),
    `  Size          : ${fmtBytes(res.size)} (${res.size} bytes)`,
    `  StorageClass  : ${res.storageClass}`,
    `  ContentType   : ${res.contentType || 'unknown'}`,
    `  ETag          : ${res.etag || '—'}`,
    `  LastModified  : ${res.lastModified || '—'}`,
    `  Encryption    : ${res.sse || 'none'}${res.kmsKeyId ? ` (${res.kmsKeyId})` : ''}`,
    ...(res.versionId ? [`  VersionId     : ${res.versionId}`] : []),
  ].join('\n')
}

export function formatS3BucketInspectTerminal(
  res: Awaited<ReturnType<typeof s3InspectBucket>>,
): string {
  const b = (s: string) => `\x1b[1m${s}\x1b[0m`
  const bpaText =
    typeof res.publicAccessBlock === 'object' && res.publicAccessBlock
      ? Object.entries(res.publicAccessBlock)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')
      : String(res.publicAccessBlock)
  return [
    b(`Bucket Inspection: s3://${res.bucket} (${res.profile} / ${res.provider})`),
    `  Versioning    : ${res.versioning}`,
    `  Encryption    : ${res.encryption}`,
    `  PublicAccess  : ${bpaText}`,
    `  Lifecycle     : ${res.lifecycleStatus} (${res.lifecycleRulesCount} rule(s))`,
    `  Open Multipart: ${res.incompleteMultipartUploadsSample}`,
    `  Bucket Policy : ${typeof res.policy === 'string' ? res.policy : 'Present (pass --json to print full JSON)'}`,
  ].join('\n')
}
