/**
 * Official Tencent Cloud COS StorageDriver (`cos-nodejs-sdk-v5`).
 * Supports native COS regions/AppIDs, ACL, Policy, CORS, Lifecycle, Versioning,
 * Multipart uploads, Range reads, and Presigned URLs.
 */
import { PassThrough, Readable } from 'node:stream'
import COS from 'cos-nodejs-sdk-v5'
import { assertSafeCosEndpoint } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import { classifyStorageError } from './errors.js'
import {
  assertRuleMatchesRaw,
  bodyStream,
  clamp,
  cleanEtag,
  copyRanges,
  decodeMarkers,
  deleteInBatches,
  encodeMarkers,
  encodeTags,
  objectHeaders,
  parseObjectHeaders,
  runMultipart,
  sectionReader,
  sortVersions,
  toFiniteNumber,
} from './shared.js'
import type {
  BucketGovernance,
  BucketInfo,
  CloudProvider,
  ConnectionTestResult,
  CopyObjectOptions,
  CorsRule,
  DeleteObjectItem,
  DeleteObjectsResult,
  LifecycleRuleView,
  ListPage,
  MultipartUploadPage,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  ObjectVersionPage,
  PutObjectOptions,
  StorageDriver,
  WritePrecondition,
} from './types.js'

/** The largest body one PUT Object or PUT Object - Copy request takes. */
const MAX_SINGLE_BYTES = 5 * 1024 ** 3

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

/** COS can only refuse to replace anything, not check an ETag, and ignores this with versioning on. */
const createOnly = (opts?: WritePrecondition): Record<string, string> =>
  opts?.ifNoneMatch ? { 'x-cos-forbid-overwrite': 'true' } : {}

