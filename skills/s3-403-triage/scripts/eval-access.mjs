#!/usr/bin/env node
/**
 * AWS S3 access evaluator for 403 triage. No dependencies, no network.
 *
 * Usage:
 *   node eval-access.mjs --input access-case.json
 *   cat access-case.json | node eval-access.mjs
 *
 * Input: { "request": { ... }, "state": { ... } }
 *
 * decision is ALLOW, EXPLICIT_DENY, IMPLICIT_DENY or INDETERMINATE. Anything the input does not
 * settle is evaluated both ways; when the answers differ the decision is INDETERMINATE and
 * `unknowns` says what is missing.
 *
 * In `state`, null means "read, and there is none" while a missing field means "not read".
 * In `request.context`, give condition keys by name; null means the key is not in the request.
 */
import { readFileSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ALL_USERS_URI = 'http://acs.amazonaws.com/groups/global/AllUsers'
const AUTH_USERS_URI = 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'

const toArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v])

/** Three-valued logic: true, false, or null for unknown. */
const not3 = (v) => (v === null ? null : !v)
const and3 = (values) => (values.includes(false) ? false : values.includes(null) ? null : true)
const or3 = (values) => (values.includes(true) ? true : values.includes(null) ? null : false)

function matchGlob(pattern, value, caseInsensitive = false) {
  const esc = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, caseInsensitive ? 'is' : 's').test(String(value))
}

function parseArn(arn) {
  const m = /^arn:(aws(?:-[a-z]+)*):([^:]*):([^:]*):(\d{12}|):(.*)$/.exec(String(arn || ''))
  if (!m) return { partition: 'aws', accountId: undefined, isRoot: false, principalType: 'Anonymous' }
  const res = m[5] || ''
  const isRoot = res === 'root'
  const principalType = isRoot
    ? 'Account'
    : /^(assumed-role|role)\//.test(res)
      ? 'AssumedRole'
      : res.startsWith('user/')
        ? 'User'
        : 'FederatedUser'
  return { partition: m[1], accountId: m[4] || undefined, isRoot, principalType }
}

/** The IAM role ARN behind an assumed-role session ARN. Roles with a path cannot be derived. */
function roleArnOf(arn) {
  const m = /^arn:(aws[^:]*):sts::(\d{12}):assumed-role\/([^/]+)\//.exec(arn)
  return m ? `arn:${m[1]}:iam::${m[2]}:role/${m[3]}` : undefined
}

// ---------------------------------------------------------------------------------------------
// Condition keys
// ---------------------------------------------------------------------------------------------

const UNKNOWN = Symbol('unknown')

/** Keys that describe optional parts of a request. Leaving them out means the request lacks them. */
const OPTIONAL_KEYS = {
  'aws:sourcevpc': 'sourceVpc',
  'aws:sourcevpce': 'sourceVpce',
  'aws:sourcearn': 'sourceArn',
  'aws:sourceaccount': 'sourceAccount',
  's3:prefix': 's3Prefix',
  's3:x-amz-acl': 's3Acl',
  's3:x-amz-server-side-encryption': 's3Encryption',
}

/** Keys AWS sets itself. Leaving them out means we do not know their value. */
const REQUIRED_KEYS = {
  'aws:principalorgid': 'principalOrgId',
  'aws:resourceorgid': 'resourceOrgId',
  'aws:requestedregion': 'requestedRegion',
  's3:tlsversion': 'tlsVersion',
  'kms:viaservice': 'kmsViaService',
}

/** Request values for a condition key: an array, undefined when absent, or UNKNOWN. */
function resolveKey(key, ctx) {
  const { req } = ctx
  const k = key.toLowerCase()
  const values = (v) => (v == null ? undefined : toArr(v).map(String))
  const unknown = (hint) => {
    ctx.unknown(`Value of ${key} is not known. Add ${hint}.`)
    return UNKNOWN
  }

  for (const [name, value] of Object.entries(req.context || {})) {
    if (name.toLowerCase() === k) return values(value)
  }
  if (k in OPTIONAL_KEYS) {
    const field = OPTIONAL_KEYS[k]
    // A request through a VPC endpoint carries both keys, so knowing one makes the other unknown.
    const twin = { sourceVpc: 'sourceVpce', sourceVpce: 'sourceVpc' }[field]
    if (req[field] === undefined && twin && req[twin]) return unknown(`request.${field}`)
    if (req[field] === undefined) ctx.assume(`${key} is not part of the request.`)
    return values(req[field])
  }
  const arn = req.principalArn && req.principalArn !== '*' ? req.principalArn : undefined
  const isService = Boolean(req.servicePrincipal)
  switch (k) {
    case 'aws:securetransport':
      if (req.secureTransport === undefined) ctx.assume('The request uses HTTPS.')
      return [String(req.secureTransport ?? true)]
    case 'aws:viaawsservice':
      if (req.viaAwsService === undefined) ctx.assume('No AWS service makes the call on behalf of the caller.')
      return [String(req.viaAwsService ?? false)]
    case 'aws:principalisawsservice':
      return [String(isService)]
    case 'aws:sourceip':
      if (req.sourceIp !== undefined) return values(req.sourceIp)
      // AWS leaves this key out when the request arrives through a VPC endpoint.
      if (req.sourceVpce || req.sourceVpc) return undefined
      return unknown('request.sourceIp')
    case 'aws:principalaccount':
    case 'kms:calleraccount':
      return values(req.principalAccountId)
    case 'aws:principalarn':
      // For a role session this key holds the ARN of the role, not of the session.
      return values(arn && (roleArnOf(arn) || arn))
    case 'aws:principaltype':
      return arn ? [parseArn(arn).principalType] : isService ? undefined : ['Anonymous']
    case 'aws:username': {
      const user = /:user\/(?:.*\/)?([^/]+)$/.exec(arn || '')
      return user ? [user[1]] : undefined
    }
    case 's3:dataaccesspointarn':
      return values(req.accessPointArn)
    case 's3:dataaccesspointaccount':
      return values(req.accessPointArn ? parseArn(req.accessPointArn).accountId : undefined)
  }
  if (k in REQUIRED_KEYS) {
    const field = REQUIRED_KEYS[k]
    if (req[field] !== undefined) return values(req[field])
    if (k === 'aws:principalorgid' && !arn) return undefined
    return unknown(`request.${field}`)
  }
  if (k.startsWith('aws:principaltag/')) {
    if (!arn) return undefined
    if (!req.principalTags) return unknown('request.principalTags')
    const tag = k.slice('aws:principaltag/'.length)
    const found = Object.entries(req.principalTags).find(([name]) => name.toLowerCase() === tag)
    return values(found?.[1])
  }
  return unknown(`request.context["${key}"] (null when absent)`)
}

