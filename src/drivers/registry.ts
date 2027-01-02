/**
 * Unified Multi-Cloud Driver Registry & Zero-Friction Ambient Connection Discovery.
 *
 * - Instantiates the right official SDK driver (AWS SDK v3 / ali-oss / cos-nodejs-sdk-v5 / Sandbox)
 * - Auto-discovers existing local cloud credentials from:
 *     ~/.aws, AWS_* env vars, ~/.ossutilconfig, ~/.cos.yaml,
 *     ~/.config/rclone/rclone.conf, ~/.mc/config.json
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assertSafeCosEndpoint, assertSafeExternalUrl } from '../safety/url.js'
import { awsOrCompatible, listAmbientAws, mainAmbientAws } from '../state/ambient.js'
import {
  NoConnectionError,
  readUserConfig,
  resolveStorageProfile,
  type StorageProfile,
  upsertStorageProfile,
  withKeys,
} from '../state/files.js'
import { CosStorageDriver } from './cos.js'
import { asKnownCloud, placeOf, placeOfProfile, storeOfProfile } from './identify.js'
import { OssStorageDriver } from './oss.js'
import { S3StorageDriver } from './s3.js'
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

export function createDriverFromProfile(saved: StorageProfile): StorageDriver {
  const profile = withKeys(asKnownCloud(saved))
  if (profile.provider === 'oss') return new OssStorageDriver(profile)
  if (profile.provider === 'cos') return new CosStorageDriver(profile)
  return new S3StorageDriver(profile)
}

/** Which provider, endpoint and account a connection name stands for right now. */
export function connectionTarget(connectionId: string): { place: string; account: string } {
  if (connectionId === 'sandbox') return { place: 'sandbox', account: '' }
  const profile = resolveStorageProfile(connectionId)
  return {
    place: placeOfProfile(profile),
    account: createHash('sha256').update(accountKeyOf(profile)).digest('hex').slice(0, 16),
  }
}

/** Renewed keys have a new id each time, so the AWS profile they come from stands for the account. */
function accountKeyOf(profile: StorageProfile): string {
  const ref = profile.credentialsFrom
  if (!ref) return profile.accessKeyId
  try {
    return profile.sessionToken ? ref : profile.accessKeyId
  } catch {
    return ref
  }
}

