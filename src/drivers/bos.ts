/**
 * What Baidu BOS does not offer through its S3 interface: CORS and lifecycle rules, which it wants
 * as JSON of its own, and totals from Baidu Cloud Monitor. These are plain signed requests.
 */

import type { StorageProfile } from '../state/files.js'
import { signBaidu } from './monitoring.js'
import { proxyFetch } from './proxy.js'
import { assertRuleMatchesRaw } from './shared.js'
import type { CorsRule, LifecycleRuleView } from './types.js'

const TIMEOUT_MS = 20_000

class BosError extends Error {
  readonly $metadata: { httpStatusCode: number }
  constructor(
    readonly code: string,
    message: string,
    status: number,
  ) {
    super(message || code)
    this.name = code
    this.$metadata = { httpStatusCode: status }
  }
}

type Section = 'cors' | 'lifecycle' | 'acl' | 'location'

/** The own address of a region answers over HTTPS everywhere, unlike the one for the S3 protocol. */
const nativeEndpoint = (s3Endpoint: string): string =>
  s3Endpoint.replace(/^https?:\/\/s3\.([a-z0-9-]+)\.bcebos\.com\/?$/i, 'https://$1.bcebos.com')

/**
 * BOS takes the name of a bucket made since 2024-06 only in the host. A name with dots cannot be
 * there over HTTPS, because no certificate would match it.
 */
function addressOf(s3Endpoint: string, bucket: string, section: Section): URL {
  const url = new URL(
    nativeEndpoint(s3Endpoint.includes('://') ? s3Endpoint : `https://${s3Endpoint}`),
  )
  if (bucket && /\.bcebos\.com$/i.test(url.hostname) && /^[a-z0-9-]+$/.test(bucket)) {
    url.hostname = `${bucket}.${url.hostname}`
    url.pathname = '/'
  } else url.pathname = `/${encodeURIComponent(bucket)}`
  url.search = bucket ? `?${section}=` : ''
  return url
}