export class CosStorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider = 'cos'
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  private readonly cos: any
  private readonly regions = new Map<string, string>()
  private regionsLoaded?: Promise<void>

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.region = profile.region || 'ap-guangzhou'
    this.endpoint = profile.endpoint?.trim() || undefined
    this.defaultBucket = profile.defaultBucket?.trim() || undefined
    if (this.endpoint) {
      assertSafeCosEndpoint(this.endpoint, this.region, this.defaultBucket)
    }
    const domainOpts = this.endpoint ? resolveCosDomainOptions(this.endpoint) : {}
    this.cos = new COS({
      SecretId: profile.accessKeyId,
      SecretKey: profile.secretAccessKey,
      ...(profile.sessionToken ? { SecurityToken: profile.sessionToken } : {}),
      ...domainOpts,
      // Otherwise the SDK strips a leading slash and acts on a different object.
      UseRawKey: true,
    })
    // The SDK signs header text as UTF-8; Node would send it as latin1, or refuse to.
    this.cos.on('before-send', (request: { headers?: Record<string, unknown> }) => {
      // A copy, because a retry starts from the original object again.
      request.headers = Object.fromEntries(
        Object.entries(request.headers ?? {}).map(([k, v]) => [
          k,
          typeof v === 'string' ? Buffer.from(v, 'utf8').toString('latin1') : v,
        ]),
      )
    })
  }

  /** COS serves a bucket only from its own region's endpoint, and buckets can be in any region. */
  private async regionOf(bucket: string): Promise<string> {
    if (this.endpoint) return this.region
    if (!this.regions.has(bucket)) {
      this.regionsLoaded ??= this.listAllBuckets().then(
        () => {},
        (err) => {
          // Without cos:GetService the profile's region is all we have. Retry other failures later.
          if (classifyStorageError(err) !== 'forbidden') this.regionsLoaded = undefined
        },
      )
      await this.regionsLoaded
    }
    return this.regions.get(bucket) || this.region
  }

  private async at(bucket: string): Promise<{ Bucket: string; Region: string }> {
    return { Bucket: bucket, Region: await this.regionOf(bucket) }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        await this.cos.headBucket(await this.at(this.defaultBucket))
        return {
          ok: true,
          latencyMs: Date.now() - start,
          checkedBucket: this.defaultBucket,
          buckets: await this.listBuckets(),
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
      return [{ name: this.defaultBucket, region: await this.regionOf(this.defaultBucket) }]
    }
    return this.listAllBuckets()
  }

  private async listAllBuckets(): Promise<BucketInfo[]> {
    const MaxKeys = 1000
    const out: BucketInfo[] = []
    let Marker: string | undefined
    do {
      // The SDK drops IsTruncated and NextMarker, so a full page means there may be another one.
      const res = await this.cos.getService({ MaxKeys, Marker })
      for (const b of res.Buckets) {
        const region = b.Location || this.region
        this.regions.set(b.Name, region)
        out.push({ name: b.Name, region, creationDate: b.CreationDate })
      }
      Marker = res.Buckets.length >= MaxKeys ? res.Buckets.at(-1).Name : undefined
    } while (Marker)
    return out
  }

  async createBucket(name: string): Promise<void> {
    await this.cos.putBucket({ Bucket: name, Region: this.region })
    this.regions.set(name, this.region)
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const res = await this.cos.getBucket({
      ...(await this.at(bucket)),
      Prefix: prefix || undefined,
      Delimiter: delimiter,
      Marker: opts?.cursor || undefined,
      MaxKeys: Math.min(1000, Math.max(1, opts?.maxKeys ?? 500)),
    })

    const folders: ObjectEntry[] = (res.CommonPrefixes || []).map((p: { Prefix: string }) => {
      const trimmed = p.Prefix.slice(prefix.length).replace(/\/$/, '')
      return { key: p.Prefix, name: trimmed || p.Prefix, isFolder: true, size: 0 }
    })

    const objects: ObjectEntry[] = (res.Contents || [])
      .filter((o: { Key: string }) => o.Key !== prefix)
      .map((o: any) => ({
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
    const object = { ...(await this.at(bucket)), Key: key }
    const [head, tagging] = await Promise.all([
      this.cos.headObject(object),
      this.cos.getObjectTagging(object).catch(() => null),
    ])
    return {
      key,
      ...parseObjectHeaders('x-cos-', head.headers),
      storageClass: head.headers['x-cos-storage-class'] || 'STANDARD',
      tags: tagging ? toTagMap(tagging.Tags) : {},
      ...(tagging ? {} : { tagsUnreadable: true }),
    }
  }

  async getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const res = await this.cos.getObject({
      ...(await this.at(bucket)),
      Key: key,
      Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}`,
    })
    const buf = Buffer.isBuffer(res.Body) ? res.Body : Buffer.from(String(res.Body || ''))
    return new Uint8Array(buf)
  }

  async getObjectStream(
    bucket: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string; etag?: string }> {
    const object = { ...(await this.at(bucket)), Key: key }
    const { headers } = await this.cos.headObject(object)
    const pt = new PassThrough()
    // Ties the content to the headers above: the SDK gives the headers of a stream only at its end.
    this.cos.getObject({ ...object, IfMatch: headers.etag, Output: pt }, (err: unknown) => {
      if (err) pt.destroy(err instanceof Error ? err : new Error(String(err)))
    })
    return {
      stream: pt,
      size: Number(headers['content-length'] || 0),
      contentType: headers['content-type'],
      etag: cleanEtag(headers.etag),
    }
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions & WritePrecondition,
  ): Promise<{ etag?: string }> {
    opts?.signal?.throwIfAborted()
    const size = body instanceof Readable ? opts?.contentLength : body.byteLength
    if (size !== undefined && size > MAX_SINGLE_BYTES) {
      throw new Error('Uploading objects larger than 5 GB to COS is not supported.')
    }
    // Only a streamed body can be aborted; a buffer is what lets the SDK retry.
    const streamed = body instanceof Readable || (opts?.signal && body.byteLength > 0)
    const upload = this.cos.putObject({
      ...(await this.at(bucket)),
      Key: key,
      Body: streamed ? bodyStream(body, opts) : Buffer.from(body as Uint8Array),
      ContentLength: size,
      Headers: { ...objectHeaders('x-cos-', opts), ...createOnly(opts) },
      SkipTask: true, // the SDK's upload queue runs three uploads at a time and cannot report an abort
      onProgress: (p: { loaded: number; total?: number }) => opts?.onProgress?.(p.loaded, p.total),
    })
    const res = await untilAborted<{ ETag: string }>(upload, opts?.signal)
    return { etag: cleanEtag(res.ETag) }
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: CopyObjectOptions,
  ): Promise<{ etag?: string }> {
    const source = { ...(await this.at(sourceBucket)), Key: sourceKey }
    const dest = { ...(await this.at(destBucket)), Key: destKey }
    const { headers: head } = await this.cos.headObject(source)
    const attributes = parseObjectHeaders('x-cos-', head)
    const headers: Record<string, string> = {
      ...createOnly(opts),
      ...objectHeaders('x-cos-', {
        ...attributes,
        contentType: opts?.contentType ?? attributes.contentType,
        metadata: opts?.metadata ?? attributes.metadata,
        storageClass: opts?.storageClass,
        acl: opts?.acl,
      }),
    }
    const from = {
      // The SDK only accepts the canonical COS host here, whatever domain requests are sent to.
      CopySource: `${sourceBucket}.cos.${source.Region}.myqcloud.com/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
      CopySourceIfMatch: `"${opts?.sourceIfMatch ?? attributes.etag}"`,
    }

    if (attributes.size <= MAX_SINGLE_BYTES) {
      // Copying an object onto itself requires "Replaced". `headers` repeats every attribute.
      const res = await this.cos.putObjectCopy({
        ...dest,
        ...from,
        MetadataDirective: 'Replaced',
        Headers: headers,
      })
      return { etag: cleanEtag(res.ETag) }
    }

    // The SDK's own multipart copy drops tags, does not pin the source, and leaves its parts behind.
    const tags = toTagMap((await this.cos.getObjectTagging(source)).Tags)
    if (Object.keys(tags).length > 0) headers['x-cos-tagging'] = encodeTags(tags)
    const { UploadId } = await this.cos.multipartInit({ ...dest, Headers: headers })
    return runMultipart({
      parts: copyRanges(attributes.size),
      concurrency: 4,
      upload: async (range, PartNumber) => {
        const res = await this.cos.uploadPartCopy({
          ...dest,
          ...from,
          UploadId,
          PartNumber,
          CopySourceRange: `bytes=${range}`,
        })
        return { PartNumber, ETag: res.ETag }
      },
      complete: async (Parts) => {
        const res = await this.cos.multipartComplete({ ...dest, UploadId, Parts })
        return { etag: cleanEtag(res.ETag) }
      },
      abort: () => this.cos.multipartAbort({ ...dest, UploadId }),
    })
  }

  async deleteObjects(bucket: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult> {
    const at = await this.at(bucket)
    return deleteInBatches(items, async (batch) => {
      const res = await this.cos.deleteMultipleObject({
        ...at,
        Objects: batch.map((b) => ({
          Key: b.key,
          ...(b.versionId ? { VersionId: b.versionId } : {}),
        })),
      })
      return { deleted: res.Deleted, errors: res.Error }
    })
  }

  async getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec = 3600,
    method: 'GET' | 'PUT' = 'GET',
  ): Promise<string> {
    const at = await this.at(bucket)
    return new Promise((resolve, reject) => {
      this.cos.getObjectUrl(
        {
          ...at,
          Key: key,
          Method: method,
          Expires: Math.max(60, Math.min(7 * 86400, expiresInSec)),
          Sign: true,
        },
        (err: unknown, data: { Url: string }) => {
          if (err) reject(err)
          else resolve(data.Url)
        },
      )
    })
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; cursor?: string; maxKeys?: number },
  ): Promise<ObjectVersionPage> {
    const from = decodeMarkers(opts?.cursor)
    const res = await this.cos.listObjectVersions({
      ...(await this.at(bucket)),
      Prefix: opts?.prefix,
      KeyMarker: from.key,
      VersionIdMarker: from.id,
      MaxKeys: clamp(opts?.maxKeys, 1000, 1000),
    })
    const parse = (v: any, isDeleteMarker: boolean): ObjectVersion => ({
      key: v.Key,
      versionId: v.VersionId || 'null',
      isLatest: v.IsLatest === 'true',
      isDeleteMarker,
      size: Number(v.Size || 0),
      lastModified: v.LastModified,
      etag: cleanEtag(v.ETag),
      storageClass: v.StorageClass,
    })
    const truncated = res.IsTruncated === 'true'
    return {
      versions: sortVersions([
        ...res.Versions.map((v: unknown) => parse(v, false)),
        ...res.DeleteMarkers.map((v: unknown) => parse(v, true)),
      ]),
      truncated,
      nextCursor: truncated ? encodeMarkers(res.NextKeyMarker, res.NextVersionIdMarker) : undefined,
    }
  }

  async listMultipartUploads(
    bucket: string,
    opts?: { cursor?: string; maxUploads?: number },
  ): Promise<MultipartUploadPage> {
    const from = decodeMarkers(opts?.cursor)
    const res = await this.cos.multipartList({
      ...(await this.at(bucket)),
      MaxUploads: clamp(opts?.maxUploads, 1000, 1000),
      KeyMarker: from.key,
      UploadIdMarker: from.id,
    })
    const truncated = res.IsTruncated === 'true'
    return {
      uploads: (res.Upload || []).map(
        (u: { Key: string; UploadId: string; Initiated?: string }) => ({
          key: u.Key,
          uploadId: u.UploadId,
          initiated: u.Initiated,
        }),
      ),
      truncated,
      nextCursor: truncated ? encodeMarkers(res.NextKeyMarker, res.NextUploadIdMarker) : undefined,
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    await this.cos.multipartAbort({ ...(await this.at(bucket)), Key: key, UploadId: uploadId })
  }

  async getObjectAcl(bucket: string, key: string): Promise<string | null> {
    const res = await this.cos.getObjectAcl({ ...(await this.at(bucket)), Key: key })
    const others = (res.Grants as Array<{ Grantee?: { URI?: string; ID?: string } }>).some(
      ({ Grantee: g }) => !g?.URI && g?.ID !== res.Owner?.ID,
    )
    if (others) return 'custom'
    const header = res.headers?.['x-cos-acl'] as string | undefined
    if (header) return header === 'default' ? null : header
    // Without the header a private object looks the same as one that follows its bucket.
    if (res.ACL === 'private')
      throw new Error('COS did not say whether the object has its own ACL.')
    return res.ACL
  }

  async setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void> {
    const object = { ...(await this.at(bucket)), Key: key }
    if (Object.keys(tags).length === 0) await this.cos.deleteObjectTagging(object)
    else {
      await this.cos.putObjectTagging({
        ...object,
        Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
      })
    }
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const p = await this.at(bucket)
    const { unreadable, read } = sectionReader()
    const [acl, policy, cors, lc, ver, enc, mpu] = await Promise.all([
      read<any>('acl', () => this.cos.getBucketAcl(p)),
      read(
        'policy',
        async () => {
          const { Policy } = await this.cos.getBucketPolicy(p)
          // The SDK turns a policy it cannot parse into an empty object.
          if (Object.keys(Policy).length === 0) throw new Error('Unreadable COS bucket policy.')
          return Policy as Record<string, unknown>
        },
        /^NoSuch(Bucket)?Policy$/,
      ),
      read<any>('cors', () => this.cos.getBucketCors(p), /^NoSuchCORSConfiguration$/),
      read<any>(
        'lifecycle',
        () => this.cos.getBucketLifecycle(p),
        /^NoSuchLifecycleConfiguration$/,
      ),
      read<any>('versioning', () => this.cos.getBucketVersioning(p)),
      read<any>(
        'encryption',
        () => this.cos.getBucketEncryption(p),
        /^(NoSuchEncryptionConfiguration|ServerSideEncryptionConfigurationNotFoundError)$/,
      ),
      read('multiparts', () => this.listMultipartUploads(bucket, { maxUploads: 200 })),
    ])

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

    const status = ver?.VersioningConfiguration?.Status

    return {
      bucket,
      provider: 'cos',
      region: p.Region,
      versioning: !ver
        ? 'Unknown'
        : status === 'Enabled' || status === 'Suspended'
          ? status
          : 'Disabled',
      encryption: unreadable.has('encryption') ? 'Unknown' : parseCosEncryptionAlgorithm(enc),
      acl: acl?.ACL,
      policy,
      lifecycleRules: parseCosLifecycleRules(lc?.Rules || []),
      corsRules,
      incompleteMultiparts: mpu?.uploads || [],
      incompleteMultipartsTruncated: mpu?.truncated,
      ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    }
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    const at = await this.at(bucket)
    if (rules.length === 0) {
      await this.cos.deleteBucketCors(at)
      return
    }
    // ResponseVary is bucket-wide and has no place in a CorsRule, so carry it over.
    const { ResponseVary } = await this.cos.getBucketCors(at)
    await this.cos.putBucketCors({
      ...at,
      ResponseVary,
      CORSRules: rules.map((r) => ({
        ...(r.id ? { ID: r.id } : {}),
        AllowedOrigin: r.allowedOrigins,
        AllowedMethod: r.allowedMethods,
        AllowedHeader: r.allowedHeaders,
        ExposeHeader: r.exposeHeaders,
        ...(r.maxAgeSeconds === undefined ? {} : { MaxAgeSeconds: r.maxAgeSeconds }),
      })),
    })
  }

  async putBucketLifecycle(bucket: string, rules: LifecycleRuleView[]): Promise<void> {
    const at = await this.at(bucket)
    if (rules.length === 0) await this.cos.deleteBucketLifecycle(at)
    else await this.cos.putBucketLifecycle({ ...at, Rules: rules.map(serializeCosLifecycleRule) })
  }
}

/** Once the body is sent, the SDK offers no way to stop waiting for the response. */
function untilAborted<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop)
    if (signal.aborted) stop()
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