/** Equal for two connections when the same bucket name means the same bucket. */
export function storeOf(connectionId: string): string {
  if (connectionId === 'sandbox') return 'sandbox'
  try {
    return storeOfProfile(resolveStorageProfile(connectionId))
  } catch {
    // A driver made without a saved connection.
    return connectionId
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

  // A driver reads the keys it refers to again by itself, except for that of COS.
  const keys =
    chosen.credentialsFrom && asKnownCloud(chosen).provider !== 'cos'
      ? ['', '', chosen.credentialsFrom]
      : [chosen.secretAccessKey || '', chosen.sessionToken || '', chosen.accessKeyId]
  const secretHash = createHash('sha256').update(keys.join('\0')).digest('hex')
  const fp = JSON.stringify([
    chosen.name,
    chosen.provider,
    chosen.region,
    chosen.endpoint,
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
 * Discovers real cloud credentials already present on the user's machine so they can
 * import AWS / Aliyun OSS / Tencent COS / MinIO / R2 in 1 click without re-typing keys.
 */
export function discoverAmbientConnections(): DiscoveredConnection[] {
  const home = homedir()
  const found: DiscoveredConnection[] = []

  // 1. and 2. AWS: the environment and the profiles in ~/.aws, which are only referred to.
  for (const { ref, detail, region, endpoint } of listAmbientAws()) {
    found.push({
      source: ref === 'aws-env' ? 'aws-env' : 'aws-config',
      suggestedName: ref.replace(/^aws:/, 'aws-'),
      provider: 'aws',
      region,
      endpoint,
      accessKeyId: '',
      secretAccessKey: '',
      credentialsFrom: ref,
      detail,
    })
  }

  // 3. ~/.ossutilconfig (Aliyun OSS official CLI)
  const ossPath = join(home, '.ossutilconfig')
  if (existsSync(ossPath)) {
    try {
      const secs = parseIniSections(readFileSync(ossPath, 'utf8'))
      for (const [name, section] of Object.entries(secs)) {
        // ossutil 2 reads the names in any case, and with "-" or "_" between the words.
        const c = Object.fromEntries(
          Object.entries(section).map(([k, v]) => [k.toLowerCase().replace(/[-_]/g, ''), v]),
        )
        if (!c.accesskeyid || !c.accesskeysecret) continue
        const { note, ...place } = placeOf('oss', c.endpoint, c.region)
        const own = name.replace(/^profile\s+/i, '')
        const main = /^(credentials|default)$/i.test(own)
        found.push({
          source: 'ossutil',
          suggestedName: main ? 'aliyun-oss' : `aliyun-oss-${own}`,
          provider: 'oss',
          ...place,
          accessKeyId: c.accesskeyid,
          secretAccessKey: c.accesskeysecret,
          sessionToken: c.ststoken || undefined,
          detail: `~/.ossutilconfig${main ? '' : ` [${own}]`}${note}`,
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

  return found.map((c) => {
    // What is saved is what the address says, so that the list shows the right cloud.
    const { provider, region, endpoint, forcePathStyle, defaultBucket } = asKnownCloud({
      ...c,
      name: c.suggestedName,
      ...(c.provider === 'aws' ? { provider: awsOrCompatible(c.endpoint) } : {}),
    })
    return {
      ...c,
      provider,
      region,
      endpoint,
      forcePathStyle,
      defaultBucket,
    } as DiscoveredConnection
  })
}

export function importDiscoveredConnection(conn: DiscoveredConnection): StorageProfile {
  const name = (conn.suggestedName ?? '').trim()
  if (!name || name.includes('/') || name.includes('\\') || name.toLowerCase() === 'sandbox') {
    throw new Error(`Invalid imported connection name "${conn.suggestedName}".`)
  }
  if (conn.endpoint) {
    if (conn.provider === 'cos') {
      assertSafeCosEndpoint(conn.endpoint, conn.region, conn.defaultBucket)
    } else {
      assertSafeExternalUrl(conn.endpoint, 'storage endpoint')
    }
  }
  const profile: StorageProfile = {
    name,
    provider: conn.provider,
    region: conn.region,
    endpoint: conn.endpoint,
    accessKeyId: conn.accessKeyId,
    secretAccessKey: conn.secretAccessKey,
    sessionToken: conn.sessionToken,
    credentialsFrom: conn.credentialsFrom,
    forcePathStyle: conn.forcePathStyle,
    defaultBucket: conn.defaultBucket,
  }
  upsertStorageProfile(profile)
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
  /** `aws-env` or `aws:<profile>`: it uses AWS credentials of this computer. */
  credentialsFrom?: string
}

/** AWS credentials on this computer that no saved connection uses yet. Nothing secret. */
export interface AmbientConnection {
  /** For `importDiscoveredConnection`, which makes a connection that refers to them. */
  suggestedName: string
  /** Name of the AWS profile. Absent for the AWS_* variables. */
  profile?: string
  provider: string
  region: string
  endpoint?: string
}

/** What the commands use when no connection is saved. The workbench offers it and does not use it. */
export function ambientConnection(): AmbientConnection | undefined {
  const main = mainAmbientAws()
  if (!main) return undefined
  const saved = readUserConfig().storageProfiles ?? []
  if (saved.some((p) => p.credentialsFrom === main.ref)) return undefined
  const found = discoverAmbientConnections().find((c) => c.credentialsFrom === main.ref)
  return (
    found && {
      suggestedName: found.suggestedName,
      ...(main.ref === 'aws-env' ? {} : { profile: main.ref.slice(4) }),
      provider: found.provider,
      region: found.region,
      endpoint: found.endpoint,
    }
  )
}

/** Saved connections without their secrets, then the built-in sandbox. */
export function listConnections(): ConnectionInfo[] {
  const cfg = readUserConfig()
  const saved = cfg.storageProfiles ?? []
  const fallback = cfg.defaultStorageProfile?.toLowerCase() ?? saved[0]?.name.toLowerCase()
  return [
    ...saved.map(asKnownCloud).map((p) => ({
      id: p.name,
      name: p.name,
      provider: p.provider,
      region: p.region,
      endpoint: p.endpoint,
      defaultBucket: p.defaultBucket,
      isDefault: p.name.toLowerCase() === fallback,
      builtIn: false,
      ...(p.credentialsFrom ? { credentialsFrom: p.credentialsFrom } : {}),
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
