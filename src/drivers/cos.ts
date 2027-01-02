/**
 * Official Tencent Cloud COS StorageDriver (`cos-nodejs-sdk-v5`).
 * Supports native COS regions/AppIDs, ACL, Policy, CORS, Lifecycle, Versioning,
 * Multipart uploads, Range reads, and Presigned URLs.
 */
import { PassThrough, pipeline, Readable } from 'node:stream'
import COS from 'cos-nodejs-sdk-v5'
// @ts-expect-error The package has no types for this file.
import cosUtil from 'cos-nodejs-sdk-v5/sdk/util.js'
import { assertSafeCosEndpoint } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import {
  classifyStorageError,
  explainError,
  isNotAStore,
  isStoreAnswer,
  isWebPage,
  notAStore,
  requireEtag,
  storageErrorCode,
  storageErrorStatus,
} from './errors.js'
import { limitedAgents } from './limits.js'
import { tencentBucketTotals, tencentTotals } from './monitoring.js'
import {
  assertRuleMatchesRaw,
  bodyStream,
  chunksOf,
  clamp,
  cleanEtag,
  copyRanges,
  decodeMarkers,
  deleteInBatches,
  encodeMarkers,
  encodeTags,
  isFolderMarker,
  objectHeaders,
  parseObjectHeaders,
  runMultipart,
  sectionReader,
  sortVersions,
  startOf,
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
  ObjectBody,
  ObjectEntry,
  ObjectStart,
  ObjectStat,
  ObjectVersion,
  ObjectVersionPage,
  PutObjectOptions,
  StorageDriver,
  WritePrecondition,
} from './types.js'

const UPLOAD_PART_BYTES = 8 * 1024 * 1024
/** The largest object one PUT Object - Copy request takes. */
const MAX_COPY_BYTES = 5 * 1024 ** 3

const REGIONAL_HOST =
  /^(?:(?:cos|cos-internal|cos-dualstack)\.[a-z0-9.-]+\.(?:myqcloud\.com|tencentcos\.cn|tencentcos\.com)|(?:cn-south|cn-south-2|cn-north|cn-east|cn-southwest|sg)\.myqcloud\.com)(?::\d+)?$/i
const GLOBAL_HOST = /^service\.cos\.(?:myqcloud\.com|tencentcos\.cn|tencentcos\.com)(?::\d+)?$/i

export interface CosEndpoint {
  Domain?: string
  Protocol?: 'http:' | 'https:'
  /** The endpoint is the address of one bucket, whatever its name is. */
  fixed?: boolean
  /** The bucket named in the endpoint. */
  bucket?: string
  /** The only region the endpoint serves. */
  region?: string
}

export function resolveCosEndpoint(endpoint: string): CosEndpoint {
  const [, scheme, host] = /^(?:(https?):\/\/)?([^/]*)/i.exec(endpoint.trim())!
  if (!host) return {}
  const Protocol = scheme?.toLowerCase() === 'http' ? 'http:' : 'https:'
  if (/\{\{?Bucket\}\}?/i.test(host)) return { Domain: host, Protocol }
  if (GLOBAL_HOST.test(host)) return { Protocol }
  // The console shows the address of a bucket. Used as it is, it would serve that bucket under any name.
  const named = /^([a-z0-9-]+-\d+)\.(.+)$/i.exec(host)
  const service = named && REGIONAL_HOST.test(named[2]!) ? named[2]! : host
  if (!REGIONAL_HOST.test(service)) return { Domain: host, Protocol, fixed: true }
  const region = /^cos(?:-internal|-dualstack)?\.([a-z0-9-]+)\./i.exec(service)?.[1]?.toLowerCase()
  return {
    Domain: `{Bucket}.${service}`,
    Protocol,
    ...(service === host ? {} : { bucket: named![1]!.toLowerCase() }),
    ...(region && region !== 'accelerate' ? { region } : {}),
  }
}

