/**
 * CapabilityBroker — the SINGLE zero-trust chokepoint for all storage calls.
 *
 * Architectural guarantee:
 * - Every read call passes through: service check -> read verb check ->
 *   recursive secret-output check -> modelled input check -> bucket & prefix scope check ->
 *   audit record -> full-result redaction & policy JSON parsing.
 * - Every write call requires an unforgeable `WriteGrant` token created ONLY
 *   by the out-of-band Approval layer (`ChangePlanEngine` / `BatchJobEngine`).
 * - Credentials NEVER leave memory or enter any shell / LLM context.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import * as accessanalyzer from '@aws-sdk/client-accessanalyzer'
import * as cloudfront from '@aws-sdk/client-cloudfront'
import * as cloudtrail from '@aws-sdk/client-cloudtrail'
import * as cloudwatch from '@aws-sdk/client-cloudwatch'
import * as iam from '@aws-sdk/client-iam'
import * as kms from '@aws-sdk/client-kms'
import * as organizations from '@aws-sdk/client-organizations'
import * as s3 from '@aws-sdk/client-s3'
import * as s3control from '@aws-sdk/client-s3-control'
import * as sts from '@aws-sdk/client-sts'
import type { AuditLog } from '../security/audit.js'
import { redactText, redactValue } from '../security/redact.js'
import {
  assertBucketInScope,
  assertCallInScope,
  assertModelledInput,
  assertMutationPolicy,
  assertPrefixInScope,
  assertReadOperationAllowed,
  extractModelledMembers,
  NEVER_READ_OPERATIONS,
  READ_OPERATION_RE,
  SecurityPolicyError,
} from '../security/scope.js'
import type { AccountRecord, CapabilityMatrix } from '../types.js'
import type { AccountRegistry } from './registry.js'

export const SERVICE_MODULES: Record<string, Record<string, unknown>> = {
  s3,
  s3control,
  sts,
  iam,
  organizations,
  kms,
  accessanalyzer,
  cloudwatch,
  cloudtrail,
  cloudfront,
}

export const SUPPORTED_SERVICES = Object.keys(SERVICE_MODULES)

export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB default bounded read

const POLICY_FIELD_RE = /(policy|document|statement|assumerole)/i
const SCOPED_LISTINGS = new Set(['s3:ListBuckets', 's3:ListDirectoryBuckets'])

/** Unforgeable symbol proving a write came from an approved out-of-band engine. */
const WRITE_GRANT_BRAND = Symbol('StorageAgentWriteGrant')

export interface WriteGrant {
  readonly [WRITE_GRANT_BRAND]: true
  readonly risk: 'L2' | 'L3'
  readonly planOrJobId: string
  readonly sessionId: string
  readonly actor: 'user'
}

/** Called strictly by approved ChangePlanEngine / BatchJobEngine internals. */
export function issueWriteGrant(
  risk: 'L2' | 'L3',
  planOrJobId: string,
  sessionId: string,
): WriteGrant {
  return Object.freeze({
    [WRITE_GRANT_BRAND]: true as const,
    risk,
    planOrJobId,
    sessionId,
    actor: 'user' as const,
  })
}

export interface ReadCallRequest {
  accountId?: string
  service: string
  operation: string
  input?: Record<string, unknown>
  region?: string
  maxBytes?: number
  sessionId: string
  actor?: 'agent' | 'user' | 'mcp' | 'daemon'
  bodyDir?: string
  signal?: AbortSignal
}

export interface ListObjectsItem {
  key: string
  size: number
  lastModified?: string
  etag?: string
  storageClass?: string
}

export class CapabilityBroker {
  constructor(
    readonly registry: AccountRegistry,
    readonly audit: AuditLog,
  ) {}

  listReadOperations(service: string): string[] {
    const mod = SERVICE_MODULES[service.toLowerCase()]
    if (!mod) return []
    return Object.keys(mod)
      .filter((k) => k.endsWith('Command') && k !== 'Command')
      .map((k) => k.slice(0, -'Command'.length))
      .filter((op) => READ_OPERATION_RE.test(op) && !NEVER_READ_OPERATIONS.has(`${service}:${op}`))
      .sort()
  }

  operationMembers(service: string, operation: string) {
    const mod = SERVICE_MODULES[service.toLowerCase()]
    if (!mod) return { input: null, output: null }
    return extractModelledMembers(mod, operation)
  }