function toTagMap(tags: Array<{ Key: string; Value?: string }>): Record<string, string> {
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value ?? '']))
}

export function serializeCosLifecycleRule(r: LifecycleRuleView): Record<string, unknown> {
  if (r.raw && typeof r.raw === 'object') {
    const raw = r.raw as Record<string, any>
    assertRuleMatchesRaw(r, parseCosLifecycleRules([raw])[0]!, Boolean(raw.ID))
    return structuredClone(raw)
  }
  const Prefix = r.prefix ?? ''
  return {
    ID: r.id,
    Status: r.status,
    Filter:
      r.minObjectSizeBytes === undefined
        ? { Prefix }
        : { And: { Prefix, ObjectSizeGreaterThan: r.minObjectSizeBytes } },
    ...(r.transitions?.length
      ? { Transition: r.transitions.map((t) => ({ Days: t.days, StorageClass: t.storageClass })) }
      : {}),
    ...(r.expirationDays === undefined ? {} : { Expiration: { Days: r.expirationDays } }),
    ...(r.noncurrentExpirationDays === undefined
      ? {}
      : { NoncurrentVersionExpiration: { NoncurrentDays: r.noncurrentExpirationDays } }),
    ...(r.abortIncompleteMultipartDays === undefined
      ? {}
      : {
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: r.abortIncompleteMultipartDays },
        }),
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