/** Fills in policy variables. Returns UNKNOWN or undefined (a missing key never matches). */
function expandVariables(text, ctx) {
  let failed
  const out = String(text).replace(/\$\{([^}]*)\}/g, (_whole, body) => {
    if (body === '$') return '$'
    const [, key, fallback] = /^\s*([^,\s]+)\s*(?:,\s*'([^']*)')?\s*$/.exec(body) || []
    const value = key ? resolveKey(key, ctx) : UNKNOWN
    if (value === UNKNOWN || (value && value.length > 1)) {
      ctx.unknown(`Policy variable \${${body}} cannot be resolved.`)
      failed = UNKNOWN
      return ''
    }
    if (value === undefined && fallback === undefined) {
      if (failed !== UNKNOWN) failed = 'missing'
      return ''
    }
    return value ? value[0] : fallback
  })
  if (failed) return failed === UNKNOWN ? UNKNOWN : undefined
  return out
}

/** Three-valued glob match of a policy pattern that may hold policy variables. */
function matchPattern(pattern, value, ctx) {
  const text = expandVariables(pattern, ctx)
  return text === UNKNOWN ? null : text !== undefined && matchGlob(text, value)
}

// ---------------------------------------------------------------------------------------------
// Condition operators
// ---------------------------------------------------------------------------------------------

function matchIp(cidr, ip) {
  const parts = String(cidr).split('/')
  if (parts.length > 2) return null
  const [net, prefixText] = parts
  const netVersion = isIP(net)
  const ipVersion = isIP(ip)
  if (!netVersion || !ipVersion) return null
  if (prefixText !== undefined && !/^\d+$/.test(prefixText)) return null
  if (netVersion !== ipVersion) return false
  const prefix = prefixText === undefined ? (netVersion === 6 ? 128 : 32) : Number(prefixText)
  try {
    const list = new BlockList()
    list.addSubnet(net, prefix, netVersion === 6 ? 'ipv6' : 'ipv4')
    return list.check(ip, ipVersion === 6 ? 'ipv6' : 'ipv4')
  } catch {
    return null
  }
}

/** AWS matches each of the six ARN components on its own, so `*` does not cross a colon early. */
function matchArn(pattern, arn) {
  const split = (s) => {
    const parts = s.split(':')
    return parts.length < 6 ? null : [...parts.slice(0, 5), parts.slice(5).join(':')]
  }
  if (pattern === '*') return true
  const want = split(pattern)
  const have = split(arn)
  if (!want) return null
  return Boolean(have) && want.every((p, i) => matchGlob(p, have[i]))
}

function compareWith(parse, test) {
  return (expected, actual) => {
    const a = parse(actual)
    const e = parse(expected)
    return Number.isNaN(a) || Number.isNaN(e) ? null : test(a, e)
  }
}
const toNumber = (s) => (String(s).trim() === '' ? Number.NaN : Number(s))
const toDate = (s) => (/^\d+(\.\d+)?$/.test(s) ? Number(s) * (Number(s) > 1e11 ? 1 : 1000) : Date.parse(s))

/** Positive operators: does one policy value match one request value? */
const MATCHERS = {
  StringEquals: (e, a) => e === a,
  StringEqualsIgnoreCase: (e, a) => e.toLowerCase() === a.toLowerCase(),
  StringLike: (e, a) => matchGlob(e, a),
  ArnEquals: matchArn,
  ArnLike: matchArn,
  Bool: (e, a) => e.toLowerCase() === a.toLowerCase(),
  BinaryEquals: (e, a) => e === a,
  IpAddress: matchIp,
}
for (const [type, parse] of [
  ['Numeric', toNumber],
  ['Date', toDate],
]) {
  MATCHERS[`${type}Equals`] = compareWith(parse, (a, e) => a === e)
  MATCHERS[`${type}LessThan`] = compareWith(parse, (a, e) => a < e)
  MATCHERS[`${type}LessThanEquals`] = compareWith(parse, (a, e) => a <= e)
  MATCHERS[`${type}GreaterThan`] = compareWith(parse, (a, e) => a > e)
  MATCHERS[`${type}GreaterThanEquals`] = compareWith(parse, (a, e) => a >= e)
}
const NEGATED = {
  StringNotEquals: 'StringEquals',
  StringNotEqualsIgnoreCase: 'StringEqualsIgnoreCase',
  StringNotLike: 'StringLike',
  ArnNotEquals: 'ArnEquals',
  ArnNotLike: 'ArnLike',
  NotIpAddress: 'IpAddress',
  NumericNotEquals: 'NumericEquals',
  DateNotEquals: 'DateEquals',
}

