/**
 * Official Tencent Cloud COS StorageDriver (`cos-nodejs-sdk-v5`).
 * Supports native COS regions/AppIDs, ACL, Policy, CORS, Lifecycle, Versioning,
 * Multipart uploads, Range reads, and Presigned URLs.
 */
import { PassThrough, Readable } from 'node:stream'
import COS from 'cos-nodejs-sdk-v5'
import { assertSafeExternalUrl } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import type {
  BucketGovernance,
  BucketInfo,
  CloudProvider,
  ConnectionTestResult,
  CorsRule,
  LifecycleRuleView,
  ListPage,
  MultipartUploadInfo,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  PutObjectOptions,
  StorageDriver,
} from './types.js'

function cleanEtag(etag?: string): string | undefined {
  return etag ? etag.replace(/^"+|"+$/g, '') : undefined
}

function toFiniteNumber(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string' && v.trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const COS_REGIONAL_SERVICE_HOST_RE =
  /^(?:(?:cos|cos-internal|cos-dualstack)\.[a-z0-9.-]+\.(?:myqcloud\.com|tencentcos\.cn)|(?:cn-south|cn-south-2|cn-north|cn-east|cn-southwest|sg)\.myqcloud\.com)(?::\d+)?$/i

const COS_GLOBAL_SERVICE_HOST_RE = /^service\.cos\.(?:myqcloud\.com|tencentcos\.cn)(?::\d+)?$/i

export function resolveCosDomainOptions(endpoint: string): {
  Domain?: string
  Protocol?: 'http:' | 'https:'
} {
  const trimmed = endpoint.trim()
  if (!trimmed) return {}
  const protoMatch = /^(https?):\/\//i.exec(trimmed)
  const protocol: 'http:' | 'https:' =
    protoMatch?.[1]?.toLowerCase() === 'http' ? 'http:' : 'https:'
  const hostCandidate = trimmed.replace(/^https?:\/\//i, '').split('/')[0] || ''

  // Preserve explicit COS SDK host templates such as {Bucket}.cos.custom.internal
  if (/\{\{?(?:Bucket|Region|AppId)\}\}?/i.test(hostCandidate)) {
    return { Domain: hostCandidate, Protocol: protocol }
  }

  try {
    const u = new URL(protoMatch ? trimmed : `https://${trimmed}`)
    if (COS_GLOBAL_SERVICE_HOST_RE.test(u.host)) {
      return { Protocol: u.protocol === 'http:' ? 'http:' : 'https:' }
    }
    const domain = COS_REGIONAL_SERVICE_HOST_RE.test(u.host) ? `{Bucket}.${u.host}` : u.host
    return {
      Domain: domain,
      Protocol: u.protocol === 'http:' ? 'http:' : 'https:',
    }
  } catch {
    return { Domain: hostCandidate || trimmed, Protocol: protocol }
  }
}

export class CosStorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider = 'cos'
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  private readonly cos: COS

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.region = profile.region || 'ap-guangzhou'
    this.endpoint = profile.endpoint?.trim() || undefined
    if (this.endpoint) {
      const normalized = this.endpoint.replace(/\{\{?(?:Bucket|Region|AppId)\}\}?/gi, 'placeholder')
      assertSafeExternalUrl(
        normalized.includes('://') ? normalized : `https://${normalized}`,
        'COS endpoint',
      )
    }
    this.defaultBucket = profile.defaultBucket?.trim() || undefined
    const domainOpts = this.endpoint ? resolveCosDomainOptions(this.endpoint) : {}
    this.cos = new COS({
      SecretId: profile.accessKeyId,
      SecretKey: profile.secretAccessKey,
      ...(profile.sessionToken ? { SecurityToken: profile.sessionToken } : {}),
      ...domainOpts,
    })
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        await this.cos.headBucket({ Bucket: this.defaultBucket, Region: this.region })
        return {
          ok: true,
          latencyMs: Date.now() - start,
          checkedBucket: this.defaultBucket,
          buckets: [{ name: this.defaultBucket, region: this.region }],
        }
      }
      const buckets = await this.listBuckets()
      return { ok: true, latencyMs: Date.now() - start, buckets }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      let hint: string | undefined
      if (/AccessDenied|403/i.test(msg)) {
        hint =
          '腾讯云 SecretId/SecretKey 无 GetService 权限，请填写完整 Bucket 名称（含 -AppID，如 mybucket-1250000000）。'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: this.region }]
    }
    const res = await this.cos.getService({})
    return (res.Buckets || []).map((b) => ({
      name: b.Name,
      region: b.Location || this.region,
      creationDate: b.CreationDate,
    }))
  }

  async createBucket(name: string): Promise<void> {
    await this.cos.putBucket({ Bucket: name, Region: this.region })
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const res = await this.cos.getBucket({
      Bucket: bucket,
      Region: this.region,
      Prefix: prefix || undefined,
      Delimiter: delimiter,
      Marker: opts?.cursor || undefined,
      MaxKeys: Math.min(1000, Math.max(1, opts?.maxKeys ?? 500)),
    })

    const folders: ObjectEntry[] = (res.CommonPrefixes || []).map((p) => {
      const trimmed = p.Prefix.slice(prefix.length).replace(/\/$/, '')
      return { key: p.Prefix, name: trimmed || p.Prefix, isFolder: true, size: 0 }
    })

    const objects: ObjectEntry[] = (res.Contents || [])
      .filter((o) => o.Key !== prefix)
      .map((o) => ({
        key: o.Key,
        name: o.Key.slice(prefix.length) || o.Key.split('/').pop() || o.Key,
        isFolder: o.Key.endsWith('/') && Number(o.Size) === 0,
        size: Number(o.Size || 0),
        lastModified: o.LastModified,
        storageClass: o.StorageClass || 'STANDARD',
        etag: cleanEtag(o.ETag),
      }))

    const truncated = String(res.IsTruncated) === 'true'
    const lastKey = res.Contents?.at(-1)?.Key || objects.at(-1)?.key
    return {
      bucket,
      prefix,
      folders,
      objects,
      nextCursor: truncated ? res.NextMarker || lastKey : undefined,
      truncated,
    }
  }

  async statObject(bucket: string, key: string): Promise<ObjectStat> {
    const [head, tagRes] = await Promise.all([
      this.cos.headObject({ Bucket: bucket, Region: this.region, Key: key }),
      this.cos
        .getObjectTagging({ Bucket: bucket, Region: this.region, Key: key })
        .catch(() => ({ Tags: [] })),
    ])
    const h = (head.headers || {}) as Record<string, string>
    const metadata: Record<string, string> = {}
    for (const [k, v] of Object.entries(h)) {
      if (k.toLowerCase().startsWith('x-cos-meta-')) {
        metadata[k.slice(11)] = String(v)
      }
    }
    const tags: Record<string, string> = {}
    for (const t of tagRes.Tags || []) {
      if (t.Key) tags[t.Key] = t.Value ?? ''
    }
    return {
      key,
      size: Number(h['content-length'] || 0),
      etag: cleanEtag(h.etag),
      contentType: h['content-type'],
      lastModified: h['last-modified'] ? new Date(h['last-modified']).toISOString() : undefined,
      storageClass: h['x-cos-storage-class'] || 'STANDARD',
      cacheControl: h['cache-control'],
      contentEncoding: h['content-encoding'],
      versionId: h['x-cos-version-id'],
      metadata,
      tags,
    }
  }

  async getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const res = await this.cos.getObject({
      Bucket: bucket,
      Region: this.region,
      Key: key,
      Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}`,
    })
    const buf = Buffer.isBuffer(res.Body) ? res.Body : Buffer.from(String(res.Body || ''))
    return new Uint8Array(buf)
  }

  async getObjectStream(
    bucket: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string }> {
    const head = await this.statObject(bucket, key)
    const pt = new PassThrough()
    this.cos.getObject({ Bucket: bucket, Region: this.region, Key: key, Output: pt }, (err) => {
      if (err) pt.destroy(err instanceof Error ? err : new Error(String(err)))
    })
    return { stream: pt, size: head.size, contentType: head.contentType }
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions,
  ): Promise<{ etag?: string }> {
    const res = await this.cos.putObject({
      Bucket: bucket,
      Region: this.region,
      Key: key,
      Body: body instanceof Readable ? body : Buffer.from(body),
      ...(opts?.contentLength !== undefined ? { ContentLength: opts.contentLength } : {}),
      ContentType: opts?.contentType,
      StorageClass: opts?.storageClass as never,
      CacheControl: opts?.cacheControl,
      onProgress: (p) => opts?.onProgress?.(p.loaded, p.total),
    })
    return { etag: cleanEtag(res.ETag) }
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: { storageClass?: string; metadata?: Record<string, string>; contentType?: string },
  ): Promise<{ etag?: string }> {
    // cos-nodejs-sdk-v5 getSourceParams requires canonical bucket-qualified COS host format
    // independently of any custom request Domain/Protocol configured on the client.
    const copySource = `${sourceBucket}.cos.${this.region}.myqcloud.com/${sourceKey.split('/').map(encodeURIComponent).join('/')}`
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts?.metadata || {})) {
      headers[`x-cos-meta-${k}`] = v
    }
    const replaceMeta = Boolean(opts?.metadata || opts?.contentType)
    const res = await this.cos.putObjectCopy({
      Bucket: destBucket,
      Region: this.region,
      Key: destKey,
      CopySource: copySource,
      StorageClass: opts?.storageClass as never,
      ...(opts?.contentType ? { ContentType: opts.contentType } : {}),
      ...(replaceMeta ? { MetadataDirective: 'Replaced' } : {}),
      ...(Object.keys(headers).length > 0 ? { Headers: headers } : {}),
    } as never)
    return { etag: cleanEtag(res.ETag) }
  }

  async deleteObjects(
    bucket: string,
    items: Array<{ key: string; versionId?: string }>,
  ): Promise<{ deleted: number; errors: Array<{ key: string; message: string }> }> {
    let deleted = 0
    const errors: Array<{ key: string; message: string }> = []
    for (let i = 0; i < items.length; i += 1000) {
      const batch = items.slice(i, i + 1000)
      const res = await this.cos.deleteMultipleObject({
        Bucket: bucket,
        Region: this.region,
        Objects: batch.map((b) => ({
          Key: b.key,
          ...(b.versionId ? { VersionId: b.versionId } : {}),
        })),
      })
      deleted += res.Deleted?.length ?? 0
      for (const e of res.Error || []) {
        errors.push({ key: e.Key || 'unknown', message: e.Message || e.Code || 'Delete failed' })
      }
    }
    return { deleted, errors }
  }

  async getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec = 3600,
    method: 'GET' | 'PUT' = 'GET',
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      this.cos.getObjectUrl(
        {
          Bucket: bucket,
          Region: this.region,
          Key: key,
          Method: method,
          Expires: Math.max(60, Math.min(7 * 86400, expiresInSec)),
          Sign: true,
        },
        (err, data) => {
          if (err) reject(err)
          else resolve(data.Url)
        },
      )
    })
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; maxKeys?: number },
  ): Promise<ObjectVersion[]> {
    try {
      const res = (await (this.cos as any).listObjectVersions({
        Bucket: bucket,
        Region: this.region,
        Prefix: opts?.prefix || undefined,
        MaxKeys: String(Math.min(1000, opts?.maxKeys ?? 500)),
      })) as {
        Versions?: Array<{
          Key: string
          VersionId: string
          IsLatest: string | boolean
          Size?: string | number
          LastModified: string
          ETag?: string
          StorageClass?: string
        }>
        DeleteMarkers?: Array<{
          Key: string
          VersionId: string
          IsLatest: string | boolean
          LastModified: string
        }>
      }
      const out: ObjectVersion[] = []
      for (const v of res.Versions || []) {
        out.push({
          key: v.Key,
          versionId: v.VersionId,
          isLatest: String(v.IsLatest) === 'true',
          isDeleteMarker: false,
          size: Number(v.Size || 0),
          lastModified: v.LastModified,
          etag: cleanEtag(v.ETag),
          storageClass: v.StorageClass,
        })
      }
      for (const d of res.DeleteMarkers || []) {
        out.push({
          key: d.Key,
          versionId: d.VersionId,
          isLatest: String(d.IsLatest) === 'true',
          isDeleteMarker: true,
          size: 0,
          lastModified: d.LastModified,
        })
      }
      return out.sort(
        (a, b) =>
          b.lastModified.localeCompare(a.lastModified) || Number(b.isLatest) - Number(a.isLatest),
      )
    } catch {
      return []
    }
  }

  async listMultipartUploads(bucket: string, maxUploads = 200): Promise<MultipartUploadInfo[]> {
    try {
      const res = (await (this.cos as any).multipartList({
        Bucket: bucket,
        Region: this.region,
        Prefix: '',
        Delimiter: '',
        MaxUploads: maxUploads,
      })) as { Upload?: Array<{ Key: string; UploadId: string; Initiated?: string }> }
      return (res.Upload || []).map((u) => ({
        key: u.Key,
        uploadId: u.UploadId,
        initiated: u.Initiated,
      }))
    } catch {
      return []
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    await this.cos.multipartAbort({
      Bucket: bucket,
      Region: this.region,
      Key: key,
      UploadId: uploadId,
    })
  }

  async setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void> {
    await this.cos.putObjectTagging({
      Bucket: bucket,
      Region: this.region,
      Key: key,
      Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
    })
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const p = { Bucket: bucket, Region: this.region }
    const cosAny = this.cos as any
    const unreadable = new Set<NonNullable<BucketGovernance['unreadableSections']>[number]>()
    const isCosNotConfigured = (err: unknown): boolean => {
      const e = err as { statusCode?: number; code?: string; error?: { Code?: string } }
      const code = String(e?.code || e?.error?.Code || '')
      if (code === 'NoSuchBucket') return false
      return (
        e?.statusCode === 404 ||
        /^NoSuch(CORSConfiguration|LifecycleConfiguration|BucketPolicy|ServerSideEncryptionConfiguration|EncryptionConfiguration)/i.test(
          code,
        )
      )
    }
    const isCosForbidden = (err: unknown): boolean => {
      const e = err as { statusCode?: number; code?: string; error?: { Code?: string } }
      const code = String(e?.code || e?.error?.Code || '')
      return e?.statusCode === 403 || code === 'AccessDenied' || code === 'Forbidden'
    }
    const readSection = (
      section: NonNullable<BucketGovernance['unreadableSections']>[number],
      pr: Promise<any>,
    ): Promise<any> =>
      pr.catch((err) => {
        if (isCosNotConfigured(err)) return null
        if (isCosForbidden(err)) {
          unreadable.add(section)
          return null
        }
        throw err
      })

    const [acl, pol, cors, lc, ver, enc, mpu] = await Promise.all([
      readSection('acl', cosAny.getBucketAcl(p)).catch(() => null),
      readSection('policy', cosAny.getBucketPolicy(p)).catch(() => null),
      readSection('cors', cosAny.getBucketCors(p)),
      readSection('lifecycle', cosAny.getBucketLifecycle(p)),
      readSection('versioning', cosAny.getBucketVersioning(p)),
      readSection('encryption', cosAny.getBucketEncryption(p)).catch(() => null),
      this.listMultipartUploads(bucket, 200),
    ])

    let parsedPolicy: Record<string, unknown> | null = null
    if (pol?.Policy) {
      try {
        parsedPolicy =
          typeof pol.Policy === 'string'
            ? (JSON.parse(pol.Policy) as Record<string, unknown>)
            : (pol.Policy as Record<string, unknown>)
      } catch {
        parsedPolicy = null
      }
    }

    const toArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []

    const corsRules: CorsRule[] = ((cors?.CORSRules || []) as Array<Record<string, any>>).map(
      (c) => {
        const headers = toArr(c.AllowedHeaders ?? c.AllowedHeader)
        const expose = toArr(c.ExposeHeaders ?? c.ExposeHeader)
        return {
          id: c.ID,
          allowedOrigins: toArr(c.AllowedOrigins ?? c.AllowedOrigin),
          allowedMethods: toArr(c.AllowedMethods ?? c.AllowedMethod),
          allowedHeaders: headers.length > 0 ? headers : undefined,
          exposeHeaders: expose.length > 0 ? expose : undefined,
          maxAgeSeconds: toFiniteNumber(c.MaxAgeSeconds),
        }
      },
    )

    const lifecycleRules = parseCosLifecycleRules((lc?.Rules || []) as Array<Record<string, any>>)
    const encAlgo = unreadable.has('encryption') ? 'Unknown' : parseCosEncryptionAlgorithm(enc)
    const verStatus = ver?.VersioningConfiguration?.Status ?? ver?.Status

    return {
      bucket,
      provider: 'cos',
      region: this.region,
      versioning: unreadable.has('versioning')
        ? 'Unknown'
        : verStatus === 'Enabled'
          ? 'Enabled'
          : verStatus === 'Suspended'
            ? 'Suspended'
            : 'Disabled',
      encryption: encAlgo,
      acl: acl?.ACL || 'private',
      policy: parsedPolicy,
      lifecycleRules,
      corsRules,
      incompleteMultiparts: mpu,
      ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    }
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    if (rules.length === 0) {
      await this.cos.deleteBucketCors({ Bucket: bucket, Region: this.region })
      return
    }
    await this.cos.putBucketCors({
      Bucket: bucket,
      Region: this.region,
      CORSRules: rules.map((r) => ({
        ID: r.id,
        AllowedOrigin: r.allowedOrigins,
        AllowedMethod: r.allowedMethods,
        AllowedHeader: r.allowedHeaders,
        ExposeHeader: r.exposeHeaders,
        MaxAgeSeconds: r.maxAgeSeconds,
      })),
    })
  }
}

export function parseCosLifecycleRules(rawRules: Array<Record<string, any>>): LifecycleRuleView[] {
  return rawRules.map((r, idx) => {
    const rawTrans = r.Transitions ?? r.Transition
    const transList = Array.isArray(rawTrans) ? rawTrans : rawTrans ? [rawTrans] : []
    const transitions = transList
      .map((t: Record<string, unknown>) => ({
        days: toFiniteNumber(t.Days ?? t.days),
        storageClass: String(t.StorageClass ?? t.storageClass ?? ''),
      }))
      .filter((t) => Boolean(t.storageClass))
    const filter = r.Filter as Record<string, any> | undefined
    const filterAnd = filter?.And as Record<string, any> | undefined
    const prefix = String(filter?.Prefix ?? filterAnd?.Prefix ?? r.Prefix ?? '')
    const minObjectSizeBytes =
      toFiniteNumber(filter?.ObjectSizeGreaterThan) ??
      toFiniteNumber(filterAnd?.ObjectSizeGreaterThan)
    const expirationDays = toFiniteNumber(r.Expiration?.Days)
    const noncurrentExpirationDays = toFiniteNumber(r.NoncurrentVersionExpiration?.NoncurrentDays)
    const abortIncompleteMultipartDays = toFiniteNumber(
      r.AbortIncompleteMultipartUpload?.DaysAfterInitiation,
    )
    return {
      id: String(r.ID || `rule-${idx + 1}`),
      status: r.Status === 'Enabled' ? 'Enabled' : 'Disabled',
      prefix,
      ...(minObjectSizeBytes !== undefined ? { minObjectSizeBytes } : {}),
      ...(transitions.length > 0 ? { transitions } : {}),
      ...(expirationDays !== undefined ? { expirationDays } : {}),
      ...(noncurrentExpirationDays !== undefined ? { noncurrentExpirationDays } : {}),
      ...(abortIncompleteMultipartDays !== undefined ? { abortIncompleteMultipartDays } : {}),
      raw: r,
    }
  })
}

export function parseCosEncryptionAlgorithm(enc: Record<string, any> | null | undefined): string {
  if (!enc || typeof enc !== 'object') return 'None'
  const firstOf = (v: unknown): Record<string, any> | undefined =>
    Array.isArray(v)
      ? (v[0] as Record<string, any> | undefined)
      : v && typeof v === 'object'
        ? (v as Record<string, any>)
        : undefined
  const candidates = [
    firstOf(enc.EncryptionConfiguration?.Rules),
    firstOf(enc.EncryptionConfiguration?.Rule),
    firstOf(enc.ServerSideEncryptionConfiguration?.Rules),
    firstOf(enc.ServerSideEncryptionConfiguration?.Rule),
    firstOf(enc.Rules),
    firstOf(enc.Rule),
  ]
  for (const rule of candidates) {
    const algo = rule?.ApplyServerSideEncryptionByDefault?.SSEAlgorithm
    if (typeof algo === 'string' && algo) return algo
  }
  return 'None'
}
