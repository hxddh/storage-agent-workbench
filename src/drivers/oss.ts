/**
 * Official Alibaba Cloud OSS StorageDriver (`ali-oss`).
 * Supports native OSS regions, endpoints, RAM/STS tokens, Referer (防盗链), ACL,
 * Bucket Policy, CORS, Lifecycle, Encryption, Versioning, Range reads, and Multipart uploads.
 */
import { Readable } from 'node:stream'
import OSS from 'ali-oss'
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
  NativeBucketStat,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  PutObjectOptions,
  RefererConfig,
  StorageDriver,
} from './types.js'

function normalizeOssRegion(region?: string): string {
  const r = (region || 'oss-cn-hangzhou').trim()
  return r.startsWith('oss-') ? r : `oss-${r}`
}

function cleanEtag(etag?: string): string | undefined {
  return etag ? etag.replace(/^"+|"+$/g, '') : undefined
}

function toFiniteNumber(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string' && v.trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export class OssStorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider = 'oss'
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  private readonly profile: StorageProfile

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.region = normalizeOssRegion(profile.region)
    this.endpoint = profile.endpoint?.trim() || undefined
    if (this.endpoint) {
      assertSafeExternalUrl(
        this.endpoint.includes('://') ? this.endpoint : `https://${this.endpoint}`,
        'OSS endpoint',
      )
    }
    this.defaultBucket = profile.defaultBucket?.trim() || undefined
    this.profile = profile
  }

  private clientFor(bucket?: string): OSS {
    return new OSS({
      region: this.region,
      ...(this.endpoint ? { endpoint: this.endpoint } : {}),
      accessKeyId: this.profile.accessKeyId,
      accessKeySecret: this.profile.secretAccessKey,
      ...(this.profile.sessionToken ? { stsToken: this.profile.sessionToken } : {}),
      ...(bucket ? { bucket } : {}),
      secure: !this.endpoint?.startsWith('http://'),
      timeout: 60_000,
    })
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        const c = this.clientFor(this.defaultBucket)
        await c.getBucketInfo(this.defaultBucket)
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
      if (/InvalidAccessKeyId|SignatureDoesNotMatch/i.test(msg)) {
        hint =
          '阿里云 AccessKey ID / Secret 校验失败，请检查 RAM 密钥或 Region (如 oss-cn-hangzhou)。'
      } else if (/AccessDenied|403/i.test(msg)) {
        hint = '凭证有效，但 RAM 策略未授予 oss:ListBuckets，请填写 Default Bucket 后直连目标桶。'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: this.region }]
    }
    const c = this.clientFor()
    const res = (await c.listBuckets({})) as unknown as {
      buckets?: Array<{
        name: string
        region?: string
        creationDate?: string
        StorageClass?: string
      }>
    }
    return (res.buckets || []).map((b) => ({
      name: b.name,
      region: b.region || this.region,
      creationDate: b.creationDate,
      storageClass: b.StorageClass,
    }))
  }

  async createBucket(name: string): Promise<void> {
    const c = this.clientFor()
    await (c as any).putBucket(name)
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const c = this.clientFor(bucket)
    const res = await c.listV2(
      {
        prefix: prefix || undefined,
        delimiter,
        'continuation-token': opts?.cursor || undefined,
        'max-keys': Math.min(1000, Math.max(1, opts?.maxKeys ?? 500)),
      },
      {},
    )
    const folders: ObjectEntry[] = (res.prefixes || []).map((p) => {
      const trimmed = p.slice(prefix.length).replace(/\/$/, '')
      return { key: p, name: trimmed || p, isFolder: true, size: 0 }
    })
    const objects: ObjectEntry[] = (res.objects || [])
      .filter((o) => o.name !== prefix)
      .map((o) => ({
        key: o.name,
        name: o.name.slice(prefix.length) || o.name.split('/').pop() || o.name,
        isFolder: o.name.endsWith('/') && o.size === 0,
        size: Number(o.size || 0),
        lastModified: o.lastModified,
        storageClass: o.storageClass || 'Standard',
        etag: cleanEtag(o.etag),
      }))
    return {
      bucket,
      prefix,
      folders,
      objects,
      nextCursor: res.isTruncated ? res.nextContinuationToken : undefined,
      truncated: Boolean(res.isTruncated),
    }
  }

  async statObject(bucket: string, key: string): Promise<ObjectStat> {
    const c = this.clientFor(bucket)
    const [head, tagRes] = await Promise.all([
      c.head(key),
      (
        c as unknown as {
          getObjectTagging?: (k: string) => Promise<{ tag?: Record<string, string> }>
        }
      )
        .getObjectTagging?.(key)
        .catch(() => ({ tag: {} })) ?? Promise.resolve({ tag: {} }),
    ])
    const h = (head.res.headers || {}) as Record<string, string>
    const metadata: Record<string, string> = {}
    for (const [k, v] of Object.entries(h)) {
      if (k.toLowerCase().startsWith('x-oss-meta-')) {
        metadata[k.slice(11)] = String(v)
      }
    }
    return {
      key,
      size: Number(h['content-length'] || 0),
      etag: cleanEtag(h.etag),
      contentType: h['content-type'],
      lastModified: h['last-modified'] ? new Date(h['last-modified']).toISOString() : undefined,
      storageClass: h['x-oss-storage-class'] || 'Standard',
      cacheControl: h['cache-control'],
      contentEncoding: h['content-encoding'],
      versionId: h['x-oss-version-id'],
      metadata,
      tags: tagRes?.tag || {},
    }
  }

  async getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const c = this.clientFor(bucket)
    const res = await c.get(key, {
      headers: { Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}` },
    })
    const buf = Buffer.isBuffer(res.content) ? res.content : Buffer.from(res.content || [])
    return new Uint8Array(buf)
  }

  async getObjectStream(
    bucket: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string }> {
    const c = this.clientFor(bucket)
    const res = await c.getStream(key)
    const h = (res.res.headers || {}) as Record<string, string>
    return {
      stream: res.stream as Readable,
      size: Number(h['content-length'] || 0),
      contentType: h['content-type'],
    }
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions,
  ): Promise<{ etag?: string }> {
    const c = this.clientFor(bucket)
    const headers: Record<string, string> = {}
    if (opts?.contentType) headers['Content-Type'] = opts.contentType
    if (opts?.storageClass) headers['x-oss-storage-class'] = opts.storageClass
    if (opts?.cacheControl) headers['Cache-Control'] = opts.cacheControl
    for (const [k, v] of Object.entries(opts?.metadata || {})) {
      headers[`x-oss-meta-${k}`] = v
    }
    if (body instanceof Readable) {
      const res = await c.putStream(key, body, {
        headers,
        ...(opts?.contentLength !== undefined ? { contentLength: opts.contentLength } : {}),
      } as never)
      return { etag: cleanEtag((res.res.headers as Record<string, string>)?.etag) }
    }
    const buf = Buffer.from(body)
    const res = await c.put(key, buf, { headers })
    opts?.onProgress?.(buf.byteLength, buf.byteLength)
    return { etag: cleanEtag((res.res.headers as Record<string, string>)?.etag) }
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: { storageClass?: string; metadata?: Record<string, string>; contentType?: string },
  ): Promise<{ etag?: string }> {
    const c = this.clientFor(destBucket)
    const headers: Record<string, string> = {}
    if (opts?.storageClass) headers['x-oss-storage-class'] = opts.storageClass
    if (opts?.contentType) headers['Content-Type'] = opts.contentType
    if (opts?.metadata || opts?.contentType) headers['x-oss-metadata-directive'] = 'REPLACE'
    const res = await c.copy(destKey, sourceKey, sourceBucket, {
      headers,
      ...(opts?.metadata ? { meta: opts.metadata } : {}),
    } as never)
    return { etag: cleanEtag(res.data?.etag) }
  }

  async deleteObjects(
    bucket: string,
    items: Array<{ key: string; versionId?: string }>,
  ): Promise<{ deleted: number; errors: Array<{ key: string; message: string }> }> {
    const c = this.clientFor(bucket)
    let deleted = 0
    const errors: Array<{ key: string; message: string }> = []
    for (let i = 0; i < items.length; i += 1000) {
      const batch = items.slice(i, i + 1000)
      try {
        const res = await c.deleteMulti(
          batch.map((b) => (b.versionId ? { key: b.key, versionId: b.versionId } : b.key)) as never,
          { quiet: false },
        )
        deleted += res.deleted?.length ?? batch.length
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        for (const it of batch) errors.push({ key: it.key, message: msg })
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
    const c = this.clientFor(bucket)
    return c.signatureUrl(key, {
      expires: Math.max(60, Math.min(7 * 86400, expiresInSec)),
      method,
    })
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; maxKeys?: number },
  ): Promise<ObjectVersion[]> {
    try {
      const c = this.clientFor(bucket) as unknown as {
        listObjectVersions?: (q: Record<string, unknown>) => Promise<Record<string, unknown>>
        getBucketVersions?: (q: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
      const fn = c.listObjectVersions || c.getBucketVersions
      if (!fn) return []
      const res = await fn.call(c, {
        ...(opts?.prefix ? { prefix: opts.prefix } : {}),
        'max-keys': Math.min(1000, opts?.maxKeys ?? 200),
      })
      return parseOssObjectVersions(res)
    } catch {
      return []
    }
  }

  async listMultipartUploads(bucket: string, maxUploads = 200): Promise<MultipartUploadInfo[]> {
    try {
      const c = this.clientFor(bucket)
      const res = await c.listUploads({ 'max-uploads': maxUploads })
      return (res.uploads || []).map((u) => ({
        key: u.name,
        uploadId: u.uploadId,
        initiated: u.initiated,
      }))
    } catch {
      return []
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    const c = this.clientFor(bucket)
    await c.abortMultipartUpload(key, uploadId)
  }

  async setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void> {
    const c = this.clientFor(bucket) as unknown as {
      putObjectTagging?: (k: string, t: Record<string, string>) => Promise<void>
    }
    if (c.putObjectTagging) await c.putObjectTagging(key, tags)
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const c = this.clientFor(bucket) as unknown as {
      getBucketInfo: (b: string) => Promise<{ bucket?: Record<string, unknown> }>
      getBucketACL: (b: string) => Promise<{ acl?: string }>
      getBucketCORS: (b: string) => Promise<{ rules?: Array<Record<string, unknown>> }>
      getBucketLifecycle: (b: string) => Promise<{ rules?: Array<Record<string, unknown>> }>
      getBucketReferer: (b: string) => Promise<{ allowEmpty?: boolean; referers?: string[] }>
      getBucketLogging: (b: string) => Promise<{ enable?: boolean }>
      getBucketPolicy?: (b: string) => Promise<{ policy?: Record<string, unknown> }>
    }

    const unreadable = new Set<NonNullable<BucketGovernance['unreadableSections']>[number]>()
    const isOssNotConfigured = (err: unknown): boolean => {
      const e = err as { status?: number; code?: string; name?: string }
      const code = String(e?.code || e?.name || '')
      if (code === 'NoSuchBucket') return false
      return (
        e?.status === 404 ||
        /^NoSuch(CORSConfiguration|Lifecycle|BucketPolicy|Referer|Logging)/i.test(code)
      )
    }
    const isOssForbidden = (err: unknown): boolean => {
      const e = err as { status?: number; code?: string; name?: string }
      const code = String(e?.code || e?.name || '')
      return e?.status === 403 || code === 'AccessDenied' || code === 'Forbidden'
    }
    const readSection = <T>(
      section: NonNullable<BucketGovernance['unreadableSections']>[number],
      p: Promise<T>,
    ): Promise<T | null> =>
      p.catch((err) => {
        if (isOssNotConfigured(err)) return null
        if (isOssForbidden(err)) {
          unreadable.add(section)
          return null
        }
        throw err
      })
    const toStrArr = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : undefined

    const [info, acl, cors, lc, ref, log, pol, mpu] = await Promise.all([
      c.getBucketInfo(bucket),
      readSection('acl', c.getBucketACL(bucket)).catch(() => null),
      readSection('cors', c.getBucketCORS(bucket)),
      readSection('lifecycle', c.getBucketLifecycle(bucket)),
      readSection('referer', c.getBucketReferer(bucket)).catch(() => null),
      c.getBucketLogging(bucket).catch(() => null),
      c.getBucketPolicy
        ? readSection('policy', c.getBucketPolicy(bucket)).catch(() => null)
        : Promise.resolve(null),
      this.listMultipartUploads(bucket, 200),
    ])

    const bInfo = (info?.bucket || {}) as Record<string, unknown>
    const sseRule = bInfo.ServerSideEncryptionRule as { SSEAlgorithm?: string } | undefined
    const verStr = String(bInfo.Versioning || '')

    const corsRules: CorsRule[] = (cors?.rules || []).map((r) => ({
      allowedOrigins: toStrArr(r.allowedOrigin) || [],
      allowedMethods: toStrArr(r.allowedMethod) || [],
      allowedHeaders: toStrArr(r.allowedHeader),
      exposeHeaders: toStrArr(r.exposeHeader),
      maxAgeSeconds: toFiniteNumber(r.maxAgeSeconds),
    }))

    const lifecycleRules = parseOssLifecycleRules(lc?.rules || [])

    const rawAclObj = bInfo.AccessControlList as { Grant?: string } | string | undefined
    const resolvedAcl =
      acl?.acl ||
      (typeof rawAclObj === 'string'
        ? rawAclObj
        : rawAclObj && typeof rawAclObj === 'object' && typeof rawAclObj.Grant === 'string'
          ? rawAclObj.Grant
          : 'private')

    return {
      bucket,
      provider: 'oss',
      region: this.region,
      versioning:
        verStr === 'Enabled' ? 'Enabled' : verStr === 'Suspended' ? 'Suspended' : 'Disabled',
      encryption:
        sseRule?.SSEAlgorithm && sseRule.SSEAlgorithm !== 'None' ? sseRule.SSEAlgorithm : 'None',
      acl: resolvedAcl,
      referer: ref ? { allowEmpty: Boolean(ref.allowEmpty), referers: ref.referers || [] } : null,
      policy: pol?.policy || null,
      lifecycleRules,
      corsRules,
      loggingEnabled: Boolean(log?.enable),
      incompleteMultiparts: mpu,
      ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    }
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    const c = this.clientFor(bucket)
    if (rules.length === 0) {
      await c.deleteBucketCORS(bucket)
      return
    }
    await c.putBucketCORS(
      bucket,
      rules.map((r) => ({
        allowedOrigin: r.allowedOrigins,
        allowedMethod: r.allowedMethods,
        allowedHeader: r.allowedHeaders,
        exposeHeader: r.exposeHeaders,
        maxAgeSeconds: r.maxAgeSeconds ? String(r.maxAgeSeconds) : undefined,
      })),
    )
  }

  async putBucketReferer(bucket: string, cfg: RefererConfig): Promise<void> {
    const c = this.clientFor(bucket)
    await c.putBucketReferer(bucket, cfg.allowEmpty, cfg.referers)
  }

  async putBucketLifecycle(bucket: string, rules: LifecycleRuleView[]): Promise<void> {
    const c = this.clientFor(bucket)
    if (rules.length === 0) {
      await c.deleteBucketLifecycle(bucket)
      return
    }
    const serialized = serializeOssLifecycleRules(rules)
    await c.putBucketLifecycle(bucket, serialized as never)
  }

  async getBucketStat(bucket: string): Promise<NativeBucketStat | null> {
    try {
      const c = this.clientFor(bucket) as unknown as {
        getBucketStat?: (name: string) => Promise<{ stat?: Record<string, string | number> }>
      }
      if (typeof c.getBucketStat !== 'function') return null
      const res = await c.getBucketStat(bucket)
      const st = res?.stat
      if (!st) return null
      const num = (k: string) => {
        const v = Number(st[k] ?? 0)
        return Number.isFinite(v) && v >= 0 ? v : 0
      }
      const classes: NativeBucketStat['storageClasses'] = []
      const pushClass = (
        storageClass: string,
        countKey: string,
        billableKey: string,
        realKey?: string,
      ) => {
        const count = num(countKey)
        const billableBytes = num(billableKey)
        const bytes = realKey && st[realKey] !== undefined ? num(realKey) : billableBytes
        if (count > 0 || billableBytes > 0 || bytes > 0) {
          classes.push({ storageClass, count, bytes, billableBytes })
        }
      }
      pushClass('STANDARD', 'StandardObjectCount', 'StandardStorage')
      pushClass(
        'IA',
        'InfrequentAccessObjectCount',
        'InfrequentAccessStorage',
        'InfrequentAccessRealStorage',
      )
      pushClass('ARCHIVE', 'ArchiveObjectCount', 'ArchiveStorage', 'ArchiveRealStorage')
      pushClass(
        'COLD_ARCHIVE',
        'ColdArchiveObjectCount',
        'ColdArchiveStorage',
        'ColdArchiveRealStorage',
      )
      pushClass(
        'DEEP_COLD_ARCHIVE',
        'DeepColdArchiveObjectCount',
        'DeepColdArchiveStorage',
        'DeepColdArchiveRealStorage',
      )

      const storageTotal = num('Storage')
      const totalBillableBytes = Math.max(
        classes.reduce((s, x) => s + x.billableBytes, 0),
        storageTotal,
      )
      const totalBytes = classes.reduce((s, x) => s + x.bytes, 0) || storageTotal
      const lmSec = num('LastModifiedTime')

      return {
        source: 'oss-bucket-stat',
        totalBytes,
        totalBillableBytes,
        objectCount: num('ObjectCount'),
        multipartUploadCount: num('MultipartUploadCount'),
        lastModifiedAt: lmSec > 0 ? new Date(lmSec * 1000).toISOString() : undefined,
        storageClasses: classes,
      }
    } catch {
      return null
    }
  }
}

export function parseOssObjectVersions(rawRes: Record<string, unknown>): ObjectVersion[] {
  const toRecordList = (val: unknown): Array<Record<string, unknown>> =>
    Array.isArray(val)
      ? (val.filter((x) => Boolean(x) && typeof x === 'object') as Array<Record<string, unknown>>)
      : val && typeof val === 'object'
        ? [val as Record<string, unknown>]
        : []

  const versions = toRecordList(
    rawRes.objects ?? rawRes.versions ?? rawRes.Version ?? rawRes.Versions,
  )
  const deleteMarkers = toRecordList(
    rawRes.deleteMarker ?? rawRes.deleteMarkers ?? rawRes.DeleteMarker ?? rawRes.DeleteMarkers,
  )

  const out: ObjectVersion[] = []
  const keysWithLatestVersion = new Set<string>()

  for (const v of versions) {
    const key = String(v.name || v.key || v.Key || '')
    const versionId = String(v.versionId || v.VersionId || '')
    if (!key || !versionId) continue
    const isLatest = v.isLatest === true || String(v.isLatest ?? v.IsLatest ?? '') === 'true'
    if (isLatest) keysWithLatestVersion.add(key)
    out.push({
      key,
      versionId,
      isLatest,
      isDeleteMarker: false,
      size: toFiniteNumber(v.size ?? v.Size) ?? 0,
      lastModified: String(v.lastModified || v.LastModified || ''),
      etag: cleanEtag(
        typeof v.etag === 'string' ? v.etag : typeof v.ETag === 'string' ? v.ETag : undefined,
      ),
      storageClass:
        typeof v.storageClass === 'string'
          ? v.storageClass
          : typeof v.type === 'string'
            ? v.type
            : undefined,
    })
  }

  // ali-oss getBucketVersions strips IsLatest from DeleteMarker entries; infer latest cleanly when omitted
  const dmEntries: Array<{ entry: ObjectVersion; explicitLatest: boolean | null; order: number }> =
    []
  deleteMarkers.forEach((d, idx) => {
    const key = String(d.name || d.key || d.Key || '')
    const versionId = String(d.versionId || d.VersionId || '')
    if (!key || !versionId) return
    const rawLatest = d.isLatest ?? d.IsLatest
    const explicitLatest =
      rawLatest === undefined ? null : rawLatest === true || String(rawLatest) === 'true'
    dmEntries.push({
      entry: {
        key,
        versionId,
        isLatest: explicitLatest === true,
        isDeleteMarker: true,
        size: 0,
        lastModified: String(d.lastModified || d.LastModified || ''),
      },
      explicitLatest,
      order: idx,
    })
  })

  const dmsByKey = new Map<string, typeof dmEntries>()
  for (const item of dmEntries) {
    const list = dmsByKey.get(item.entry.key) || []
    list.push(item)
    dmsByKey.set(item.entry.key, list)
  }
  for (const [key, list] of dmsByKey.entries()) {
    if (!keysWithLatestVersion.has(key) && list.every((i) => i.explicitLatest === null)) {
      list.sort(
        (a, b) => b.entry.lastModified.localeCompare(a.entry.lastModified) || a.order - b.order,
      )
      if (list[0]) list[0].entry.isLatest = true
    }
    for (const item of list) out.push(item.entry)
  }

  return out.sort(
    (a, b) =>
      b.lastModified.localeCompare(a.lastModified) || Number(b.isLatest) - Number(a.isLatest),
  )
}

export function parseOssLifecycleRules(
  rawRules: Array<Record<string, unknown>>,
): LifecycleRuleView[] {
  return rawRules.map((r, idx) => {
    const rawTrans = r.transition
    const transList = Array.isArray(rawTrans) ? rawTrans : rawTrans ? [rawTrans] : []
    const transitions = transList
      .map((t: Record<string, unknown>) => ({
        days: toFiniteNumber(t.days),
        storageClass: String(t.storageClass || ''),
      }))
      .filter((t) => Boolean(t.storageClass))
    const ncExp = r.noncurrentVersionExpiration as { noncurrentDays?: number | string } | undefined
    const rawFilter = r.filter as { objectSizeGreaterThan?: number | string } | undefined
    const minObjectSizeBytes = toFiniteNumber(rawFilter?.objectSizeGreaterThan)
    const exp = r.expiration as { days?: number | string } | undefined
    const abortMpu = r.abortMultipartUpload as
      | { days?: number | string; daysAfterInitiation?: number | string }
      | undefined
    return {
      id: String(r.id || `rule-${idx + 1}`),
      status: r.status === 'Enabled' ? 'Enabled' : 'Disabled',
      prefix: String(r.prefix || ''),
      ...(minObjectSizeBytes !== undefined ? { minObjectSizeBytes } : {}),
      ...(transitions.length > 0 ? { transitions } : {}),
      expirationDays: toFiniteNumber(r.days) ?? toFiniteNumber(exp?.days),
      noncurrentExpirationDays: toFiniteNumber(ncExp?.noncurrentDays),
      abortIncompleteMultipartDays:
        toFiniteNumber(abortMpu?.days) ?? toFiniteNumber(abortMpu?.daysAfterInitiation),
      raw: r,
    }
  })
}

export function serializeOssLifecycleRules(
  rules: LifecycleRuleView[],
): Array<Record<string, unknown>> {
  const normalizeOssStorageClass = (sc: string): string => {
    const upper = sc.toUpperCase()
    if (upper === 'IA' || upper === 'STANDARD_IA') return 'IA'
    if (upper === 'ARCHIVE' || upper === 'GLACIER' || upper === 'GLACIER_IR') return 'Archive'
    if (upper === 'COLDARCHIVE' || upper === 'COLD_ARCHIVE') return 'ColdArchive'
    if (upper === 'DEEPCOLDARCHIVE' || upper === 'DEEP_ARCHIVE') return 'DeepColdArchive'
    return sc
  }
  const serialized: Array<Record<string, unknown>> = []
  for (const r of rules) {
    if (r.raw && typeof r.raw === 'object') {
      const base = structuredClone(r.raw) as Record<string, unknown>
      if (typeof r.minObjectSizeBytes === 'number' && Number.isFinite(r.minObjectSizeBytes)) {
        const prevFilter =
          base.filter && typeof base.filter === 'object'
            ? (base.filter as Record<string, unknown>)
            : {}
        const prevRawSize = prevFilter.objectSizeGreaterThan
        const prevNumericSize = toFiniteNumber(prevRawSize)
        if (prevNumericSize !== r.minObjectSizeBytes) {
          base.filter = {
            ...prevFilter,
            objectSizeGreaterThan:
              typeof prevRawSize === 'string' ? String(r.minObjectSizeBytes) : r.minObjectSizeBytes,
          }
        }
      }
      if (Array.isArray(base.transition)) {
        const list = base.transition as Array<Record<string, unknown>>
        if (list.length > 0) {
          const first = { ...base, transition: list[0] }
          serialized.push(first)
          for (let i = 1; i < list.length; i++) {
            serialized.push({
              id: `${String(base.id || r.id)}-t${i + 1}`,
              status: base.status ?? r.status,
              prefix: base.prefix ?? r.prefix ?? '',
              ...(base.tag ? { tag: structuredClone(base.tag) } : {}),
              ...(base.filter ? { filter: structuredClone(base.filter) } : {}),
              transition: list[i],
            })
          }
        } else {
          const { transition: _empty, ...rest } = base
          serialized.push(rest)
        }
      } else {
        serialized.push(base)
      }
      continue
    }
    const transitions = (r.transitions || []).filter((t) => t.storageClass)
    const firstTransition = transitions[0]
    const sizeFilter = r.minObjectSizeBytes
      ? { filter: { objectSizeGreaterThan: r.minObjectSizeBytes } }
      : {}
    serialized.push({
      id: r.id,
      status: r.status,
      prefix: r.prefix ?? '',
      ...sizeFilter,
      ...(r.expirationDays ? { expiration: { days: r.expirationDays } } : {}),
      ...(firstTransition
        ? {
            transition: {
              ...(firstTransition.days !== undefined ? { days: firstTransition.days } : {}),
              storageClass: normalizeOssStorageClass(firstTransition.storageClass),
            },
          }
        : {}),
      ...(r.noncurrentExpirationDays
        ? { noncurrentVersionExpiration: { noncurrentDays: r.noncurrentExpirationDays } }
        : {}),
      ...(r.abortIncompleteMultipartDays
        ? { abortMultipartUpload: { days: r.abortIncompleteMultipartDays } }
        : {}),
    })
    for (let i = 1; i < transitions.length; i++) {
      const extra = transitions[i]!
      serialized.push({
        id: `${r.id}-t${i + 1}`,
        status: r.status,
        prefix: r.prefix ?? '',
        ...sizeFilter,
        transition: {
          ...(extra.days !== undefined ? { days: extra.days } : {}),
          storageClass: normalizeOssStorageClass(extra.storageClass),
        },
      })
    }
  }
  return serialized
}