async function request(
  profile: StorageProfile,
  s3Endpoint: string,
  method: 'GET' | 'PUT' | 'DELETE',
  bucket: string,
  section: Section,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const url = addressOf(s3Endpoint, bucket, section)
  const now = new Date()
  const headers: Record<string, string> = {
    'x-bce-date': now.toISOString().replace(/\.\d+/, ''),
    ...(profile.sessionToken ? { 'x-bce-security-token': profile.sessionToken } : {}),
  }
  const authorization = signBaidu(profile, { method, url, headers }, now)
  const res = await proxyFetch(url, {
    method,
    headers: {
      ...headers,
      authorization,
      ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err) => {
    const cause = err instanceof Error && err.message === 'fetch failed' ? err.cause : undefined
    throw cause ? new Error(`BOS cannot be reached: ${(cause as Error).message}`) : err
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    // A gateway or the S3 side of BOS answers an error in its own form. Its status still counts.
    const said = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(text)?.[1]
    throw res.ok
      ? new BosError('InvalidResponse', 'BOS gave an answer that is not JSON.', res.status)
      : new BosError(
          said('Code') ?? String(res.status),
          said('Message') ?? res.statusText,
          res.status,
        )
  }
  if (!res.ok) {
    throw new BosError(String(json.code ?? res.status), String(json.message ?? ''), res.status)
  }
  const canned = res.headers.get('x-bce-acl')
  if (section === 'acl' && canned) json.canned = canned
  return json
}

/** https://cloud.baidu.com/doc/BOS/s/Vkc4f2c1y */
interface BosRule {
  id?: string
  status?: string
  resource?: string[]
  condition?: { time?: { dateGreaterThan?: string } }
  action?: { name?: string; storageClass?: string }
}

/** Only `$(lastModified)+P<n>D` counts days since an object was written. */
const daysOf = (r: BosRule): number | undefined => {
  const found = /^\$\(lastModified\)\+P(\d+)D$/.exec(r.condition?.time?.dateGreaterThan ?? '')
  return found ? Number(found[1]) : undefined
}

export function parseBosLifecycleRule(r: BosRule, bucket: string, idx = 0): LifecycleRuleView {
  const days = daysOf(r)
  const action = r.action?.name ?? ''
  return {
    id: r.id || `rule-${idx + 1}`,
    status: r.status === 'enabled' ? 'Enabled' : 'Disabled',
    prefix: (r.resource ?? [])
      .map((x) => (x.startsWith(`${bucket}/`) ? x.slice(bucket.length + 1) : x).replace(/\*$/, ''))
      .join(', '),
    transitions:
      action === 'Transition' ? [{ days, storageClass: r.action?.storageClass ?? 'Unknown' }] : [],
    expirationDays: action === 'DeleteObject' ? days : undefined,
    noncurrentExpirationDays: action === 'NonCurrentVersionDeleteObject' ? days : undefined,
    abortIncompleteMultipartDays: action === 'AbortMultipartUpload' ? days : undefined,
    raw: r,
  }
}

export function serializeBosLifecycleRule(rule: LifecycleRuleView, bucket: string): BosRule {
  if (rule.raw && typeof rule.raw === 'object') {
    const raw = rule.raw as BosRule
    if (!Array.isArray(raw.resource)) {
      throw new Error(
        'BOS showed these lifecycle rules only over S3, which can leave out parts of them, so they are not changed here. Allow this key to read lifecycle rules (GetBucketLifecycle), or change them in the BOS console.',
      )
    }
    assertRuleMatchesRaw(rule, parseBosLifecycleRule(raw, bucket), Boolean(raw.id))
    return structuredClone(raw)
  }
  const actions: Array<[days: number | undefined, action: NonNullable<BosRule['action']>]> = [
    ...(rule.transitions ?? []).map(
      (t): [number | undefined, { name: string; storageClass: string }] => [
        t.days,
        { name: 'Transition', storageClass: t.storageClass },
      ],
    ),
    [rule.expirationDays, { name: 'DeleteObject' }],
    [rule.noncurrentExpirationDays, { name: 'NonCurrentVersionDeleteObject' }],
    [rule.abortIncompleteMultipartDays, { name: 'AbortMultipartUpload' }],
  ]
  const wanted = actions.filter(([days]) => days !== undefined)
  if (wanted.length !== 1) {
    throw new Error(
      `A BOS lifecycle rule does exactly one thing, but "${rule.id}" has ${wanted.length} actions. Use one rule for each action.`,
    )
  }
  if (rule.minObjectSizeBytes !== undefined) {
    throw new Error(`Rule "${rule.id}": a minimum object size cannot be set for BOS here.`)
  }
  const [days, action] = wanted[0]!
  return {
    id: rule.id,
    status: rule.status === 'Enabled' ? 'enabled' : 'disabled',
    resource: [`${bucket}/${rule.prefix ?? ''}*`],
    condition: { time: { dateGreaterThan: `$(lastModified)+P${days}D` } },
    action,
  }
}

/** What `serializeBosLifecycleRule` makes of our fields, to see whether they say everything. */
export function bosRuleFromFields(rule: LifecycleRuleView): BosRule {
  const bucket = (rule.raw as BosRule | undefined)?.resource?.[0]?.split('/')[0] ?? ''
  return serializeBosLifecycleRule({ ...rule, raw: undefined }, bucket)
}

const CORS_FIELDS = [
  'allowedOrigins',
  'allowedMethods',
  'allowedHeaders',
  'allowedExposeHeaders',
  'maxAgeSeconds',
]

/** A write replaces all rules, so a field that is not known here would be lost. */
function parseBosCorsRule(c: Record<string, any>): CorsRule {
  const unknown = Object.keys(c).filter((k) => !CORS_FIELDS.includes(k))
  const lists = CORS_FIELDS.slice(0, 4).flatMap((k) => c[k] ?? [])
  if (unknown.length > 0 || lists.some((x) => typeof x !== 'string')) {
    throw new Error('BOS gave CORS rules in an unknown form.')
  }
  return {
    allowedOrigins: c.allowedOrigins ?? [],
    allowedMethods: c.allowedMethods ?? [],
    allowedHeaders: c.allowedHeaders,
    exposeHeaders: c.allowedExposeHeaders,
    maxAgeSeconds: c.maxAgeSeconds,
  }
}

/**
 * https://cloud.baidu.com/doc/BOS/s/2kc4euaor. Custom rules can open a bucket to everyone ("*"), and
 * the S3 interface does not show those.
 */
export function parseBosAcl(json: Record<string, any>): { acl: string; hasMore: boolean } {
  // The name of the whole ACL comes in a header, so the list can be missing.
  const named = /^(private|public-read|public-read-write)$/.test(json.canned ?? '')
  const list = json.accessControlList ?? (named ? [] : undefined)
  if (!Array.isArray(list)) throw new Error('BOS gave an ACL in an unknown form.')
  let hasMore = false
  const open = new Set<string>()
  let signedIn = false
  for (const entry of list) {
    const ids = [entry?.grantee].flat().map((g) => g?.id)
    const can = [entry?.permission].flat()
    if ([...ids, ...can].some((x) => typeof x !== 'string')) {
      throw new Error('BOS gave an ACL in an unknown form.')
    }
    const plain = Object.keys(entry).every((k) => k === 'grantee' || k === 'permission')
    if (!plain || ids.some((id) => id !== '*' && id !== json.owner?.id)) hasMore = true
    if (String(entry.effect ?? 'Allow').toLowerCase() === 'deny') continue
    if (ids.includes('*')) for (const p of can) open.add(p)
    if (ids.includes('AuthenticatedUsers')) signedIn = true
  }
  const writes = [...open].some((p) =>
    /^(full_control|write|modify|putobject|deleteobject)$/i.test(p),
  )
  const acl = /^public/.test(json.canned ?? '')
    ? json.canned
    : writes
      ? 'public-read-write'
      : open.size > 0
        ? 'public-read'
        : signedIn
          ? 'authenticated-read'
          : hasMore
            ? 'custom'
            : 'private'
  return { acl, hasMore }
}

export class BosSettings {
  constructor(
    private readonly profile: StorageProfile,
    private readonly endpoint: string,
  ) {}

  private send(method: 'GET' | 'PUT' | 'DELETE', bucket: string, of: Section, body?: unknown) {
    return request(this.profile, this.endpoint, method, bucket, of, body)
  }

  async getAcl(bucket: string) {
    return parseBosAcl(await this.send('GET', bucket, 'acl'))
  }

  /** GetBucketLocation of the own API of BOS. */
  async getLocation(bucket: string): Promise<string | undefined> {
    const { locationConstraint: at } = await this.send('GET', bucket, 'location')
    return typeof at === 'string' && at ? at : undefined
  }

  /** The region of every bucket, in one request. */
  async getLocations(): Promise<Map<string, string>> {
    const { buckets } = await this.send('GET', '', 'location')
    return new Map(
      (Array.isArray(buckets) ? buckets : [])
        .filter((b) => b?.name && b.location)
        .map((b) => [String(b.name), String(b.location)]),
    )
  }

  /** The code is `NoLifecycleConfiguration` when there are no rules. */
  async getLifecycle(bucket: string): Promise<LifecycleRuleView[]> {
    const { rule } = await this.send('GET', bucket, 'lifecycle')
    if (!Array.isArray(rule)) throw new Error('BOS gave lifecycle rules in an unknown form.')
    return rule.map((r, i) => parseBosLifecycleRule(r, bucket, i))
  }

  async putLifecycle(bucket: string, rules: LifecycleRuleView[]): Promise<void> {
    if (rules.length === 0) await this.send('DELETE', bucket, 'lifecycle')
    else {
      // The write replaces every rule, so all of them must be known before anything is sent.
      const rule = rules.map((r) => serializeBosLifecycleRule(r, bucket))
      await this.send('PUT', bucket, 'lifecycle', { rule })
    }
  }

  async getCors(bucket: string): Promise<CorsRule[]> {
    const { corsConfiguration } = await this.send('GET', bucket, 'cors')
    if (!Array.isArray(corsConfiguration))
      throw new Error('BOS gave CORS rules in an unknown form.')
    return corsConfiguration.map(parseBosCorsRule)
  }

  /** https://cloud.baidu.com/doc/BOS/s/ikc4git1o */
  async putCors(bucket: string, rules: CorsRule[]): Promise<void> {
    if (rules.length === 0) await this.send('DELETE', bucket, 'cors')
    else {
      await this.send('PUT', bucket, 'cors', {
        corsConfiguration: rules.map((r) => ({
          allowedOrigins: r.allowedOrigins,
          allowedMethods: r.allowedMethods,
          ...(r.allowedHeaders?.length ? { allowedHeaders: r.allowedHeaders } : {}),
          ...(r.exposeHeaders?.length ? { allowedExposeHeaders: r.exposeHeaders } : {}),
          ...(r.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: r.maxAgeSeconds }),
        })),
      })
    }
  }
}