/** COS can only refuse to replace anything, not check an ETag, and ignores this with versioning on. */
const createOnly = (opts?: WritePrecondition): Record<string, string> =>
  opts?.ifNoneMatch ? { 'x-cos-forbid-overwrite': 'true' } : {}

/**
 * The SDK reads an empty body or a web page as a result with nothing in it, and crashes the process on
 * plain text. It parses a body right before it calls back, so `answer` belongs to that call.
 */
let answer: 'store' | 'web page' | 'other' = 'other'
const parseResBody: (body: string) => unknown = cosUtil.parseResBody
cosUtil.parseResBody = (body: string) => {
  answer = isStoreAnswer(body) ? 'store' : isWebPage(body) ? 'web page' : 'other'
  return answer === 'store' ? parseResBody(body) : {}
}

/** The bodies of these are not parsed, or are the content of an object. */
const UNPARSED = /^(getBucketPolicy|getObject)$/
const NEEDS_BODY =
  /^(get|list|multipart(List|Init|Complete)|deleteMultiple|putObjectCopy|uploadPartCopy)/

/** The SDK's methods, except that an answer that is not from an object store is an error. */
function checked(cos: any): any {
  return new Proxy(cos, {
    get: (target, name) => {
      const method = target[name]
      if (typeof method !== 'function') return method
      return (params: unknown, callback?: unknown) => {
        if (callback) return method.call(target, params, callback)
        return new Promise((resolve, reject) => {
          method.call(target, params, (err: unknown, data: unknown) => {
            const wrong = NEEDS_BODY.test(String(name)) ? answer !== 'store' : answer === 'web page'
            if (err) reject(explainError(err))
            else if (wrong && !UNPARSED.test(String(name))) reject(notAStore())
            else resolve(data)
          })
        })
      }
    },
  })
}

