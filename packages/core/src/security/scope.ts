/**
 * Zero-trust scope, operation-safety, and environment-tier enforcement.
 *
 * Improvements over v45:
 * - Recursively inspects modelled AWS SDK output shapes (including nested structs
 *   like `Credentials`) to block any operation that mints or hands out secrets.
 * - Enforces both bucket-level AND optional prefix-level scopes.
 * - Enforces environment tiers (`readonly` blocks all L2/L3 mutations).
 * - Validates input member names against SDK models so unknown members can never
 *   spoof a scope check.
 */
import type { AccountScope, EnvironmentTier } from '../types.js'
import { SECRET_FIELD_NAME } from './redact.js'

export class SecurityPolicyError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SecurityPolicyError'
    this.code = code
  }
}

/** Allowed read-only verb prefixes across AWS & S3-compatible SDKs. */
export const READ_OPERATION_RE =
  /^(?:Get|List|Head|Describe|Lookup|Search|Select|Simulate|BatchGet)(?:[A-Z]|$)/

/** Defense-in-depth denylist for operations that hand out reusable credentials or tokens. */
export const NEVER_READ_OPERATIONS = new Set([
  'sts:GetSessionToken',
  'sts:GetFederationToken',
  'sts:GetWebIdentityToken',
  'sts:GetDelegatedAccessToken',
  'sts:AssumeRole',
  'sts:AssumeRoleWithSAML',
  'sts:AssumeRoleWithWebIdentity',
  'kms:GetParametersForImport',
  'kms:GenerateDataKey',
  'kms:GenerateDataKeyWithoutPlaintext',
  'kms:Decrypt',
  's3control:GetDataAccess',
])

const SCOPED_LISTINGS = new Set(['s3:ListBuckets', 's3:ListDirectoryBuckets'])
const SCOPE_NEUTRAL = new Set(['sts:GetCallerIdentity', 's3control:GetPublicAccessBlock'])

/**
 * Recursively walk an AWS SDK v3 Smithy schema array (exported as `<Shape>$`)
 * to determine if an operation's output can contain any secret-shaped field
 * (at top level OR nested inside structs like `Credentials`).
 */
export function shapeContainsSecret(
  mod: Record<string, unknown>,
  shapeNames: string[],
  visited = new Set<unknown>(),
): boolean {
  for (const name of shapeNames) {
    const shape = mod[`${name}$`]
    if (inspectSmithyNode(shape, visited)) return true
  }
  return false
}

function inspectSmithyNode(node: unknown, visited: Set<unknown>): boolean {
  if (!node || typeof node !== 'object') return false
  if (visited.has(node)) return false
  visited.add(node)
  if (!Array.isArray(node)) return false
  // AWS SDK v3 Smithy structure schema: [tag, ns, name, traits, memberNames[], memberSchemas[]]
  const memberNames = node[4]
  const memberSchemas = node[5]
  if (Array.isArray(memberNames)) {
    for (const field of memberNames) {
      if (typeof field === 'string' && SECRET_FIELD_NAME.test(field)) return true
    }
  }
  if (Array.isArray(memberSchemas)) {
    for (const child of memberSchemas) {
      if (inspectSmithyNode(child, visited)) return true
    }
  }
  // List or map schema may reference child shape at index 4 or 5
  for (const item of node) {
    if (Array.isArray(item) && inspectSmithyNode(item, visited)) return true
  }
  return false
}

export function extractModelledMembers(
  mod: Record<string, unknown>,
  operation: string,
): { input: string[] | null; output: string[] | null } {
  const findMembers = (...candidates: string[]): string[] | null => {
    for (const name of candidates) {
      const shape = mod[`${name}$`]
      if (Array.isArray(shape) && Array.isArray(shape[4])) {
        return shape[4] as string[]
      }
    }
    return null
  }
  return {
    input: findMembers(`${operation}Request`, `${operation}Input`),
    output: findMembers(`${operation}Output`, `${operation}Response`, `${operation}Result`),
  }
}