function evalCondition(operator, key, expected, ctx) {
  const parts = /^(?:(ForAllValues|ForAnyValue):)?(.+?)(IfExists)?$/.exec(operator)
  const [, quantifier, op, ifExists] = parts || []
  const negated = Object.hasOwn(NEGATED, op)
  const matcher = MATCHERS[negated ? NEGATED[op] : op]
  const isNull = op === 'Null' && !ifExists && !quantifier
  if (!isNull && (!matcher || !Object.hasOwn(MATCHERS, negated ? NEGATED[op] : op))) {
    ctx.unknown(`Condition operator "${operator}" is not supported by this evaluator.`)
    return null
  }

  const resolved = resolveKey(key, ctx)
  if (resolved === UNKNOWN) return null
  const actual = resolved && resolved.length > 0 ? resolved : undefined
  if (isNull) {
    const wanted = expected.map((e) => String(e).toLowerCase())
    if (wanted.length === 0 || wanted.some((w) => w !== 'true' && w !== 'false')) return null
    return wanted.includes(actual === undefined ? 'true' : 'false')
  }

  // Missing key: IfExists and ForAllValues hold, ForAnyValue does not, and a plain operator holds
  // only when it is negated. ForAllValues also holds for an empty value.
  if (actual === undefined) return Boolean(ifExists) || quantifier === 'ForAllValues' || (!quantifier && negated)
  if (quantifier === 'ForAllValues' && actual.every((a) => a === '')) return true
  if (!quantifier && actual.length > 1) {
    ctx.unknown(`${key} has several values, but "${operator}" has no ForAnyValue or ForAllValues.`)
    return null
  }

  const matchesPolicy = (value) =>
    or3(
      expected.map((e) => {
        const text = /^(String|Arn|Bool)/.test(op) ? expandVariables(String(e), ctx) : String(e)
        if (text === UNKNOWN) return null
        const result = text === undefined ? false : matcher(text, value)
        if (result === null) ctx.unknown(`Cannot compare ${key} "${value}" with "${text}" (${operator}).`)
        return result
      }),
    )
  const results = actual.map((value) => (negated ? not3(matchesPolicy(value)) : matchesPolicy(value)))
  return quantifier === 'ForAnyValue' ? or3(results) : and3(results)
}

function evalConditions(condition, ctx) {
  if (condition == null) return true
  if (typeof condition !== 'object' || Array.isArray(condition)) {
    ctx.unknown('A Condition block is malformed.')
    return null
  }
  const results = []
  for (const [operator, keys] of Object.entries(condition)) {
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
      ctx.unknown(`Condition "${operator}" is malformed.`)
      results.push(null)
      continue
    }
    for (const [key, expected] of Object.entries(keys)) {
      results.push(evalCondition(operator, key, toArr(expected), ctx))
    }
  }
  return and3(results)
}

// ---------------------------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------------------------

/**
 * How a Principal element matches the caller. `via` is 'public' (`*`), 'account' (only delegates
 * to the account's own IAM policies), 'role', 'session' or 'user' (the exact caller), or 'service'.
 */
function matchPrincipal(principal, ctx) {
  const { req } = ctx
  if (principal === '*') return { match: true, via: 'public' }
  if (!principal || typeof principal !== 'object') return { match: false }
  const arn = req.principalArn && req.principalArn !== '*' ? req.principalArn : undefined
  const account = req.principalAccountId
  const found = []
  let maybe = false

  for (const p of toArr(principal.AWS).map(String)) {
    if (p === '*') found.push('public')
    else if (!arn) continue
    else if (p === arn) {
      const { isRoot, principalType } = parseArn(arn)
      found.push(isRoot ? 'user' : principalType === 'User' ? 'user' : arn.includes(':assumed-role/') ? 'session' : 'role')
    } else if (p === roleArnOf(arn)) found.push('role')
    else if (account && (p === account || p === `arn:${parseArn(arn).partition}:iam::${account}:root`)) {
      found.push(parseArn(arn).isRoot ? 'user' : 'account')
    } else {
      // Only the role ARN tells the role's path, and only the session ARN tells the session.
      const parse = (a) => /^arn:[^:]*:(iam|sts)::(\d{12}):(?:assumed-role\/([^/]+)\/|role\/(?:.*\/)?([^/]+)$)/.exec(a) || []
      const [, wantType, wantAccount, wantRole, wantName] = parse(p)
      const [, haveType, haveAccount, haveRole, haveName] = parse(arn)
      if (wantType && haveType && wantType !== haveType && wantAccount === haveAccount && (wantRole || wantName) === (haveRole || haveName)) {
        maybe = true
        ctx.unknown(`Whether the caller is ${p}. Check principalArn: the role ARN with its path, or the exact session ARN.`)
      }
    }
  }
  if (req.servicePrincipal && toArr(principal.Service).includes(req.servicePrincipal)) found.push('service')
  const canonical = toArr(principal.CanonicalUser)
  if (canonical.length > 0 && arn) {
    if (!req.principalCanonicalId) {
      ctx.unknown('The policy names canonical user IDs. Add request.principalCanonicalId.')
      if (found.length === 0) return { match: null, via: 'account' }
    } else if (canonical.includes(req.principalCanonicalId)) found.push('account')
  }
  const rank = ['user', 'session', 'role', 'service', 'public', 'account']
  const via = rank.find((r) => found.includes(r))
  return via ? { match: true, via } : { match: maybe ? null : false, via: 'role' }
}

