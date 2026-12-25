/**
 * Deterministic Truth Engine #1: Effective Access Graph & 403 AccessDenied Explainer.
 *
 * LLMs routinely mis-evaluate AWS S3 multi-layer access logic (especially the
 * interaction between Account BPA, Bucket BPA, Bucket Policy Conditions, Object
 * Ownership, ACLs, Same-Account vs Cross-Account Allow rules, SCPs, VPCe Policies,
 * and KMS Key Policies).
 *
 * This engine evaluates the exact AWS authorization semantics deterministically
 * and outputs a full layer-by-layer trace + minimal remediation suggestions.
 */

export interface PublicAccessBlock {
  BlockPublicAcls?: boolean
  IgnorePublicAcls?: boolean
  BlockPublicPolicy?: boolean
  RestrictPublicBuckets?: boolean
}

export interface PolicyStatement {
  Sid?: string
  Effect: 'Allow' | 'Deny'
  Principal?: unknown
  NotPrincipal?: unknown
  Action?: string | string[]
  NotAction?: string | string[]
  Resource?: string | string[]
  NotResource?: string | string[]
  Condition?: Record<string, Record<string, unknown>>
}

export interface PolicyDocument {
  Version?: string
  Statement: PolicyStatement | PolicyStatement[]
}

export interface AclGrant {
  Grantee?: { Type?: string; URI?: string; ID?: string }
  Permission?: string
}

export interface AccessRequestContext {
  /** Principal making the request, e.g. "*" (anonymous), "arn:aws:iam::111122223333:role/app". */
  principalArn: string
  principalAccountId?: string
  principalOrgId?: string
  action: string // e.g. "s3:GetObject", "s3:ListBucket", "s3:PutObject"
  bucket: string
  key?: string
  sourceIp?: string
  sourceVpc?: string
  sourceVpce?: string
  /** Whether the object uses SSE-KMS encryption. */
  kmsKeyArn?: string
}

export interface AccessStateSnapshot {
  bucketOwnerAccountId: string
  accountBpa?: PublicAccessBlock | null
  bucketBpa?: PublicAccessBlock | null
  ownershipControls?: 'BucketOwnerEnforced' | 'BucketOwnerPreferred' | 'ObjectWriter' | null
  bucketPolicy?: PolicyDocument | null
  bucketAcl?: { Owner?: { ID?: string }; Grants?: AclGrant[] } | null
  objectAcl?: { Grants?: AclGrant[] } | null
  /** Optional identity-side IAM policy (for the caller principal). */
  identityPolicy?: PolicyDocument | null
  /** Optional AWS Organizations SCP applied to the caller's account. */
  scpPolicy?: PolicyDocument | null
  /** Optional VPC Endpoint policy if traffic traverses a VPCe. */
  vpcePolicy?: PolicyDocument | null
  /** Optional KMS Key Policy when object/bucket uses SSE-KMS. */
  kmsKeyPolicy?: PolicyDocument | null
  /** Optional CloudFront OAC/OAI distribution fronting this bucket. */
  cloudfrontDistributions?: Array<{ id: string; domain: string; usesOacOrOai: boolean }>
}

export interface LayerVerdict {
  layer: string
  effect: 'ALLOW' | 'EXPLICIT_DENY' | 'NEUTRAL' | 'BLOCKED' | 'NOT_EVALUATED'
  reason: string
  matchedStatementSid?: string
}

export interface AccessEvaluation {
  decision: 'ALLOW' | 'EXPLICIT_DENY' | 'IMPLICIT_DENY'
  isPubliclyReachable: boolean
  publicPaths: string[]
  layers: LayerVerdict[]
  rootCause: string
  minimalFixes: string[]
}

const ALL_USERS_URI = 'http://acs.amazonaws.com/groups/global/AllUsers'
const AUTH_USERS_URI = 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'

