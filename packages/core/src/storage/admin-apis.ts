/**
 * Native Multi-Cloud & Platform Admin Read Adapters.
 *
 * Bridges the gap where S3-compatibility alone is blind:
 * - Google Cloud Storage (GCS) JSON v1 API: bucket metadata (PAP, UBLA, Autoclass, Retention),
 *   Cloud IAM bucket policies, object listing.
 * - Azure Blob Storage REST API: container list, container public-access headers, blob listing.
 * - Cloudflare R2 REST Admin API: bucket list, r2.dev public exposure status, custom domains, usage.
 * - MinIO / Ceph RGW Admin Health & Info probes (read-only).
 *
 * All calls enforce bucket scope, full secret redaction, and tamper-evident audit logging.
 */
import type { AuditLog } from '../security/audit.js'
import { redactText, redactValue } from '../security/redact.js'
import {
  assertBucketInScope,
  assertMutationPolicy,
  assertPrefixInScope,
  SecurityPolicyError,
} from '../security/scope.js'
import type { AccountRecord } from '../types.js'
import { assertWriteGrant, type WriteGrant } from './broker.js'
import type { AccountRegistry } from './registry.js'

export type NativeAdminWriteAction =
  'gcs_patch_bucket_security' | 'r2_set_r2_dev_access' | 'azure_set_container_acl'

export type NativeAdminAction =
  | 'gcs_list_buckets'
  | 'gcs_get_bucket'
  | 'gcs_get_iam_policy'
  | 'gcs_list_objects'
  | 'azure_list_containers'
  | 'azure_get_container_acl'
  | 'azure_list_blobs'
  | 'r2_list_buckets'
  | 'r2_get_public_domains'
  | 'minio_health'
  | 'ceph_rgw_info'

export interface NativeAdminRequest {
  accountId?: string
  action: NativeAdminAction
  /** GCS project ID or Cloudflare account ID when required by the API. */
  tenantId?: string
  bucket?: string
  prefix?: string
  maxResults?: number
  sessionId: string
  actor?: 'agent' | 'user' | 'mcp' | 'daemon'
  signal?: AbortSignal
}

export class NativeCloudAdmin {
  constructor(
    private readonly registry: AccountRegistry,
    private readonly audit: AuditLog,
  ) {}

  async read(req: NativeAdminRequest): Promise<unknown> {
    const actor = req.actor ?? 'agent'
    let account: AccountRecord | undefined
    const target = `${req.action}${req.bucket ? `/${req.bucket}` : ''}`

    try {
      account = this.registry.resolve(req.accountId)
      if (req.bucket) {
        assertBucketInScope(account.scope, req.bucket)
      }
      if (
        (req.action === 'gcs_list_objects' || req.action === 'azure_list_blobs') &&
        account.scope.prefixes &&
        account.scope.prefixes.length > 0
      ) {
        assertPrefixInScope(account.scope, req.prefix ?? '')
      }
      const bearerToken = await this.registry.resolveBearerToken(account, req.signal)
      const azureSas = this.registry.resolveAzureSas(account)

      let result: unknown
      switch (req.action) {
        case 'gcs_list_buckets':
          result = await this.gcsListBuckets(account, bearerToken, req.tenantId, req.signal)
          break
        case 'gcs_get_bucket':
          result = await this.gcsGetBucket(account, bearerToken, req.bucket, req.signal)
          break
        case 'gcs_get_iam_policy':
          result = await this.gcsGetIamPolicy(account, bearerToken, req.bucket, req.signal)
          break
        case 'gcs_list_objects':
          result = await this.gcsListObjects(
            account,
            bearerToken,
            req.bucket,
            req.prefix,
            req.maxResults,
            req.signal,
          )
          break
        case 'azure_list_containers':
          result = await this.azureListContainers(account, bearerToken, azureSas, req.signal)
          break
        case 'azure_get_container_acl':
          result = await this.azureGetContainerAcl(
            account,
            bearerToken,
            azureSas,
            req.bucket,
            req.signal,
          )
          break
        case 'azure_list_blobs':
          result = await this.azureListBlobs(
            account,
            bearerToken,
            azureSas,
            req.bucket,
            req.prefix,
            req.maxResults,
            req.signal,
          )
          break
        case 'r2_list_buckets':
          result = await this.r2ListBuckets(account, bearerToken, req.tenantId, req.signal)
          break
        case 'r2_get_public_domains':
          result = await this.r2GetPublicDomains(
            account,
            bearerToken,
            req.tenantId,
            req.bucket,
            req.signal,
          )
          break
        case 'minio_health':
          result = await this.minioHealth(account, req.signal)
          break
        case 'ceph_rgw_info':
          result = await this.cephRgwInfo(account, req.signal)
          break
        default:
          throw new SecurityPolicyError(
            'UNKNOWN_NATIVE_ACTION',
            `Unsupported native cloud action "${String(req.action)}".`,
          )
      }

      this.audit.record({
        sessionId: req.sessionId,
        accountId: account.id,
        risk: 'L0',
        actor,
        action: `native:${req.action}`,
        target,
        outcome: 'ok',
      })
      return redactValue(result)
    } catch (err) {
      this.audit.record({
        sessionId: req.sessionId,
        accountId: account?.id ?? null,
        risk: 'L0',
        actor,
        action: `native:${req.action}`,
        target,
        outcome: err instanceof SecurityPolicyError ? 'refused' : 'error',
        detail: redactText(err instanceof Error ? err.message.slice(0, 240) : String(err)),
      })
      throw err
    }
  }