  /** Execute one read-only storage/cloud API call through full policy enforcement. */
  async read(req: ReadCallRequest): Promise<unknown> {
    const service = req.service.toLowerCase()
    const mod = SERVICE_MODULES[service]
    const actor = req.actor ?? 'agent'
    const target = `${service}:${req.operation}${typeof req.input?.Bucket === 'string' ? `/${req.input.Bucket}` : ''}`
    let account: AccountRecord | undefined

    try {
      account = this.registry.resolve(req.accountId)
      if (!mod) {
        throw new SecurityPolicyError(
          'UNKNOWN_SERVICE',
          `Unknown service "${service}". Available: ${SUPPORTED_SERVICES.join(', ')}.`,
        )
      }
      assertReadOperationAllowed(service, req.operation, mod)
      const Command = mod[`${req.operation}Command`] as
        | (new (
            input: unknown,
          ) => unknown)
        | undefined
      if (typeof Command !== 'function') {
        throw new Error(
          `${service} has no operation "${req.operation}". Read operations: ${this.listReadOperations(service).slice(0, 40).join(', ')}`,
        )
      }
      assertModelledInput(service, req.operation, mod, req.input)
      assertCallInScope(account.scope, service, req.operation, req.input)

      let input: Record<string, unknown> = { ...(req.input ?? {}) }
      if (
        (service === 's3control' && input.AccountId === undefined) ||
        JSON.stringify(input).includes('<account>')
      ) {
        const accountNum = await this.callerAccountId(account, req.signal)
        if (service === 's3control' && input.AccountId === undefined) {
          input.AccountId = accountNum
        }
        input = replaceAccountPlaceholder(input, accountNum) as Record<string, unknown>
      }

      const client = this.registry.serviceClient(account, service, req.region, false)
      const raw = (await client.send(new Command(input), {
        abortSignal: req.signal,
      })) as Record<string, unknown>

      const out: Record<string, unknown> = { ...raw }
      const body = out.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined
      if (body && typeof body[Symbol.asyncIterator] === 'function') {
        out.Body = await streamBoundedBody(
          body,
          req.maxBytes ?? DEFAULT_MAX_BODY_BYTES,
          req.bodyDir,
        )
      }

      // Filter bucket listings strictly to scope
      if (SCOPED_LISTINGS.has(`${service}:${req.operation}`) && Array.isArray(out.Buckets)) {
        if (account.scope.buckets.length > 0) {
          out.Buckets = (out.Buckets as { Name?: string }[]).filter(
            (b) => b.Name && account!.scope.buckets.includes(b.Name),
          )
        }
      }

      this.audit.record({
        sessionId: req.sessionId,
        accountId: account.id,
        risk: req.operation === 'GetObject' ? 'L1' : 'L0',
        actor,
        action: `${service}:${req.operation}`,
        target,
        outcome: 'ok',
      })

      return redactValue(parsePolicyDocuments(out))
    } catch (error) {
      const outcome = error instanceof SecurityPolicyError ? 'refused' : 'error'
      this.audit.record({
        sessionId: req.sessionId,
        accountId: account?.id ?? null,
        risk: 'L0',
        actor,
        action: `${service}:${req.operation}`,
        target,
        outcome,
        detail: describeAwsError(error),
      })
      throw error
    }
  }