/** Accepts a policy object, a JSON string, or the `{ "Policy": "..." }` the AWS CLI prints. */
function readPolicy(raw, label, ctx) {
  let doc = raw
  for (let i = 0; i < 3; i++) {
    if (typeof doc === 'string') {
      try {
        doc = JSON.parse(doc)
      } catch {
        doc = undefined
      }
    } else if (doc && typeof doc === 'object' && !doc.Statement && doc.Policy !== undefined) doc = doc.Policy
  }
  if (doc === null) return []
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    if (doc.Statement) return toArr(doc.Statement)
    if (Object.keys(doc).length === 0) return []
  }
  ctx.unknown(`${label} is not a readable policy document.`)
  return null
}

/**
 * Evaluates one policy. `allow` and `deny` are three-valued. `public` is whether an Allow
 * statement for anyone, with no condition that could narrow it, exists at all.
 */
function evalPolicy(raw, label, ctx, action, resource, hasPrincipal) {
  const out = { allow: false, deny: false, allowSid: undefined, denySid: undefined, via: [], maybeVia: [], public: false }
  const statements = readPolicy(raw, label, ctx)
  if (!statements) return { ...out, allow: null, deny: null }
  for (const st of statements) {
    const effect = st && typeof st === 'object' ? String(st.Effect) : ''
    if (effect !== 'Allow' && effect !== 'Deny') {
      ctx.unknown(`${label} has a statement without a valid Effect.`)
      out.deny = out.deny || null
      continue
    }
    const who = { match: true, via: 'identity' }
    if (hasPrincipal) {
      if (st.Principal != null) {
        Object.assign(who, matchPrincipal(st.Principal, ctx))
        if (effect === 'Allow' && (st.Principal === '*' || toArr(st.Principal.AWS).includes('*'))) {
          if (!st.Condition) out.public = true
          else if (!out.public) out.public = null
        }
      } else if (st.NotPrincipal != null) {
        Object.assign(who, { match: not3(matchPrincipal(st.NotPrincipal, ctx).match), via: 'public' })
        if (effect === 'Allow') out.public = true
      } else {
        who.match = null
        ctx.unknown(`${label} has a statement without a Principal.`)
      }
    }
    const anyAction = (list) => toArr(list).some((a) => matchGlob(a, action, true))
    const actionMatch = st.Action != null ? anyAction(st.Action) : st.NotAction != null ? !anyAction(st.NotAction) : false
    if (who.match === false || !actionMatch) continue
    const anyResource = (list) => or3(toArr(list).map((r) => matchPattern(r, resource, ctx)))
    const resourceMatch =
      st.Resource != null ? anyResource(st.Resource) : st.NotResource != null ? not3(anyResource(st.NotResource)) : false
    if (resourceMatch === false) continue

    const applies = and3([who.match, resourceMatch, evalConditions(st.Condition, ctx)])
    if (applies === false) continue
    if (effect === 'Deny') {
      if (applies && !out.deny) out.denySid = st.Sid
      out.deny = or3([out.deny, applies])
    } else {
      if (applies && !out.allow) out.allowSid = st.Sid
      out.allow = or3([out.allow, applies])
      out.maybeVia.push(who.via)
      if (applies) out.via.push(who.via)
    }
  }
  return out
}

/** Policies attached at one level of the organization: any of them can allow, any can deny. */
function mergePolicies(evs) {
  return {
    allow: or3(evs.map((e) => e.allow)),
    deny: or3(evs.map((e) => e.deny)),
    allowSid: evs.find((e) => e.allow)?.allowSid,
    denySid: evs.find((e) => e.deny)?.denySid,
  }
}

/**
 * Every level of the organization (root, each OU, the account) must allow the action. Levels are
 * given as a list of lists. A flat list does not say which policies share a level, so the result
 * is unknown when that matters.
 */
function evalScps(raw, label, ctx, action, resource) {
  const evaluate = (policy) => evalPolicy(policy, label, ctx, action, resource, false)
  if (!Array.isArray(raw)) return [evaluate(raw)]
  if (raw.length === 0) return []
  if (raw.some(Array.isArray)) {
    return raw.filter((level) => toArr(level).length > 0).map((level) => mergePolicies(toArr(level).map(evaluate)))
  }
  const merged = mergePolicies(raw.map(evaluate))
  // A policy that only denies is never alone on its level, or that level would block everything.
  const allowing = raw.filter((p) => readPolicy(p, label, ctx)?.some((st) => st?.Effect === 'Allow'))
  const everyOne = and3(allowing.map((p) => evaluate(p).allow))
  if (merged.allow && everyOne !== true) {
    ctx.unknown('Which SCPs are attached to the same level. Give state.scpPolicy as a list of levels, each a list of policies.')
    merged.allow = null
  }
  return [merged]
}

/** The ARN partition of the bucket. Anonymous and service callers have no ARN of their own. */
function partitionOf(req, state) {
  const text = [req.principalArn, req.accessPointArn, req.kmsKeyArn, JSON.stringify(state.bucketPolicy ?? '')].join(' ')
  return /arn:(aws[a-z-]*):/.exec(text)?.[1] ?? 'aws'
}

// ---------------------------------------------------------------------------------------------
// ACLs
// ---------------------------------------------------------------------------------------------

/** ACL permission needed for an action, and which ACL grants it. From the S3 ACL overview. */
const ACL_NEEDS = {
  's3:listbucket': ['bucket', 'READ'],
  's3:listbucketversions': ['bucket', 'READ'],
  's3:listbucketmultipartuploads': ['bucket', 'READ'],
  's3:putobject': ['bucket', 'WRITE'],
  's3:getbucketacl': ['bucket', 'READ_ACP'],
  's3:putbucketacl': ['bucket', 'WRITE_ACP'],
  's3:getobject': ['object', 'READ'],
  's3:getobjectversion': ['object', 'READ'],
  's3:getobjectacl': ['object', 'READ_ACP'],
  's3:getobjectversionacl': ['object', 'READ_ACP'],
  's3:putobjectacl': ['object', 'WRITE_ACP'],
  's3:putobjectversionacl': ['object', 'WRITE_ACP'],
}

