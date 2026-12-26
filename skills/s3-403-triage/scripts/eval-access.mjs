#!/usr/bin/env node
/**
 * Deterministic 9-Layer AWS S3 Access Graph & 403 AccessDenied Evaluator.
 * Standalone zero-dependency CLI tool bundled with the `s3-403-triage` Skill.
 *
 * Usage:
 *   node eval-access.mjs --input access-case.json
 *   cat access-case.json | node eval-access.mjs
 *
 * Input JSON: { "request": { ... }, "state": { ... } }
 */
import { readFileSync } from 'node:fs'
import { BlockList, isIP } from 'node:net'

const ALL_USERS_URI = 'http://acs.amazonaws.com/groups/global/AllUsers'
const AUTH_USERS_URI = 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'

const toArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v])

function globToRegExp(pattern, caseInsensitive = false) {
  const esc = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, caseInsensitive ? 'i' : '')
}

function matchGlob(pattern, value, caseInsensitive = false) {
  return globToRegExp(pattern, caseInsensitive).test(String(value))
}

function parseArn(arn) {
  const m = /^arn:(aws(?:-[a-z]+)?):([^:]*):([^:]*):(\d{12}|):(.*)$/.exec(String(arn || ''))
  if (!m) return { partition: 'aws', accountId: undefined, isRoot: false, principalType: 'Anonymous' }
  const res = m[5] || ''
  const isRoot = res === 'root'
  const principalType = isRoot
    ? 'Root'
    : res.startsWith('assumed-role/') || res.startsWith('role/')
      ? 'AssumedRole'
      : res.startsWith('user/')
        ? 'IAMUser'
        : 'FederatedUser'
  return { partition: m[1] || 'aws', accountId: m[4] || undefined, isRoot, principalType }
}

function matchPrincipal(principal, req) {
  const res = { matched: false, public: false, direct: false, rootDelegation: false }
  if (principal == null) return res
  const arn = req.principalArn || '*'
  const arnInfo = parseArn(arn)
  const acct = req.principalAccountId || arnInfo.accountId

  if (principal === '*') {
    return { matched: true, public: true, direct: false, rootDelegation: false }
  }
  if (typeof principal !== 'object') return res

  if (principal.Service) {
    const svcs = toArr(principal.Service)
    if (req.servicePrincipal && svcs.some((s) => s === '*' || s === req.servicePrincipal)) {
      return { matched: true, public: false, direct: true, rootDelegation: false }
    }
  }
  if (principal.AWS) {
    for (const p of toArr(principal.AWS)) {
      const s = String(p)
      if (s === '*') return { matched: true, public: true, direct: false, rootDelegation: false }
      if (s === arn || matchGlob(s, arn)) {
        res.matched = true
        res.direct = true
      } else if (acct && (s === acct || s === `arn:${arnInfo.partition}:iam::${acct}:root`)) {
        res.matched = true
        res.rootDelegation = true
        if (arnInfo.isRoot) res.direct = true
      } else if (arn.includes(':assumed-role/')) {
        const roleMatch = /^arn:(aws[^:]*):sts::(\d{12}):assumed-role\/([^/]+)\//.exec(arn)
        if (roleMatch && s === `arn:${roleMatch[1]}:iam::${roleMatch[2]}:role/${roleMatch[3]}`) {
          res.matched = true
          res.direct = true
        }
      }
    }
  }
  return res
}

function matchIpCidr(cidr, ip) {
  if (!ip || !isIP(ip)) return false
  const [net, prefixStr] = String(cidr).split('/')
  const netVer = isIP(net)
  const ipVer = isIP(ip)
  if (!netVer || netVer !== ipVer) return false
  const prefix = prefixStr === undefined ? (netVer === 6 ? 128 : 32) : Number(prefixStr)
  if (!Number.isInteger(prefix)) return false
  try {
    const bl = new BlockList()
    bl.addSubnet(net, prefix, netVer === 6 ? 'ipv6' : 'ipv4')
    return bl.check(ip, ipVer === 6 ? 'ipv6' : 'ipv4')
  } catch {
    return false
  }
}

