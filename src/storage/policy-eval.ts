/**
 * Reads AWS, Aliyun OSS and Tencent COS bucket policies. The dialects do not overlap, so statements
 * are recognised by shape:
 * - AWS: `Principal: "*" | {"AWS": ...}`, `StringEquals`, `aws:*` keys
 * - OSS: `Principal: ["<uid>" | "*"]` (an empty list means everyone), `acs:*` keys
 * - COS: lower-case element names, `principal: {"qcs": ["qcs::cam::anyone:anyone"]}`, `string_equal`
 *
 * Anything not understood counts as public.
 */
import { isIPv4, isIPv6 } from 'node:net'

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v])

/** Case-insensitive element read: COS uses `effect`, AWS and OSS use `Effect`. */
function element(obj: Json, name: string): unknown {
  for (const [k, v] of Object.entries(obj)) if (k.toLowerCase() === name) return v
  return undefined
}

export function normalizePolicyStatements(policy: unknown): Json[] {
  return isObject(policy) ? asList(element(policy, 'statement')).filter(isObject) : []
}

const COS_ANYONE = /^qcs::cam::(anyone:anyone|anonymous:anonymous|uin\/\*:uin\/\*)$/i

export function isWildcardPrincipal(principal: unknown): boolean {
  const values = isObject(principal) ? Object.values(principal).flatMap(asList) : asList(principal)
  // OSS documents [] as equal to ["*"].
  if (values.length === 0) return true
  return values.some((v) => typeof v !== 'string' || v.trim() === '*' || COS_ANYONE.test(v.trim()))
}

// Operators that need the key to be present and equal to one of the values. Everything else
// (negations, *IfExists, ForAllValues, Null, numbers, dates) is true for some anonymous request.
const MATCHING_OPERATORS = new Set([
  'stringequals',
  'stringequalsignorecase',
  'stringlike',
  'arnequals',
  'arnlike',
  'ipaddress',
  'ipaddressincludeborder',
  // COS
  'stringequal',
  'stringequalignorecase',
  'ipequal',
])

const IP_KEYS = new Set(['aws:sourceip', 'acs:sourceip', 'qcs:ip'])

// Keys AWS and OSS list as making a policy non-public, plus keys that name one principal or network.
const IDENTITY_KEYS = new Set([
  'aws:principalarn',
  'aws:principalaccount',
  'aws:principalorgid',
  'aws:principalorgpaths',
  'aws:sourcearn',
  'aws:sourcevpc',
  'aws:sourcevpce',
  'aws:sourceowner',
  'aws:sourceaccount',
  'aws:vpceaccount',
  'aws:vpceorgid',
  'aws:userid',
  's3:dataaccesspointarn',
  's3:dataaccesspointaccount',
  'acs:sourcevpc',
  'acs:sourcevpcid',
  'acs:accessid',
  'vpc:requester_vpc',
])

/** AWS and OSS both treat ranges wider than /8 (IPv4) or /32 (IPv6) as public. */
function isNarrowIpRange(value: string): boolean {
  const [ip = '', mask, ...rest] = value.split('/')
  if (rest.length > 0 || (mask !== undefined && !/^\d{1,3}$/.test(mask))) return false
  if (isIPv4(ip)) return mask === undefined || (Number(mask) >= 8 && Number(mask) <= 32)
  if (isIPv6(ip)) {
    const lower = ip.toLowerCase()
    const isV4Mapped =
      /^::ffff:(?:\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}:[0-9a-f]{1,4})$/.test(lower) ||
      /^(?:0+:){5}ffff:(?:\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}:[0-9a-f]{1,4})$/.test(lower)
    const minPrefix = isV4Mapped ? 104 : 32
    return mask === undefined || (Number(mask) >= minPrefix && Number(mask) <= 128)
  }
  return false
}