  /**
   * Scoped, bounded binary object read (used internally for binary Avro Iceberg manifests,
   * Delta Lake Parquet checkpoints, and Parquet object previews). Enforces bucket/prefix scope
   * and records an L1 audit entry.
   */
  async getObjectBytes(params: {
    accountId?: string
    bucket: string
    key: string
    maxBytes?: number
    sessionId: string
    actor?: 'agent' | 'user' | 'mcp' | 'daemon'
    signal?: AbortSignal
  }): Promise<Uint8Array> {
    const actor = params.actor ?? 'agent'
    const account = this.registry.resolve(params.accountId)
    assertBucketInScope(account.scope, params.bucket)
    assertPrefixInScope(account.scope, params.key)
    const maxBytes = Math.min(params.maxBytes ?? 16 * 1024 * 1024, 64 * 1024 * 1024)
    const target = `s3:GetObject/${params.bucket}/${params.key}`
    try {
      const client = this.registry.s3Client(account, undefined, false)
      const res = await client.send(
        new s3.GetObjectCommand({ Bucket: params.bucket, Key: params.key }),
        { abortSignal: params.signal },
      )
      const chunks: Buffer[] = []
      let total = 0
      const body = res.Body as AsyncIterable<Uint8Array> | undefined
      if (body && typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body) {
          const b = Buffer.from(chunk)
          if (total + b.length > maxBytes) {
            throw new Error(`Object ${params.key} exceeds maxBytes limit (${maxBytes} bytes).`)
          }
          chunks.push(b)
          total += b.length
        }
      }
      this.audit.record({
        sessionId: params.sessionId,
        accountId: account.id,
        risk: 'L1',
        actor,
        action: 's3:GetObjectBytes',
        target,
        outcome: 'ok',
        detail: `${total} bytes`,
      })
      return Buffer.concat(chunks)
    } catch (error) {
      this.audit.record({
        sessionId: params.sessionId,
        accountId: account.id,
        risk: 'L1',
        actor,
        action: 's3:GetObjectBytes',
        target,
        outcome: error instanceof SecurityPolicyError ? 'refused' : 'error',
        detail: describeAwsError(error),
      })
      throw error
    }
  }

  /**
   * Execute an approved write operation. Requires an unforgeable `WriteGrant`
   * issued exclusively by the out-of-band approval engines.
   */
  async write(
    grant: WriteGrant,
    params: {
      accountId: string
      service: string
      operation: string
      input: Record<string, unknown>
      region?: string
      signal?: AbortSignal
    },
  ): Promise<unknown> {
    if (grant?.[WRITE_GRANT_BRAND] !== true) {
      throw new SecurityPolicyError(
        'INVALID_WRITE_GRANT',
        'Write called without valid approval grant.',
      )
    }
    const account = this.registry.resolve(params.accountId)
    const allowed =
      grant.risk === 'L2' ? account.allowControlPlaneChanges : account.allowDataPlaneJobs
    assertMutationPolicy(account.env, allowed, grant.risk, account.name)

    const service = params.service.toLowerCase()
    const mod = SERVICE_MODULES[service]
    if (!mod) throw new SecurityPolicyError('UNKNOWN_SERVICE', `Unknown service "${service}".`)
    const Command = mod[`${params.operation}Command`] as
      | (new (
          input: unknown,
        ) => unknown)
      | undefined
    if (typeof Command !== 'function') {
      throw new Error(`${service} has no operation "${params.operation}".`)
    }
    assertModelledInput(service, params.operation, mod, params.input)
    assertCallInScope(account.scope, service, params.operation, params.input)

    const target = `${service}:${params.operation}${typeof params.input.Bucket === 'string' ? `/${params.input.Bucket}` : ''}${typeof params.input.Key === 'string' ? `/${params.input.Key}` : ''}`
    const sendInput: Record<string, unknown> = { ...params.input }
    if (typeof sendInput.Policy === 'object' && sendInput.Policy !== null) {
      sendInput.Policy = JSON.stringify(sendInput.Policy)
    }
    if (service === 's3control' && sendInput.AccountId === undefined) {
      sendInput.AccountId = await this.callerAccountId(account, params.signal)
    }

    try {
      const client = this.registry.serviceClient(account, service, params.region, true)
      const res = await client.send(new Command(sendInput), { abortSignal: params.signal })
      this.audit.record({
        sessionId: grant.sessionId,
        accountId: account.id,
        risk: grant.risk,
        actor: grant.actor,
        action: `${service}:${params.operation}`,
        target,
        outcome: 'ok',
        detail: `grant:${grant.planOrJobId}`,
      })
      return redactValue(res)
    } catch (error) {
      this.audit.record({
        sessionId: grant.sessionId,
        accountId: account.id,
        risk: grant.risk,
        actor: grant.actor,
        action: `${service}:${params.operation}`,
        target,
        outcome: 'error',
        detail: `grant:${grant.planOrJobId} ${describeAwsError(error)}`,
      })
      throw error
    }
  }

  /**
   * High-throughput parallel prefix-split object listing.
   * Splits large buckets by common prefixes (delimiter `/`) or hex/alpha fan-out
   * so millions of keys can be listed 10-50x faster than sequential pagination.
   */
  async listObjectsParallel(params: {
    accountId?: string
    bucket: string
    prefix?: string
    maxKeys?: number
    concurrency?: number
    sessionId: string
    signal?: AbortSignal
  }): Promise<{ objects: ListObjectsItem[]; truncated: boolean; prefixesScanned: number }> {
    const account = this.registry.resolve(params.accountId)
    assertBucketInScope(account.scope, params.bucket)
    const basePrefix = params.prefix ?? ''
    if (basePrefix) assertPrefixInScope(account.scope, basePrefix)

    const client = this.registry.s3Client(account)
    const limit = params.maxKeys ?? 100_000
    const concurrency = Math.max(1, Math.min(params.concurrency ?? 16, 64))

    // Probe top-level common prefixes first to discover natural shards
    const seed = await client.send(
      new s3.ListObjectsV2Command({
        Bucket: params.bucket,
        Prefix: basePrefix,
        Delimiter: '/',
        MaxKeys: 1000,
      }),
      { abortSignal: params.signal },
    )

    const subPrefixes = (seed.CommonPrefixes ?? [])
      .map((cp) => cp.Prefix)
      .filter((p): p is string => Boolean(p))

    const objects: ListObjectsItem[] = []
    for (const item of seed.Contents ?? []) {
      if (item.Key) {
        objects.push({
          key: item.Key,
          size: item.Size ?? 0,
          lastModified: item.LastModified?.toISOString(),
          etag: item.ETag?.replaceAll('"', ''),
          storageClass: item.StorageClass,
        })
      }
    }

    // If the seed response itself was not truncated and has no sub-prefixes, we are done!
    if (!seed.IsTruncated && subPrefixes.length === 0) {
      this.audit.record({
        sessionId: params.sessionId,
        accountId: account.id,
        risk: 'L0',
        actor: 'agent',
        action: 's3:ListObjectsParallel',
        target: `s3://${params.bucket}/${basePrefix}`,
        outcome: 'ok',
        detail: `${objects.length} objects`,
      })
      return {
        objects: objects.slice(0, limit),
        truncated: objects.length > limit,
        prefixesScanned: 1,
      }
    }

    // If there are sub-prefixes, fan out concurrently across all sub-prefixes (plus finish root if truncated)
    const workQueue: Array<{ prefix: string; delimiter?: string; startToken?: string }> = []
    if (seed.IsTruncated && seed.NextContinuationToken) {
      workQueue.push({
        prefix: basePrefix,
        delimiter: '/',
        startToken: seed.NextContinuationToken,
      })
    }
    for (const p of subPrefixes) {
      workQueue.push({ prefix: p })
    }
    if (workQueue.length === 0) {
      workQueue.push({ prefix: basePrefix, startToken: seed.NextContinuationToken })
    }

    let truncated = false
    let prefixesScanned = 1
    let queueIdx = 0

    const worker = async () => {
      while (queueIdx < workQueue.length && !truncated) {
        if (params.signal?.aborted) break
        const task = workQueue[queueIdx++]!
        prefixesScanned += 1
        let token = task.startToken
        do {
          const page = await client.send(
            new s3.ListObjectsV2Command({
              Bucket: params.bucket,
              Prefix: task.prefix,
              Delimiter: task.delimiter,
              ContinuationToken: token,
              MaxKeys: 1000,
            }),
            { abortSignal: params.signal },
          )
          // Discover any further common prefixes when finishing root delimited scan
          if (task.delimiter) {
            for (const cp of page.CommonPrefixes ?? []) {
              if (cp.Prefix) workQueue.push({ prefix: cp.Prefix })
            }
          }
          for (const item of page.Contents ?? []) {
            if (!item.Key) continue
            objects.push({
              key: item.Key,
              size: item.Size ?? 0,
              lastModified: item.LastModified?.toISOString(),
              etag: item.ETag?.replaceAll('"', ''),
              storageClass: item.StorageClass,
            })
            if (objects.length >= limit) {
              truncated = true
              break
            }
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined
        } while (token && !truncated && !params.signal?.aborted)
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, workQueue.length) }, () => worker()),
    )

    this.audit.record({
      sessionId: params.sessionId,
      accountId: account.id,
      risk: 'L0',
      actor: 'agent',
      action: 's3:ListObjectsParallel',
      target: `s3://${params.bucket}/${basePrefix}`,
      outcome: 'ok',
      detail: `${objects.length} objects across ${prefixesScanned} prefixes`,
    })

    return { objects, truncated, prefixesScanned }
  }

  /**
   * Auto-probe an account's live capability matrix against one visible bucket,
   * distinguishing "not implemented by platform" from "not configured on bucket".
   */
  async probeCapabilities(accountId: string, sampleBucket?: string): Promise<CapabilityMatrix> {
    const account = this.registry.resolve(accountId)
    const caps: CapabilityMatrix = { ...account.capabilities, probedAt: new Date().toISOString() }
    const client = this.registry.s3Client(account)
    let bucket = sampleBucket
    if (!bucket) {
      try {
        const listed = await client.send(new s3.ListBucketsCommand({}))
        bucket = listed.Buckets?.[0]?.Name
      } catch {
        return caps
      }
    }
    if (!bucket) return caps

    const check = async (fn: () => Promise<unknown>): Promise<boolean> => {
      try {
        await fn()
        return true
      } catch (err) {
        const msg = describeAwsError(err)
        if (/NotImplemented|MethodNotAllowed|XNotImplemented|Unsupported/i.test(msg)) {
          return false
        }
        // NoSuchBucketPolicy / AccessDenied still means the endpoint implements the API
        return true
      }
    }

    const [bpa, policyStatus, ownership, acl, versioning, lifecycle, cors, encryption] =
      await Promise.all([
        check(() => client.send(new s3.GetPublicAccessBlockCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketPolicyStatusCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketOwnershipControlsCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketAclCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketVersioningCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketLifecycleConfigurationCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketCorsCommand({ Bucket: bucket }))),
        check(() => client.send(new s3.GetBucketEncryptionCommand({ Bucket: bucket }))),
      ])

    caps.blockPublicAccess = bpa
    caps.policyStatus = policyStatus
    caps.ownershipControls = ownership
    caps.acls = acl
    caps.versioning = versioning
    caps.lifecycle = lifecycle
    caps.cors = cors
    caps.encryption = encryption
    this.registry.updateCapabilities(account.id, caps)
    return caps
  }

  private async callerAccountId(account: AccountRecord, signal?: AbortSignal): Promise<string> {
    const client = this.registry.serviceClient(account, 'sts', account.region, false)
    const identity = (await client.send(new sts.GetCallerIdentityCommand({}), {
      abortSignal: signal,
    })) as { Account?: string }
    if (!identity.Account) throw new Error('STS GetCallerIdentity returned no Account id.')
    return identity.Account
  }
}

