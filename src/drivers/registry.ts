/**
 * Unified Multi-Cloud Driver Registry & Zero-Friction Ambient Connection Discovery.
 *
 * - Instantiates the right official SDK driver (AWS SDK v3 / ali-oss / cos-nodejs-sdk-v5 / Sandbox)
 * - Auto-discovers existing local cloud credentials from:
 *     ~/.aws/credentials, AWS_* env vars, ~/.ossutilconfig, ~/.cos.yaml,
 *     ~/.config/rclone/rclone.conf, ~/.mc/config.json
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  NoConnectionError,
  readUserConfig,
  resolveStorageProfile,
  type StorageProfile,
  upsertStorageProfile,
} from '../state/files.js'
import { CosStorageDriver, resolveCosEndpoint } from './cos.js'
import { OssStorageDriver, ossRegionOfHost } from './oss.js'
import { asBosProfile, S3StorageDriver } from './s3.js'
import { SandboxStorageDriver } from './sandbox.js'
import type { DiscoveredConnection, StorageDriver } from './types.js'

const driverCache = new Map<string, { fingerprint: string; driver: StorageDriver }>()
let singletonSandbox: SandboxStorageDriver | null = null

export function getSandboxDriver(): SandboxStorageDriver {
  if (!singletonSandbox) singletonSandbox = new SandboxStorageDriver()
  return singletonSandbox
}

export function resetSandboxDriver(): void {
  singletonSandbox = new SandboxStorageDriver()
}

export function clearDriverCache(connectionId?: string): void {
  if (connectionId) {
    driverCache.delete(connectionId.trim().toLowerCase())
    return
  }
  driverCache.clear()
}

export function createDriverFromProfile(profile: StorageProfile): StorageDriver {
  if (profile.provider === 'oss') return new OssStorageDriver(profile)
  if (profile.provider === 'cos') return new CosStorageDriver(profile)
  return new S3StorageDriver(asBosProfile(profile))
}

/** AWS runs separate clouds: a bucket name in one says nothing about the others. */
const partitionOf = (region: string | undefined) =>
  /^(cn|us-gov|us-iso[a-z]*|eu-isoe|eusc)-/.exec(region ?? '')?.[0].replace(/^(.*)-$/, '-$1') ?? ''

/** Which provider, endpoint and account a connection name stands for right now. */
export function connectionTarget(connectionId: string): { place: string; account: string } {
  if (connectionId === 'sandbox') return { place: 'sandbox', account: '' }
  const { provider, endpoint, region, accessKeyId } = resolveStorageProfile(connectionId)
  return {
    place: `${provider}${provider === 'aws' ? partitionOf(region) : ''} ${endpoint?.trim() ?? ''}`,
    account: createHash('sha256').update(accessKeyId).digest('hex').slice(0, 16),
  }
}

export function getDriver(connectionId?: string): StorageDriver {
  const id = (connectionId || '').trim()
  if (id === 'sandbox') return getSandboxDriver()

  let chosen: StorageProfile
  try {
    chosen = resolveStorageProfile(id || undefined)
  } catch (err) {
    // Nothing is connected yet: show the demo data. A named connection must exist.
    if (err instanceof NoConnectionError && !id) return getSandboxDriver()
    throw err
  }

  const secretHash = createHash('sha256')
    .update(`${chosen.secretAccessKey || ''}\0${chosen.sessionToken || ''}`)
    .digest('hex')
  const fp = JSON.stringify([
    chosen.name,
    chosen.provider,
    chosen.region,
    chosen.endpoint,
    chosen.accessKeyId,
    secretHash,
    chosen.defaultBucket,
    chosen.forcePathStyle,
  ])
  const cacheKey = chosen.name.toLowerCase()
  const cached = driverCache.get(cacheKey)
  if (cached && cached.fingerprint === fp) return cached.driver

  // Evict without calling destroy() so active transfers/streams holding the previous driver finish cleanly
  const driver = createDriverFromProfile(chosen)
  driverCache.set(cacheKey, { fingerprint: fp, driver })
  return driver
}