function resolveConditionKey(key, req) {
  const k = key.toLowerCase()
  const arnInfo = parseArn(req.principalArn)
  const map = {
    'aws:securetransport': req.secureTransport === undefined ? 'true' : String(req.secureTransport),
    'aws:sourceip': req.sourceIp,
    'aws:sourcevpc': req.sourceVpc,
    'aws:sourcevpce': req.sourceVpce,
    'aws:sourcearn': req.sourceArn,
    'aws:sourceaccount': req.sourceAccount,
    'aws:principalaccount': req.principalAccountId || arnInfo.accountId,
    'aws:principalarn': req.principalArn,
    'aws:principaltype': arnInfo.principalType,
    'aws:principalorgid': req.principalOrgId,
    'aws:resourceorgid': req.resourceOrgId,
    'aws:viaawsservice': req.viaAwsService === undefined ? undefined : String(req.viaAwsService),
    'aws:requestedregion': req.requestedRegion,
    's3:prefix': req.s3Prefix,
    's3:x-amz-acl': req.s3Acl,
    's3:x-amz-server-side-encryption': req.s3Encryption,
    's3:tlsversion': req.tlsVersion,
    'kms:viaservice': req.kmsViaService,
    'kms:calleraccount': req.principalAccountId || arnInfo.accountId,
  }
  if (k in map) return map[k]
  if (k.startsWith('aws:principaltag/') && req.principalTags) {
    const tag = key.slice('aws:principaltag/'.length)
    return req.principalTags[tag]
  }
  return undefined
}

function evalConditionOp(rawOp, actual, expectedList) {
  const ifExists = rawOp.endsWith('IfExists')
  const op = ifExists ? rawOp.slice(0, -'IfExists'.length) : rawOp
  if (op === 'Null') {
    const wantNull = String(expectedList[0]).toLowerCase() === 'true'
    return wantNull ? actual === undefined : actual !== undefined
  }
  if (actual === undefined) return ifExists
  const act = String(actual)
  switch (op) {
    case 'StringEquals':
    case 'ArnEquals':
      return expectedList.some((e) => act === String(e))
    case 'StringNotEquals':
    case 'ArnNotEquals':
      return expectedList.every((e) => act !== String(e))
    case 'StringEqualsIgnoreCase':
      return expectedList.some((e) => act.toLowerCase() === String(e).toLowerCase())
    case 'StringNotEqualsIgnoreCase':
      return expectedList.every((e) => act.toLowerCase() !== String(e).toLowerCase())
    case 'StringLike':
    case 'ArnLike':
      return expectedList.some((e) => matchGlob(String(e), act))
    case 'StringNotLike':
    case 'ArnNotLike':
      return expectedList.every((e) => !matchGlob(String(e), act))
    case 'Bool':
      return expectedList.some((e) => act.toLowerCase() === String(e).toLowerCase())
    case 'IpAddress':
      return expectedList.some((e) => matchIpCidr(String(e), act))
    case 'NotIpAddress':
      return expectedList.every((e) => !matchIpCidr(String(e), act))
    case 'NumericEquals':
      return expectedList.some((e) => Number(act) === Number(e))
    case 'NumericLessThan':
      return expectedList.some((e) => Number(act) < Number(e))
    case 'NumericLessThanEquals':
      return expectedList.some((e) => Number(act) <= Number(e))
    case 'NumericGreaterThan':
      return expectedList.some((e) => Number(act) > Number(e))
    case 'NumericGreaterThanEquals':
      return expectedList.some((e) => Number(act) >= Number(e))
    default:
      // Fail-safe: unknown IAM condition operator never silently evaluates to true
      return false
  }
}

function evalConditions(condition, req) {
  if (!condition || typeof condition !== 'object') return true
  for (const [op, kv] of Object.entries(condition)) {
    if (!kv || typeof kv !== 'object') continue
    for (const [k, expected] of Object.entries(kv)) {
      const actual = resolveConditionKey(k, req)
      if (!evalConditionOp(op, actual, toArr(expected))) return false
    }
  }
  return true
}