export class CosStorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider = 'cos'
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  readonly getBucketTotals?: StorageDriver['getBucketTotals']
  readonly getManyTotals?: StorageDriver['getManyTotals']
  private readonly cos: any
  private readonly target: CosEndpoint
  private readonly regions = new Map<string, string>()
  private regionsLoaded?: Promise<void>

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.endpoint = profile.endpoint?.trim() || undefined
    this.target = this.endpoint ? resolveCosEndpoint(this.endpoint) : {}
    this.region = this.target.region || profile.region || 'ap-guangzhou'
    this.defaultBucket = profile.defaultBucket?.trim() || this.target.bucket
    if (this.endpoint) {
      assertSafeCosEndpoint(this.endpoint, this.region, this.defaultBucket)
    }
    if (
      !this.endpoint ||
      /\.(myqcloud\.com|tencentcos\.cn|tencentcos\.com)(?:[:/]|$)/i.test(this.endpoint)
    ) {
      this.getBucketTotals = (bucket, signal) => tencentBucketTotals(profile, bucket, { signal })
      this.getManyTotals = (buckets, signal) => tencentTotals(profile, buckets, { signal })
    }
    const { Domain, Protocol } = this.target
    const cos = new COS({
      SecretId: profile.accessKeyId,
      SecretKey: profile.secretAccessKey,
      ...(profile.sessionToken ? { SecurityToken: profile.sessionToken } : {}),
      Domain,
      Protocol,
      // Otherwise the SDK strips a leading slash and acts on a different object.
      UseRawKey: true,
    })
    const agents = limitedAgents()
    // The SDK signs header text as UTF-8; Node would send it as latin1, or refuse to.
    cos.on('before-send' as never, (request: Record<string, any>) => {
      if (!/^https:/i.test(request.url)) request.agent = agents.httpAgent
      // The agent uses the proxy of the environment by itself.
      else Object.assign(request, { agent: agents.httpsAgent, proxy: null })
      // A copy, because a retry starts from the original object again.
      request.headers = Object.fromEntries(
        Object.entries(request.headers ?? {}).map(([k, v]) => [
          k,
          typeof v === 'string' ? Buffer.from(v, 'utf8').toString('latin1') : v,
        ]),
      )
    })
    this.cos = checked(cos)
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
    this.assertServed(bucket)
    return { Bucket: bucket, Region: await this.regionOf(bucket) }
  }

  /** An address of one bucket would accept requests for any other and run them on that bucket. */
  private assertServed(bucket: string | undefined): asserts bucket is string {
    if (!this.target.fixed || (bucket && bucket === this.defaultBucket)) return
    throw new Error(
      this.defaultBucket
        ? `The endpoint ${this.target.Domain} serves only the bucket "${this.defaultBucket}", not "${bucket}".`
        : `The endpoint ${this.target.Domain} is the address of one bucket. Set the Default Bucket to its name.`,
    )
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        await this.cos.headBucket(await this.at(this.defaultBucket))
        // Any web server can answer HEAD with 200. Not being allowed to list is fine here.
        await this.listObjects(this.defaultBucket, { maxKeys: 1 }).catch((err) => {
          if (isNotAStore(err)) throw err
        })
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
      if (classifyStorageError(err) === 'forbidden' && !this.defaultBucket) {
        hint =
          'If the key is right, it may lack cos:GetService. Set the Default Bucket to the full name of a bucket, e.g. mybucket-1250000000.'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: await this.regionOf(this.defaultBucket) }]
    }
    this.assertServed(undefined)
    const { region } = this.target
    // The endpoint of one region answers "no such bucket" for the buckets of the others.
    return (await this.listAllBuckets()).filter((b) => !region || b.region === region)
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
    this.assertServed(name)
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
      .filter((o: any) => !isFolderMarker(o.Key, Number(o.Size || 0), prefix))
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
    requireEtag(head.headers.etag)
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
    requireEtag(res.headers?.etag)
    const buf = Buffer.isBuffer(res.Body) ? res.Body : Buffer.from(String(res.Body || ''))
    return new Uint8Array(buf)
  }

  async getObjectStart(bucket: string, key: string, length: number): Promise<ObjectStart | null> {
    const res = await this.cos
      .getObject({ ...(await this.at(bucket)), Key: key, Range: `bytes=0-${length - 1}` })
      .catch((err: unknown) => {
        if (storageErrorStatus(err) === 416) return null
        throw err
      })
    return res && startOf(res.headers ?? {}, res.Body)
  }

  async getObjectStream(bucket: string, key: string): Promise<ObjectBody> {
    const object = { ...(await this.at(bucket)), Key: key }
    const { headers } = await this.cos.headObject(object)
    requireEtag(headers.etag)
    // The SDK stops the download only when its own end of the pipeline fails.
    const received = new PassThrough()
    const stream = pipeline(received, new PassThrough(), () => {})
    // Ties the content to the headers above: the SDK gives the headers of a stream only at its end.
    this.cos.getObject({ ...object, IfMatch: headers.etag, Output: received }, (err: unknown) => {
      if (err) received.destroy(explainError(err) as Error)
    })
    return {
      stream,
      size: Number(headers['content-length'] || 0),
      contentType: headers['content-type'],
      contentEncoding: headers['content-encoding'],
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
    const partSize = Math.max(UPLOAD_PART_BYTES, Math.ceil((size || 0) / 10_000))
    const chunks = chunksOf(body instanceof Readable ? bodyStream(body, opts) : body, partSize)
    const object = { ...(await this.at(bucket)), Key: key }
    const Headers = { ...objectHeaders('x-cos-', opts), ...createOnly(opts) }
    const sent = (method: 'putObject' | 'multipartUpload', part: Buffer, extra: object) =>
      untilAborted<{ ETag: string }>(
        this.cos[method]({
          ...object,
          ...extra,
          // Only a streamed body can be aborted; a buffer is what lets the SDK retry.
          Body: opts?.signal && part.length > 0 ? bodyStream(part, opts) : part,
          ContentLength: part.length,
          SkipTask: true, // the SDK's upload queue runs three uploads at a time and cannot report an abort
        }),
        opts?.signal,
      )

    // One request takes 5 GB at most, and a lost one starts again from the beginning.
    const first = (await chunks.next()).value || Buffer.alloc(0)
    const second = (await chunks.next()).value
    opts?.signal?.throwIfAborted()
    if (!second) {
      const res = await sent('putObject', first, {
        Headers,
        onProgress: (p: { loaded: number; total?: number }) =>
          opts?.onProgress?.(p.loaded, p.total),
      })
      return { etag: cleanEtag(requireEtag(res.ETag)) }
    }
    const { UploadId } = await this.cos.multipartInit({ ...object, Headers })
    let loaded = 0
    return runMultipart({
      parts: (async function* () {
        yield first
        yield second
        yield* chunks
      })(),
      concurrency: 4,
      signal: opts?.signal,
      upload: async (part, PartNumber) => {
        const res = await sent('multipartUpload', part, { UploadId, PartNumber })
        loaded += part.length
        opts?.onProgress?.(loaded, size)
        return { PartNumber, ETag: requireEtag(res.ETag) }
      },
      complete: async (Parts) => {
        const done = { ...object, UploadId, Parts, Headers: createOnly(opts) }
        const res = await this.cos.multipartComplete(done)
        return { etag: cleanEtag(res.ETag) }
      },
      abort: () => this.cos.multipartAbort({ ...object, UploadId }),
    })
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
    const cosDomain =
      /\.(tencentcos\.(?:cn|com)|myqcloud\.com)(?:[:/]|$)/i.exec(this.endpoint ?? '')?.[1] ??
      'myqcloud.com'
    const rawEtag = (opts?.sourceIfMatch ?? attributes.etag)?.replace(/^"|"$/g, '')
    const from = {
      // The SDK expects the canonical regional COS host here, matching the configured partition domain.
      CopySource: `${sourceBucket}.cos.${source.Region}.${cosDomain}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
      ...(rawEtag ? { CopySourceIfMatch: `"${rawEtag}"` } : {}),
    }

    if (attributes.size <= MAX_COPY_BYTES) {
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
    const tags = await this.cos.getObjectTagging(source).then(
      (res: { Tags?: unknown }) => toTagMap(res.Tags as never),
      (err: unknown) => {
        const code = storageErrorCode(err)
        if (code === 'NoSuchTagSet' || code === 'NotImplemented' || code === 'MethodNotAllowed') {
          return {}
        }
        throw err
      },
    )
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
        const res = await this.cos.multipartComplete({
          ...dest,
          UploadId,
          Parts,
          Headers: createOnly(opts),
        })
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

  async getVersioning(bucket: string): Promise<BucketGovernance['versioning']> {
    try {
      const res: any = await this.cos.getBucketVersioning(await this.at(bucket))
      const status = res?.VersioningConfiguration?.Status
      return status === 'Enabled' || status === 'Suspended' ? status : 'Disabled'
    } catch {
      return 'Unknown'
    }
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const p = await this.at(bucket)
    const { unreadable, read, report } = sectionReader([
      'publicAccessBlock',
      'ownership',
      'referer',
      'logging',
    ])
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
      aclHasMore: Boolean(
        acl?.GrantFullControl ||
          acl?.GrantRead ||
          acl?.GrantWrite ||
          acl?.GrantReadAcp ||
          acl?.GrantWriteAcp,
      ),
      policy,
      lifecycleRules: parseCosLifecycleRules(lc?.Rules || []),
      corsRules,
      incompleteMultiparts: mpu?.uploads || [],
      incompleteMultipartsTruncated: mpu?.truncated,
      ...report(),
    }
  }

  async putBucketAcl(bucket: string, acl: string): Promise<void> {
    await this.cos.putBucketAcl({ ...(await this.at(bucket)), ACL: acl })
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