const BUCKET_ACTION_RE = /Bucket|Configuration$/i

/** API names people pass instead of the IAM action that authorizes them. */
const ACTION_ALIASES = {
  's3:headobject': 's3:GetObject',
  's3:headbucket': 's3:ListBucket',
  's3:listobjects': 's3:ListBucket',
  's3:listobjectsv2': 's3:ListBucket',
  's3:createmultipartupload': 's3:PutObject',
  's3:uploadpart': 's3:PutObject',
  's3:completemultipartupload': 's3:PutObject',
}

function readOwnership(raw) {
  if (raw == null || typeof raw === 'string') return raw
  return (raw.OwnershipControls || raw).Rules?.[0]?.ObjectOwnership
}

// ---------------------------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------------------------

/**
 * One pass over all layers. `optimistic` settles every unknown in favour of access, otherwise
 * against it.
 */
function decide(req, state, ctx, optimistic) {
  const layers = []
  const minimalFixes = []
  const arnInfo = parseArn(req.principalArn)
  const isService = Boolean(req.servicePrincipal)
  const isAnonymous = !isService && (!req.principalArn || req.principalArn === '*')
  const owner = state.bucketOwnerAccountId
  const isCrossAccount = !isAnonymous && !isService && req.principalAccountId !== owner
  const { action } = req
  const isBucketAction = BUCKET_ACTION_RE.test(action)
  const bucketArn = `arn:${partitionOf(req, state)}:s3:::${req.bucket}`
  const resourceArn = req.key && !isBucketAction ? `${bucketArn}/${req.key}` : bucketArn
  const accessPointTarget = req.accessPointArn
    ? req.key && !isBucketAction
      ? `${req.accessPointArn}/object/${req.key}`
      : req.accessPointArn
    : undefined
  const identityTarget = accessPointTarget || resourceArn

  let explicitDeny = null
  const add = (layer, effect, reason) => {
    const entry = { layer, effect, reason }
    layers.push(entry)
    if (effect === 'EXPLICIT_DENY') explicitDeny = explicitDeny || entry
    return entry
  }
  /** Settles an unknown the way this pass wants it. */
  const yes = (v) => (v === null ? optimistic : v)
  const no = (v) => (v === null ? !optimistic : v)
  const missing = (field, why) => {
    ctx.unknown(`state.${field} was not supplied: ${why} Use null if there is none.`)
    return optimistic
  }
  const name = (sid) => sid || 'unnamed statement'

  // Bucket and access point policies first: how they match the caller decides what limits apply.
  const bucket =
    state.bucketPolicy === undefined
      ? { allow: null, deny: null, via: [], maybeVia: [], public: null }
      : evalPolicy(state.bucketPolicy, 'Bucket Policy', ctx, action, resourceArn, true)
  if (state.bucketPolicy === undefined) missing('bucketPolicy', 'it may deny or allow this request.')
  const bucketVia = optimistic && bucket.maybeVia.length > 0 ? bucket.maybeVia : bucket.via
  const directGrant = !isCrossAccount && yes(bucket.allow) && bucketVia.some((v) => v === 'user' || v === 'session')

  // 1-4: policies that only limit access.
  let capBlocked = false
  const caps = [
    ['Organizations SCP', 'scpPolicy', false],
    ['VPC Endpoint Policy', 'vpcePolicy', true],
    ['IAM Permission Boundary', 'permissionBoundary', false],
    ['STS Session Policy', 'sessionPolicy', false],
  ]
  for (const [label, field, hasPrincipal] of caps) {
    if ((isAnonymous || isService) && field !== 'vpcePolicy') continue
    if (state[field] == null) {
      if (state[field] === undefined && field === 'vpcePolicy' && req.sourceVpce) {
        if (!missing(field, 'the request goes through a VPC endpoint.')) capBlocked = true
      }
      continue
    }
    const evaluated =
      field === 'scpPolicy'
        ? evalScps(state[field], label, ctx, action, identityTarget)
        : [evalPolicy(state[field], label, ctx, action, identityTarget, hasPrincipal)]
    for (const ev of evaluated) {
      // Within one account a grant to the exact user or session is not limited by an implicit
      // deny in a boundary, and a grant to the exact session not by one in a session policy.
      const exempt =
        directGrant &&
        (field === 'permissionBoundary' || (field === 'sessionPolicy' && bucketVia.includes('session')))
      if (no(ev.deny)) {
        if (ev.deny) add(label, 'EXPLICIT_DENY', `Explicitly denied by ${label} (${name(ev.denySid)}).`)
        else {
          capBlocked = true
          add(label, 'UNKNOWN', `${label} may deny this request.`)
        }
      } else if (yes(ev.allow)) add(label, ev.allow ? 'ALLOW' : 'UNKNOWN', `Permitted by ${label}.`)
      else if (exempt) add(label, 'NEUTRAL', `${label} does not limit this direct bucket policy grant.`)
      else {
        capBlocked = true
        add(label, ev.allow === null ? 'UNKNOWN' : 'BLOCKED', `${label} does not allow ${action} on ${identityTarget}.`)
        minimalFixes.push(`Add Allow for ${action} on ${identityTarget} in ${label}.`)
      }
    }
  }

  // 5: Block Public Access. The strictest of account and bucket settings applies.
  const bpaFlag = (flag) => {
    const read = (raw) => {
      if (raw === undefined) return null
      const cfg = raw?.PublicAccessBlockConfiguration || raw || {}
      // Anything else, such as an error object, is not a Block Public Access configuration.
      if (Object.keys(cfg).length > 0 && !Object.keys(cfg).some((k) => /^(Block|Ignore|Restrict)Public/.test(k))) return null
      return Boolean(cfg[flag])
    }
    return or3([read(state.accountBpa), read(state.bucketBpa)])
  }
  const missingBpa = () => {
    for (const field of ['accountBpa', 'bucketBpa']) {
      if (state[field] === undefined) missing(field, 'it may block this public access.')
      else ctx.unknown(`state.${field} may not be a readable Block Public Access configuration.`)
    }
  }

  // 6: Bucket Policy
  let bucketAllows = yes(bucket.allow)
  if (no(bucket.deny)) {
    if (bucket.deny) add('Bucket Policy', 'EXPLICIT_DENY', `Explicitly denied by bucket policy (${name(bucket.denySid)}).`)
    else {
      capBlocked = true
      add('Bucket Policy', 'UNKNOWN', 'The bucket policy may deny this request.')
    }
    bucketAllows = false
  } else if (bucketAllows) {
    const restricted = bpaFlag('RestrictPublicBuckets')
    const blocked = isAnonymous || isCrossAccount ? and3([bucket.public, restricted]) : false
    if (blocked === null) {
      if (restricted === null) missingBpa()
      else ctx.unknown('Whether S3 counts the bucket policy as public, which RestrictPublicBuckets blocks.')
    }
    if (no(blocked)) {
      bucketAllows = false
      add(
        'Block Public Access (RestrictPublicBuckets)',
        blocked ? 'BLOCKED' : 'UNKNOWN',
        'RestrictPublicBuckets blocks anonymous and cross-account access while the bucket policy is public.',
      )
    } else {
      add('Bucket Policy', bucket.allow ? 'ALLOW' : 'UNKNOWN', `Allowed by bucket policy (${name(bucket.allowSid)}).`)
    }
  } else if (bucket.allow === null) add('Bucket Policy', 'UNKNOWN', 'The bucket policy may allow this request.')
  else add('Bucket Policy', 'NEUTRAL', 'No matching Allow in bucket policy.')
  // Naming the account only hands the decision to that account's IAM policies.
  const delegatesOnly = bucketVia.length > 0 && bucketVia.every((v) => v === 'account')

  if (req.accessPointArn) {
    if (state.accessPointPolicy === undefined) {
      if (!missing('accessPointPolicy', 'the request goes through an access point.')) capBlocked = true
    } else if (state.accessPointPolicy !== null) {
      const ev = evalPolicy(state.accessPointPolicy, 'Access Point Policy', ctx, action, accessPointTarget, true)
      if (ev.deny) add('Access Point Policy', 'EXPLICIT_DENY', `Explicitly denied by the access point policy (${name(ev.denySid)}).`)
      else if (no(ev.deny) || !yes(ev.allow)) {
        capBlocked = true
        const certain = ev.deny === false && ev.allow === false
        add('Access Point Policy', certain ? 'BLOCKED' : 'UNKNOWN', 'The access point policy does not allow this request.')
      }
    }
  }

  // 7: Object Ownership and ACLs
  let aclAllows = false
  let ownershipBlocked = false
  const ownership = readOwnership(state.ownershipControls)
  const aclNeed = ACL_NEEDS[action.toLowerCase()]
  const readsObject = !isBucketAction && /^s3:Get/i.test(action)
  if (ownership !== 'BucketOwnerEnforced') {
    const grantsFor = (acl, id) => {
      const wanted = toArr(acl?.Grants).filter((g) => g.Permission === 'FULL_CONTROL' || g.Permission === aclNeed?.[1])
      if (wanted.some((g) => g.Grantee?.URI === ALL_USERS_URI || (!isAnonymous && g.Grantee?.URI === AUTH_USERS_URI))) {
        return 'public'
      }
      if (isAnonymous) return false
      if (id) return wanted.some((g) => g.Grantee?.ID === id) ? 'id' : false
      return wanted.some((g) => g.Grantee?.ID && g.Grantee.ID !== acl.Owner?.ID) ? null : false
    }
    const bucketOwnerId = state.bucketAcl?.Owner?.ID
    const objectOwnerId = state.objectAcl?.Owner?.ID
    const callerId = req.principalCanonicalId || (isCrossAccount || isAnonymous || isService ? undefined : bucketOwnerId)
    const certain = ownership !== undefined

    if (aclNeed && !isService && (isAnonymous || isCrossAccount || aclNeed[0] === 'object')) {
      const field = aclNeed[0] === 'object' ? 'objectAcl' : 'bucketAcl'
      let grant = grantsFor(state[field], callerId)
      if (state[field] === undefined) grant = null
      if (grant === 'public') {
        const ignored = bpaFlag('IgnorePublicAcls')
        if (ignored === null) missingBpa()
        if (no(ignored)) grant = false
      }
      const unknownGrant = grant === null || (grant && !certain)
      // Only ask for inputs that could change the outcome.
      if (unknownGrant && (isAnonymous || isCrossAccount)) {
        if (!certain) missing('ownershipControls', 'ACLs apply unless it is BucketOwnerEnforced.')
        if (state[field] === undefined) missing(field, 'an ACL may grant this action.')
        else if (grant === null) ctx.unknown('An ACL names other accounts. Add request.principalCanonicalId.')
      }
      if (unknownGrant ? optimistic && (isAnonymous || isCrossAccount) : grant) {
        aclAllows = grant === 'public' || isAnonymous || isCrossAccount
        if (aclAllows) add('Object Ownership & ACLs', unknownGrant ? 'UNKNOWN' : 'ALLOW', `An ACL grants ${aclNeed[1]} on the ${aclNeed[0]}.`)
      }
    }

    // An object written by another account stays that account's: bucket and IAM policies of the
    // bucket owner cannot grant access to it.
    if (readsObject && req.key) {
      const foreign = bucketOwnerId && objectOwnerId ? bucketOwnerId !== objectOwnerId : null
      const callerOwnsIt = Boolean(callerId) && callerId === objectOwnerId
      const granted =
        aclAllows ||
        toArr(state.objectAcl?.Grants).some(
          (g) => callerId && g.Grantee?.ID === callerId && ['FULL_CONTROL', 'READ'].includes(g.Permission),
        )
      if (foreign && !callerOwnsIt && !granted) {
        if (certain) ownershipBlocked = true
        else if (!missing('ownershipControls', 'the object belongs to another account.')) ownershipBlocked = true
        if (ownershipBlocked) {
          add(
            'Object Ownership & ACLs',
            certain ? 'BLOCKED' : 'UNKNOWN',
            `The object is owned by ${String(objectOwnerId).slice(0, 12)}, not by bucket owner ${String(bucketOwnerId).slice(0, 12)}.`,
          )
          minimalFixes.push('Set Object Ownership to BucketOwnerEnforced, or re-copy the object with the ACL bucket-owner-full-control.')
        }
      } else if (foreign === null && !aclAllows) {
        const field = !certain ? 'ownershipControls' : objectOwnerId ? 'bucketAcl' : 'objectAcl'
        if (!missing(field, 'another account may own the object.')) {
          ownershipBlocked = true
          add('Object Ownership & ACLs', 'UNKNOWN', 'Another account may own the object.')
        }
      }
    }
  }

  // 8: IAM Identity Policy
  let identityAllows = false
  const evalIdentity = (act, resource) => {
    if (state.identityPolicy === undefined) {
      missing('identityPolicy', "the caller's IAM policies may allow or deny this request.")
      return { allow: null, deny: null }
    }
    const all = toArr(state.identityPolicy).map((p) => evalPolicy(p, 'IAM Identity Policy', ctx, act, resource, false))
    return {
      allow: or3(all.map((e) => e.allow)),
      deny: or3(all.map((e) => e.deny)),
      allowSid: all.find((e) => e.allow)?.allowSid,
      denySid: all.find((e) => e.deny)?.denySid,
    }
  }
  if (!isAnonymous && !isService) {
    const label = 'IAM Identity Policy'
    if (arnInfo.isRoot) {
      identityAllows = true
      add(label, 'ALLOW', 'The account root user needs no IAM policy.')
    } else {
      const ev = evalIdentity(action, identityTarget)
      if (ev.deny) add(label, 'EXPLICIT_DENY', `Explicitly denied by IAM identity policy (${name(ev.denySid)}).`)
      else if (no(ev.deny)) {
        capBlocked = true
        add(label, 'UNKNOWN', 'The IAM identity policy may deny this request.')
      } else if (yes(ev.allow)) {
        identityAllows = true
        add(label, ev.allow ? 'ALLOW' : 'UNKNOWN', `Allowed by IAM identity policy (${name(ev.allowSid)}).`)
      } else add(label, ev.allow === null ? 'UNKNOWN' : 'NEUTRAL', `IAM identity policy does not grant ${action}.`)
    }
  }

  // 9: SSE-KMS key policy, including delegation to IAM through the account principal
  let kmsAllows = true
  if (!req.kmsKeyArn) ctx.assume('No SSE-KMS key is involved (request.kmsKeyArn is not set).')
  const readsData = /^s3:GetObject(Version)?$/i.test(action)
  if (req.kmsKeyArn && (readsData || /^s3:PutObject$/i.test(action))) {
    const kmsAction = readsData ? 'kms:Decrypt' : 'kms:GenerateDataKey'
    const label = 'KMS Key Policy'
    const block = (layer, effect, reason, fix) => {
      kmsAllows = false
      add(layer, effect, reason)
      if (fix) minimalFixes.push(fix)
    }
    if (isAnonymous) block(label, 'BLOCKED', `Anonymous callers cannot use ${kmsAction} on an SSE-KMS object.`)
    else if (state.kmsKeyPolicy == null) {
      ctx.unknown('state.kmsKeyPolicy was not supplied: every KMS key has one and it must allow the caller.')
      if (!optimistic) block(label, 'UNKNOWN', 'The KMS key policy is not known.')
    } else {
      const key = evalPolicy(state.kmsKeyPolicy, label, ctx, kmsAction, req.kmsKeyArn, true)
      const via = optimistic ? key.maybeVia : key.via
      if (key.deny) block(label, 'EXPLICIT_DENY', `KMS key policy explicitly denies ${kmsAction}.`)
      else if (no(key.deny) || !yes(key.allow)) {
        const certain = key.deny === false && key.allow === false
        block(
          label,
          certain ? 'NEUTRAL' : 'UNKNOWN',
          `KMS key policy does not grant ${kmsAction} to ${req.servicePrincipal || req.principalArn}.`,
          `Grant ${kmsAction} on ${req.kmsKeyArn} in KMS key policy.`,
        )
      } else if (!isService && !arnInfo.isRoot) {
        const iam = evalIdentity(kmsAction, req.kmsKeyArn)
        const iamLabel = 'KMS (IAM Identity Policy)'
        const keyAccount = parseArn(req.kmsKeyArn).accountId
        const needsIam = via.every((v) => v === 'account') || keyAccount !== req.principalAccountId
        if (iam.deny) block(iamLabel, 'EXPLICIT_DENY', `IAM policy explicitly denies ${kmsAction}.`)
        else if (no(iam.deny) || (needsIam && !yes(iam.allow))) {
          const certain = iam.deny === false && iam.allow === false
          block(
            iamLabel,
            certain ? 'NEUTRAL' : 'UNKNOWN',
            `KMS key policy leaves the decision to IAM, but the caller's IAM policy lacks ${kmsAction}.`,
            `Add ${kmsAction} on ${req.kmsKeyArn} to caller IAM policy.`,
          )
        }
      }
    }
  }

  let decision = 'IMPLICIT_DENY'
  if (explicitDeny) decision = 'EXPLICIT_DENY'
  else if (!capBlocked && !ownershipBlocked && kmsAllows) {
    const resourceAllows = bucketAllows || aclAllows
    const allowed = isCrossAccount
      ? resourceAllows && identityAllows
      : isAnonymous || isService
        ? resourceAllows
        : (bucketAllows && !delegatesOnly) || aclAllows || identityAllows
    if (allowed) decision = 'ALLOW'
  }
  const blocker =
    explicitDeny ||
    layers.find((l) => l.effect === 'BLOCKED') ||
    layers.find((l) => l.layer.startsWith('KMS') && l.effect === 'NEUTRAL') ||
    layers.find((l) => l.effect === 'NEUTRAL') ||
    layers.find((l) => l.effect === 'UNKNOWN')
  return { decision, isCrossAccount, resourceArn, layers, minimalFixes, blocker }
}