export function evaluateAccess(
  req: AccessRequestContext,
  state: AccessStateSnapshot,
): AccessEvaluation {
  const layers: LayerVerdict[] = []
  const minimalFixes: string[] = []
  const isAnonymous = req.principalArn === '*' || req.principalArn === 'anonymous'
  const isCrossAccount =
    !isAnonymous &&
    Boolean(req.principalAccountId) &&
    req.principalAccountId !== state.bucketOwnerAccountId

  const resourceArn = req.key
    ? `arn:aws:s3:::${req.bucket}/${req.key}`
    : `arn:aws:s3:::${req.bucket}`

  // Effective Block Public Access = OR of account and bucket settings
  const effectiveBpa: Required<PublicAccessBlock> = {
    BlockPublicAcls: Boolean(state.accountBpa?.BlockPublicAcls || state.bucketBpa?.BlockPublicAcls),
    IgnorePublicAcls: Boolean(
      state.accountBpa?.IgnorePublicAcls || state.bucketBpa?.IgnorePublicAcls,
    ),
    BlockPublicPolicy: Boolean(
      state.accountBpa?.BlockPublicPolicy || state.bucketBpa?.BlockPublicPolicy,
    ),
    RestrictPublicBuckets: Boolean(
      state.accountBpa?.RestrictPublicBuckets || state.bucketBpa?.RestrictPublicBuckets,
    ),
  }

  // 1. Evaluate SCP (if provided, applies to non-anonymous AWS principals)
  let explicitDeny: LayerVerdict | null = null
  let scpAllows = true
  if (!isAnonymous && state.scpPolicy) {
    const scp = evalPolicy(state.scpPolicy, req, resourceArn, false)
    if (scp.denied) {
      const v: LayerVerdict = {
        layer: 'AWS Organizations SCP',
        effect: 'EXPLICIT_DENY',
        reason: `Explicitly denied by SCP statement ${scp.denySid ?? '(unnamed)'}.`,
        matchedStatementSid: scp.denySid,
      }
      layers.push(v)
      explicitDeny ??= v
    } else if (!scp.allowed) {
      scpAllows = false
      layers.push({
        layer: 'AWS Organizations SCP',
        effect: 'NEUTRAL',
        reason: 'SCP does not explicitly Allow this action (implicit deny for member account).',
      })
      minimalFixes.push(`Add Allow for ${req.action} in the applicable AWS Organizations SCP.`)
    } else {
      layers.push({
        layer: 'AWS Organizations SCP',
        effect: 'ALLOW',
        reason: `Permitted by SCP statement ${scp.allowSid ?? '(unnamed)'}.`,
        matchedStatementSid: scp.allowSid,
      })
    }
  }

  // 2. Evaluate VPC Endpoint Policy (if traversing a VPCe)
  let vpceAllows = true
  if (req.sourceVpce && state.vpcePolicy) {
    const vpce = evalPolicy(state.vpcePolicy, req, resourceArn, true)
    if (vpce.denied) {
      const v: LayerVerdict = {
        layer: 'VPC Endpoint Policy',
        effect: 'EXPLICIT_DENY',
        reason: `Explicitly denied by VPCe policy statement ${vpce.denySid ?? '(unnamed)'}.`,
        matchedStatementSid: vpce.denySid,
      }
      layers.push(v)
      explicitDeny ??= v
    } else if (!vpce.allowed) {
      vpceAllows = false
      layers.push({
        layer: 'VPC Endpoint Policy',
        effect: 'NEUTRAL',
        reason: `VPCe ${req.sourceVpce} policy does not Allow ${req.action} on ${resourceArn}.`,
      })
      minimalFixes.push(
        `Update VPC Endpoint ${req.sourceVpce} policy to allow ${req.action} on ${resourceArn}.`,
      )
    } else {
      layers.push({
        layer: 'VPC Endpoint Policy',
        effect: 'ALLOW',
        reason: `Permitted by VPCe policy statement ${vpce.allowSid ?? '(unnamed)'}.`,
        matchedStatementSid: vpce.allowSid,
      })
    }
  }

  // 3. Evaluate Bucket Policy + RestrictPublicBuckets
  const bucketEval = state.bucketPolicy
    ? evalPolicy(state.bucketPolicy, req, resourceArn, true)
    : {
        allowed: false,
        denied: false,
        allowSid: undefined,
        denySid: undefined,
        matchedPublic: false,
      }

  let bucketPolicyAllows = bucketEval.allowed
  if (bucketEval.denied) {
    const v: LayerVerdict = {
      layer: 'Bucket Policy',
      effect: 'EXPLICIT_DENY',
      reason: `Explicitly denied by bucket policy statement ${bucketEval.denySid ?? '(unnamed)'}.`,
      matchedStatementSid: bucketEval.denySid,
    }
    layers.push(v)
    explicitDeny ??= v
  } else if (bucketEval.allowed && bucketEval.matchedPublic && effectiveBpa.RestrictPublicBuckets) {
    // RestrictPublicBuckets restricts public policy access to owner account & AWS services only
    if (isAnonymous || isCrossAccount) {
      bucketPolicyAllows = false
      layers.push({
        layer: 'Block Public Access (RestrictPublicBuckets)',
        effect: 'BLOCKED',
        reason:
          'Bucket policy matches public Principal "*", but RestrictPublicBuckets (Account or Bucket BPA) blocks non-owner public access.',
      })
    } else {
      layers.push({
        layer: 'Bucket Policy',
        effect: 'ALLOW',
        reason: `Allowed by bucket policy statement ${bucketEval.allowSid ?? '(unnamed)'} (same-account owner unaffected by RestrictPublicBuckets).`,
        matchedStatementSid: bucketEval.allowSid,
      })
    }
  } else if (bucketEval.allowed) {
    layers.push({
      layer: 'Bucket Policy',
      effect: 'ALLOW',
      reason: `Allowed by bucket policy statement ${bucketEval.allowSid ?? '(unnamed)'}.`,
      matchedStatementSid: bucketEval.allowSid,
    })
  } else {
    layers.push({
      layer: 'Bucket Policy',
      effect: 'NEUTRAL',
      reason: state.bucketPolicy
        ? 'No matching Allow statement in bucket policy (check Principal, Action, Resource, or Condition).'
        : 'No bucket policy attached.',
    })
  }

  // 4. Evaluate ACLs + Object Ownership + IgnorePublicAcls
  let aclAllows = false
  if (state.ownershipControls === 'BucketOwnerEnforced') {
    layers.push({
      layer: 'Object Ownership & ACLs',
      effect: 'NEUTRAL',
      reason: 'BucketOwnerEnforced disables all bucket and object ACLs.',
    })
  } else {
    const grants = [...(state.bucketAcl?.Grants ?? []), ...(state.objectAcl?.Grants ?? [])]
    const publicAclGrant = grants.find(
      (g) =>
        (g.Grantee?.URI === ALL_USERS_URI || g.Grantee?.URI === AUTH_USERS_URI) &&
        aclPermissionMatchesAction(g.Permission, req.action),
    )
    if (publicAclGrant) {
      if (effectiveBpa.IgnorePublicAcls) {
        layers.push({
          layer: 'Object Ownership & ACLs',
          effect: 'BLOCKED',
          reason: `Public ACL grant (${publicAclGrant.Permission}) exists, but IgnorePublicAcls neutralizes it.`,
        })
      } else if (isAnonymous && publicAclGrant.Grantee?.URI === ALL_USERS_URI) {
        aclAllows = true
        layers.push({
          layer: 'Object Ownership & ACLs',
          effect: 'ALLOW',
          reason: `Public AllUsers ACL grants ${publicAclGrant.Permission}.`,
        })
      } else if (!isAnonymous) {
        aclAllows = true
        layers.push({
          layer: 'Object Ownership & ACLs',
          effect: 'ALLOW',
          reason: `Public ACL (${publicAclGrant.Grantee?.URI}) grants ${publicAclGrant.Permission}.`,
        })
      }
    } else {
      layers.push({
        layer: 'Object Ownership & ACLs',
        effect: 'NEUTRAL',
        reason: 'No matching ACL grant.',
      })
    }
  }

  // 5. Evaluate Identity Policy (non-anonymous callers)
  let identityAllows = false
  if (!isAnonymous) {
    if (state.identityPolicy) {
      const idEval = evalPolicy(state.identityPolicy, req, resourceArn, false)
      if (idEval.denied) {
        const v: LayerVerdict = {
          layer: 'IAM Identity Policy',
          effect: 'EXPLICIT_DENY',
          reason: `Explicitly denied by IAM identity policy statement ${idEval.denySid ?? '(unnamed)'}.`,
          matchedStatementSid: idEval.denySid,
        }
        layers.push(v)
        explicitDeny ??= v
      } else if (idEval.allowed) {
        identityAllows = true
        layers.push({
          layer: 'IAM Identity Policy',
          effect: 'ALLOW',
          reason: `Allowed by IAM identity policy statement ${idEval.allowSid ?? '(unnamed)'}.`,
          matchedStatementSid: idEval.allowSid,
        })
      } else {
        layers.push({
          layer: 'IAM Identity Policy',
          effect: 'NEUTRAL',
          reason: `IAM identity policy does not grant ${req.action} on ${resourceArn}.`,
        })
      }
    } else {
      layers.push({
        layer: 'IAM Identity Policy',
        effect: 'NOT_EVALUATED',
        reason: 'Identity policy not provided in snapshot.',
      })
    }
  }

  // 6. Evaluate KMS Key Policy (required for SSE-KMS GetObject / PutObject!)
  let kmsAllows = true
  if (req.kmsKeyArn && /^s3:(GetObject|PutObject|CopyObject)/i.test(req.action)) {
    const kmsAction = /^s3:GetObject/i.test(req.action) ? 'kms:Decrypt' : 'kms:GenerateDataKey'
    if (isAnonymous) {
      kmsAllows = false
      layers.push({
        layer: 'KMS Key Policy',
        effect: 'BLOCKED',
        reason: `Object uses SSE-KMS (${req.kmsKeyArn}); anonymous callers cannot call ${kmsAction}.`,
      })
    } else if (state.kmsKeyPolicy) {
      const kmsReq: AccessRequestContext = { ...req, action: kmsAction }
      const kmsEval = evalPolicy(state.kmsKeyPolicy, kmsReq, req.kmsKeyArn, true)
      if (kmsEval.denied) {
        kmsAllows = false
        const v: LayerVerdict = {
          layer: 'KMS Key Policy',
          effect: 'EXPLICIT_DENY',
          reason: `Explicitly denied ${kmsAction} by KMS key policy.`,
          matchedStatementSid: kmsEval.denySid,
        }
        layers.push(v)
        explicitDeny ??= v
      } else if (!kmsEval.allowed) {
        kmsAllows = false
        layers.push({
          layer: 'KMS Key Policy',
          effect: 'NEUTRAL',
          reason: `KMS key policy for ${req.kmsKeyArn} does not grant ${kmsAction} to ${req.principalArn} (classic cross-account SSE-KMS 403!).`,
        })
        minimalFixes.push(
          `Grant ${kmsAction} to ${req.principalArn} in KMS key policy (${req.kmsKeyArn}) AND caller's IAM policy.`,
        )
      } else {
        layers.push({
          layer: 'KMS Key Policy',
          effect: 'ALLOW',
          reason: `KMS key policy allows ${kmsAction}.`,
          matchedStatementSid: kmsEval.allowSid,
        })
      }
    }
  }

  // Final decision synthesis following exact AWS S3 semantics
  const resourceAllows = bucketPolicyAllows || aclAllows
  let decision: AccessEvaluation['decision'] = 'IMPLICIT_DENY'
  let rootCause = ''

  if (explicitDeny) {
    decision = 'EXPLICIT_DENY'
    rootCause = `${explicitDeny.layer}: ${explicitDeny.reason}`
    minimalFixes.push(`Review and narrow or remove the Deny statement in ${explicitDeny.layer}.`)
  } else if (!scpAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = 'Blocked by AWS Organizations SCP (missing Allow).'
  } else if (!vpceAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = `Blocked by VPC Endpoint (${req.sourceVpce}) policy.`
  } else if (!kmsAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = `S3 layer check passed, but SSE-KMS key (${req.kmsKeyArn}) denied decryption/encryption.`
  } else if (isAnonymous) {
    if (resourceAllows) {
      decision = 'ALLOW'
      rootCause = bucketPolicyAllows
        ? 'Anonymous access allowed via Bucket Policy.'
        : 'Anonymous access allowed via Public ACL.'
    } else {
      decision = 'IMPLICIT_DENY'
      rootCause = 'No public Bucket Policy or active Public ACL grants anonymous access.'
    }
  } else if (isCrossAccount) {
    // Cross-account REQUIRES BOTH identity Allow AND resource Allow
    if (identityAllows && resourceAllows) {
      decision = 'ALLOW'
      rootCause = 'Cross-account access allowed by both IAM Identity Policy and Bucket Policy/ACL.'
    } else if (!identityAllows && !resourceAllows) {
      decision = 'IMPLICIT_DENY'
      rootCause =
        'Cross-account access requires BOTH caller IAM policy Allow AND bucket policy Allow; both are missing.'
      minimalFixes.push(
        `Add Allow for ${req.action} on ${resourceArn} in BOTH caller IAM policy and bucket policy.`,
      )
    } else if (!identityAllows) {
      decision = 'IMPLICIT_DENY'
      rootCause =
        'Bucket policy allows the cross-account principal, but caller IAM identity policy lacks Allow.'
      minimalFixes.push(`Add ${req.action} on ${resourceArn} to ${req.principalArn}'s IAM policy.`)
    } else {
      decision = 'IMPLICIT_DENY'
      rootCause =
        'Caller IAM identity policy allows access, but Bucket Policy does not trust this external account/principal.'
      minimalFixes.push(
        `Add a Bucket Policy statement allowing ${req.principalArn} to perform ${req.action} on ${resourceArn}.`,
      )
    }
  } else {
    // Same-account: Identity Allow OR Resource Allow suffices
    if (identityAllows || resourceAllows) {
      decision = 'ALLOW'
      rootCause = identityAllows
        ? 'Same-account access allowed by IAM Identity Policy.'
        : 'Same-account access allowed by Bucket Policy/ACL.'
    } else {
      decision = 'IMPLICIT_DENY'
      rootCause = 'Neither IAM Identity Policy nor Bucket Policy/ACL grants access.'
      minimalFixes.push(
        `Grant ${req.action} on ${resourceArn} via IAM role policy (preferred over bucket policy).`,
      )
    }
  }

  // Compute public reachability summary across all paths
  const publicPaths: string[] = []
  if (!effectiveBpa.RestrictPublicBuckets && state.bucketPolicy) {
    const anonCheck = evalPolicy(
      state.bucketPolicy,
      { ...req, principalArn: '*', principalAccountId: undefined },
      resourceArn,
      true,
    )
    if (anonCheck.allowed && !anonCheck.denied) {
      publicPaths.push(`Bucket Policy (${anonCheck.allowSid ?? 'anonymous Allow'})`)
    }
  }
  if (state.ownershipControls !== 'BucketOwnerEnforced' && !effectiveBpa.IgnorePublicAcls) {
    const hasPublicAcl = [
      ...(state.bucketAcl?.Grants ?? []),
      ...(state.objectAcl?.Grants ?? []),
    ].some((g) => g.Grantee?.URI === ALL_USERS_URI || g.Grantee?.URI === AUTH_USERS_URI)
    if (hasPublicAcl) publicPaths.push('Public ACL (AllUsers/AuthenticatedUsers)')
  }
  for (const cf of state.cloudfrontDistributions ?? []) {
    publicPaths.push(
      `CloudFront ${cf.domain} (${cf.usesOacOrOai ? 'via OAC/OAI — bucket itself may be private' : 'direct public origin'})`,
    )
  }

  return {
    decision,
    isPubliclyReachable: publicPaths.length > 0,
    publicPaths,
    layers,
    rootCause,
    minimalFixes,
  }
}

