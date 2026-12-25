/**
 * Deterministic Truth Engine #1: Effective Access Graph & 403 AccessDenied Explainer.
 *
 * Evaluates full AWS S3 multi-layer authorization semantics deterministically:
 * - AWS Organizations SCP
 * - VPC Endpoint Policy
 * - IAM Permission Boundary & STS Session Policy (intersection caps)
 * - Account + Bucket Block Public Access (effective OR)
 * - Bucket Policy (Principal / NotPrincipal / Service / Assumed-Role / full Condition operators)
 * - Object Ownership & Bucket/Object ACLs
 * - IAM Identity Policy (same-account OR vs cross-account AND)
 * - SSE-KMS Key Policy (`kms:Decrypt` / `kms:GenerateDataKey`)
 * - CloudFront OAC / OAI reachability
 *
 * Also exposes `diagnoseLiveAccess()` which deterministically collects all available
 * control-plane layers in parallel from a live account and feeds them directly into `evaluateAccess`.
 */
import type { CapabilityBroker } from '../storage/broker.js'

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
  /** Optional AWS Service principal (e.g. "cloudfront.amazonaws.com"). */
  servicePrincipal?: string
  principalAccountId?: string
  principalOrgId?: string
  resourceOrgId?: string
  principalTags?: Record<string, string>
  action: string // e.g. "s3:GetObject", "s3:ListBucket", "s3:PutObject"
  bucket: string
  key?: string
  sourceIp?: string
  sourceVpc?: string
  sourceVpce?: string
  sourceArn?: string
  sourceAccount?: string
  viaAwsService?: boolean
  secureTransport?: boolean
  s3Prefix?: string
  s3Acl?: string
  s3Encryption?: string
  /** Whether the object uses SSE-KMS encryption. */
  kmsKeyArn?: string
  /** Optional S3 Access Point or Multi-Region Access Point (MRAP) ARN traversed by the request. */
  accessPointArn?: string
}

export interface AccessStateSnapshot {
  bucketOwnerAccountId: string
  accountBpa?: PublicAccessBlock | null
  bucketBpa?: PublicAccessBlock | null
  ownershipControls?: 'BucketOwnerEnforced' | 'BucketOwnerPreferred' | 'ObjectWriter' | null
  bucketPolicy?: PolicyDocument | null
  /** Optional S3 Access Point or MRAP resource policy (BOTH Access Point policy and Bucket policy must allow). */
  accessPointPolicy?: PolicyDocument | null
  bucketAcl?: { Owner?: { ID?: string }; Grants?: AclGrant[] } | null
  objectAcl?: { Grants?: AclGrant[] } | null
  /** Optional identity-side IAM policy (for the caller principal). */
  identityPolicy?: PolicyDocument | null
  /** Optional IAM Permission Boundary attached to the caller role/user. */
  permissionBoundary?: PolicyDocument | null
  /** Optional STS Session Policy attached to temporary assumed-role credentials. */
  sessionPolicy?: PolicyDocument | null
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
  const isServiceCaller = Boolean(req.servicePrincipal)
  const isAnonymous =
    !isServiceCaller && (req.principalArn === '*' || req.principalArn === 'anonymous')
  const isCrossAccount =
    !isAnonymous &&
    !isServiceCaller &&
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

  let explicitDeny: LayerVerdict | null = null