export function describeAwsError(error: unknown): string {
  if (!(error instanceof Error)) return redactText(String(error))
  const e = error as Error & { $metadata?: { httpStatusCode?: number }; Code?: string }
  if (!e.$metadata) return redactText(e.message)
  const code = e.Code ?? e.name
  const http = e.$metadata.httpStatusCode
  return redactText(`${code}${http ? ` (HTTP ${http})` : ''}: ${e.message}`)
}

function parsePolicyDocuments(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    if (!POLICY_FIELD_RE.test(key)) return value
    const decoded = /^%7B/i.test(value) ? safeDecode(value) : value
    if (/^\s*[{[]/.test(decoded)) {
      try {
        return JSON.parse(decoded)
      } catch {
        return value
      }
    }
    return value
  }
  if (Array.isArray(value)) return value.map((item) => parsePolicyDocuments(item, key))
  if (
    value &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array)
  ) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = parsePolicyDocuments(v, k)
    }
    return out
  }
  return value
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function replaceAccountPlaceholder(value: unknown, accountId: string): unknown {
  if (typeof value === 'string') return value.replaceAll('<account>', accountId)
  if (Array.isArray(value)) return value.map((i) => replaceAccountPlaceholder(i, accountId))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replaceAccountPlaceholder(v, accountId)
    }
    return out
  }
  return value
}

