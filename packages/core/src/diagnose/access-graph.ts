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
import { BlockList, isIP } from 'node:net'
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
  tlsVersion?: string
  requestedRegion?: string
  kmsViaService?: string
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
  objectAcl?: { Owner?: { ID?: string }; Grants?: AclGrant[] } | null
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

function extractArnInfo(arn: string): {
  partition: string
  accountId?: string
  isRoot: boolean
  principalType: string
} {
  const m =
    /^arn:([^:]+):(iam|sts)::(\d{12}):(root|user\/|role\/|assumed-role\/|federated-user\/)/i.exec(
      arn,
    )
  if (!m) {
    return {
      partition: 'aws',
      isRoot: false,
      principalType: arn === '*' || arn === 'anonymous' ? 'Anonymous' : 'Unknown',
    }
  }
  const kind = m[4]!.toLowerCase()
  const principalType =
    kind === 'root'
      ? 'Root'
      : kind.startsWith('assumed-role')
        ? 'AssumedRole'
        : kind.startsWith('role')
          ? 'Role'
          : kind.startsWith('user')
            ? 'IAMUser'
            : 'FederatedUser'
  return {
    partition: m[1] || 'aws',
    accountId: m[3],
    isRoot: kind === 'root',
    principalType,
  }
}

export function evaluateAccess(
  rawReq: AccessRequestContext,
  state: AccessStateSnapshot,
): AccessEvaluation {
  const arnInfo = extractArnInfo(rawReq.principalArn ?? '')
  const req: AccessRequestContext = {
    ...rawReq,
    ...(rawReq.principalAccountId
      ? { principalAccountId: rawReq.principalAccountId }
      : arnInfo.accountId
        ? { principalAccountId: arnInfo.accountId }
        : {}),
  }
  const partition = arnInfo.partition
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
    ? `arn:${partition}:s3:::${req.bucket}/${req.key}`
    : `arn:${partition}:s3:::${req.bucket}`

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

  const evalCapLayer = (
    layer: string,
    doc: PolicyDocument,
    targetArn: string,
    checkPrincipal: boolean,
    neutralReason: string,
    fixHint: string,
    allowLabel = 'Permitted by',
  ): boolean => {
    const res = evalPolicy(doc, req, targetArn, checkPrincipal)
    if (res.denied) {
      const v: LayerVerdict = {
        layer,
        effect: 'EXPLICIT_DENY',
        reason: `Explicitly denied by ${layer} statement ${res.denySid ?? '(unnamed)'}.`,
        matchedStatementSid: res.denySid,
      }
      layers.push(v)
      explicitDeny ??= v
      return false
    }
    if (!res.allowed) {
      layers.push({ layer, effect: 'NEUTRAL', reason: neutralReason })
      minimalFixes.push(fixHint)
      return false
    }
    layers.push({
      layer,
      effect: 'ALLOW',
      reason: `${allowLabel} ${layer} (${res.allowSid ?? '(unnamed)'}).`,
      matchedStatementSid: res.allowSid,
    })
    return true
  }

  // 1-4. Intersection cap layers: SCP, VPC Endpoint, IAM Permission Boundary, STS Session Policy
  const scpAllows =
    !isAnonymous && !isServiceCaller && state.scpPolicy
      ? evalCapLayer(
          'AWS Organizations SCP',
          state.scpPolicy,
          resourceArn,
          false,
          'SCP does not explicitly Allow this action (implicit deny for member account).',
          `Add Allow for ${req.action} in the applicable AWS Organizations SCP.`,
        )
      : true

  const vpceAllows =
    req.sourceVpce && state.vpcePolicy
      ? evalCapLayer(
          'VPC Endpoint Policy',
          state.vpcePolicy,
          resourceArn,
          true,
          `VPCe ${req.sourceVpce} policy does not Allow ${req.action} on ${resourceArn}.`,
          `Update VPC Endpoint ${req.sourceVpce} policy to allow ${req.action} on ${resourceArn}.`,
        )
      : true

  const boundaryAllows =
    !isAnonymous && !isServiceCaller && state.permissionBoundary
      ? evalCapLayer(
          'IAM Permission Boundary',
          state.permissionBoundary,
          resourceArn,
          false,
          `IAM Permission Boundary does not permit ${req.action} on ${resourceArn}.`,
          `Extend the caller's IAM Permission Boundary to allow ${req.action} on ${resourceArn}.`,
          'Within',
        )
      : true

  const sessionAllows =
    !isAnonymous && !isServiceCaller && state.sessionPolicy
      ? evalCapLayer(
          'STS Session Policy',
          state.sessionPolicy,
          resourceArn,
          false,
          `STS Session Policy does not permit ${req.action} on ${resourceArn}.`,
          `Include ${req.action} on ${resourceArn} in the STS AssumeRole session policy.`,
          'Within',
        )
      : true

  // 5. Evaluate Bucket Policy + RestrictPublicBuckets
  const bucketEval = state.bucketPolicy
    ? evalPolicy(state.bucketPolicy, req, resourceArn, true)
    : {
        allowed: false,
        denied: false,
        allowSid: undefined,
        denySid: undefined,
        matchedPublic: false,
        matchedDirectPrincipal: false,
        matchedRootDelegation: false,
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

  // 6. Evaluate Bucket ACL & Object ACL separately + Object Ownership mismatch check
  let aclAllows = false
  let objectOwnershipMismatch = false
  if (state.ownershipControls === 'BucketOwnerEnforced') {
    layers.push({
      layer: 'Object Ownership & ACLs',
      effect: 'NEUTRAL',
      reason: 'BucketOwnerEnforced disables all bucket and object ACLs.',
    })
  } else {
    const bucketGrants = state.bucketAcl?.Grants ?? []
    const objectGrants = state.objectAcl?.Grants ?? []
    const matchedBucketPublic = bucketGrants.find(
      (g) =>
        (g.Grantee?.URI === ALL_USERS_URI || g.Grantee?.URI === AUTH_USERS_URI) &&
        bucketAclPermissionMatchesAction(g.Permission, req.action),
    )
    const matchedObjectPublic = objectGrants.find(
      (g) =>
        (g.Grantee?.URI === ALL_USERS_URI || g.Grantee?.URI === AUTH_USERS_URI) &&
        objectAclPermissionMatchesAction(g.Permission, req.action),
    )
    const publicAclGrant = matchedObjectPublic ?? matchedBucketPublic

    const bucketOwnerCanonical = state.bucketAcl?.Owner?.ID
    const objectOwnerCanonical = state.objectAcl?.Owner?.ID
    const isObjectAction =
      Boolean(req.key) && /^s3:(GetObject|HeadObject|GetObjectTagging)/i.test(req.action)
    if (
      isObjectAction &&
      bucketOwnerCanonical &&
      objectOwnerCanonical &&
      bucketOwnerCanonical !== objectOwnerCanonical
    ) {
      const bucketOwnerGranted = objectGrants.some(
        (g) =>
          g.Grantee?.ID === bucketOwnerCanonical &&
          (g.Permission === 'FULL_CONTROL' || g.Permission === 'READ'),
      )
      if (!bucketOwnerGranted && !matchedObjectPublic) {
        objectOwnershipMismatch = true
        bucketPolicyAllows = false
        layers.push({
          layer: 'Object Ownership & ACLs',
          effect: 'BLOCKED',
          reason: `Cross-account ObjectWriter ownership mismatch: object "${req.key}" is owned by canonical ID ${objectOwnerCanonical.slice(0, 12)}… instead of bucket owner ${bucketOwnerCanonical.slice(0, 12)}… — bucket policy cannot grant access to objects not owned by the bucket owner.`,
        })
        minimalFixes.push(
          'Enable Object Ownership = BucketOwnerEnforced on the bucket (reclaims ownership of all existing objects) or re-copy the object with ACL bucket-owner-full-control.',
        )
      }
    }

    if (!objectOwnershipMismatch) {
      if (publicAclGrant) {
        const aclScope = matchedObjectPublic ? 'Object ACL' : 'Bucket ACL'
        if (effectiveBpa.IgnorePublicAcls) {
          layers.push({
            layer: 'Object Ownership & ACLs',
            effect: 'BLOCKED',
            reason: `Public ${aclScope} grant (${publicAclGrant.Permission}) exists, but IgnorePublicAcls neutralizes it.`,
          })
        } else if (isAnonymous && publicAclGrant.Grantee?.URI === ALL_USERS_URI) {
          aclAllows = true
          layers.push({
            layer: 'Object Ownership & ACLs',
            effect: 'ALLOW',
            reason: `Public AllUsers ${aclScope} grants ${publicAclGrant.Permission}.`,
          })
        } else if (!isAnonymous) {
          aclAllows = true
          layers.push({
            layer: 'Object Ownership & ACLs',
            effect: 'ALLOW',
            reason: `Public ${aclScope} (${publicAclGrant.Grantee?.URI}) grants ${publicAclGrant.Permission}.`,
          })
        }
      } else {
        layers.push({
          layer: 'Object Ownership & ACLs',
          effect: 'NEUTRAL',
          reason: 'No matching Bucket or Object ACL grant.',
        })
      }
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

  // 8. Evaluate KMS Key Policy + IAM KMS delegation (CopyObject needs BOTH Decrypt & GenerateDataKey!)
  let kmsAllows = true
  if (req.kmsKeyArn && /^s3:(GetObject|PutObject|CopyObject)/i.test(req.action)) {
    const requiredKmsActions = /^s3:CopyObject/i.test(req.action)
      ? ['kms:Decrypt', 'kms:GenerateDataKey']
      : /^s3:GetObject/i.test(req.action)
        ? ['kms:Decrypt']
        : ['kms:GenerateDataKey']

    for (const kmsAction of requiredKmsActions) {
      if (isAnonymous) {
        kmsAllows = false
        layers.push({
          layer: 'KMS Key Policy',
          effect: 'BLOCKED',
          reason: `Object uses SSE-KMS (${req.kmsKeyArn}); anonymous callers cannot call ${kmsAction}.`,
        })
        break
      }
      if (!state.kmsKeyPolicy) continue
      const kmsReq: AccessRequestContext = {
        ...req,
        action: kmsAction,
        kmsViaService:
          req.kmsViaService ??
          (req.requestedRegion ? `s3.${req.requestedRegion}.amazonaws.com` : undefined),
      }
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
        break
      }
      if (!kmsEval.allowed) {
        kmsAllows = false
        layers.push({
          layer: 'KMS Key Policy',
          effect: 'NEUTRAL',
          reason: `KMS key policy for ${req.kmsKeyArn} does not grant ${kmsAction} to ${req.servicePrincipal ?? req.principalArn} (classic SSE-KMS 403!).`,
        })
        minimalFixes.push(
          `Grant ${kmsAction} to ${req.servicePrincipal ?? req.principalArn} in KMS key policy (${req.kmsKeyArn})${isServiceCaller ? '' : " AND caller's IAM policy"}.`,
        )
        break
      }

      // AWS KMS semantics: a Key Policy statement with Principal ":root" ONLY enables IAM policies
      // in that account — it does NOT directly grant access to IAM users/roles without an IAM Allow!
      const viaRootDelegationOnly = kmsEval.matchedRootDelegation && !kmsEval.matchedDirectPrincipal
      if (!isServiceCaller && !arnInfo.isRoot && (viaRootDelegationOnly || isCrossAccount)) {
        if (state.identityPolicy) {
          const iamKmsEval = evalPolicy(state.identityPolicy, kmsReq, req.kmsKeyArn, false)
          if (iamKmsEval.denied) {
            kmsAllows = false
            const v: LayerVerdict = {
              layer: 'KMS (IAM Identity Policy)',
              effect: 'EXPLICIT_DENY',
              reason: `Caller IAM identity policy explicitly denies ${kmsAction} on ${req.kmsKeyArn}.`,
              matchedStatementSid: iamKmsEval.denySid,
            }
            layers.push(v)
            explicitDeny ??= v
            break
          }
          if (!iamKmsEval.allowed) {
            kmsAllows = false
            layers.push({
              layer: 'KMS (IAM Identity Policy)',
              effect: 'NEUTRAL',
              reason: `KMS key policy delegates to account :root, but caller's IAM identity policy does NOT grant ${kmsAction} on ${req.kmsKeyArn} (classic SSE-KMS IAM-delegation 403!).`,
            })
            minimalFixes.push(
              `Add ${kmsAction} on ${req.kmsKeyArn} to ${req.principalArn}'s IAM identity policy.`,
            )
            break
          }
        }
        if (state.scpPolicy) {
          const scpKms = evalPolicy(state.scpPolicy, kmsReq, req.kmsKeyArn, false)
          if (scpKms.denied || !scpKms.allowed) {
            kmsAllows = false
            layers.push({
              layer: 'KMS (AWS Organizations SCP)',
              effect: scpKms.denied ? 'EXPLICIT_DENY' : 'NEUTRAL',
              reason: `SCP blocks ${kmsAction} on ${req.kmsKeyArn}.`,
              matchedStatementSid: scpKms.denySid,
            })
            if (scpKms.denied) explicitDeny ??= layers.at(-1)!
            break
          }
        }
        if (state.permissionBoundary) {
          const bKms = evalPolicy(state.permissionBoundary, kmsReq, req.kmsKeyArn, false)
          if (bKms.denied || !bKms.allowed) {
            kmsAllows = false
            layers.push({
              layer: 'KMS (IAM Permission Boundary)',
              effect: bKms.denied ? 'EXPLICIT_DENY' : 'NEUTRAL',
              reason: `IAM Permission Boundary blocks ${kmsAction} on ${req.kmsKeyArn}.`,
              matchedStatementSid: bKms.denySid,
            })
            if (bKms.denied) explicitDeny ??= layers.at(-1)!
            break
          }
        }
        if (state.sessionPolicy) {
          const sKms = evalPolicy(state.sessionPolicy, kmsReq, req.kmsKeyArn, false)
          if (sKms.denied || !sKms.allowed) {
            kmsAllows = false
            layers.push({
              layer: 'KMS (STS Session Policy)',
              effect: sKms.denied ? 'EXPLICIT_DENY' : 'NEUTRAL',
              reason: `STS Session Policy blocks ${kmsAction} on ${req.kmsKeyArn}.`,
              matchedStatementSid: sKms.denySid,
            })
            if (sKms.denied) explicitDeny ??= layers.at(-1)!
            break
          }
        }
      }

      layers.push({
        layer: 'KMS Key Policy',
        effect: 'ALLOW',
        reason: viaRootDelegationOnly
          ? `KMS key policy delegates ${kmsAction} to account :root and IAM allows it.`
          : `KMS key policy allows ${kmsAction}.`,
        matchedStatementSid: kmsEval.allowSid,
      })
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
      accessPointAllows = evalCapLayer(
        'S3 Access Point / MRAP Policy',
        state.accessPointPolicy,
        apResourceArn,
        true,
        `S3 Access Point / MRAP policy does not grant ${req.action} to ${req.principalArn}.`,
        `Add Allow for ${req.action} to ${req.principalArn} on ${apResourceArn} in the S3 Access Point / MRAP policy.`,
      )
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
  } else if (objectOwnershipMismatch) {
    decision = 'IMPLICIT_DENY'
    rootCause = `Cross-account ObjectWriter ownership mismatch on "${req.key}": bucket owner does not own the object, so bucket policy/same-account IAM cannot grant read access.`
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
    ...(params.request.resourceOrgId ? { resourceOrgId: params.request.resourceOrgId } : {}),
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
    ...(params.request.tlsVersion ? { tlsVersion: params.request.tlsVersion } : {}),
    ...(params.request.requestedRegion ? { requestedRegion: params.request.requestedRegion } : {}),
    ...(params.request.kmsViaService ? { kmsViaService: params.request.kmsViaService } : {}),
    ...(params.request.s3Prefix ? { s3Prefix: params.request.s3Prefix } : {}),
    ...(params.request.s3Acl ? { s3Acl: params.request.s3Acl } : {}),
    ...(params.request.s3Encryption ? { s3Encryption: params.request.s3Encryption } : {}),
    ...(params.request.accessPointArn ? { accessPointArn: params.request.accessPointArn } : {}),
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
  matchedDirectPrincipal: boolean
  matchedRootDelegation: boolean
} {
  const statements = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement]
  let allowed = false
  let denied = false
  let allowSid: string | undefined
  let denySid: string | undefined
  let matchedPublic = false
  let matchedDirectPrincipal = false
  let matchedRootDelegation = false

  for (const stmt of statements) {
    if (!stmt) continue
    let pViaRoot = false
    let pDirect = false
    if (checkPrincipal) {
      if (stmt.NotPrincipal !== undefined) {
        const notMatch = principalMatches(stmt.NotPrincipal, req)
        if (notMatch.matched) continue
        pDirect = true
      } else {
        const pMatch = principalMatches(stmt.Principal, req)
        if (!pMatch.matched) continue
        pViaRoot = pMatch.viaRootDelegation
        pDirect = !pMatch.viaRootDelegation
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
      if (pDirect) matchedDirectPrincipal = true
      if (pViaRoot) matchedRootDelegation = true
    }
  }

  return {
    allowed,
    denied,
    allowSid,
    denySid,
    matchedPublic,
    matchedDirectPrincipal,
    matchedRootDelegation,
  }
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
): { matched: boolean; isWildcard: boolean; viaRootDelegation: boolean } {
  if (principal === '*') return { matched: true, isWildcard: true, viaRootDelegation: false }
  if (!principal || typeof principal !== 'object') {
    return { matched: false, isWildcard: false, viaRootDelegation: false }
  }
  const pObj = principal as { AWS?: string | string[]; Service?: string | string[] }

  if (req.servicePrincipal && pObj.Service) {
    const svcList = Array.isArray(pObj.Service) ? pObj.Service : [pObj.Service]
    for (const entry of svcList) {
      if (entry === '*' || entry.toLowerCase() === req.servicePrincipal.toLowerCase()) {
        return { matched: true, isWildcard: entry === '*', viaRootDelegation: false }
      }
    }
  }

  const aws = pObj.AWS
  if (!aws) return { matched: false, isWildcard: false, viaRootDelegation: false }
  const list = Array.isArray(aws) ? aws : [aws]
  const roleArn = canonicalRoleArn(req.principalArn)
  const arnInfo = extractArnInfo(req.principalArn)
  let rootMatched = false
  for (const entry of list) {
    if (entry === '*') return { matched: true, isWildcard: true, viaRootDelegation: false }
    if (entry === req.principalArn) {
      return { matched: true, isWildcard: false, viaRootDelegation: false }
    }
    if (roleArn && entry === roleArn) {
      return { matched: true, isWildcard: false, viaRootDelegation: false }
    }
    if (req.principalAccountId) {
      if (
        entry === req.principalAccountId ||
        entry === `arn:${arnInfo.partition}:iam::${req.principalAccountId}:root`
      ) {
        rootMatched = true
      }
    }
  }
  if (rootMatched) {
    return { matched: true, isWildcard: false, viaRootDelegation: !arnInfo.isRoot }
  }
  return { matched: false, isWildcard: false, viaRootDelegation: false }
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
  const arnInfo = extractArnInfo(req.principalArn ?? '')
  const lookupVar = (key: string): string | undefined => {
    const lower = key.toLowerCase()
    if (lower.startsWith('aws:principaltag/')) {
      const tagName = key.slice('aws:PrincipalTag/'.length)
      return req.principalTags?.[tagName]
    }
    switch (lower) {
      case 'aws:principalarn':
        return req.principalArn && req.principalArn !== '*' && req.principalArn !== 'anonymous'
          ? req.principalArn
          : undefined
      case 'aws:principaltype':
        return arnInfo.principalType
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
      case 'kms:calleraccount':
        return req.principalAccountId
      case 'kms:viaservice':
        return req.kmsViaService
      case 'aws:securetransport':
        return req.secureTransport === false ? 'false' : 'true'
      case 's3:tlsversion':
        return req.tlsVersion
      case 'aws:requestedregion':
        return req.requestedRegion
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
      case 's3:dataaccesspointaccount': {
        const m = /^arn:[^:]+:s3:[^:]*:(\d{12}):accesspoint\//.exec(req.accessPointArn ?? '')
        return m?.[1]
      }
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
          opLower === 'stringnotequalsignorecase' ||
          opLower === 'stringnotlike' ||
          opLower === 'arnnotequals' ||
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
      } else if (opLower === 'stringnotequals' || opLower === 'arnnotequals') {
        if (expected.some((e) => e === actual)) return false
      } else if (opLower === 'stringnotequalsignorecase') {
        if (expected.some((e) => e.toLowerCase() === actual.toLowerCase())) return false
      } else if (opLower === 'stringlike' || opLower === 'arnlike') {
        if (!expected.some((e) => wildcardToRegex(e, false).test(actual))) return false
      } else if (opLower === 'stringnotlike' || opLower === 'arnnotlike') {
        if (expected.some((e) => wildcardToRegex(e, false).test(actual))) return false
      } else if (opLower === 'ipaddress') {
        if (expected.includes('0.0.0.0/0')) continue
        if (!expected.some((cidr) => ipInCidr(actual, cidr))) return false
      } else if (opLower === 'notipaddress') {
        if (expected.some((cidr) => ipInCidr(actual, cidr))) return false
      } else if (opLower.startsWith('numeric')) {
        const aNum = Number(actual)
        if (!Number.isFinite(aNum)) return false
        const ok = expected.some((rawE) => {
          const eNum = Number(rawE)
          if (!Number.isFinite(eNum)) return false
          switch (opLower) {
            case 'numericequals':
              return aNum === eNum
            case 'numericnotequals':
              return aNum !== eNum
            case 'numericlessthan':
              return aNum < eNum
            case 'numericlessthanequals':
              return aNum <= eNum
            case 'numericgreaterthan':
              return aNum > eNum
            case 'numericgreaterthanequals':
              return aNum >= eNum
            default:
              return false
          }
        })
        if (!ok) return false
      } else if (opLower.startsWith('date')) {
        const aMs = Date.parse(actual)
        if (!Number.isFinite(aMs)) return false
        const ok = expected.some((rawE) => {
          const eMs = Date.parse(rawE)
          if (!Number.isFinite(eMs)) return false
          switch (opLower) {
            case 'dateequals':
              return aMs === eMs
            case 'datenotequals':
              return aMs !== eMs
            case 'datelessthan':
              return aMs < eMs
            case 'datelessthanequals':
              return aMs <= eMs
            case 'dategreaterthan':
              return aMs > eMs
            case 'dategreaterthanequals':
              return aMs >= eMs
            default:
              return false
          }
        })
        if (!ok) return false
      } else {
        // Fail-safe: unknown IAM condition operator NEVER silently evaluates to true
        return false
      }
    }
  }
  return true
}

function ipInCidr(ip: string, cidr: string): boolean {
  const ipVer = isIP(ip)
  const [net, bitsStr] = cidr.split('/')
  if (!net || ipVer === 0) return ip === cidr
  const netVer = isIP(net)
  if (netVer !== ipVer) return false
  const family = ipVer === 6 ? 'ipv6' : 'ipv4'
  const maxBits = ipVer === 6 ? 128 : 32
  const bits = bitsStr !== undefined ? Number(bitsStr) : maxBits
  if (!Number.isInteger(bits) || bits < 0 || bits > maxBits) return false
  const bl = new BlockList()
  bl.addSubnet(net, bits, family)
  return bl.check(ip, family)
}

function bucketAclPermissionMatchesAction(permission: string | undefined, action: string): boolean {
  if (!permission) return false
  if (permission === 'FULL_CONTROL')
    return /^s3:(ListBucket|PutObject|DeleteObject|GetBucketAcl)/i.test(action)
  if (permission === 'READ' && /^s3:ListBucket/i.test(action)) return true
  if (permission === 'WRITE' && /^s3:(PutObject|DeleteObject)/i.test(action)) return true
  if (permission === 'READ_ACP' && /^s3:GetBucketAcl/i.test(action)) return true
  return false
}

function objectAclPermissionMatchesAction(permission: string | undefined, action: string): boolean {
  if (!permission) return false
  if (permission === 'FULL_CONTROL')
    return /^s3:(GetObject|HeadObject|GetObjectAcl|PutObjectAcl)/i.test(action)
  if (permission === 'READ' && /^s3:(GetObject|HeadObject)/i.test(action)) return true
  if (permission === 'READ_ACP' && /^s3:GetObjectAcl/i.test(action)) return true
  return false
}
