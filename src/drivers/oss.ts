/**
 * Official Alibaba Cloud OSS StorageDriver (`ali-oss`).
 * Supports native OSS regions, endpoints, RAM/STS tokens, Referer (防盗链), ACL,
 * Bucket Policy, CORS, Lifecycle, Encryption, Versioning, Range reads, and Multipart uploads.
 */
import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { Readable } from 'node:stream'
import OSS from 'ali-oss'
import { assertSafeExternalUrl } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import {
  classifyStorageError,
  explainError,
  isStoreAnswer,
  isWebPage,
  notAStore,
  requireEtag,
  storageErrorCode,
  storageErrorStatus,
} from './errors.js'
import { proxyAgent } from './proxy.js'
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
  BucketTotals,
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
  RefererConfig,
  StorageDriver,
  WritePrecondition,
} from './types.js'

const UPLOAD_PART_BYTES = 8 * 1024 * 1024
/** CopyObject refuses more than 1 GB when the storage class changes, and 5 GB between buckets. */
const MAX_COPY_BYTES = 1024 ** 3
/** [connect, response]. The SDK counts the time spent sending the body as waiting for a response. */
const TRANSFER_TIMEOUT = [60_000, 15 * 60_000]

export function normalizeOssRegion(region?: string): string {
  const r = (region || 'oss-cn-hangzhou').trim()
  return r.startsWith('oss-') ? r : `oss-${r}`
}

/** `oss-cn-beijing` for `https://b.oss-cn-beijing-internal.aliyuncs.com`. Not every host names one. */
export function ossRegionOfHost(endpoint: string): string | undefined {
  return /(?:^|[./])(oss-(?!accelerate)[a-z0-9-]+?)(?:-internal)?\.aliyuncs\.com(?:[:/]|$)/i
    .exec(endpoint)?.[1]
    ?.toLowerCase()
}

/**
 * A domain that somebody bound to one bucket of OSS. An OSS of your own (Apsara Stack) has names that
 * begin with "oss", and addresses of this network are test servers.
 */
export const isOssDomain = (host: string): boolean =>
  host.includes('.') &&
  !isIP(host) &&
  !/(^oss[.-].*|\.aliyuncs\.com|\.(local|internal|lan|localhost))$/i.test(host)

export const DOMAIN_NEEDS_BUCKET =
  'This address is no address of OSS itself, so it must be a domain that is bound to one bucket. Enter the name of that bucket as the default bucket.'

type Xml = Record<string, unknown>

const list = (v: unknown): Xml[] =>
  [v ?? []].flat().filter((x) => x && typeof x === 'object') as Xml[]
const strings = (v: unknown): string[] | undefined =>
  v === undefined || v === '' ? undefined : [v].flat().map(String)