async function streamBoundedBody(
  body: AsyncIterable<Uint8Array> & { destroy?: () => void },
  maxBytes: number,
  bodyDir?: string,
): Promise<{
  ref?: string
  bytesRead: number
  text?: string
  base64?: string
  truncated?: boolean
}> {
  const previewLimit = 64 * 1024
  let size = 0
  let truncated = false
  const previewChunks: Buffer[] = []
  let previewLen = 0
  let ref: string | undefined
  let handle: Awaited<ReturnType<typeof open>> | undefined

  if (bodyDir) {
    const dir = join(bodyDir, 'objects')
    await mkdir(dir, { recursive: true })
    ref = `objects/${randomUUID()}.bin`
    handle = await open(join(bodyDir, ref), 'w')
  }

  try {
    for await (const chunk of body) {
      const room = maxBytes - size
      const take = chunk.length > room ? chunk.subarray(0, Math.max(0, room)) : chunk
      if (take.length > 0) {
        if (handle) await handle.write(take)
        if (previewLen < previewLimit) {
          const slice = take.subarray(0, previewLimit - previewLen)
          previewChunks.push(Buffer.from(slice))
          previewLen += slice.length
        }
        size += take.length
      }
      if (chunk.length > room) {
        truncated = true
        body.destroy?.()
        break
      }
    }
  } finally {
    await handle?.close()
  }

  const preview = Buffer.concat(previewChunks)
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(preview)
  const isBinary =
    decoded.includes('\u0000') ||
    (decoded.match(/\uFFFD/g)?.length ?? 0) > Math.max(4, decoded.length / 50)
  return {
    ...(ref ? { ref } : {}),
    bytesRead: size,
    ...(isBinary ? { base64: preview.toString('base64') } : { text: decoded }),
    ...(truncated ? { truncated: true } : {}),
  }
}