function parseIniSections(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  let cur = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[(.+)\]$/.exec(line)
    if (sec) {
      cur = sec[1]!.trim()
      if (!out[cur]) out[cur] = {}
      continue
    }
    const eq = line.indexOf('=')
    if (eq > 0 && cur) {
      const k = line.slice(0, eq).trim()
      const v = line
        .slice(eq + 1)
        .replace(/\s[#;].*$/, '') // a comment at the end of the line
        .trim()
        .replace(/^["']|["']$/g, '')
      out[cur]![k] = v
    }
  }
  return out
}

/**
 * Where an imported OSS or COS connection points. The public endpoint of a region says no more than
 * the region, and without it buckets in every region work. Others, e.g. internal ones, are kept.
 */
function placeOf(
  provider: 'oss' | 'cos',
  rawEndpoint: string | undefined,
  configured: string | undefined,
): { region: string; endpoint?: string; note: string } {
  const endpoint = rawEndpoint?.trim()
  const fromHost =
    endpoint &&
    (provider === 'oss' ? ossRegionOfHost(endpoint) : resolveCosEndpoint(endpoint).region)
  const region = fromHost || configured || (provider === 'oss' ? 'oss-cn-hangzhou' : 'ap-guangzhou')
  const url = endpoint && (endpoint.includes('://') ? endpoint : `https://${endpoint}`)
  const plain =
    provider === 'oss' ? `https://${region}.aliyuncs.com` : `https://cos.${region}.myqcloud.com`
  return {
    region,
    endpoint: url && url.replace(/\/+$/, '').toLowerCase() !== plain ? url : undefined,
    note: fromHost || configured ? '' : ` (names no region: ${region} is assumed)`,
  }
}

/**
 * Discovers real cloud credentials already present on the user's machine so they can
 * import AWS / Aliyun OSS / Tencent COS / MinIO / R2 in 1 click without re-typing keys.
 */
export function discoverAmbientConnections(): DiscoveredConnection[] {
  const home = homedir()
  const found: DiscoveredConnection[] = []

  // 1. Environment variables (AWS)
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    found.push({
      source: 'aws-env',
      suggestedName: 'aws-env',
      provider: 'aws',
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint: process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL || undefined,
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
      detail: 'Active AWS_ACCESS_KEY_ID environment variables',
    })
  }

  // 2. ~/.aws/credentials (+ region from ~/.aws/config)
  const awsCredPath = process.env.AWS_SHARED_CREDENTIALS_FILE || join(home, '.aws', 'credentials')
  const awsCfgPath = process.env.AWS_CONFIG_FILE || join(home, '.aws', 'config')
  if (existsSync(awsCredPath)) {
    try {
      const creds = parseIniSections(readFileSync(awsCredPath, 'utf8'))
      const cfgMap = existsSync(awsCfgPath)
        ? parseIniSections(readFileSync(awsCfgPath, 'utf8'))
        : {}
      for (const [sec, kv] of Object.entries(creds)) {
        if (!kv.aws_access_key_id || !kv.aws_secret_access_key) continue
        const cfgSec = cfgMap[sec] || cfgMap[`profile ${sec}`] || {}
        found.push({
          source: 'aws-config',
          suggestedName: sec === 'default' ? 'aws-default' : `aws-${sec}`,
          provider: 'aws',
          region: cfgSec.region || kv.region || 'us-east-1',
          endpoint: cfgSec.endpoint_url || undefined,
          accessKeyId: kv.aws_access_key_id,
          secretAccessKey: kv.aws_secret_access_key,
          sessionToken: kv.aws_session_token || undefined,
          detail: `~/.aws/credentials [${sec}]`,
        })
      }
    } catch {
      // ignore unreadable file
    }
  }

  // 3. ~/.ossutilconfig (Aliyun OSS official CLI)
  const ossPath = join(home, '.ossutilconfig')
  if (existsSync(ossPath)) {
    try {
      const secs = parseIniSections(readFileSync(ossPath, 'utf8'))
      const c = secs.Credentials || secs.default || Object.values(secs)[0]
      if (c?.accessKeyID && c?.accessKeySecret) {
        const { note, ...place } = placeOf('oss', c.endpoint, c.region)
        found.push({
          source: 'ossutil',
          suggestedName: 'aliyun-oss',
          provider: 'oss',
          ...place,
          accessKeyId: c.accessKeyID,
          secretAccessKey: c.accessKeySecret,
          sessionToken: c.stsToken || undefined,
          detail: `~/.ossutilconfig${note}`,
        })
      }
    } catch {
      // ignore
    }
  }

  // 4. ~/.cos.yaml (Tencent COS CLI)
  const cosPath = join(home, '.cos.yaml')
  if (existsSync(cosPath)) {
    try {
      const text = readFileSync(cosPath, 'utf8')
      const read = (name: string) =>
        new RegExp(`^[\\s-]*${name}:[ \\t]*["']?([^\\s"']+)`, 'im').exec(text)?.[1]
      const secretId = read('secretid')
      const secretKey = read('secretkey')
      // The CLI keeps the place per bucket, usually only as an endpoint.
      const { note, ...place } = placeOf('cos', read('endpoint'), read('region'))
      if (secretId && secretKey) {
        found.push({
          source: 'cos-cli',
          suggestedName: 'tencent-cos',
          provider: 'cos',
          ...place,
          accessKeyId: secretId,
          secretAccessKey: secretKey,
          sessionToken: read('sessiontoken'),
          detail: `~/.cos.yaml${note}`,
        })
      }
    } catch {
      // ignore
    }
  }

  // 5. ~/.mc/config.json (MinIO Client)
  const mcPath = join(home, '.mc', 'config.json')
  if (existsSync(mcPath)) {
    try {
      const parsed = JSON.parse(readFileSync(mcPath, 'utf8')) as {
        aliases?: Record<
          string,
          { url?: string; accessKey?: string; secretKey?: string; sessionToken?: string }
        >
      }
      for (const [alias, info] of Object.entries(parsed.aliases || {})) {
        if (!info.url || !info.accessKey || !info.secretKey) continue
        if (alias === 'play' || alias === 'gcs' || alias === 's3') continue
        found.push({
          source: 'minio-mc',
          suggestedName: `mc-${alias}`,
          provider: 'minio',
          region: 'us-east-1',
          endpoint: info.url,
          accessKeyId: info.accessKey,
          secretAccessKey: info.secretKey,
          sessionToken: info.sessionToken || undefined,
          forcePathStyle: true,
          detail: `~/.mc/config.json [${alias}]`,
        })
      }
    } catch {
      // ignore
    }
  }

  // 6. ~/.config/rclone/rclone.conf (or RCLONE_CONFIG env var)
  const rclonePath = process.env.RCLONE_CONFIG || join(home, '.config', 'rclone', 'rclone.conf')
  if (existsSync(rclonePath)) {
    try {
      const secs = parseIniSections(readFileSync(rclonePath, 'utf8'))
      for (const [remote, kv] of Object.entries(secs)) {
        if (kv.type !== 's3' || !kv.access_key_id || !kv.secret_access_key) continue
        const pLower = (kv.provider || '').toLowerCase()
        const bosRegion = /(?:^|[./])s3\.([a-z0-9]+)\.bcebos\.com/i.exec(kv.endpoint || '')?.[1]
        const provider: DiscoveredConnection['provider'] = bosRegion
          ? 'bos'
          : pLower.includes('cloudflare')
            ? 'r2'
            : pLower.includes('alibaba')
              ? 'oss'
              : pLower.includes('tencent')
                ? 'cos'
                : pLower.includes('minio')
                  ? 'minio'
                  : kv.endpoint
                    ? 's3-compatible'
                    : 'aws'
        const { note = '', ...place } =
          provider === 'oss' || provider === 'cos'
            ? placeOf(provider, kv.endpoint, kv.region)
            : {
                region: bosRegion || kv.region || (provider === 'r2' ? 'auto' : 'us-east-1'),
                endpoint:
                  kv.endpoint && !kv.endpoint.includes('://')
                    ? `https://${kv.endpoint}`
                    : kv.endpoint || undefined,
              }
        found.push({
          source: 'rclone',
          suggestedName: `rclone-${remote}`,
          provider,
          ...place,
          accessKeyId: kv.access_key_id,
          secretAccessKey: kv.secret_access_key,
          sessionToken: kv.session_token || undefined,
          detail: `rclone.conf [${remote}]${note}`,
        })
      }
    } catch {
      // ignore
    }
  }

  return found
}

export function importDiscoveredConnection(conn: DiscoveredConnection): StorageProfile {
  const profile: StorageProfile = {
    name: conn.suggestedName,
    provider: conn.provider,
    region: conn.region,
    endpoint: conn.endpoint,
    accessKeyId: conn.accessKeyId,
    secretAccessKey: conn.secretAccessKey,
    sessionToken: conn.sessionToken,
    forcePathStyle: conn.forcePathStyle,
    defaultBucket: conn.defaultBucket,
  }
  upsertStorageProfile(profile, true)
  clearDriverCache(profile.name)
  return profile
}

export interface ConnectionInfo {
  id: string
  name: string
  provider: string
  region: string
  endpoint?: string
  defaultBucket?: string
  isDefault: boolean
  builtIn: boolean
}

/** Saved connections without their secrets, then the built-in sandbox. */
export function listConnections(): ConnectionInfo[] {
  const cfg = readUserConfig()
  const saved = cfg.storageProfiles ?? []
  const fallback = cfg.defaultStorageProfile?.toLowerCase() ?? saved[0]?.name.toLowerCase()
  return [
    ...saved.map(asBosProfile).map((p) => ({
      id: p.name,
      name: p.name,
      provider: p.provider,
      region: p.region,
      endpoint: p.endpoint,
      defaultBucket: p.defaultBucket,
      isDefault: p.name.toLowerCase() === fallback,
      builtIn: false,
    })),
    {
      id: 'sandbox',
      name: 'Sandbox (Demo)',
      provider: 'sandbox',
      region: 'us-east-1',
      isDefault: saved.length === 0,
      builtIn: true,
    },
  ]
}

export const PROVIDER_CATALOG = [
  {
    id: 'aws',
    label: 'AWS S3',
    badge: 'AWS',
    defaultRegion: 'us-east-1',
    regions: [
      'us-east-1',
      'us-west-2',
      'ap-southeast-1',
      'ap-northeast-1',
      'eu-west-1',
      'eu-central-1',
      'cn-north-1',
      'cn-northwest-1',
    ],
    endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com',
    requiresEndpoint: false,
  },
  {
    id: 'oss',
    label: 'Alibaba Cloud OSS (阿里云)',
    badge: 'OSS',
    defaultRegion: 'oss-cn-hangzhou',
    regions: [
      'oss-cn-hangzhou',
      'oss-cn-shanghai',
      'oss-cn-beijing',
      'oss-cn-shenzhen',
      'oss-cn-hongkong',
      'oss-ap-southeast-1',
    ],
    endpointPlaceholder: 'https://oss-cn-hangzhou.aliyuncs.com',
    requiresEndpoint: false,
  },
  {
    id: 'cos',
    label: 'Tencent Cloud COS (腾讯云)',
    badge: 'COS',
    defaultRegion: 'ap-guangzhou',
    regions: [
      'ap-guangzhou',
      'ap-shanghai',
      'ap-beijing',
      'ap-nanjing',
      'ap-chengdu',
      'ap-hongkong',
      'ap-singapore',
    ],
    endpointPlaceholder: 'https://cos.ap-guangzhou.myqcloud.com',
    requiresEndpoint: false,
  },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    badge: 'R2',
    defaultRegion: 'auto',
    regions: ['auto'],
    endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com',
    requiresEndpoint: true,
  },
  {
    id: 'minio',
    label: 'MinIO / Ceph',
    badge: 'MINIO',
    defaultRegion: 'us-east-1',
    regions: ['us-east-1'],
    endpointPlaceholder: 'http://127.0.0.1:9000',
    requiresEndpoint: true,
  },
  {
    id: 'bos',
    label: 'Baidu BOS (experimental)',
    badge: 'BOS',
    defaultRegion: 'bj',
    // fwh and hkg are HTTP only: https://cloud.baidu.com/doc/BOS/s/xjwvyq9l4
    regions: ['bj', 'gz', 'su', 'bd', 'fwh', 'hkg'],
    endpointPlaceholder: 'https://s3.bj.bcebos.com (fwh and hkg: http://)',
    requiresEndpoint: false,
  },
  {
    id: 's3-compatible',
    label: 'S3-compatible',
    badge: 'S3',
    defaultRegion: 'us-east-1',
    regions: ['us-east-1'],
    endpointPlaceholder: 'https://s3.your-provider.com',
    requiresEndpoint: true,
  },
] as const