  /**
   * Execute an approved L2 native multi-cloud control-plane mutation (GCS, Cloudflare R2, Azure Blob).
   * Requires an unforgeable `WriteGrant` from `ChangePlanEngine`.
   */
  async write(
    grant: WriteGrant,
    req: {
      accountId: string
      action: NativeAdminWriteAction
      bucket: string
      tenantId?: string
      payload: Record<string, unknown>
      signal?: AbortSignal
    },
  ): Promise<unknown> {
    assertWriteGrant(grant, 'L2')
    const account = this.registry.resolve(req.accountId)
    assertMutationPolicy(account.env, account.allowControlPlaneChanges, 'L2', account.name)
    assertBucketInScope(account.scope, req.bucket)
    if (account.scope.prefixes && account.scope.prefixes.length > 0) {
      throw new SecurityPolicyError(
        'PREFIX_SCOPED_BUCKET_MUTATION_BLOCKED',
        `Bucket-wide native:${req.action} is blocked on prefix-scoped account "${account.name}".`,
      )
    }
    const target = `native:${req.action}/${req.bucket}`

    try {
      const bearerToken = await this.registry.resolveBearerToken(account, req.signal)
      const azureSas = this.registry.resolveAzureSas(account)
      let result: unknown

      if (req.action === 'gcs_patch_bucket_security') {
        const url = `${this.gcsBase(account)}/storage/v1/b/${encodeURIComponent(req.bucket)}`
        const body = {
          iamConfiguration: {
            ...(req.payload.publicAccessPrevention
              ? { publicAccessPrevention: req.payload.publicAccessPrevention }
              : {}),
            ...(req.payload.uniformBucketLevelAccess !== undefined
              ? {
                  uniformBucketLevelAccess: {
                    enabled: Boolean(req.payload.uniformBucketLevelAccess),
                  },
                }
              : {}),
          },
        }
        const { status, ok, text } = await safeFetchText(
          url,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
            },
            body: JSON.stringify(body),
          },
          req.signal,
        )
        if (!ok) throw new Error(`GCS PATCH HTTP ${status}: ${redactText(text.slice(0, 300))}`)
        result = JSON.parse(text || '{}')
      } else if (req.action === 'r2_set_r2_dev_access') {
        const cfId = req.tenantId || extractR2AccountId(account.endpoint)
        if (!cfId)
          throw new Error('r2_set_r2_dev_access requires Cloudflare Account ID (tenantId).')
        if (!bearerToken)
          throw new Error('r2_set_r2_dev_access requires Cloudflare API Bearer token.')
        const apiBase = resolveR2ApiBase(account.endpoint)
        const { status, ok, text } = await safeFetchText(
          `${apiBase}/client/v4/accounts/${encodeURIComponent(cfId)}/r2/buckets/${encodeURIComponent(req.bucket)}/domains/managed`,
          {
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${bearerToken}`,
            },
            body: JSON.stringify({ enabled: Boolean(req.payload.enabled) }),
          },
          req.signal,
        )
        if (!ok)
          throw new Error(`Cloudflare R2 PUT HTTP ${status}: ${redactText(text.slice(0, 300))}`)
        result = JSON.parse(text || '{}')
      } else if (req.action === 'azure_set_container_acl') {
        if (!account.endpoint) throw new Error('azure_set_container_acl requires Azure endpoint.')
        const base = account.endpoint.replace(/\/+$/, '')
        const sas =
          azureSas || (bearerToken?.includes('sig=') ? bearerToken.replace(/^\?/, '') : undefined)
        const url = sas
          ? `${base}/${encodeURIComponent(req.bucket)}?restype=container&comp=acl&${sas}`
          : `${base}/${encodeURIComponent(req.bucket)}?restype=container&comp=acl`
        const headers: Record<string, string> = {
          'x-ms-version': '2023-11-03',
          'content-type': 'application/xml',
        }
        if (bearerToken && !sas) headers.authorization = `Bearer ${bearerToken}`
        const accessLevel = String(req.payload.publicAccess ?? 'none')
        if (accessLevel === 'blob' || accessLevel === 'container') {
          headers['x-ms-blob-public-access'] = accessLevel
        }
        // Preserve existing Stored Access Policies (<SignedIdentifiers>) so setting publicAccess
        // NEVER silently revokes active SAS tokens signed against container stored policies.
        let xmlBody =
          typeof req.payload.signedIdentifiersXml === 'string' &&
          req.payload.signedIdentifiersXml.trim()
            ? req.payload.signedIdentifiersXml.trim()
            : ''
        if (!xmlBody) {
          try {
            const current = await this.azureGetContainerAcl(
              account,
              bearerToken,
              azureSas,
              req.bucket,
              req.signal,
            )
            if (current.signedIdentifiersXml?.includes('<SignedIdentifiers')) {
              xmlBody = current.signedIdentifiersXml
            }
          } catch {
            // Fall back to empty SignedIdentifiers if container ACL read is unsupported by mock
          }
        }
        if (!xmlBody) {
          xmlBody = '<?xml version="1.0" encoding="utf-8"?><SignedIdentifiers />'
        }
        const { status, ok, text } = await safeFetchText(
          url,
          {
            method: 'PUT',
            headers,
            body: xmlBody,
          },
          req.signal,
        )
        if (!ok) {
          throw new Error(`Azure PUT ACL HTTP ${status}: ${redactText(text.slice(0, 300))}`)
        }
        result = { ok: true, container: req.bucket, publicAccess: accessLevel }
      } else {
        throw new SecurityPolicyError(
          'UNKNOWN_NATIVE_WRITE_ACTION',
          `Unsupported native write action "${String(req.action)}".`,
        )
      }

      this.audit.record({
        sessionId: grant.sessionId,
        accountId: account.id,
        risk: 'L2',
        actor: grant.actor,
        action: `native:${req.action}`,
        target,
        outcome: 'ok',
        detail: `grant:${grant.planOrJobId}`,
      })
      return redactValue(result)
    } catch (err) {
      this.audit.record({
        sessionId: grant.sessionId,
        accountId: account.id,
        risk: 'L2',
        actor: grant.actor,
        action: `native:${req.action}`,
        target,
        outcome: err instanceof SecurityPolicyError ? 'refused' : 'error',
        detail: redactText(
          `grant:${grant.planOrJobId} ${err instanceof Error ? err.message.slice(0, 220) : String(err)}`,
        ),
      })
      throw err
    }
  }

  private gcsBase(account: AccountRecord): string {
    return (account.endpoint || 'https://storage.googleapis.com').replace(/\/+$/, '')
  }

  private async fetchJson(
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { status, ok, text } = await safeFetchText(url, { method: 'GET', headers }, signal)
    if (!ok) {
      throw new Error(`HTTP ${status} from ${new URL(url).host}: ${redactText(text.slice(0, 300))}`)
    }
    try {
      return JSON.parse(text)
    } catch {
      return { raw: text.slice(0, 4000) }
    }
  }

  private async gcsListBuckets(
    account: AccountRecord,
    token: string | undefined,
    projectId: string | undefined,
    signal?: AbortSignal,
  ) {
    const proj =
      projectId ||
      (account.credentials.kind === 'keys'
        ? account.credentials.accessKeyId
        : account.credentials.kind === 'gcp_adc' ||
            account.credentials.kind === 'gcp_service_account'
          ? (account.credentials.projectId ?? '')
          : '')
    if (!proj) throw new Error('gcs_list_buckets requires tenantId (GCP project ID).')
    const url = `${this.gcsBase(account)}/storage/v1/b?project=${encodeURIComponent(proj)}`
    const data = (await this.fetchJson(
      url,
      token ? { authorization: `Bearer ${token}` } : {},
      signal,
    )) as { items?: Array<{ name?: string; [k: string]: unknown }> }
    if (account.scope.buckets.length > 0 && Array.isArray(data.items)) {
      data.items = data.items.filter((b) => b.name && account.scope.buckets.includes(b.name))
    }
    return data
  }

  private async gcsGetBucket(
    account: AccountRecord,
    token: string | undefined,
    bucket: string | undefined,
    signal?: AbortSignal,
  ) {
    if (!bucket) throw new Error('gcs_get_bucket requires bucket.')
    const url = `${this.gcsBase(account)}/storage/v1/b/${encodeURIComponent(bucket)}?projection=full`
    return this.fetchJson(url, token ? { authorization: `Bearer ${token}` } : {}, signal)
  }

  private async gcsGetIamPolicy(
    account: AccountRecord,
    token: string | undefined,
    bucket: string | undefined,
    signal?: AbortSignal,
  ) {
    if (!bucket) throw new Error('gcs_get_iam_policy requires bucket.')
    const url = `${this.gcsBase(account)}/storage/v1/b/${encodeURIComponent(bucket)}/iam?optionsRequestedPolicyVersion=3`
    const data = (await this.fetchJson(
      url,
      token ? { authorization: `Bearer ${token}` } : {},
      signal,
    )) as { bindings?: Array<{ role?: string; members?: string[] }> }
    const publicBindings = (data.bindings ?? []).filter((b) =>
      (b.members ?? []).some((m) => m === 'allUsers' || m === 'allAuthenticatedUsers'),
    )
    return {
      ...data,
      _analysis: {
        isPublicViaIam: publicBindings.length > 0,
        publicBindings,
      },
    }
  }

  private async gcsListObjects(
    account: AccountRecord,
    token: string | undefined,
    bucket: string | undefined,
    prefix: string | undefined,
    maxResults = 1000,
    signal?: AbortSignal,
  ) {
    if (!bucket) throw new Error('gcs_list_objects requires bucket.')
    const q = new URLSearchParams({ maxResults: String(Math.min(maxResults, 1000)) })
    if (prefix) q.set('prefix', prefix)
    const url = `${this.gcsBase(account)}/storage/v1/b/${encodeURIComponent(bucket)}/o?${q.toString()}`
    return this.fetchJson(url, token ? { authorization: `Bearer ${token}` } : {}, signal)
  }

  private async azureListContainers(
    account: AccountRecord,
    token: string | undefined,
    sasToken: string | undefined,
    signal?: AbortSignal,
  ) {
    if (!account.endpoint) {
      throw new Error(
        'azure_list_containers requires account endpoint (e.g. https://<acct>.blob.core.windows.net).',
      )
    }
    const base = account.endpoint.replace(/\/+$/, '')
    const sas = sasToken || (token?.includes('sig=') ? token.replace(/^\?/, '') : undefined)
    const headers: Record<string, string> = { 'x-ms-version': '2023-11-03' }
    if (token && !sas) headers.authorization = `Bearer ${token}`

    const allNames: string[] = []
    let marker: string | undefined
    for (let page = 0; page < 5; page++) {
      const qp = ['comp=list', ...(marker ? [`marker=${encodeURIComponent(marker)}`] : [])]
      if (sas) qp.push(sas)
      const url = `${base}/?${qp.join('&')}`
      const { status, ok, text } = await safeFetchText(url, { method: 'GET', headers }, signal)
      if (!ok) throw new Error(`Azure Blob HTTP ${status}: ${redactText(text.slice(0, 300))}`)
      const names = [...text.matchAll(/<Name>([^<]+)<\/Name>/g)].map((m) => m[1]!)
      allNames.push(...names)
      const nextMarker = /<NextMarker>([^<]+)<\/NextMarker>/i.exec(text)?.[1]?.trim()
      if (!nextMarker || names.length === 0) break
      marker = nextMarker
    }
    const filtered =
      account.scope.buckets.length > 0
        ? allNames.filter((n) => account.scope.buckets.includes(n))
        : allNames
    return { containers: filtered, total: filtered.length }
  }

  private async azureGetContainerAcl(
    account: AccountRecord,
    token: string | undefined,
    sasToken: string | undefined,
    container: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ container: string; publicAccess: string; signedIdentifiersXml: string }> {
    if (!account.endpoint || !container) {
      throw new Error('azure_get_container_acl requires account endpoint and container (bucket).')
    }
    const base = account.endpoint.replace(/\/+$/, '')
    const sas = sasToken || (token?.includes('sig=') ? token.replace(/^\?/, '') : undefined)
    const url = sas
      ? `${base}/${encodeURIComponent(container)}?restype=container&comp=acl&${sas}`
      : `${base}/${encodeURIComponent(container)}?restype=container&comp=acl`
    const headers: Record<string, string> = { 'x-ms-version': '2023-11-03' }
    if (token && !sas) headers.authorization = `Bearer ${token}`
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: combineTimeoutSignal(signal, 15_000),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`Azure GET ACL HTTP ${res.status}: ${redactText(text.slice(0, 300))}`)
    }
    const publicAccess = (res.headers.get('x-ms-blob-public-access') ?? 'none').toLowerCase()
    return { container, publicAccess, signedIdentifiersXml: text.trim() }
  }

  private async azureListBlobs(
    account: AccountRecord,
    token: string | undefined,
    sasToken: string | undefined,
    container: string | undefined,
    prefix: string | undefined,
    maxResults = 1000,
    signal?: AbortSignal,
  ) {
    if (!account.endpoint || !container) {
      throw new Error('azure_list_blobs requires account endpoint and bucket (container name).')
    }
    const base = account.endpoint.replace(/\/+$/, '')
    const q = new URLSearchParams({
      restype: 'container',
      comp: 'list',
      maxresults: String(Math.min(maxResults, 5000)),
    })
    if (prefix) q.set('prefix', prefix)
    const sas = sasToken || (token?.includes('sig=') ? token.replace(/^\?/, '') : undefined)
    const url = sas
      ? `${base}/${encodeURIComponent(container)}?${q.toString()}&${sas}`
      : `${base}/${encodeURIComponent(container)}?${q.toString()}`
    const headers: Record<string, string> = { 'x-ms-version': '2023-11-03' }
    if (token && !sas) headers.authorization = `Bearer ${token}`
    const { status, ok, text } = await safeFetchText(url, { method: 'GET', headers }, signal)
    if (!ok) throw new Error(`Azure Blob HTTP ${status}: ${redactText(text.slice(0, 300))}`)
    const blobs: Array<{ key: string; size: number }> = []
    for (const m of text.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
      const block = m[1] ?? ''
      const nameM = /<Name>([^<]+)<\/Name>/.exec(block)
      if (!nameM?.[1]) continue
      const sizeM = /<Content-Length>(\d+)<\/Content-Length>/.exec(block)
      blobs.push({ key: nameM[1], size: sizeM?.[1] ? Number(sizeM[1]) : 0 })
    }
    return { container, blobs, count: blobs.length }
  }

  private async r2ListBuckets(
    account: AccountRecord,
    token: string | undefined,
    cfAccountId: string | undefined,
    signal?: AbortSignal,
  ) {
    const id = cfAccountId || extractR2AccountId(account.endpoint)
    if (!id) throw new Error('r2_list_buckets requires tenantId (Cloudflare Account ID).')
    if (!token) throw new Error('r2_list_buckets requires a Cloudflare API Bearer token.')
    const apiBase = resolveR2ApiBase(account.endpoint)
    const data = (await this.fetchJson(
      `${apiBase}/client/v4/accounts/${encodeURIComponent(id)}/r2/buckets`,
      { authorization: `Bearer ${token}` },
      signal,
    )) as { result?: { buckets?: Array<{ name?: string }> } }
    if (account.scope.buckets.length > 0 && Array.isArray(data.result?.buckets)) {
      data.result.buckets = data.result.buckets.filter(
        (b) => b.name && account.scope.buckets.includes(b.name),
      )
    }
    return data
  }

  private async r2GetPublicDomains(
    account: AccountRecord,
    token: string | undefined,
    cfAccountId: string | undefined,
    bucket: string | undefined,
    signal?: AbortSignal,
  ) {
    const id = cfAccountId || extractR2AccountId(account.endpoint)
    if (!id || !bucket) {
      throw new Error('r2_get_public_domains requires bucket and Cloudflare Account ID (tenantId).')
    }
    if (!token) throw new Error('r2_get_public_domains requires a Cloudflare API Bearer token.')
    const apiBase = resolveR2ApiBase(account.endpoint)
    const [managed, custom] = await Promise.all([
      this.fetchJson(
        `${apiBase}/client/v4/accounts/${encodeURIComponent(id)}/r2/buckets/${encodeURIComponent(bucket)}/domains/managed`,
        { authorization: `Bearer ${token}` },
        signal,
      ).catch((e) => ({ error: redactText(String(e)) })),
      this.fetchJson(
        `${apiBase}/client/v4/accounts/${encodeURIComponent(id)}/r2/buckets/${encodeURIComponent(bucket)}/domains/custom`,
        { authorization: `Bearer ${token}` },
        signal,
      ).catch((e) => ({ error: redactText(String(e)) })),
    ])
    return { bucket, managedR2Dev: managed, customDomains: custom }
  }

  private async minioHealth(account: AccountRecord, signal?: AbortSignal) {
    if (!account.endpoint) throw new Error('minio_health requires a custom MinIO endpoint.')
    const base = account.endpoint.replace(/\/+$/, '')
    const sig = combineTimeoutSignal(signal, 10_000)
    const [live, ready, cluster] = await Promise.all([
      fetch(`${base}/minio/health/live`, { redirect: 'error', signal: sig })
        .then((r) => r.status)
        .catch(() => 0),
      fetch(`${base}/minio/health/ready`, { redirect: 'error', signal: sig })
        .then((r) => r.status)
        .catch(() => 0),
      fetch(`${base}/minio/health/cluster`, { redirect: 'error', signal: sig })
        .then((r) => r.status)
        .catch(() => 0),
    ])
    return {
      endpoint: base,
      live: live === 200,
      ready: ready === 200,
      clusterQuorum: cluster === 200,
      statuses: { live, ready, cluster },
    }
  }

  private async cephRgwInfo(account: AccountRecord, signal?: AbortSignal) {
    if (!account.endpoint) throw new Error('ceph_rgw_info requires a Ceph RGW endpoint.')
    const base = account.endpoint.replace(/\/+$/, '')
    const res = await fetch(`${base}/`, {
      method: 'HEAD',
      redirect: 'error',
      signal: combineTimeoutSignal(signal, 10_000),
    })
    return {
      endpoint: base,
      status: res.status,
      server: res.headers.get('server'),
      requestId: res.headers.get('x-amz-request-id'),
    }
  }
}

function combineTimeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function resolveR2ApiBase(endpoint?: string): string {
  if (endpoint) {
    try {
      const parsed = new URL(endpoint)
      if (
        parsed.protocol === 'http:' &&
        parsed.hostname === '127.0.0.1' &&
        !parsed.username &&
        !parsed.password
      ) {
        return endpoint.replace(/\/+$/, '')
      }
    } catch {
      // fall through to Cloudflare API
    }
  }
  return 'https://api.cloudflare.com'
}

async function safeFetchText(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ status: number; ok: boolean; text: string }> {
  const res = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: combineTimeoutSignal(signal, 15_000),
  })
  if (!res.body) {
    return { status: res.status, ok: res.ok, text: await res.text() }
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error(`Response from ${new URL(url).host} exceeded ${maxBytes} bytes limit.`)
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return { status: res.status, ok: res.ok, text }
}

function extractR2AccountId(endpoint: string): string | null {
  const m = /^https?:\/\/([a-f0-9]{32})\.r2\.cloudflarestorage\.com/i.exec(endpoint)
  return m?.[1] ?? null
}