export function assertModelledInput(
  service: string,
  operation: string,
  mod: Record<string, unknown>,
  input: unknown,
): void {
  if (input === undefined || input === null) return
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new SecurityPolicyError(
      'INVALID_INPUT',
      `${service}:${operation} input must be a JSON object.`,
    )
  }
  const members = extractModelledMembers(mod, operation).input
  // If the SDK exposes modelled members, reject any unknown key so scope checks cannot be bypassed.
  if (members !== null) {
    const unknown = Object.keys(input).filter((key) => !members.includes(key))
    if (unknown.length > 0) {
      throw new SecurityPolicyError(
        'UNKNOWN_INPUT_MEMBER',
        `${service}:${operation} does not model input member(s): ${unknown.join(', ')}. Allowed: ${members.join(', ') || '(none)'}.`,
      )
    }
  }
}

export function assertReadOperationAllowed(
  service: string,
  operation: string,
  mod: Record<string, unknown>,
): void {
  const key = `${service}:${operation}`
  if (!READ_OPERATION_RE.test(operation)) {
    throw new SecurityPolicyError(
      'WRITE_NOT_ALLOWED_ON_READ_PATH',
      `${key} is not a read-only operation. Mutations must go through propose_change (L2/L3 approval).`,
    )
  }
  if (
    NEVER_READ_OPERATIONS.has(key) ||
    shapeContainsSecret(mod, [`${operation}Output`, `${operation}Response`, `${operation}Result`])
  ) {
    throw new SecurityPolicyError(
      'CREDENTIAL_OPERATION_BLOCKED',
      `${key} can return credentials or secrets and is permanently blocked.`,
    )
  }
}

/** Extract plain bucket name from either a name or `arn:*:s3:::bucket`. Rejects Access Point / Outpost ARNs. */
export function parsePlainBucket(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('arn:')) {
    const match = /^arn:[^:]+:s3:::([^/]+)$/.exec(trimmed)
    return match?.[1] ?? null
  }
  return trimmed
}

export function assertBucketInScope(scope: AccountScope, bucket: string): void {
  const name = parsePlainBucket(bucket)
  if (!name) {
    throw new SecurityPolicyError(
      'INVALID_BUCKET_SCOPE',
      `Bucket "${bucket}" is an access point, outpost, or invalid ARN and cannot pass bucket scope validation.`,
    )
  }
  if (scope.buckets.length > 0 && !scope.buckets.includes(name)) {
    throw new SecurityPolicyError(
      'OUT_OF_BUCKET_SCOPE',
      `Bucket "${name}" is outside this account's allowed scope (${scope.buckets.join(', ')}).`,
    )
  }
}

export function assertPrefixInScope(scope: AccountScope, keyOrPrefix: string): void {
  if (!scope.prefixes || scope.prefixes.length === 0) return
  const normalized = keyOrPrefix.replace(/^\/+/, '')
  const matched = scope.prefixes.some((allowed) => {
    const clean = allowed.replace(/^\/+/, '')
    if (!clean) return true
    if (clean.endsWith('/')) return normalized.startsWith(clean)
    return normalized === clean || normalized.startsWith(`${clean}/`)
  })
  if (!matched) {
    throw new SecurityPolicyError(
      'OUT_OF_PREFIX_SCOPE',
      `Key/prefix "${keyOrPrefix}" is outside this account's allowed prefixes (${scope.prefixes.join(', ')}).`,
    )
  }
}

const PREFIX_LIST_OPS = new Set([
  'ListObjects',
  'ListObjectsV2',
  'ListObjectVersions',
  'ListMultipartUploads',
])

const BUCKET_MUTATION_OPS = new Set([
  'PutPublicAccessBlock',
  'DeletePublicAccessBlock',
  'PutBucketPolicy',
  'DeleteBucketPolicy',
  'PutBucketOwnershipControls',
  'DeleteBucketOwnershipControls',
  'PutBucketEncryption',
  'DeleteBucketEncryption',
  'PutBucketVersioning',
  'PutBucketLifecycleConfiguration',
  'DeleteBucketLifecycle',
  'PutBucketCors',
  'DeleteBucketCors',
  'PutBucketLogging',
  'PutBucketTagging',
  'DeleteBucketTagging',
  'PutBucketAcl',
  'PutObjectLockConfiguration',
  'PutBucketReplication',
  'DeleteBucketReplication',
  'PutBucketIntelligentTieringConfiguration',
  'DeleteBucketIntelligentTieringConfiguration',
  'PutBucketInventoryConfiguration',
  'DeleteBucketInventoryConfiguration',
])