function isFixedValue(key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false
  const v = value.trim()
  if (!v) return false
  if (IP_KEYS.has(key)) return isNarrowIpRange(v)
  if (v.includes('${')) return false
  // Wildcards are allowed below a fixed organization or a fixed access point account.
  if (key === 'aws:principalorgpaths' && /^o-[a-z0-9]+\//i.test(v)) return true
  if (key === 's3:dataaccesspointarn' && /^arn:[^:*?]+:s3:[^:]+:\d{12}:/i.test(v)) return true
  return !/[*?]/.test(v)
}

/**
 * True only if the Condition surely limits who can use an Allow to a fixed identity, network or IP
 * range. Clauses are ANDed, so one such clause is enough; the values of a clause are ORed, so every
 * one of them must be fixed.
 */
export function hasRestrictiveCondition(condition: unknown): boolean {
  if (!isObject(condition)) return false
  return Object.entries(condition).some(([rawOp, clauses]) => {
    // COS writes `for_any_value:string_equal`, AWS `ForAnyValue:StringEquals`.
    const op = rawOp
      .trim()
      .toLowerCase()
      .replaceAll('_', '')
      .replace(/^foranyvalues?:/, '')
    if (!MATCHING_OPERATORS.has(op) || !isObject(clauses)) return false
    return Object.entries(clauses).some(([rawKey, rawValues]) => {
      const key = rawKey.trim().toLowerCase()
      if (!IP_KEYS.has(key) && !IDENTITY_KEYS.has(key)) return false
      const values = asList(rawValues)
      return values.length > 0 && values.every((v) => isFixedValue(key, v))
    })
  })
}

const effectOf = (st: Json) => String(element(st, 'effect') ?? '').toLowerCase()

/** Allow statements that let anyone in. Returns the original statement objects. */
export function publicStatements(policy: unknown): Json[] {
  return normalizePolicyStatements(policy).filter((st) => {
    if (effectOf(st) !== 'allow') return false
    // Allow + NotPrincipal grants everyone except the ones named.
    const everyone =
      element(st, 'notprincipal') !== undefined || isWildcardPrincipal(element(st, 'principal'))
    return everyone && !hasRestrictiveCondition(element(st, 'condition'))
  })
}

const STORAGE_SERVICES = ['s3', 'oss', 'cos', 'bos']

function wildcardMatches(pattern: string, target: string): boolean {
  const regex = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')
  return new RegExp(`^${regex.replaceAll('?', '.')}$`).test(target)
}

function matchesAction(pattern: unknown, action: string): boolean {
  if (typeof pattern !== 'string') return true
  // COS actions are `name/cos:PutObject`; the other two are `s3:PutObject` and `oss:PutObject`.
  const p = pattern.trim().toLowerCase()
  if (p === '*') return true
  const colon = p.indexOf(':')
  if (colon < 0) return wildcardMatches(p, action)
  const svc = p.slice(0, colon).replace(/^name\//, '')
  if (!STORAGE_SERVICES.some((s) => wildcardMatches(svc, s))) return false
  return wildcardMatches(p.slice(colon + 1), action)
}

/** The bucket policy is a bucket-level resource, so `arn:aws:s3:::name/*` alone does not reach it. */
function reachesBucket(st: Json): boolean {
  const resources = asList(element(st, 'resource'))
  return (
    resources.length === 0 ||
    !resources.every((r) => typeof r === 'string' && /^arn:[^:]*:s3:::[^/]+\//i.test(r))
  )
}

/** Deny statements that only hit plain HTTP or old TLS never lock out a normal client. */
function onlyHitsInsecureTransport(condition: unknown): boolean {
  if (!isObject(condition)) return false
  return Object.entries(condition).some(([rawOp, clauses]) => {
    if (!isObject(clauses)) return false
    const op = rawOp.trim().toLowerCase().replaceAll('_', '')
    return Object.entries(clauses).some(([rawKey, value]) => {
      const key = rawKey.trim().toLowerCase()
      const values = asList(value)
      if (values.length === 0) return false
      if (
        /^bool(equal)?$/.test(op) &&
        /^(aws|acs):securetransport$|^cos:secure-transport$/.test(key)
      )
        return values.every((v) => String(v).toLowerCase() === 'false')
      return (
        op === 'numericlessthan' &&
        /^(s3:tlsversion|cos:tls-version)$/.test(key) &&
        // Requiring more than TLS 1.2 shuts out normal clients too.
        values.every((v) => {
          const text = String(v ?? '').trim()
          const n = Number(text)
          return text !== '' && Number.isFinite(n) && n <= 1.2
        })
      )
    })
  })
}

/**
 * Deny statements that may stop the caller from changing the bucket policy again. We do not know who
 * the caller is, so a Deny for one named user or role counts, and so does a Condition.
 */
export function lockoutStatements(policy: unknown): Json[] {
  return normalizePolicyStatements(policy).filter((st) => {
    if (effectOf(st) !== 'deny') return false
    const principal = element(st, 'principal')
    const principalKeys = isObject(principal) ? Object.keys(principal) : []
    const onlyServices =
      principalKeys.length > 0 && principalKeys.every((k) => k.toLowerCase() === 'service')
    if (onlyServices || !reachesBucket(st) || onlyHitsInsecureTransport(element(st, 'condition'))) {
      return false
    }
    const notAction = element(st, 'notaction')
    if (notAction !== undefined) {
      return !asList(notAction).some((a) => matchesAction(a, 'putbucketpolicy'))
    }
    const actions = asList(element(st, 'action'))
    return actions.length === 0 || actions.some((a) => matchesAction(a, 'putbucketpolicy'))
  })
}