/** Rebuilds the XML of a config that ali-oss parsed; the SDK's own writers drop or reject fields. */
function toXml(name: string, value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map((v) => toXml(name, v)).join('')
  const inner =
    typeof value === 'object'
      ? Object.entries(value)
          .map(([k, v]) => toXml(k === 'id' ? 'ID' : k.charAt(0).toUpperCase() + k.slice(1), v))
          .join('')
      : String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<${name}>${inner}</${name}>`
}

/** ali-oss silently rewrites these names, which would act on a different object. */
function checkKey(key: string): string {
  if (key.startsWith('/')) throw new Error(`OSS object names cannot start with "/": ${key}`)
  if (/(^|\/)\.\.?(\/|$)/.test(key)) {
    throw new Error(`Object names with "." or ".." as a folder are not supported for OSS: ${key}`)
  }
  return key
}

/** OSS can only refuse to replace anything, not check an ETag, and ignores this with versioning on. */
const createOnly = (opts?: WritePrecondition): Record<string, string> =>
  opts?.ifNoneMatch ? { 'x-oss-forbid-overwrite': 'true' } : {}

async function complete(
  c: any,
  name: string,
  uploadId: string,
  parts: unknown[],
  opts?: WritePrecondition,
) {
  const { res } = await c.completeMultipartUpload(name, uploadId, parts, {
    headers: createOnly(opts),
    timeout: TRANSFER_TIMEOUT,
  })
  // The SDK reads the ETag from a header, but OSS documents it in the body.
  return { etag: cleanEtag((await c.parseXML(res.data)).ETag) }
}

export class OssStorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider = 'oss'
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  readonly getBucketTotals?: StorageDriver['getBucketTotals']
  private readonly profile: StorageProfile
  private readonly regions = new Map<string, Promise<string>>()
  private readonly proxy = proxyAgent()
  /** Set when the address is a domain bound to the default bucket. */
  private readonly domain?: string

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.endpoint = profile.endpoint?.trim() || undefined
    // V4 signs the region, so it has to be the one of the endpoint.
    this.region = normalizeOssRegion(ossRegionOfHost(this.endpoint ?? '') ?? profile.region)
    const host = this.endpoint?.replace(/^https?:\/\//i, '').split(/[/:]/)[0] ?? ''
    if (isOssDomain(host)) this.domain = host
    if (!host || this.domain || /\.aliyuncs\.com$/i.test(host)) {
      this.getBucketTotals = (bucket) => this.readBucketStat(bucket)
    }
    if (this.endpoint) {
      assertSafeExternalUrl(
        this.endpoint.includes('://') ? this.endpoint : `https://${this.endpoint}`,
        'OSS endpoint',
      )
    }
    this.defaultBucket = profile.defaultBucket?.trim() || undefined
    this.profile = profile
  }

  private newClient(region: string, bucket?: string, agents?: Record<string, http.Agent>): any {
    if (this.domain && !this.defaultBucket) throw new Error(DOMAIN_NEEDS_BUCKET)
    if (this.domain && bucket !== this.defaultBucket) {
      throw new Error(
        `${this.domain} serves only the bucket "${this.defaultBucket}". Connect without an address, or with the domain of the other bucket, to use others.`,
      )
    }
    const client: any = new OSS({
      region,
      ...(this.endpoint ? { endpoint: this.endpoint } : {}),
      accessKeyId: this.profile.accessKeyId,
      accessKeySecret: this.profile.secretAccessKey,
      ...(this.profile.sessionToken ? { stsToken: this.profile.sessionToken } : {}),
      ...(bucket ? { bucket } : {}),
      ...(this.domain ? { cname: true } : {}),
      // V1 signatures are switched off for new accounts and buckets. V4 signs the region too.
      authorizationV4: true,
      // Sign and send header text as UTF-8.
      headerEncoding: 'latin1',
      secure: !this.endpoint?.startsWith('http://'),
      timeout: 60_000,
      ...(this.proxy ? { httpsAgent: this.proxy } : {}),
      ...agents,
    } as OSS.Options)
    // Without this the SDK reads a web page as a result with nothing in it.
    const { parseXML, request } = client
    client.parseXML = async (body: unknown) => {
      if (!isStoreAnswer(String(body ?? ''))) throw notAStore()
      return parseXML.call(client, body)
    }
    client.request = async (params: { method: string }) => {
      const result = await request.call(client, params).catch((err: unknown) => {
        throw explainError(err)
      })
      if (params.method !== 'GET' && Buffer.isBuffer(result.data)) {
        if (isWebPage(result.data.toString())) throw notAStore()
      }
      return result
    }
    return client
  }

  /** OSS serves a bucket only from its own region's endpoint, and buckets can be in any region. */
  private regionOf(bucket: string): Promise<string> {
    const known = this.regions.get(bucket)
    if (known) return known
    const isGlobalAccelerate = Boolean(
      this.endpoint &&
        /^https?:\/\/oss-accelerate(?:-overseas)?\.aliyuncs\.com(?:[:/]|$)/i.test(this.endpoint),
    )
    if (this.endpoint && !isGlobalAccelerate) return Promise.resolve(this.region)
    const lookup = this.newClient(this.region)
      .listBuckets({ prefix: bucket, 'max-keys': 1000 })
      .then((res: { buckets?: Array<{ name: string; region: string }> | null }) => {
        const found = res.buckets?.find((b) => b.name === bucket)
        return found ? normalizeOssRegion(found.region) : this.region
      })
      .catch((err: unknown) => {
        // Without oss:ListBuckets the profile's region is all we have. Retry other failures later.
        if (classifyStorageError(err) !== 'forbidden') this.regions.delete(bucket)
        return this.region
      })
    this.regions.set(bucket, lookup)
    return lookup
  }

  private async clientFor(bucket: string): Promise<any> {
    return this.newClient(await this.regionOf(bucket), bucket)
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        const c = await this.clientFor(this.defaultBucket)
        await c.getBucketInfo(this.defaultBucket)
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
      if (/InvalidAccessKeyId|SignatureDoesNotMatch/i.test(`${storageErrorCode(err)} ${msg}`)) {
        hint = 'Check the AccessKey ID, its secret and the region (e.g. oss-cn-hangzhou).'
      } else if (classifyStorageError(err) === 'forbidden' && !this.defaultBucket) {
        hint =
          'If the key is right, it may lack oss:ListBuckets. Set a Default Bucket name in the connection settings.'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: await this.regionOf(this.defaultBucket) }]
    }
    const c = this.newClient(this.region)
    const buckets: BucketInfo[] = []
    let marker: string | undefined
    do {
      const res = await c.listBuckets({ 'max-keys': 1000, ...(marker ? { marker } : {}) })
      for (const b of res.buckets || []) {
        // An account without buckets comes back as one entry without a name.
        if (!b.name) continue
        const region = normalizeOssRegion(b.region || this.region)
        this.regions.set(b.name, Promise.resolve(region))
        buckets.push({
          name: b.name,
          region,
          creationDate: b.creationDate,
          storageClass: b.storageClass,
        })
      }
      if (res.isTruncated && !res.nextMarker) {
        throw new Error('OSS truncated the bucket list but returned no next marker.')
      }
      marker = res.isTruncated ? res.nextMarker : undefined
    } while (marker)
    return buckets
  }

  async createBucket(name: string): Promise<void> {
    await this.newClient(this.region).putBucket(name)
    this.regions.set(name, Promise.resolve(this.region))
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const c = await this.clientFor(bucket)
    const res = await c.listV2(
      {
        prefix: prefix || undefined,
        delimiter,
        'continuation-token': opts?.cursor || undefined,
        'max-keys': Math.min(1000, Math.max(1, opts?.maxKeys ?? 500)),
      },
      {},
    )
    const folders: ObjectEntry[] = (res.prefixes || []).map((p: string) => {
      const trimmed = p.slice(prefix.length).replace(/\/$/, '')
      return { key: p, name: trimmed || p, isFolder: true, size: 0 }
    })
    const objects: ObjectEntry[] = (res.objects || [])
      .filter((o: any) => !isFolderMarker(o.name, Number(o.size || 0), prefix))
      .map((o: any) => ({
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
    const c = await this.clientFor(bucket)
    const [head, tagging] = await Promise.all([
      c.head(checkKey(key)),
      c.getObjectTagging(key).catch(() => null),
    ])
    const h = head.res.headers
    requireEtag(h.etag)
    return {
      key,
      ...parseObjectHeaders('x-oss-', h),
      storageClass: h['x-oss-storage-class'] || 'Standard',
      tags: tagging?.tag || {},
      ...(tagging ? {} : { tagsUnreadable: true }),
    }
  }

  async getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const c = await this.clientFor(bucket)
    const res = await c.get(checkKey(key), {
      headers: { Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}` },
    })
    requireEtag(res.res.headers.etag)
    const buf = Buffer.isBuffer(res.content) ? res.content : Buffer.from(res.content || [])
    return new Uint8Array(buf)
  }

  async getObjectStart(bucket: string, key: string, length: number): Promise<ObjectStart | null> {
    const c = await this.clientFor(bucket)
    const res = await c
      .get(checkKey(key), { headers: { Range: `bytes=0-${length - 1}` } })
      .catch((err: unknown) => {
        if (storageErrorStatus(err) === 416) return null
        throw err
      })
    return res && startOf(res.res.headers, res.content)
  }

  async getObjectStream(bucket: string, key: string): Promise<ObjectBody> {
    const c = await this.clientFor(bucket)
    const res = await c.getStream(checkKey(key)).catch(async (err: unknown) => {
      // The SDK throws away the reason of a failed streamed read. HEAD gives it for a refused address.
      if (storageErrorStatus(err) === 400) await c.head(key)
      // Archived objects are the common one.
      const head =
        classifyStorageError(err) === 'forbidden' &&
        (await c.head(key).catch(() => undefined))?.res.headers
      if (
        head &&
        /archive/i.test(head['x-oss-storage-class'] ?? '') &&
        !/ongoing-request="false"/.test(head['x-oss-restore'] ?? '')
      ) {
        throw explainError(Object.assign(err as Error, { code: 'InvalidObjectState' }))
      }
      throw err
    })
    const h = (res.res.headers || {}) as Record<string, string>
    if (!h.etag) (res.stream as Readable).destroy()
    requireEtag(h.etag)
    return {
      stream: res.stream as Readable,
      size: Number(h['content-length'] || 0),
      contentType: h['content-type'],
      contentEncoding: h['content-encoding'],
      etag: cleanEtag(h.etag),
    }
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions & WritePrecondition,
  ): Promise<{ etag?: string }> {
    const signal = opts?.signal
    signal?.throwIfAborted()
    const region = await this.regionOf(bucket)
    const c = this.newClient(region, bucket)
    // ali-oss cannot cancel a request, so data goes through connections that can be cut.
    const agents = {
      agent: new http.Agent({ keepAlive: true }),
      httpsAgent: proxyAgent() ?? new https.Agent({ keepAlive: true }),
    }
    const sender = this.newClient(region, bucket, agents)
    const cut = () => {
      agents.agent.destroy()
      agents.httpsAgent.destroy()
    }
    signal?.addEventListener('abort', cut)
    try {
      return await this.upload(c, sender, checkKey(key), body, opts)
    } finally {
      signal?.removeEventListener('abort', cut)
      cut()
    }
  }

  private async upload(
    c: any,
    sender: any,
    name: string,
    body: Uint8Array | Readable,
    opts?: PutObjectOptions & WritePrecondition,
  ): Promise<{ etag?: string }> {
    const signal = opts?.signal
    const headers = { ...objectHeaders('x-oss-', opts), ...createOnly(opts) }
    const size = body instanceof Uint8Array ? body.byteLength : opts?.contentLength
    const partSize = Math.max(UPLOAD_PART_BYTES, Math.ceil((size || 0) / 10_000))
    const chunks = chunksOf(body instanceof Uint8Array ? body : bodyStream(body, opts), partSize)
    const md5 = (buf: Buffer) => createHash('md5').update(buf).digest('base64')

    // One request when everything fits in a part, otherwise a multipart upload: a single request
    // would have to finish within one timeout however large the object is.
    const first = (await chunks.next()).value || Buffer.alloc(0)
    const second = (await chunks.next()).value
    if (!second) {
      signal?.throwIfAborted()
      const request = { headers, timeout: TRANSFER_TIMEOUT }
      const res =
        first.length === 0
          ? await sender.put(name, first, request)
          : await sender.putStream(name, bodyStream(first), {
              ...request,
              headers: { ...headers, 'Content-MD5': md5(first) },
              contentLength: first.length,
            })
      opts?.onProgress?.(first.length, first.length)
      return { etag: cleanEtag(requireEtag(res.res.headers.etag)) }
    }

    const { uploadId } = await c.initMultipartUpload(name, { headers })
    let sent = 0
    return runMultipart({
      parts: (async function* () {
        yield first
        yield second
        yield* chunks
      })(),
      concurrency: 4,
      signal,
      upload: async (part, number) => {
        const res = await sender.uploadPart(
          name,
          uploadId,
          number,
          bodyStream(part),
          0,
          part.length,
          { timeout: TRANSFER_TIMEOUT, headers: { 'Content-MD5': md5(part) } },
        )
        sent += part.length
        opts?.onProgress?.(sent, size)
        return { number, etag: res.etag }
      },
      complete: (parts) => complete(c, name, uploadId, parts, opts),
      abort: () => c.abortMultipartUpload(name, uploadId),
    })
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: CopyObjectOptions,
  ): Promise<{ etag?: string }> {
    const [from, to] = await Promise.all([this.regionOf(sourceBucket), this.regionOf(destBucket)])
    if (from !== to) {
      throw new Error(`OSS cannot copy between regions on the server (${from} to ${to}).`)
    }
    const source = this.newClient(from, sourceBucket)
    const c = this.newClient(to, destBucket)
    const name = checkKey(destKey)
    const head = (await source.head(checkKey(sourceKey))).res.headers
    const attributes = parseObjectHeaders('x-oss-', head)
    const size = attributes.size
    const ifMatch = opts?.sourceIfMatch ?? attributes.etag
    const metadata = opts?.metadata ?? attributes.metadata
    const headers: Record<string, string> = {
      ...createOnly(opts),
      ...objectHeaders('x-oss-', {
        ...attributes,
        contentType: opts?.contentType ?? attributes.contentType,
        metadata: undefined,
        storageClass: opts?.storageClass,
        acl: opts?.acl,
      }),
    }

    if (size <= MAX_COPY_BYTES) {
      // Always send the attributes: copying an object onto itself drops the ones not sent.
      const res = await c.copy(name, sourceKey, sourceBucket, {
        headers: {
          ...headers,
          'If-Match': ifMatch, // ali-oss turns this into the condition on the source
          'x-oss-metadata-directive': 'REPLACE',
        },
        meta: metadata,
        timeout: TRANSFER_TIMEOUT,
      })
      return { etag: cleanEtag(res.data?.etag) }
    }

    const tag = await source.getObjectTagging(sourceKey).then(
      (res: { tag?: Record<string, string> }) => res.tag ?? {},
      (err: unknown) => {
        const code = storageErrorCode(err)
        if (code === 'NoSuchTagSet' || code === 'NotImplemented' || code === 'MethodNotAllowed') {
          return {}
        }
        throw err
      },
    )
    if (Object.keys(tag).length > 0) headers['x-oss-tagging'] = encodeTags(tag)
    const { uploadId } = await c.initMultipartUpload(name, { headers, meta: metadata })
    return runMultipart({
      parts: copyRanges(size),
      concurrency: 4,
      upload: async (range, number) => {
        const res = await c.uploadPartCopy(
          name,
          uploadId,
          number,
          range,
          { sourceKey, sourceBucketName: sourceBucket },
          { timeout: TRANSFER_TIMEOUT, headers: { 'x-oss-copy-source-if-match': ifMatch } },
        )
        return { number, etag: res.etag }
      },
      complete: (parts) => complete(c, name, uploadId, parts, opts),
      abort: () => c.abortMultipartUpload(name, uploadId),
    })
  }

  async deleteObjects(bucket: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult> {
    const c = await this.clientFor(bucket)
    return deleteInBatches(items, async (batch) => {
      const res = await c.deleteMulti(
        batch.map((b) => ({ key: checkKey(b.key), versionId: b.versionId })),
        { quiet: false },
      )
      return { deleted: res.deleted, errors: [] }
    })
  }

  async getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec = 3600,
    method: 'GET' | 'PUT' = 'GET',
  ): Promise<string> {
    const c = await this.clientFor(bucket)
    const seconds = Math.max(60, Math.min(7 * 86400, expiresInSec))
    return c.signatureUrlV4(method, seconds, undefined, checkKey(key))
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; cursor?: string; maxKeys?: number },
  ): Promise<ObjectVersionPage> {
    const c = await this.clientFor(bucket)
    const from = decodeMarkers(opts?.cursor)
    const res = await c.listObjectVersions({
      ...(opts?.prefix ? { prefix: opts.prefix } : {}),
      ...(from.key ? { keyMarker: from.key } : {}),
      ...(from.id ? { versionIdMarker: from.id } : {}),
      'max-keys': clamp(opts?.maxKeys, 1000, 1000),
    })
    return {
      // The SDK's own result leaves out IsLatest on delete markers.
      versions: parseOssObjectVersions(await c.parseXML(res.res.data)),
      truncated: res.isTruncated,
      nextCursor: res.isTruncated
        ? encodeMarkers(res.nextKeyMarker, res.nextVersionIdMarker)
        : undefined,
    }
  }

  async listMultipartUploads(
    bucket: string,
    opts?: { cursor?: string; maxUploads?: number },
  ): Promise<MultipartUploadPage> {
    const c = await this.clientFor(bucket)
    const from = decodeMarkers(opts?.cursor)
    const res = await c.listUploads({
      'max-uploads': clamp(opts?.maxUploads, 1000, 1000),
      ...(from.key ? { 'key-marker': from.key } : {}),
      ...(from.id ? { 'upload-id-marker': from.id } : {}),
    })
    return {
      uploads: res.uploads.map((u: { name: string; uploadId: string; initiated?: string }) => ({
        key: u.name,
        uploadId: u.uploadId,
        initiated: u.initiated,
      })),
      truncated: res.isTruncated,
      nextCursor: res.isTruncated
        ? encodeMarkers(res.nextKeyMarker, res.nextUploadIdMarker)
        : undefined,
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    const c = await this.clientFor(bucket)
    await c.abortMultipartUpload(checkKey(key), uploadId)
  }

  async getObjectAcl(bucket: string, key: string): Promise<string | null> {
    const c = await this.clientFor(bucket)
    const { acl } = await c.getACL(checkKey(key))
    return acl === 'default' ? null : acl
  }

  async setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void> {
    const c = await this.clientFor(bucket)
    if (Object.keys(tags).length === 0) await c.deleteObjectTagging(checkKey(key))
    else await c.putObjectTagging(checkKey(key), tags)
  }

  async getVersioning(bucket: string): Promise<BucketGovernance['versioning']> {
    try {
      const { bucket: info } = await (await this.clientFor(bucket)).getBucketInfo(bucket)
      if (!info) return 'Unknown'
      return ['Enabled', 'Suspended'].includes(info.Versioning) ? info.Versioning : 'Disabled'
    } catch {
      return 'Unknown'
    }
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const c = await this.clientFor(bucket)
    const { read, report } = sectionReader(['publicAccessBlock', 'ownership'])
    const [info, acl, cors, lc, ref, log, policy, mpu] = await Promise.all([
      read(['versioning', 'encryption'], async () => {
        const res = await c.getBucketInfo(bucket)
        if (!res.bucket) throw new Error('OSS returned no bucket info.')
        return res.bucket
      }),
      read<any>('acl', () => c.getBucketACL(bucket)),
      read<any>('cors', () => c.getBucketCORS(bucket), /^NoSuchCORSConfiguration$/),
      read<any>('lifecycle', () => c.getBucketLifecycle(bucket), /^NoSuchLifecycle$/),
      read<any>('referer', () => c.getBucketReferer(bucket)),
      read<any>('logging', () => c.getBucketLogging(bucket)),
      read(
        'policy',
        async () => {
          const res = await c.getBucketPolicy(bucket)
          // The SDK returns an empty policy, not an error, for every failed read.
          if (res.status !== 200) throw await c.requestError(res.res)
          return res.policy
        },
        /^NoSuchBucketPolicy$/,
      ),
      read('multiparts', () => this.listMultipartUploads(bucket, { maxUploads: 200 })),
    ])

    const sse = info?.ServerSideEncryptionRule
    const algorithm = sse?.SSEAlgorithm
    return {
      bucket,
      provider: 'oss',
      region: info?.Location || (await this.regionOf(bucket)),
      versioning: !info
        ? 'Unknown'
        : info.Versioning === 'Enabled' || info.Versioning === 'Suspended'
          ? info.Versioning
          : 'Disabled',
      encryption: !info ? 'Unknown' : algorithm && algorithm !== 'None' ? algorithm : 'None',
      encryptionKmsKeyId: sse?.KMSMasterKeyID || undefined,
      acl: acl?.acl,
      referer: ref ? { allowEmpty: ref.allowEmpty, referers: ref.referers || [] } : null,
      policy,
      lifecycleRules: parseOssLifecycleRules(lc?.rules || []),
      corsRules: list(cors?.rules).map((r) => ({
        allowedOrigins: strings(r.allowedOrigin) || [],
        allowedMethods: strings(r.allowedMethod) || [],
        allowedHeaders: strings(r.allowedHeader),
        exposeHeaders: strings(r.exposeHeader),
        maxAgeSeconds: toFiniteNumber(r.maxAgeSeconds),
      })),
      loggingEnabled: log?.enable,
      ...(info ? { publicBlocked: String(info.BlockPublicAccess) === 'true' } : {}),
      incompleteMultiparts: mpu?.uploads || [],
      incompleteMultipartsTruncated: mpu?.truncated,
      ...report(),
    }
  }

  private async putConfig(
    c: any,
    bucket: string,
    subres: string,
    root: string,
    value: Xml,
    headers?: Record<string, string>,
  ) {
    const params = c._bucketRequestParams('PUT', bucket, subres)
    params.content = `<?xml version="1.0" encoding="UTF-8"?>\n${toXml(root, value)}`
    params.mime = 'xml'
    params.successStatuses = [200]
    if (headers) params.headers = { ...params.headers, ...headers }
    await c.request(params)
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    const c = await this.clientFor(bucket)
    if (rules.length === 0) {
      await c.deleteBucketCORS(bucket)
      return
    }
    // ResponseVary is bucket-wide and has no place in a CorsRule, so carry it over.
    const current = await c.getBucketCORS(bucket).catch((err: unknown) => {
      if (storageErrorCode(err) === 'NoSuchCORSConfiguration') return null
      throw err
    })
    const xml: Xml = current ? await c.parseXML(current.res.data) : {}
    await this.putConfig(c, bucket, 'cors', 'CORSConfiguration', {
      CORSRule: rules.map((r) => ({
        AllowedOrigin: r.allowedOrigins,
        AllowedMethod: r.allowedMethods,
        AllowedHeader: r.allowedHeaders,
        ExposeHeader: r.exposeHeaders,
        MaxAgeSeconds: r.maxAgeSeconds,
      })),
      ResponseVary: xml.ResponseVary,
    })
  }

  async putBucketAcl(bucket: string, acl: string): Promise<void> {
    await (await this.clientFor(bucket)).putBucketACL(bucket, acl)
  }

  async putBucketReferer(bucket: string, cfg: RefererConfig | null): Promise<void> {
    const c = await this.clientFor(bucket)
    if (!cfg) {
      await c.deleteBucketReferer(bucket)
      return
    }
    // Keeps settings RefererConfig cannot express, such as the blacklist.
    const current = await c.getBucketReferer(bucket)
    const { $: _attributes, ...rest } = (await c.parseXML(current.res.data)) as Xml
    await this.putConfig(c, bucket, 'referer', 'RefererConfiguration', {
      ...rest,
      AllowEmptyReferer: cfg.allowEmpty,
      RefererList: { Referer: cfg.referers },
    })
  }

  async putBucketLifecycle(bucket: string, rules: LifecycleRuleView[]): Promise<void> {
    const c = await this.clientFor(bucket)
    if (rules.length === 0) {
      await c.deleteBucketLifecycle(bucket)
      return
    }
    // Without the header OSS refuses a rule for the whole bucket beside one for a folder. The shorter
    // time wins then, as everywhere else.
    // https://www.alibabacloud.com/help/en/oss/developer-reference/putbucketlifecycle
    await this.putConfig(
      c,
      bucket,
      'lifecycle',
      'LifecycleConfiguration',
      { Rule: serializeOssLifecycleRules(rules) },
      { 'x-oss-allow-same-action-overlap': 'true' },
    )
  }

  /** https://www.alibabacloud.com/help/en/oss/developer-reference/getbucketstat */
  private async readBucketStat(bucket: string): Promise<BucketTotals> {
    const c = await this.clientFor(bucket)
    const { stat } = await c.getBucketStat(bucket).catch((err: unknown) => {
      if (classifyStorageError(err) !== 'forbidden') throw err
      throw new Error(
        'OSS refused the request. Allow oss:GetBucketStat for this key to see bucket totals.',
      )
    })
    const num = (name: string) => toFiniteNumber(stat[name])
    const totalBytes = num('Storage')
    const measured = num('LastModifiedTime')
    if (totalBytes === undefined || !measured) {
      throw new Error('OSS has not measured this bucket yet.')
    }
    const classes = [
      ['Standard', 'Standard'],
      ['IA', 'InfrequentAccess'],
      ['Archive', 'Archive'],
      ['ColdArchive', 'ColdArchive'],
      ['DeepColdArchive', 'DeepColdArchive'],
    ].map(([storageClass, name]) => ({
      storageClass: storageClass!,
      // `<name>Storage` is the billed size, which counts small objects as 64 KB.
      bytes: num(`${name}RealStorage`) ?? num(`${name}Storage`) ?? 0,
      objectCount: num(`${name}ObjectCount`) ?? 0,
    }))
    const parts = num('MultipartPartStorage')
    return {
      source: 'OSS GetBucketStat',
      asOf: new Date(measured * 1000).toISOString(),
      totalBytes,
      objectCount: num('ObjectCount'),
      classes: classes.filter((x) => x.bytes > 0 || x.objectCount > 0),
      trend: [],
      notes: [
        'OSS keeps no history of these numbers, and they can be more than an hour old.',
        ...(parts ? [`The parts of unfinished uploads hold ${parts} bytes.`] : []),
      ],
    }
  }
}

/** Takes the parsed `ListVersionsResult` XML. */
export function parseOssObjectVersions(xml: Xml): ObjectVersion[] {
  const parse = (v: Xml, isDeleteMarker: boolean): ObjectVersion => ({
    key: String(v.Key),
    versionId: String(v.VersionId || 'null'),
    isLatest: v.IsLatest === 'true',
    isDeleteMarker,
    size: toFiniteNumber(v.Size) ?? 0,
    lastModified: String(v.LastModified || ''),
    etag: cleanEtag(v.ETag as string | undefined),
    storageClass: v.StorageClass as string | undefined,
  })
  return sortVersions([
    ...list(xml.Version).map((v) => parse(v, false)),
    ...list(xml.DeleteMarker).map((v) => parse(v, true)),
  ])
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
    const abortMpu = r.abortMultipartUpload as { days?: number | string } | undefined
    return {
      id: String(r.id || `rule-${idx + 1}`),
      status: r.status === 'Enabled' ? 'Enabled' : 'Disabled',
      prefix: String(r.prefix || ''),
      ...(minObjectSizeBytes !== undefined ? { minObjectSizeBytes } : {}),
      ...(transitions.length > 0 ? { transitions } : {}),
      expirationDays: toFiniteNumber(exp?.days),
      noncurrentExpirationDays: toFiniteNumber(ncExp?.noncurrentDays),
      abortIncompleteMultipartDays: toFiniteNumber(abortMpu?.days),
      raw: r,
    }
  })
}

export function serializeOssLifecycleRules(rules: LifecycleRuleView[]): Xml[] {
  return rules.map((r) => {
    if (r.raw && typeof r.raw === 'object') {
      const raw = r.raw as Xml
      assertRuleMatchesRaw(r, parseOssLifecycleRules([raw])[0]!, Boolean(raw.id))
      return structuredClone(raw)
    }
    const days = (n: number | undefined) => (n === undefined ? undefined : { days: n })
    return {
      id: r.id,
      prefix: r.prefix ?? '',
      status: r.status,
      filter:
        r.minObjectSizeBytes === undefined
          ? undefined
          : { objectSizeGreaterThan: r.minObjectSizeBytes },
      expiration: days(r.expirationDays),
      transition: r.transitions?.map((t) => ({ days: t.days, storageClass: t.storageClass })),
      noncurrentVersionExpiration:
        r.noncurrentExpirationDays === undefined
          ? undefined
          : { noncurrentDays: r.noncurrentExpirationDays },
      abortMultipartUpload: days(r.abortIncompleteMultipartDays),
    }
  })
}