  // 1. Evaluate SCP (if provided, applies to non-anonymous non-service AWS principals)
  let scpAllows = true
  if (!isAnonymous && !isServiceCaller && state.scpPolicy) {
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

  // 3. Evaluate IAM Permission Boundary (intersection cap on non-anonymous IAM principals)
  let boundaryAllows = true
  if (!isAnonymous && !isServiceCaller && state.permissionBoundary) {
    const pb = evalPolicy(state.permissionBoundary, req, resourceArn, false)
    if (pb.denied) {
      const v: LayerVerdict = {
        layer: 'IAM Permission Boundary',
        effect: 'EXPLICIT_DENY',
        reason: `Explicitly denied by IAM Permission Boundary statement ${pb.denySid ?? '(unnamed)'}.`,
        matchedStatementSid: pb.denySid,
      }
      layers.push(v)
      explicitDeny ??= v
    } else if (!pb.allowed) {
      boundaryAllows = false
      layers.push({
        layer: 'IAM Permission Boundary',
        effect: 'NEUTRAL',
        reason: `IAM Permission Boundary does not permit ${req.action} on ${resourceArn}.`,
      })
      minimalFixes.push(
        `Extend the caller's IAM Permission Boundary to allow ${req.action} on ${resourceArn}.`,
      )
    } else {
      layers.push({
        layer: 'IAM Permission Boundary',
        effect: 'ALLOW',
        reason: `Within IAM Permission Boundary (${pb.allowSid ?? '(unnamed)'}).`,
        matchedStatementSid: pb.allowSid,
      })
    }
  }

  // 4. Evaluate STS Session Policy (intersection cap when temporary credentials carry a session policy)
  let sessionAllows = true
  if (!isAnonymous && !isServiceCaller && state.sessionPolicy) {
    const sp = evalPolicy(state.sessionPolicy, req, resourceArn, false)
    if (sp.denied) {
      const v: LayerVerdict = {
        layer: 'STS Session Policy',
        effect: 'EXPLICIT_DENY',
        reason: `Explicitly denied by STS Session Policy statement ${sp.denySid ?? '(unnamed)'}.`,
        matchedStatementSid: sp.denySid,
      }
      layers.push(v)
      explicitDeny ??= v
    } else if (!sp.allowed) {
      sessionAllows = false
      layers.push({
        layer: 'STS Session Policy',
        effect: 'NEUTRAL',
        reason: `STS Session Policy does not permit ${req.action} on ${resourceArn}.`,
      })
      minimalFixes.push(
        `Include ${req.action} on ${resourceArn} in the STS AssumeRole session policy.`,
      )
    } else {
      layers.push({
        layer: 'STS Session Policy',
        effect: 'ALLOW',
        reason: `Within STS Session Policy (${sp.allowSid ?? '(unnamed)'}).`,
        matchedStatementSid: sp.allowSid,
      })
    }
  }

  // 5. Evaluate Bucket Policy + RestrictPublicBuckets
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
        reason: `Allowed by bucket policy statement ${bucketEval.allowSid ?? '(unnamed)'} (owner/service unaffected by RestrictPublicBuckets).`,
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

  // 6. Evaluate ACLs + Object Ownership + IgnorePublicAcls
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

  // 7. Evaluate Identity Policy (non-anonymous, non-service callers)
  let identityAllows = false
  if (!isAnonymous && !isServiceCaller) {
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

  // 8. Evaluate KMS Key Policy (required for SSE-KMS GetObject / PutObject!)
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
          reason: `KMS key policy for ${req.kmsKeyArn} does not grant ${kmsAction} to ${req.servicePrincipal ?? req.principalArn} (classic SSE-KMS 403!).`,
        })
        minimalFixes.push(
          `Grant ${kmsAction} to ${req.servicePrincipal ?? req.principalArn} in KMS key policy (${req.kmsKeyArn})${isServiceCaller ? '' : " AND caller's IAM policy"}.`,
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

  // Layer 9: S3 Access Point / Multi-Region Access Point (MRAP) Policy
  let accessPointAllows = true
  if (state.accessPointPolicy || req.accessPointArn) {
    const apResourceArn = req.accessPointArn
      ? req.key
        ? `${req.accessPointArn}/object/${req.key.replace(/^\/+/, '')}`
        : req.accessPointArn
      : resourceArn
    if (!state.accessPointPolicy) {
      accessPointAllows = false
      layers.push({
        layer: 'S3 Access Point / MRAP Policy',
        effect: 'NEUTRAL',
        reason: `Request traverses Access Point (${req.accessPointArn}), but no Access Point policy was supplied/found.`,
      })
      minimalFixes.push(
        `Attach an Allow statement for ${req.action} on ${apResourceArn} in the Access Point policy (and delegate in bucket policy via s3:DataAccessPointAccount).`,
      )
    } else {
      const apEval = evalPolicy(state.accessPointPolicy, req, apResourceArn, true)
      if (apEval.denied) {
        accessPointAllows = false
        const v: LayerVerdict = {
          layer: 'S3 Access Point / MRAP Policy',
          effect: 'EXPLICIT_DENY',
          reason: `Explicitly denied by S3 Access Point / MRAP policy.`,
          matchedStatementSid: apEval.denySid,
        }
        layers.push(v)
        explicitDeny ??= v
      } else if (!apEval.allowed) {
        accessPointAllows = false
        layers.push({
          layer: 'S3 Access Point / MRAP Policy',
          effect: 'NEUTRAL',
          reason: `S3 Access Point / MRAP policy does not grant ${req.action} to ${req.principalArn}.`,
        })
        minimalFixes.push(
          `Add Allow for ${req.action} to ${req.principalArn} on ${apResourceArn} in the S3 Access Point / MRAP policy.`,
        )
      } else {
        layers.push({
          layer: 'S3 Access Point / MRAP Policy',
          effect: 'ALLOW',
          reason: `S3 Access Point / MRAP policy allows ${req.action}.`,
          matchedStatementSid: apEval.allowSid,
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
  } else if (!boundaryAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = 'Blocked by IAM Permission Boundary (missing Allow).'
  } else if (!sessionAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = 'Blocked by STS Session Policy (missing Allow).'
  } else if (!accessPointAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = `Blocked by S3 Access Point / MRAP policy (${req.accessPointArn ?? 'access-point'}) — both Access Point policy and underlying Bucket policy must permit access.`
  } else if (!kmsAllows) {
    decision = 'IMPLICIT_DENY'
    rootCause = `S3 layer check passed, but SSE-KMS key (${req.kmsKeyArn}) denied decryption/encryption.`
  } else if (isAnonymous || isServiceCaller) {
    if (resourceAllows) {
      decision = 'ALLOW'
      rootCause = isServiceCaller
        ? `AWS Service principal (${req.servicePrincipal}) allowed via Bucket Policy.`
        : bucketPolicyAllows
          ? 'Anonymous access allowed via Bucket Policy.'
          : 'Anonymous access allowed via Public ACL.'
    } else {
      decision = 'IMPLICIT_DENY'
      rootCause = isServiceCaller
        ? `Bucket policy does not grant ${req.action} to service principal ${req.servicePrincipal} (check Principal.Service and aws:SourceArn / aws:SourceAccount conditions).`
        : 'No public Bucket Policy or active Public ACL grants anonymous access.'
    }
  } else if (isCrossAccount) {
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
      { ...req, principalArn: '*', servicePrincipal: undefined, principalAccountId: undefined },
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

export interface LiveAccessDiagnosisResult {
  bucket: string
  key?: string
  collectedLayers: string[]
  missingLayers: Array<{ layer: string; reason: string }>
  detectedKmsKeyArn?: string
  evaluation: AccessEvaluation
}

/**
 * End-to-end automated multi-layer evidence collector + deterministic 403 evaluator.
 * Fetches Account BPA, Bucket BPA, Ownership, Bucket Policy, ACLs, Bucket/Object KMS
 * encryption + KMS Key Policy, and CloudFront OAC distributions in parallel, then evaluates.
 */
export async function diagnoseLiveAccess(
  broker: CapabilityBroker,
  params: {
    accountId?: string
    bucket: string
    key?: string
    request: Partial<AccessRequestContext>
    identityPolicy?: PolicyDocument | null
    permissionBoundary?: PolicyDocument | null
    sessionPolicy?: PolicyDocument | null
    scpPolicy?: PolicyDocument | null
    vpcePolicy?: PolicyDocument | null
    sessionId: string
    actor?: 'agent' | 'user' | 'mcp' | 'daemon'
    signal?: AbortSignal
  },
): Promise<LiveAccessDiagnosisResult> {
  const actor = params.actor ?? 'agent'
  const collectedLayers: string[] = []
  const missingLayers: Array<{ layer: string; reason: string }> = []

  const tryRead = async (
    layer: string,
    service: string,
    operation: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> => {
    try {
      const res = (await broker.read({
        accountId: params.accountId,
        service,
        operation,
        input,
        sessionId: params.sessionId,
        actor,
        signal: params.signal,
      })) as Record<string, unknown>
      collectedLayers.push(layer)
      return res
    } catch (err) {
      missingLayers.push({
        layer,
        reason: err instanceof Error ? err.message.slice(0, 160) : String(err),
      })
      return null
    }
  }

  const [sts, bucketBpaRes, ownershipRes, policyRes, aclRes, encRes, headObjRes, cfRes] =
    await Promise.all([
      tryRead('STS CallerIdentity', 'sts', 'GetCallerIdentity', {}),
      tryRead('Bucket BPA', 's3', 'GetPublicAccessBlock', { Bucket: params.bucket }),
      tryRead('Object Ownership', 's3', 'GetBucketOwnershipControls', { Bucket: params.bucket }),
      tryRead('Bucket Policy', 's3', 'GetBucketPolicy', { Bucket: params.bucket }),
      tryRead('Bucket ACL', 's3', 'GetBucketAcl', { Bucket: params.bucket }),
      tryRead('Bucket Encryption', 's3', 'GetBucketEncryption', { Bucket: params.bucket }),
      params.key
        ? tryRead('Object Metadata', 's3', 'HeadObject', {
            Bucket: params.bucket,
            Key: params.key,
          })
        : Promise.resolve(null),
      tryRead('CloudFront Distributions', 'cloudfront', 'ListDistributions', { MaxItems: 50 }),
    ])

  const ownerAccountId =
    typeof sts?.Account === 'string' && sts.Account ? sts.Account : '000000000000'

  const accountBpaRes =
    ownerAccountId !== '000000000000'
      ? await tryRead('Account BPA', 's3control', 'GetPublicAccessBlock', {
          AccountId: ownerAccountId,
        })
      : null

  const objectAclRes = params.key
    ? await tryRead('Object ACL', 's3', 'GetObjectAcl', {
        Bucket: params.bucket,
        Key: params.key,
      })
    : null

  // Extract SSE-KMS key ARN from object metadata or default bucket encryption
  let kmsKeyArn = params.request.kmsKeyArn
  if (!kmsKeyArn && typeof headObjRes?.SSEKMSKeyId === 'string') {
    kmsKeyArn = headObjRes.SSEKMSKeyId
  }
  if (!kmsKeyArn) {
    const rules = (
      encRes?.ServerSideEncryptionConfiguration as {
        Rules?: Array<{
          ApplyServerSideEncryptionByDefault?: { SSEAlgorithm?: string; KMSMasterKeyID?: string }
        }>
      }
    )?.Rules
    const kmsRule = rules?.find(
      (r) => r.ApplyServerSideEncryptionByDefault?.SSEAlgorithm === 'aws:kms',
    )
    if (kmsRule?.ApplyServerSideEncryptionByDefault?.KMSMasterKeyID) {
      kmsKeyArn = kmsRule.ApplyServerSideEncryptionByDefault.KMSMasterKeyID
    }
  }

  let kmsKeyPolicy: PolicyDocument | null = null
  if (kmsKeyArn) {
    const kmsRes = await tryRead('KMS Key Policy', 'kms', 'GetKeyPolicy', {
      KeyId: kmsKeyArn,
      PolicyName: 'default',
    })
    if (typeof kmsRes?.Policy === 'string') {
      try {
        kmsKeyPolicy = JSON.parse(kmsRes.Policy) as PolicyDocument
      } catch {
        // malformed policy JSON
      }
    } else if (kmsRes?.Policy && typeof kmsRes.Policy === 'object') {
      kmsKeyPolicy = kmsRes.Policy as PolicyDocument
    }
  }

  let bucketPolicy: PolicyDocument | null = null
  if (typeof policyRes?.Policy === 'string') {
    try {
      bucketPolicy = JSON.parse(policyRes.Policy) as PolicyDocument
    } catch {
      // malformed policy JSON
    }
  } else if (policyRes?.Policy && typeof policyRes.Policy === 'object') {
    bucketPolicy = policyRes.Policy as PolicyDocument
  }

  const ownershipRule = (
    ownershipRes?.OwnershipControls as { Rules?: Array<{ ObjectOwnership?: string }> }
  )?.Rules?.[0]?.ObjectOwnership as AccessStateSnapshot['ownershipControls']

  // Match CloudFront distributions fronting this bucket
  const cfDists: Array<{ id: string; domain: string; usesOacOrOai: boolean }> = []
  const distItems = (
    cfRes?.DistributionList as {
      Items?: Array<{
        Id?: string
        DomainName?: string
        Origins?: {
          Items?: Array<{
            DomainName?: string
            OriginAccessControlId?: string
            S3OriginConfig?: { OriginAccessIdentity?: string }
          }>
        }
      }>
    }
  )?.Items
  for (const dist of distItems ?? []) {
    const origins = dist.Origins?.Items ?? []
    const match = origins.find(
      (o) =>
        typeof o.DomainName === 'string' &&
        (o.DomainName.startsWith(`${params.bucket}.s3.`) ||
          o.DomainName === `${params.bucket}.s3.amazonaws.com`),
    )
    if (match && dist.Id && dist.DomainName) {
      cfDists.push({
        id: dist.Id,
        domain: dist.DomainName,
        usesOacOrOai: Boolean(
          match.OriginAccessControlId || match.S3OriginConfig?.OriginAccessIdentity,
        ),
      })
    }
  }

  const req: AccessRequestContext = {
    principalArn: params.request.principalArn ?? '*',
    action: params.request.action ?? 's3:GetObject',
    bucket: params.bucket,
    ...(params.key ? { key: params.key } : {}),
    ...(params.request.servicePrincipal
      ? { servicePrincipal: params.request.servicePrincipal }
      : {}),
    ...(params.request.principalAccountId
      ? { principalAccountId: params.request.principalAccountId }
      : {}),
    ...(params.request.principalOrgId ? { principalOrgId: params.request.principalOrgId } : {}),
    ...(params.request.principalTags ? { principalTags: params.request.principalTags } : {}),
    ...(params.request.sourceIp ? { sourceIp: params.request.sourceIp } : {}),
    ...(params.request.sourceVpc ? { sourceVpc: params.request.sourceVpc } : {}),
    ...(params.request.sourceVpce ? { sourceVpce: params.request.sourceVpce } : {}),
    ...(params.request.sourceArn ? { sourceArn: params.request.sourceArn } : {}),
    ...(params.request.sourceAccount ? { sourceAccount: params.request.sourceAccount } : {}),
    ...(params.request.viaAwsService !== undefined
      ? { viaAwsService: params.request.viaAwsService }
      : {}),
    ...(params.request.secureTransport !== undefined
      ? { secureTransport: params.request.secureTransport }
      : {}),
    ...(params.request.s3Prefix ? { s3Prefix: params.request.s3Prefix } : {}),
    ...(params.request.s3Acl ? { s3Acl: params.request.s3Acl } : {}),
    ...(params.request.s3Encryption ? { s3Encryption: params.request.s3Encryption } : {}),
    ...(kmsKeyArn ? { kmsKeyArn } : {}),
  }

  const state: AccessStateSnapshot = {
    bucketOwnerAccountId: ownerAccountId,
    accountBpa:
      (accountBpaRes?.PublicAccessBlockConfiguration as PublicAccessBlock | undefined) ?? null,
    bucketBpa:
      (bucketBpaRes?.PublicAccessBlockConfiguration as PublicAccessBlock | undefined) ?? null,
    ownershipControls: ownershipRule ?? null,
    bucketPolicy,
    bucketAcl: aclRes ? (aclRes as AccessStateSnapshot['bucketAcl']) : null,
    objectAcl: objectAclRes ? (objectAclRes as AccessStateSnapshot['objectAcl']) : null,
    identityPolicy: params.identityPolicy ?? null,
    permissionBoundary: params.permissionBoundary ?? null,
    sessionPolicy: params.sessionPolicy ?? null,
    scpPolicy: params.scpPolicy ?? null,
    vpcePolicy: params.vpcePolicy ?? null,
    kmsKeyPolicy,
    cloudfrontDistributions: cfDists,
  }

  return {
    bucket: params.bucket,
    ...(params.key ? { key: params.key } : {}),
    collectedLayers,
    missingLayers,
    ...(kmsKeyArn ? { detectedKmsKeyArn: kmsKeyArn } : {}),
    evaluation: evaluateAccess(req, state),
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
      if (stmt.NotPrincipal !== undefined) {
        const notMatch = principalMatches(stmt.NotPrincipal, req)
        if (notMatch.matched) continue
      } else {
        const pMatch = principalMatches(stmt.Principal, req)
        if (!pMatch.matched) continue
        if (stmt.Effect === 'Allow' && pMatch.isWildcard) matchedPublic = true
      }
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

/** Normalize STS assumed-role ARN (`arn:aws:sts::123:assumed-role/MyRole/sess`) to IAM role ARN for matching. */
function canonicalRoleArn(arn: string): string | null {
  const m = /^arn:([^:]+):sts::(\d{12}):assumed-role\/([^/]+)\/.+$/.exec(arn)
  if (!m) return null
  return `arn:${m[1]}:iam::${m[2]}:role/${m[3]}`
}

function principalMatches(
  principal: unknown,
  req: AccessRequestContext,
): { matched: boolean; isWildcard: boolean } {
  if (principal === '*') return { matched: true, isWildcard: true }
  if (!principal || typeof principal !== 'object') return { matched: false, isWildcard: false }
  const pObj = principal as { AWS?: string | string[]; Service?: string | string[] }

  if (req.servicePrincipal && pObj.Service) {
    const svcList = Array.isArray(pObj.Service) ? pObj.Service : [pObj.Service]
    for (const entry of svcList) {
      if (entry === '*' || entry.toLowerCase() === req.servicePrincipal.toLowerCase()) {
        return { matched: true, isWildcard: entry === '*' }
      }
    }
  }

  const aws = pObj.AWS
  if (!aws) return { matched: false, isWildcard: false }
  const list = Array.isArray(aws) ? aws : [aws]
  const roleArn = canonicalRoleArn(req.principalArn)
  for (const entry of list) {
    if (entry === '*') return { matched: true, isWildcard: true }
    if (entry === req.principalArn) return { matched: true, isWildcard: false }
    if (roleArn && entry === roleArn) return { matched: true, isWildcard: false }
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

function wildcardToRegex(pattern: string, caseInsensitive = true): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, caseInsensitive ? 'i' : '')
}

function actionMatches(
  action: string | string[] | undefined,
  notAction: string | string[] | undefined,
  target: string,
): boolean {
  if (action) {
    const list = Array.isArray(action) ? action : [action]
    return list.some((p) => wildcardToRegex(p, true).test(target))
  }
  if (notAction) {
    const list = Array.isArray(notAction) ? notAction : [notAction]
    return !list.some((p) => wildcardToRegex(p, true).test(target))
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
    return list.some((p) => wildcardToRegex(p, false).test(target))
  }
  if (notResource) {
    const list = Array.isArray(notResource) ? notResource : [notResource]
    return !list.some((p) => wildcardToRegex(p, false).test(target))
  }
  return false
}

function conditionsMatch(
  condition: Record<string, Record<string, unknown>> | undefined,
  req: AccessRequestContext,
): boolean {
  if (!condition) return true
  const lookupVar = (key: string): string | undefined => {
    const lower = key.toLowerCase()
    if (lower.startsWith('aws:principaltag/')) {
      const tagName = key.slice('aws:PrincipalTag/'.length)
      return req.principalTags?.[tagName]
    }
    switch (lower) {
      case 'aws:sourceip':
        return req.sourceIp
      case 'aws:sourcevpc':
        return req.sourceVpc
      case 'aws:sourcevpce':
        return req.sourceVpce
      case 'aws:principalorgid':
        return req.principalOrgId
      case 'aws:resourceorgid':
        return req.resourceOrgId
      case 'aws:principalaccount':
        return req.principalAccountId
      case 'aws:securetransport':
        return req.secureTransport === false ? 'false' : 'true'
      case 'aws:sourcearn':
        return req.sourceArn
      case 'aws:sourceaccount':
        return req.sourceAccount
      case 'aws:viaawsservice':
        return req.viaAwsService !== undefined ? String(req.viaAwsService) : undefined
      case 's3:prefix':
        return req.s3Prefix ?? req.key
      case 's3:x-amz-acl':
        return req.s3Acl
      case 's3:x-amz-server-side-encryption':
        return req.s3Encryption ?? (req.kmsKeyArn ? 'aws:kms' : undefined)
      default:
        return undefined
    }
  }

  for (const [rawOp, entries] of Object.entries(condition)) {
    let opLower = rawOp.toLowerCase()
    let setQuantifier: 'any' | 'all' | null = null
    if (opLower.startsWith('foranyvalue:')) {
      setQuantifier = 'any'
      opLower = opLower.slice('foranyvalue:'.length)
    } else if (opLower.startsWith('forallvalues:')) {
      setQuantifier = 'all'
      opLower = opLower.slice('forallvalues:'.length)
    }
    const ifExists = opLower.endsWith('ifexists')
    if (ifExists) opLower = opLower.slice(0, -'ifexists'.length)

    for (const [condKey, expectedRaw] of Object.entries(entries)) {
      const actual = lookupVar(condKey)
      const expected = Array.isArray(expectedRaw) ? expectedRaw.map(String) : [String(expectedRaw)]

      if (opLower === 'null') {
        const expectNull = expected[0]?.toLowerCase() === 'true'
        const isNull = actual === undefined
        if (expectNull !== isNull) return false
        continue
      }

      if (actual === undefined) {
        if (ifExists || setQuantifier === 'all') continue
        // Negative operators pass when key is absent in IAM unless strict
        if (
          opLower === 'stringnotequals' ||
          opLower === 'stringnotlike' ||
          opLower === 'arnnotlike' ||
          opLower === 'notipaddress'
        ) {
          continue
        }
        return false
      }

      if (opLower === 'stringequals' || opLower === 'bool' || opLower === 'arnequals') {
        if (
          !expected.some(
            (e) => e === actual || (opLower === 'bool' && e.toLowerCase() === actual.toLowerCase()),
          )
        ) {
          return false
        }
      } else if (opLower === 'stringequalsignorecase') {
        if (!expected.some((e) => e.toLowerCase() === actual.toLowerCase())) return false
      } else if (opLower === 'stringnotequals') {
        if (expected.some((e) => e === actual)) return false
      } else if (opLower === 'stringlike' || opLower === 'arnlike') {
        if (!expected.some((e) => wildcardToRegex(e, false).test(actual))) return false
      } else if (opLower === 'stringnotlike' || opLower === 'arnnotlike') {
        if (expected.some((e) => wildcardToRegex(e, false).test(actual))) return false
      } else if (opLower === 'ipaddress') {
        if (expected.includes('0.0.0.0/0')) continue
        if (!expected.some((cidr) => ipInCidr(actual, cidr))) return false
      } else if (opLower === 'notipaddress') {
        if (expected.some((cidr) => ipInCidr(actual, cidr))) return false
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