function evalPolicy(doc, req, resourceArn, checkPrincipal) {
  const out = {
    allowed: false,
    denied: false,
    allowSid: undefined,
    denySid: undefined,
    matchedPublic: false,
    matchedDirect: false,
    matchedRootDelegation: false,
  }
  if (!doc || !doc.Statement) return out
  for (const st of toArr(doc.Statement)) {
    if (!st || typeof st !== 'object') continue
    let pInfo = { matched: true, public: false, direct: true, rootDelegation: false }
    if (checkPrincipal) {
      if (st.Principal != null) {
        pInfo = matchPrincipal(st.Principal, req)
        if (!pInfo.matched) continue
      } else if (st.NotPrincipal != null) {
        if (matchPrincipal(st.NotPrincipal, req).matched) continue
      } else {
        continue
      }
    }
    const actionMatch = st.Action
      ? toArr(st.Action).some((a) => matchGlob(a, req.action, true))
      : st.NotAction
        ? !toArr(st.NotAction).some((a) => matchGlob(a, req.action, true))
        : false
    if (!actionMatch) continue

    const resMatch = st.Resource
      ? toArr(st.Resource).some((r) => matchGlob(r, resourceArn))
      : st.NotResource
        ? !toArr(st.NotResource).some((r) => matchGlob(r, resourceArn))
        : false
    if (!resMatch) continue

    if (!evalConditions(st.Condition, req)) continue

    if (String(st.Effect).toLowerCase() === 'deny') {
      out.denied = true
      out.denySid = out.denySid || st.Sid
    } else if (String(st.Effect).toLowerCase() === 'allow') {
      out.allowed = true
      out.allowSid = out.allowSid || st.Sid
      if (pInfo.public) out.matchedPublic = true
      if (pInfo.direct) out.matchedDirect = true
      if (pInfo.rootDelegation) out.matchedRootDelegation = true
    }
  }
  return out
}