function evalPolicy(
  doc: PolicyDocument,
  req: AccessRequestContext,
  resourceArn: string,
  checkPrincipal: boolean,
): {
  allowed: boolean
  denied: boolean
  allowSid?: string
  denySid?: string
  matchedPublic: boolean
} {
  const statements = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement]
  let allowed = false
  let denied = false
  let allowSid: string | undefined
  let denySid: string | undefined
  let matchedPublic = false

  for (const stmt of statements) {
    if (!stmt) continue
    if (checkPrincipal) {
      const pMatch = principalMatches(stmt.Principal, req)
      if (!pMatch.matched) continue
      if (stmt.Effect === 'Allow' && pMatch.isWildcard) matchedPublic = true
    }
    if (!actionMatches(stmt.Action, stmt.NotAction, req.action)) continue
    if (!resourceMatches(stmt.Resource, stmt.NotResource, resourceArn)) continue
    if (!conditionsMatch(stmt.Condition, req)) continue

    if (stmt.Effect === 'Deny') {
      denied = true
      denySid ??= stmt.Sid
    } else if (stmt.Effect === 'Allow') {
      allowed = true
      allowSid ??= stmt.Sid
    }
  }

  return { allowed, denied, allowSid, denySid, matchedPublic }
}

function principalMatches(
  principal: unknown,
  req: AccessRequestContext,
): { matched: boolean; isWildcard: boolean } {
  if (principal === '*') return { matched: true, isWildcard: true }
  if (!principal || typeof principal !== 'object') return { matched: false, isWildcard: false }
  const aws = (principal as { AWS?: string | string[] }).AWS
  if (!aws) return { matched: false, isWildcard: false }
  const list = Array.isArray(aws) ? aws : [aws]
  for (const entry of list) {
    if (entry === '*') return { matched: true, isWildcard: true }
    if (entry === req.principalArn) return { matched: true, isWildcard: false }
    if (req.principalAccountId) {
      if (
        entry === req.principalAccountId ||
        entry === `arn:aws:iam::${req.principalAccountId}:root`
      ) {
        return { matched: true, isWildcard: false }
      }
    }
  }
  return { matched: false, isWildcard: false }
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

function actionMatches(
  action: string | string[] | undefined,
  notAction: string | string[] | undefined,
  target: string,
): boolean {
  if (action) {
    const list = Array.isArray(action) ? action : [action]
    return list.some((p) => wildcardToRegex(p).test(target))
  }
  if (notAction) {
    const list = Array.isArray(notAction) ? notAction : [notAction]
    return !list.some((p) => wildcardToRegex(p).test(target))
  }
  return false
}

function resourceMatches(
  resource: string | string[] | undefined,
  notResource: string | string[] | undefined,
  target: string,
): boolean {
  if (resource) {
    const list = Array.isArray(resource) ? resource : [resource]
    return list.some((p) => wildcardToRegex(p).test(target))
  }
  if (notResource) {
    const list = Array.isArray(notResource) ? notResource : [notResource]
    return !list.some((p) => wildcardToRegex(p).test(target))
  }
  return false
}

function conditionsMatch(
  condition: Record<string, Record<string, unknown>> | undefined,
  req: AccessRequestContext,
): boolean {
  if (!condition) return true
  const lookupVar = (key: string): string | undefined => {
    switch (key.toLowerCase()) {
      case 'aws:sourceip':
        return req.sourceIp
      case 'aws:sourcevpc':
        return req.sourceVpc
      case 'aws:sourcevpce':
        return req.sourceVpce
      case 'aws:principalorgid':
        return req.principalOrgId
      case 'aws:principalaccount':
        return req.principalAccountId
      case 'aws:securetransport':
        return 'true'
      default:
        return undefined
    }
  }

  for (const [op, entries] of Object.entries(condition)) {
    const opLower = op.toLowerCase()
    for (const [condKey, expectedRaw] of Object.entries(entries)) {
      const actual = lookupVar(condKey)
      const expected = Array.isArray(expectedRaw) ? expectedRaw.map(String) : [String(expectedRaw)]
      if (opLower === 'stringequals' || opLower === 'bool') {
        if (!actual || !expected.some((e) => e.toLowerCase() === actual.toLowerCase())) return false
      } else if (opLower === 'stringnotequals') {
        if (actual && expected.some((e) => e.toLowerCase() === actual.toLowerCase())) return false
      } else if (opLower === 'stringlike') {
        if (!actual || !expected.some((e) => wildcardToRegex(e).test(actual))) return false
      } else if (opLower === 'ipaddress') {
        if (expected.includes('0.0.0.0/0')) continue
        if (!actual || !expected.some((cidr) => ipInCidr(actual, cidr))) return false
      } else if (opLower === 'notipaddress') {
        if (actual && expected.some((cidr) => ipInCidr(actual, cidr))) return false
      }
    }
  }
  return true
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [net, bitsStr] = cidr.split('/')
  if (!net) return false
  const bits = bitsStr ? Number(bitsStr) : 32
  const toInt = (addr: string) =>
    addr.split('.').reduce((acc, octet) => ((acc << 8) + (Number(octet) & 255)) >>> 0, 0)
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(net)) return ip === net
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (toInt(ip) & mask) === (toInt(net) & mask)
}

function aclPermissionMatchesAction(permission: string | undefined, action: string): boolean {
  if (!permission) return false
  if (permission === 'FULL_CONTROL') return true
  if (permission === 'READ' && /^s3:(GetObject|ListBucket)/i.test(action)) return true
  if (permission === 'WRITE' && /^s3:(PutObject|DeleteObject)/i.test(action)) return true
  if (permission === 'READ_ACP' && /^s3:Get(Bucket|Object)Acl/i.test(action)) return true
  return false
}