export function assertCallInScope(
  scope: AccountScope,
  service: string,
  operation: string,
  input: Record<string, unknown> | undefined,
): void {
  const key = `${service}:${operation}`
  if (scope.buckets.length === 0 && (!scope.prefixes || scope.prefixes.length === 0)) return
  if (SCOPE_NEUTRAL.has(key) || SCOPED_LISTINGS.has(key)) return

  if (service !== 's3' && service !== 's3control') {
    throw new SecurityPolicyError(
      'SERVICE_EXCEEDS_BUCKET_SCOPE',
      `Account is scoped to [${scope.buckets.join(', ')}]; account-wide service "${service}" is blocked.`,
    )
  }

  const bucket = input?.Bucket
  if (typeof bucket !== 'string' || !bucket) {
    throw new SecurityPolicyError(
      'MISSING_SCOPED_BUCKET',
      `Account is scoped to [${scope.buckets.join(', ')}]; ${key} must explicitly specify an in-scope Bucket.`,
    )
  }
  assertBucketInScope(scope, bucket)

  // Validate CopyObject / UploadPartCopy CopySource bucket & prefix
  if (typeof input?.CopySource === 'string' && input.CopySource.trim()) {
    const rawSrc = input.CopySource.replace(/^\/+/, '')
    const slashIdx = rawSrc.indexOf('/')
    if (slashIdx <= 0) {
      throw new SecurityPolicyError(
        'INVALID_COPY_SOURCE',
        `Invalid CopySource "${input.CopySource}".`,
      )
    }
    const srcBucket = rawSrc.slice(0, slashIdx)
    let srcKey = rawSrc.slice(slashIdx + 1).split('?')[0] ?? ''
    try {
      srcKey = decodeURIComponent(srcKey)
    } catch {
      // keep raw key
    }
    assertBucketInScope(scope, srcBucket)
    assertPrefixInScope(scope, srcKey)
  }

  if (scope.prefixes && scope.prefixes.length > 0) {
    if (BUCKET_MUTATION_OPS.has(operation)) {
      throw new SecurityPolicyError(
        'PREFIX_SCOPED_BUCKET_MUTATION_BLOCKED',
        `Bucket-wide ${key} is blocked on prefix-scoped account (prefixes: ${scope.prefixes.join(', ')}).`,
      )
    }
    if (PREFIX_LIST_OPS.has(operation)) {
      assertPrefixInScope(scope, typeof input?.Prefix === 'string' ? input.Prefix : '')
      return
    }
    if (operation === 'DeleteObjects') {
      const objs = (input?.Delete as { Objects?: Array<{ Key?: string }> } | undefined)?.Objects
      if (Array.isArray(objs)) {
        for (const obj of objs) {
          assertPrefixInScope(scope, String(obj?.Key ?? ''))
        }
      }
      return
    }
    const targetKey =
      typeof input?.Key === 'string'
        ? input.Key
        : typeof input?.Prefix === 'string'
          ? input.Prefix
          : null
    if (targetKey !== null) {
      assertPrefixInScope(scope, targetKey)
    }
  }
}

export function assertMutationPolicy(
  env: EnvironmentTier,
  allowed: boolean,
  risk: 'L2' | 'L3',
  accountName: string,
): void {
  if (env === 'readonly') {
    throw new SecurityPolicyError(
      'READONLY_ENVIRONMENT',
      `Account "${accountName}" is marked readonly; ${risk} mutations are strictly forbidden.`,
    )
  }
  if (!allowed) {
    throw new SecurityPolicyError(
      'MUTATIONS_DISABLED',
      `${risk} operations are disabled on account "${accountName}". Enable them in account settings first.`,
    )
  }
}