export function evaluateAccess(request, state) {
  const unknowns = new Set()
  const assumptions = new Set()
  const input = request && typeof request === 'object' ? request : {}
  const known = state && typeof state === 'object' ? { ...state } : {}
  for (const field of ['bucketAcl', 'objectAcl']) {
    // An error object in place of an ACL means it was not read.
    if (known[field] && !Array.isArray(known[field].Grants)) known[field] = undefined
  }
  const asked = String(input.action || '')
  const action = ACTION_ALIASES[asked.toLowerCase()] || asked
  if (action !== asked) assumptions.add(`${asked} is authorized by the IAM action ${action}.`)
  const req = {
    ...input,
    action,
    principalAccountId: input.principalAccountId || parseArn(input.principalArn).accountId,
  }
  const ctx = { req, unknown: (text) => unknowns.add(text), assume: (text) => assumptions.add(text) }

  // Without these the question itself is incomplete.
  const incomplete = []
  if (!action) incomplete.push('request.action is missing.')
  if (!input.bucket) incomplete.push('request.bucket is missing.')
  if (/^s3:CopyObject$/i.test(action)) {
    incomplete.push('CopyObject needs two checks: s3:GetObject on the source and s3:PutObject on the destination.')
  }
  if (/Object/i.test(action) && !BUCKET_ACTION_RE.test(action) && !input.key) incomplete.push('request.key is missing.')
  const isCaller = input.principalArn && input.principalArn !== '*' && !input.servicePrincipal
  if (isCaller && !req.principalAccountId) incomplete.push('request.principalArn has no account ID. Add request.principalAccountId.')
  if (isCaller && !known.bucketOwnerAccountId) {
    incomplete.push('state.bucketOwnerAccountId is missing, so same-account and cross-account access cannot be told apart.')
  }

  const strict = decide(req, known, ctx, false)
  const lenient = decide(req, known, ctx, true)
  let decision = 'INDETERMINATE'
  if (incomplete.length === 0) {
    if (strict.decision === 'ALLOW') decision = 'ALLOW'
    else if (lenient.decision !== 'ALLOW') decision = lenient.decision
  }
  // When even the favourable reading is denied, that reading names the certain cause.
  const shown = decision === 'EXPLICIT_DENY' || decision === 'IMPLICIT_DENY' ? lenient : strict
  const missing = [...incomplete, ...unknowns]
  const notEvaluated = [
    ['scpPolicy', 'Organizations SCP'],
    ['rcpPolicy', 'Organizations RCP'],
    ['permissionBoundary', 'IAM Permission Boundary'],
    ['sessionPolicy', 'STS Session Policy'],
  ]
    .filter(([field]) => field === 'rcpPolicy' || known[field] === undefined)
    .map(([, label]) => label)

  return {
    decision,
    isCrossAccount: shown.isCrossAccount,
    resourceArn: shown.resourceArn,
    decidingLayer:
      decision === 'ALLOW' ? 'All Layers' : decision === 'INDETERMINATE' ? 'Missing input' : shown.blocker?.layer || 'All Layers',
    rootCause:
      decision === 'ALLOW'
        ? `Every supplied layer permits the request.${notEvaluated.length ? ` Not checked: ${notEvaluated.join(', ')}.` : ''}`
        : decision === 'INDETERMINATE'
          ? `Cannot decide. ${missing.join(' ')}`
          : shown.blocker?.reason || 'No policy explicitly allowed the request (implicit deny).',
    minimalFixes: decision === 'ALLOW' || decision === 'INDETERMINATE' ? [] : shown.minimalFixes,
    unknowns: missing,
    assumptions: [...assumptions],
    notEvaluated,
    layers: shown.layers,
  }
}

// CLI entrypoint
if (
  process.argv[1]?.endsWith('eval-access.mjs') &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const idx = process.argv.indexOf('--input')
  const raw = idx >= 0 && process.argv[idx + 1] ? readFileSync(process.argv[idx + 1], 'utf8') : readFileSync(0, 'utf8')
  const parsed = JSON.parse(raw)
  console.log(JSON.stringify(evaluateAccess(parsed.request, parsed.state), null, 2))
}