export function evaluateAccess(req, state) {
  const layers = []
  const minimalFixes = []
  const arnInfo = parseArn(req.principalArn)
  const principalAccountId = req.principalAccountId || arnInfo.accountId
  const normalizedReq = { ...req, principalAccountId }
  const isAnonymous = (!req.principalArn || req.principalArn === '*') && !req.servicePrincipal
  const isService = Boolean(req.servicePrincipal)
  const isCrossAccount =
    !isAnonymous && !isService && Boolean(principalAccountId) && principalAccountId !== state.bucketOwnerAccountId
  const resourceArn = req.key
    ? `arn:${arnInfo.partition}:s3:::${req.bucket}/${req.key.replace(/^\/+/, '')}`
    : `arn:${arnInfo.partition}:s3:::${req.bucket}`

  let explicitDeny = null
  let capBlocked = false

  // 1-4: Guardrail caps (SCP, VPCe, Permission Boundary, Session Policy)
  for (const [label, pol, checkP] of [
    ['Organizations SCP', state.scpPolicy, false],
    ['VPC Endpoint Policy', state.vpcePolicy, true],
    ['IAM Permission Boundary', state.permissionBoundary, false],
    ['STS Session Policy', state.sessionPolicy, false],
  ]) {
    if (!pol) continue
    const ev = evalPolicy(pol, normalizedReq, resourceArn, checkP)
    if (ev.denied) {
      const v = { layer: label, effect: 'EXPLICIT_DENY', reason: `Explicitly denied by ${label} (${ev.denySid || 'unnamed'}).` }
      layers.push(v)
      explicitDeny = explicitDeny || v
    } else if (!ev.allowed) {
      capBlocked = true
      layers.push({ layer: label, effect: 'BLOCKED', reason: `${label} does not allow ${req.action} on ${resourceArn}.` })
      minimalFixes.push(`Add Allow for ${req.action} on ${resourceArn} in ${label}.`)
    } else {
      layers.push({ layer: label, effect: 'ALLOW', reason: `Permitted by ${label}.` })
    }
  }

  // 5: Effective BPA (Account OR Bucket)
  const bpa = {
    BlockPublicAcls: Boolean(state.accountBpa?.BlockPublicAcls || state.bucketBpa?.BlockPublicAcls),
    IgnorePublicAcls: Boolean(state.accountBpa?.IgnorePublicAcls || state.bucketBpa?.IgnorePublicAcls),
    BlockPublicPolicy: Boolean(state.accountBpa?.BlockPublicPolicy || state.bucketBpa?.BlockPublicPolicy),
    RestrictPublicBuckets: Boolean(state.accountBpa?.RestrictPublicBuckets || state.bucketBpa?.RestrictPublicBuckets),
  }

  // 6: Bucket Policy (+ optional Access Point Policy)
  const bEval = evalPolicy(state.bucketPolicy, normalizedReq, resourceArn, true)
  let bucketAllows = bEval.allowed
  if (bEval.denied) {
    const v = { layer: 'Bucket Policy', effect: 'EXPLICIT_DENY', reason: `Explicitly denied by bucket policy (${bEval.denySid || 'unnamed'}).` }
    layers.push(v)
    explicitDeny = explicitDeny || v
  } else if (bEval.allowed && bEval.matchedPublic && bpa.RestrictPublicBuckets && (isAnonymous || isCrossAccount)) {
    bucketAllows = false
    layers.push({ layer: 'Block Public Access (RestrictPublicBuckets)', effect: 'BLOCKED', reason: 'RestrictPublicBuckets blocks non-owner public bucket policy access.' })
  } else if (bEval.allowed) {
    layers.push({ layer: 'Bucket Policy', effect: 'ALLOW', reason: `Allowed by bucket policy (${bEval.allowSid || 'unnamed'}).` })
  } else {
    layers.push({ layer: 'Bucket Policy', effect: 'NEUTRAL', reason: 'No matching Allow in bucket policy.' })
  }

  if (req.accessPointArn && state.accessPointPolicy) {
    const apRes = req.key ? `${req.accessPointArn}/object/${req.key.replace(/^\/+/, '')}` : req.accessPointArn
    const apEval = evalPolicy(state.accessPointPolicy, normalizedReq, apRes, true)
    if (apEval.denied) {
      const v = { layer: 'Access Point Policy', effect: 'EXPLICIT_DENY', reason: 'Explicitly denied by S3 Access Point policy.' }
      layers.push(v)
      explicitDeny = explicitDeny || v
    } else if (!apEval.allowed) {
      capBlocked = true
      layers.push({ layer: 'Access Point Policy', effect: 'BLOCKED', reason: 'Access Point policy does not allow this request.' })
    }
  }

  // 7: Object Ownership & ACLs
  let aclAllows = false
  if (state.ownershipControls !== 'BucketOwnerEnforced') {
    const bOwner = state.bucketAcl?.Owner?.ID
    const oOwner = state.objectAcl?.Owner?.ID
    const oGrants = state.objectAcl?.Grants || []
    const isObjRead = Boolean(req.key) && /^s3:(GetObject|HeadObject|GetObjectTagging)/i.test(req.action)
    if (isObjRead && bOwner && oOwner && bOwner !== oOwner) {
      const grantedOwner = oGrants.some((g) => g.Grantee?.ID === bOwner && (g.Permission === 'FULL_CONTROL' || g.Permission === 'READ'))
      const pubObj = oGrants.some((g) => g.Grantee?.URI === ALL_USERS_URI && (g.Permission === 'FULL_CONTROL' || g.Permission === 'READ'))
      if (!grantedOwner && !pubObj) {
        bucketAllows = false
        layers.push({ layer: 'Object Ownership & ACLs', effect: 'BLOCKED', reason: `ObjectWriter cross-account ownership mismatch: object owned by ${oOwner.slice(0, 12)}, not bucket owner ${bOwner.slice(0, 12)}.` })
        minimalFixes.push('Switch bucket Object Ownership to BucketOwnerEnforced or re-copy object with ACL bucket-owner-full-control.')
      }
    }
    const allGrants = [...oGrants, ...(state.bucketAcl?.Grants || [])]
    const pubGrant = allGrants.find((g) => (g.Grantee?.URI === ALL_USERS_URI || g.Grantee?.URI === AUTH_USERS_URI) && (g.Permission === 'FULL_CONTROL' || g.Permission === 'READ'))
    if (pubGrant && !bpa.IgnorePublicAcls && (!isAnonymous || pubGrant.Grantee?.URI === ALL_USERS_URI)) {
      aclAllows = true
      layers.push({ layer: 'Object Ownership & ACLs', effect: 'ALLOW', reason: `Public ACL grant (${pubGrant.Permission}).` })
    }
  }

  // 8: IAM Identity Policy
  let identityAllows = false
  if (!isAnonymous && !isService && state.identityPolicy) {
    const idEval = evalPolicy(state.identityPolicy, normalizedReq, resourceArn, false)
    if (idEval.denied) {
      const v = { layer: 'IAM Identity Policy', effect: 'EXPLICIT_DENY', reason: `Explicitly denied by IAM identity policy (${idEval.denySid || 'unnamed'}).` }
      layers.push(v)
      explicitDeny = explicitDeny || v
    } else if (idEval.allowed) {
      identityAllows = true
      layers.push({ layer: 'IAM Identity Policy', effect: 'ALLOW', reason: `Allowed by IAM identity policy (${idEval.allowSid || 'unnamed'}).` })
    } else {
      layers.push({ layer: 'IAM Identity Policy', effect: 'NEUTRAL', reason: `IAM identity policy does not grant ${req.action}.` })
    }
  }

  // 9: SSE-KMS Key Policy + :root IAM delegation + CopyObject dual KMS check
  let kmsAllows = true
  if (req.kmsKeyArn && /^s3:(GetObject|PutObject|CopyObject)/i.test(req.action)) {
    const needed = /^s3:CopyObject/i.test(req.action)
      ? ['kms:Decrypt', 'kms:GenerateDataKey']
      : /^s3:GetObject/i.test(req.action)
        ? ['kms:Decrypt']
        : ['kms:GenerateDataKey']
    for (const kmsAction of needed) {
      if (isAnonymous) {
        kmsAllows = false
        layers.push({ layer: 'KMS Key Policy', effect: 'BLOCKED', reason: `Anonymous caller cannot invoke ${kmsAction} on SSE-KMS object.` })
        break
      }
      if (!state.kmsKeyPolicy) continue
      const kReq = { ...normalizedReq, action: kmsAction }
      const kEval = evalPolicy(state.kmsKeyPolicy, kReq, req.kmsKeyArn, true)
      if (kEval.denied) {
        kmsAllows = false
        const v = { layer: 'KMS Key Policy', effect: 'EXPLICIT_DENY', reason: `KMS key policy explicitly denies ${kmsAction}.` }
        layers.push(v)
        explicitDeny = explicitDeny || v
        break
      }
      if (!kEval.allowed) {
        kmsAllows = false
        layers.push({ layer: 'KMS Key Policy', effect: 'NEUTRAL', reason: `KMS key policy does not grant ${kmsAction} to ${req.servicePrincipal || req.principalArn}.` })
        minimalFixes.push(`Grant ${kmsAction} on ${req.kmsKeyArn} in KMS key policy.`)
        break
      }
      const rootOnly = kEval.matchedRootDelegation && !kEval.matchedDirect
      if (!isService && !arnInfo.isRoot && (rootOnly || isCrossAccount) && state.identityPolicy) {
        const iamKms = evalPolicy(state.identityPolicy, kReq, req.kmsKeyArn, false)
        if (iamKms.denied) {
          kmsAllows = false
          const v = { layer: 'KMS (IAM Identity Policy)', effect: 'EXPLICIT_DENY', reason: `IAM policy explicitly denies ${kmsAction}.` }
          layers.push(v)
          explicitDeny = explicitDeny || v
          break
        }
        if (!iamKms.allowed) {
          kmsAllows = false
          layers.push({ layer: 'KMS (IAM Identity Policy)', effect: 'NEUTRAL', reason: `KMS key policy delegates to :root, but caller IAM policy lacks ${kmsAction}.` })
          minimalFixes.push(`Add ${kmsAction} on ${req.kmsKeyArn} to caller IAM policy.`)
          break
        }
      }
    }
  }

  let decision = 'IMPLICIT_DENY'
  if (explicitDeny) {
    decision = 'EXPLICIT_DENY'
  } else if (!capBlocked && kmsAllows) {
    const s3Allowed = isCrossAccount
      ? (bucketAllows || aclAllows) && identityAllows
      : isAnonymous || isService
        ? bucketAllows || aclAllows
        : bucketAllows || aclAllows || identityAllows
    if (s3Allowed) decision = 'ALLOW'
  }

  const blocker =
    explicitDeny ||
    layers.find((l) => l.effect === 'BLOCKED') ||
    layers.find((l) => l.layer.startsWith('KMS') && l.effect === 'NEUTRAL') ||
    layers.find((l) => l.effect === 'NEUTRAL')

  return {
    decision,
    isCrossAccount,
    resourceArn,
    decidingLayer: blocker?.layer || 'All Layers',
    rootCause: decision === 'ALLOW' ? 'Request is allowed across all evaluated layers.' : blocker?.reason || 'No policy explicitly allowed the request (implicit deny).',
    minimalFixes,
    layers,
  }
}

// CLI entrypoint
if (process.argv[1]?.endsWith('eval-access.mjs') && import.meta.url === `file://${process.argv[1]}`) {
  const idx = process.argv.indexOf('--input')
  const raw = idx >= 0 && process.argv[idx + 1] ? readFileSync(process.argv[idx + 1], 'utf8') : readFileSync(0, 'utf8')
  const parsed = JSON.parse(raw)
  const result = evaluateAccess(parsed.request, parsed.state)
  console.log(JSON.stringify(result, null, 2))
}
