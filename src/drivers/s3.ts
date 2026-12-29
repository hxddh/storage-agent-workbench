/**
 * Official AWS SDK v3 StorageDriver covering AWS S3, Cloudflare R2, MinIO, Ceph RGW,
 * and S3-compatible stores. Zero hand-rolled XML regexes — full native SDK reliability.
 */
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCorsCommand,
  DeleteBucketEncryptionCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectsCommand,
  DeletePublicAccessBlockCommand,
  GetBucketAclCommand,
  GetBucketCorsCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketLoggingCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectAclCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  GetPublicAccessBlockCommand,
  type Grant,
  HeadBucketCommand,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  type LifecycleRule,
  ListBucketInventoryConfigurationsCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type ObjectCannedACL,
  type Permission,
  PutBucketCorsCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type S3ClientConfig,
  type StorageClass,
  type TransitionDefaultMinimumObjectSize,
  type TransitionStorageClass,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { assertSafeExternalUrl } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import { storageErrorCode, storageErrorStatus } from './errors.js'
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
  runMultipart,
  sectionReader,
  sortVersions,
} from './shared.js'
import type {
  BucketGovernance,
  BucketInfo,
  BucketInventoryConfig,
  CloudProvider,
  ConnectionTestResult,
  CopyObjectOptions,
  CorsRule,
  DeleteObjectItem,
  DeleteObjectsResult,
  EncryptionConfig,
  LifecycleRuleView,
  ListPage,
  MultipartUploadPage,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  ObjectVersionPage,
  PublicAccessBlockConfig,
  PutObjectOptions,
  StorageDriver,
  WritePrecondition,
} from './types.js'

const MAX_COPY_BYTES = 5 * 1024 ** 3
const UPLOAD_PART_BYTES = 8 * 1024 * 1024

function objectParams(opts?: PutObjectOptions) {
  return {
    ContentType: opts?.contentType,
    StorageClass: opts?.storageClass as StorageClass | undefined,
    CacheControl: opts?.cacheControl,
    ContentEncoding: opts?.contentEncoding,
    ContentDisposition: opts?.contentDisposition,
    ContentLanguage: opts?.contentLanguage,
    Metadata: opts?.metadata,
    Tagging: opts?.tags && Object.keys(opts.tags).length > 0 ? encodeTags(opts.tags) : undefined,
    ACL: opts?.acl as ObjectCannedACL | undefined,
    ...(opts?.native as ReturnType<typeof nativeFields> | undefined),
  }
}

function nativeFields(head: HeadObjectCommandOutput) {
  const expires = head.ExpiresString ? new Date(head.ExpiresString) : undefined
  return {
    Expires: expires && !Number.isNaN(expires.getTime()) ? expires : undefined,
    WebsiteRedirectLocation: head.WebsiteRedirectLocation,
    ...(head.ServerSideEncryption?.startsWith('aws:kms')
      ? {
          ServerSideEncryption: head.ServerSideEncryption,
          SSEKMSKeyId: head.SSEKMSKeyId,
          BucketKeyEnabled: head.BucketKeyEnabled,
        }
      : {}),
  }
}

/** Every element of a lifecycle configuration this SDK can write. It drops the others silently. */
const LIFECYCLE_ELEMENTS = new Set(
  `LifecycleConfiguration Rule ID Status Prefix Filter And Tag Key Value ObjectSizeGreaterThan
  ObjectSizeLessThan Expiration Date Days ExpiredObjectDeleteMarker Transition StorageClass
  NoncurrentVersionTransition NoncurrentVersionExpiration NoncurrentDays NewerNoncurrentVersions
  AbortIncompleteMultipartUpload DaysAfterInitiation`.split(/\s+/),
)

function toReadable(body: unknown): Readable {
  if (body instanceof Readable) return body
  if (
    body &&
    typeof (body as { transformToWebStream?: () => ReadableStream }).transformToWebStream ===
      'function'
  ) {
    const webStream = (
      body as { transformToWebStream: () => ReadableStream }
    ).transformToWebStream()
    return Readable.fromWeb(webStream as never)
  }
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return Readable.from([Buffer.from(body)])
  }
  return Readable.from([])
}

async function bodyToUint8Array(body: unknown): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0)
  if (
    typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray ===
    'function'
  ) {
    return (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray()
  }
  const chunks: Buffer[] = []
  for await (const chunk of toReadable(body)) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  return new Uint8Array(Buffer.concat(chunks))
}

function encodeCopySource(bucket: string, key: string): string {
  return `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
}

export class S3StorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  private readonly client: S3Client
  private readonly presignIn: (region: string) => S3Client
  private readonly presignClients = new Map<string, S3Client>()

  constructor(profile: StorageProfile) {
    this.id = profile.name
    this.provider = profile.provider
    this.region = profile.region || (profile.provider === 'r2' ? 'auto' : 'us-east-1')
    this.endpoint = profile.endpoint?.trim() || undefined
    if (this.endpoint) {
      assertSafeExternalUrl(
        this.endpoint.includes('://') ? this.endpoint : `https://${this.endpoint}`,
        'S3 endpoint',
      )
    }
    this.defaultBucket = profile.defaultBucket?.trim() || undefined

    const forcePathStyle =
      profile.forcePathStyle ??
      (profile.provider === 'r2' ||
        profile.provider === 'minio' ||
        profile.provider === 's3-compatible' ||
        Boolean(
          this.endpoint &&
            /localhost|127\.0\.0\.1|:\d+|\.r2\.cloudflarestorage\.com/i.test(this.endpoint),
        ))

    const config: S3ClientConfig = {
      region: this.region,
      endpoint: this.endpoint,
      forcePathStyle,
      followRegionRedirects: profile.provider === 'aws' && !this.endpoint,
      credentials: {
        accessKeyId: profile.accessKeyId,
        secretAccessKey: profile.secretAccessKey,
        sessionToken: profile.sessionToken,
      },
      maxAttempts: 3,
    }
    this.client = new S3Client(config)
    // By default a presigned PUT is signed with the checksum of an empty body, which no upload matches.
    this.presignIn = (region) =>
      new S3Client({ ...config, region, requestChecksumCalculation: 'WHEN_REQUIRED' })
  }

  destroy(): void {
    this.client.destroy()
    for (const client of this.presignClients.values()) client.destroy()
  }

  /** A signature names the region and nothing follows a redirect for it, so AWS is asked first. */
  private async presignClientFor(bucket: string): Promise<S3Client> {
    let region = this.region
    if (this.provider === 'aws' && !this.endpoint) {
      const head = await this.client
        .send(new HeadBucketCommand({ Bucket: bucket }))
        .catch(() => undefined)
      region = head?.BucketRegion || region
    }
    const client = this.presignClients.get(region) ?? this.presignIn(region)
    this.presignClients.set(region, client)
    return client
  }

  /** Not an S3 feature here, as opposed to a read that failed. */
  private isUnsupported(err: unknown): boolean {
    if (storageErrorCode(err) === 'NotImplemented' || storageErrorStatus(err) === 501) return true
    // AWS answers 405 to callers outside the bucket owner's account: that is a denied read.
    return this.provider !== 'aws' && storageErrorStatus(err) === 405
  }

  /**
   * AWS documents If-Match / If-None-Match for PutObject, CompleteMultipartUpload and CopyObject. R2
   * and MinIO document "must not exist" for uploads. Others may reject or ignore it, so none is sent.
   */
  private preconditions(opts?: WritePrecondition, serverCopy = false) {
    if (this.provider === 'aws') return { IfMatch: opts?.ifMatch, IfNoneMatch: opts?.ifNoneMatch }
    const createOnly = (this.provider === 'r2' || this.provider === 'minio') && !serverCopy
    return createOnly ? { IfNoneMatch: opts?.ifNoneMatch } : {}
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    try {
      if (this.defaultBucket) {
        await this.client.send(new HeadBucketCommand({ Bucket: this.defaultBucket }))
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
      if (/SignatureDoesNotMatch/i.test(msg)) {
        hint =
          'Secret Access Key or Region/Endpoint mismatch — verify credentials and path-style setting.'
      } else if (/AccessDenied|403/i.test(msg)) {
        hint =
          'Credentials work, but s3:ListAllMyBuckets is denied. Set a Default Bucket name in connection settings.'
      } else if (/ENOTFOUND|ECONNREFUSED|fetch failed/i.test(msg)) {
        hint =
          'Network/Endpoint unreachable — verify Endpoint URL and protocol (http:// vs https://).'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: this.region }]
    }
    const buckets: BucketInfo[] = []
    let token: string | undefined
    do {
      // AWS reports each bucket's region only when the request is paginated.
      const cmd = new ListBucketsCommand(
        this.provider === 'aws' ? { MaxBuckets: 1000, ContinuationToken: token } : {},
      )
      let r2Next: string | undefined
      if (this.provider === 'r2') {
        // R2 pages with headers of its own, which the SDK does not know.
        cmd.middlewareStack.add(
          (next) => async (args) => {
            const request = args.request as { headers: Record<string, string> }
            if (token) request.headers['cf-continuation-token'] = token
            const result = await next(args)
            const { headers } = result.response as { headers: Record<string, string> }
            r2Next = headers['cf-next-continuation-token']
            return result
          },
          { step: 'build', name: 'r2Pages' },
        )
      }
      const res = await this.client.send(cmd)
      for (const b of res.Buckets || []) {
        if (!b.Name) continue
        buckets.push({
          name: b.Name,
          region: b.BucketRegion || this.region,
          creationDate: b.CreationDate?.toISOString(),
        })
      }
      token = this.provider === 'aws' ? res.ContinuationToken : r2Next
    } while (token)
    return buckets
  }

  async createBucket(name: string): Promise<void> {
    await this.client.send(
      new CreateBucketCommand({
        Bucket: name,
        ...(this.provider === 'aws' && this.region !== 'us-east-1'
          ? { CreateBucketConfiguration: { LocationConstraint: this.region as never } }
          : {}),
      }),
    )
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const res = await this.client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        Delimiter: delimiter,
        ContinuationToken: opts?.cursor || undefined,
        MaxKeys: Math.min(1000, Math.max(1, opts?.maxKeys ?? 500)),
      }),
    )

    const folders: ObjectEntry[] = (res.CommonPrefixes || [])
      .filter((p) => Boolean(p.Prefix))
      .map((p) => {
        const key = p.Prefix!
        const trimmed = key.slice(prefix.length).replace(/\/$/, '')
        return {
          key,
          name: trimmed || key,
          isFolder: true,
          size: 0,
        }
      })

    const objects: ObjectEntry[] = (res.Contents || [])
      .filter((o) => Boolean(o.Key) && o.Key !== prefix)
      .map((o) => {
        const key = o.Key!
        const name = key.slice(prefix.length) || key.split('/').pop() || key
        return {
          key,
          name,
          isFolder: key.endsWith('/') && (o.Size ?? 0) === 0,
          size: o.Size ?? 0,
          lastModified: o.LastModified?.toISOString(),
          storageClass: o.StorageClass || 'STANDARD',
          etag: cleanEtag(o.ETag),
        }
      })

    return {
      bucket,
      prefix,
      folders,
      objects,
      nextCursor: res.IsTruncated ? res.NextContinuationToken : undefined,
      truncated: Boolean(res.IsTruncated),
    }
  }

  /** Throws on failure, except where the store has no object tags at all. */
  private async readTags(bucket: string, key: string): Promise<Record<string, string>> {
    try {
      const res = await this.client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }))
      return Object.fromEntries((res.TagSet || []).map((t) => [t.Key || '', t.Value ?? '']))
    } catch (err) {
      if (storageErrorCode(err) === 'NoSuchTagSet' || this.isUnsupported(err)) return {}
      throw err
    }
  }

  async statObject(bucket: string, key: string): Promise<ObjectStat> {
    const [head, tags] = await Promise.all([
      this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      this.readTags(bucket, key).catch(() => null),
    ])
    return {
      key,
      size: head.ContentLength ?? 0,
      etag: cleanEtag(head.ETag),
      contentType: head.ContentType,
      lastModified: head.LastModified?.toISOString(),
      storageClass: head.StorageClass || 'STANDARD',
      cacheControl: head.CacheControl,
      contentEncoding: head.ContentEncoding,
      contentDisposition: head.ContentDisposition,
      contentLanguage: head.ContentLanguage,
      versionId: head.VersionId,
      metadata: head.Metadata || {},
      tags: tags || {},
      ...(tags ? {} : { tagsUnreadable: true }),
      native: nativeFields(head),
    }
  }

  async getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}`,
      }),
    )
    return bodyToUint8Array(res.Body)
  }

  async getObjectStream(
    bucket: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string; etag?: string }> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    return {
      stream: toReadable(res.Body),
      size: res.ContentLength ?? 0,
      contentType: res.ContentType,
      etag: cleanEtag(res.ETag),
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
    const params = {
      Bucket: bucket,
      Key: key,
      ...objectParams(opts),
      ...this.preconditions(opts),
    }
    if (!(body instanceof Readable) && body.byteLength <= UPLOAD_PART_BYTES) {
      const res = await this.client.send(new PutObjectCommand({ ...params, Body: body }), {
        abortSignal: signal,
      })
      opts?.onProgress?.(body.byteLength, body.byteLength)
      return { etag: cleanEtag(res.ETag) }
    }
    const size = body instanceof Readable ? opts?.contentLength : body.byteLength
    // Upload's own abort returns before the parts are cleaned up. Failing its requests instead makes
    // done() wait until the multipart upload has been aborted.
    const client = {
      config: this.client.config,
      send: (cmd: never) =>
        this.client.send(
          cmd,
          (cmd as unknown) instanceof AbortMultipartUploadCommand ? {} : { abortSignal: signal },
        ),
    } as unknown as S3Client
    const upload = new Upload({
      client,
      params: {
        ...params,
        Body: body instanceof Readable ? bodyStream(body, opts) : body,
      },
      queueSize: 4,
      partSize: Math.max(UPLOAD_PART_BYTES, Math.ceil((size || 0) / 10_000)),
    })
    if (opts?.onProgress) {
      upload.on('httpUploadProgress', (p) => opts.onProgress?.(p.loaded ?? 0, p.total ?? size))
    }
    const done = await upload.done()
    return { etag: cleanEtag(done.ETag) }
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: CopyObjectOptions,
  ): Promise<{ etag?: string }> {
    const head = await this.client.send(
      new HeadObjectCommand({ Bucket: sourceBucket, Key: sourceKey }),
    )
    const size = head.ContentLength ?? 0
    const inPlace = sourceBucket === destBucket && sourceKey === destKey
    const { Expires, ...unchanged } = nativeFields(head)
    const target = {
      Bucket: destBucket,
      Key: destKey,
      StorageClass: opts?.storageClass as StorageClass | undefined,
      ACL: opts?.acl as ObjectCannedACL | undefined,
      // S3 never copies these; rewriting an object in place must not drop them.
      ...(inPlace ? unchanged : {}),
    }
    const attributes = {
      ContentType: opts?.contentType ?? head.ContentType,
      Metadata: opts?.metadata ?? head.Metadata,
      CacheControl: head.CacheControl,
      ContentEncoding: head.ContentEncoding,
      ContentDisposition: head.ContentDisposition,
      ContentLanguage: head.ContentLanguage,
      Expires,
    }
    const source = {
      CopySource: encodeCopySource(sourceBucket, sourceKey),
      // The attributes above came from this version of the source, so the bytes must too.
      CopySourceIfMatch: opts?.sourceIfMatch ?? head.ETag,
    }
    if (size <= MAX_COPY_BYTES) {
      const replace = opts?.metadata !== undefined || opts?.contentType !== undefined
      const res = await this.client.send(
        new CopyObjectCommand({
          ...target,
          ...source,
          ...(replace ? attributes : {}),
          MetadataDirective: replace ? 'REPLACE' : 'COPY',
          ...this.preconditions(opts, true),
        }),
      )
      return { etag: cleanEtag(res.CopyObjectResult?.ETag) }
    }

    const tags = await this.readTags(sourceBucket, sourceKey)
    const { UploadId } = await this.client.send(
      new CreateMultipartUploadCommand({
        ...target,
        ...attributes,
        Tagging: Object.keys(tags).length > 0 ? encodeTags(tags) : undefined,
      }),
    )
    const upload = { Bucket: destBucket, Key: destKey, UploadId }
    return runMultipart({
      parts: copyRanges(size),
      concurrency: 4,
      upload: async (range, PartNumber) => {
        const res = await this.client.send(
          new UploadPartCopyCommand({
            ...upload,
            ...source,
            PartNumber,
            CopySourceRange: `bytes=${range}`,
          }),
        )
        return { PartNumber, ETag: res.CopyPartResult?.ETag }
      },
      complete: async (Parts) => {
        const res = await this.client.send(
          new CompleteMultipartUploadCommand({
            ...upload,
            MultipartUpload: { Parts },
            ...this.preconditions(opts),
          }),
        )
        return { etag: cleanEtag(res.ETag) }
      },
      abort: () => this.client.send(new AbortMultipartUploadCommand(upload)),
    })
  }

  async deleteObjects(bucket: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult> {
    return deleteInBatches(items, async (batch) => {
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: batch.map((it) => ({
              Key: it.key,
              VersionId: it.versionId,
              // S3 compares the ETag with the current version only.
              ETag: this.provider === 'aws' && !it.versionId ? it.ifMatch : undefined,
            })),
            Quiet: false,
          },
        }),
      )
      return { deleted: res.Deleted || [], errors: res.Errors || [] }
    })
  }

  async getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec = 3600,
    method: 'GET' | 'PUT' = 'GET',
  ): Promise<string> {
    const cmd =
      method === 'PUT'
        ? new PutObjectCommand({ Bucket: bucket, Key: key })
        : new GetObjectCommand({ Bucket: bucket, Key: key })
    return getSignedUrl(await this.presignClientFor(bucket), cmd, {
      expiresIn: Math.max(60, Math.min(7 * 86400, expiresInSec)),
    })
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; cursor?: string; maxKeys?: number },
  ): Promise<ObjectVersionPage> {
    const from = decodeMarkers(opts?.cursor)
    const res = await this.client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: opts?.prefix || undefined,
        KeyMarker: from.key,
        VersionIdMarker: from.id,
        MaxKeys: clamp(opts?.maxKeys, 1000, 1000),
      }),
    )
    const out: ObjectVersion[] = []
    for (const v of res.Versions || []) {
      if (!v.Key) continue
      out.push({
        key: v.Key,
        versionId: v.VersionId || 'null',
        isLatest: Boolean(v.IsLatest),
        isDeleteMarker: false,
        size: v.Size ?? 0,
        lastModified: v.LastModified?.toISOString() || '',
        etag: cleanEtag(v.ETag),
        storageClass: v.StorageClass,
      })
    }
    for (const d of res.DeleteMarkers || []) {
      if (!d.Key) continue
      out.push({
        key: d.Key,
        versionId: d.VersionId || 'null',
        isLatest: Boolean(d.IsLatest),
        isDeleteMarker: true,
        size: 0,
        lastModified: d.LastModified?.toISOString() || '',
      })
    }
    const truncated = Boolean(res.IsTruncated)
    return {
      versions: sortVersions(out),
      truncated,
      nextCursor: truncated ? encodeMarkers(res.NextKeyMarker, res.NextVersionIdMarker) : undefined,
    }
  }

  async listMultipartUploads(
    bucket: string,
    opts?: { cursor?: string; maxUploads?: number },
  ): Promise<MultipartUploadPage> {
    const from = decodeMarkers(opts?.cursor)
    const res = await this.client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        KeyMarker: from.key,
        UploadIdMarker: from.id,
        MaxUploads: clamp(opts?.maxUploads, 1000, 1000),
      }),
    )
    const truncated = Boolean(res.IsTruncated)
    return {
      uploads: (res.Uploads || []).map((u) => ({
        key: u.Key || '',
        uploadId: u.UploadId || '',
        initiated: u.Initiated?.toISOString(),
      })),
      truncated,
      nextCursor: truncated ? encodeMarkers(res.NextKeyMarker, res.NextUploadIdMarker) : undefined,
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
    )
  }

  async getObjectAcl(bucket: string, key: string): Promise<string | null> {
    try {
      const res = await this.client.send(new GetObjectAclCommand({ Bucket: bucket, Key: key }))
      const grants = res.Grants ?? []
      if (grants.some((g) => !g.Grantee?.URI && g.Grantee?.ID !== res.Owner?.ID)) return 'custom'
      const acl = describeAcl(grants)
      if (acl === 'private') return null
      // The other results are combinations no canned ACL can express.
      return /^(public-read|public-read-write|authenticated-read)$/.test(acl) ? acl : 'custom'
    } catch (err) {
      if (this.isUnsupported(err)) return null
      throw err
    }
  }

  async setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void> {
    await this.client.send(
      new PutObjectTaggingCommand({
        Bucket: bucket,
        Key: key,
        Tagging: {
          TagSet: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
        },
      }),
    )
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const { unreadable, read } = sectionReader((err) => this.isUnsupported(err))
    const Bucket = bucket
    const [bpa, policy, enc, ver, own, lc, cors, log, acl, mpu] = await Promise.all([
      read(
        'publicAccessBlock',
        () => this.client.send(new GetPublicAccessBlockCommand({ Bucket })),
        /^NoSuchPublicAccessBlockConfiguration$/,
      ),
      read(
        'policy',
        async () => {
          const res = await this.client.send(new GetBucketPolicyCommand({ Bucket }))
          return res.Policy ? (JSON.parse(res.Policy) as Record<string, unknown>) : null
        },
        /^NoSuchBucketPolicy$/,
      ),
      read(
        'encryption',
        () => this.client.send(new GetBucketEncryptionCommand({ Bucket })),
        /^ServerSideEncryptionConfigurationNotFoundError$/,
      ),
      read('versioning', () => this.client.send(new GetBucketVersioningCommand({ Bucket }))),
      read(
        'ownership',
        () => this.client.send(new GetBucketOwnershipControlsCommand({ Bucket })),
        /^OwnershipControlsNotFoundError$/,
      ),
      read(
        'lifecycle',
        () => this.client.send(new GetBucketLifecycleConfigurationCommand({ Bucket })),
        /^NoSuchLifecycleConfiguration$/,
      ),
      read(
        'cors',
        () => this.client.send(new GetBucketCorsCommand({ Bucket })),
        /^NoSuchCORSConfiguration$/,
      ),
      read('logging', () => this.client.send(new GetBucketLoggingCommand({ Bucket }))),
      read('acl', () => this.client.send(new GetBucketAclCommand({ Bucket }))),
      read('multiparts', () => this.listMultipartUploads(bucket, { maxUploads: 200 })),
    ])

    const encRule = enc?.ServerSideEncryptionConfiguration?.Rules?.[0]
    const encDefault = encRule?.ApplyServerSideEncryptionByDefault
    const pab = bpa?.PublicAccessBlockConfiguration
    const corsRules: CorsRule[] = (cors?.CORSRules || []).map((c) => ({
      id: c.ID,
      allowedOrigins: c.AllowedOrigins || [],
      allowedMethods: c.AllowedMethods || [],
      allowedHeaders: c.AllowedHeaders,
      exposeHeaders: c.ExposeHeaders,
      maxAgeSeconds: c.MaxAgeSeconds,
    }))

    return {
      bucket,
      provider: this.provider,
      region: this.region,
      versioning: unreadable.has('versioning')
        ? 'Unknown'
        : ver?.Status === 'Enabled'
          ? 'Enabled'
          : ver?.Status === 'Suspended'
            ? 'Suspended'
            : 'Disabled',
      encryption: unreadable.has('encryption') ? 'Unknown' : encDefault?.SSEAlgorithm || 'None',
      encryptionKmsKeyId: encDefault?.KMSMasterKeyID,
      encryptionBucketKey: encRule?.BucketKeyEnabled,
      ownership: own?.OwnershipControls?.Rules?.[0]?.ObjectOwnership,
      acl: acl ? describeAcl(acl.Grants || []) : undefined,
      publicAccessBlock: pab
        ? {
            blockPublicAcls: Boolean(pab.BlockPublicAcls),
            ignorePublicAcls: Boolean(pab.IgnorePublicAcls),
            blockPublicPolicy: Boolean(pab.BlockPublicPolicy),
            restrictPublicBuckets: Boolean(pab.RestrictPublicBuckets),
          }
        : null,
      policy,
      lifecycleRules: (lc?.Rules || []).map(parseS3LifecycleRule),
      lifecycleTransitionMinSize: lc?.TransitionDefaultMinimumObjectSize,
      corsRules,
      loggingEnabled: log ? Boolean(log.LoggingEnabled?.TargetBucket) : undefined,
      incompleteMultiparts: mpu?.uploads || [],
      incompleteMultipartsTruncated: mpu?.truncated,
      ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    }
  }

  async putBucketPublicAccessBlock(
    bucket: string,
    cfg: PublicAccessBlockConfig | null,
  ): Promise<void> {
    if (!cfg) {
      await this.client.send(new DeletePublicAccessBlockCommand({ Bucket: bucket }))
      return
    }
    await this.client.send(
      new PutPublicAccessBlockCommand({
        Bucket: bucket,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: cfg.blockPublicAcls,
          IgnorePublicAcls: cfg.ignorePublicAcls,
          BlockPublicPolicy: cfg.blockPublicPolicy,
          RestrictPublicBuckets: cfg.restrictPublicBuckets,
        },
      }),
    )
  }

  async putBucketPolicy(bucket: string, policy: Record<string, unknown> | null): Promise<void> {
    if (!policy) {
      await this.client.send(new DeleteBucketPolicyCommand({ Bucket: bucket }))
      return
    }
    await this.client.send(
      new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }),
    )
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    if (rules.length === 0) {
      await this.client.send(new DeleteBucketCorsCommand({ Bucket: bucket }))
      return
    }
    await this.client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: rules.map((r) => ({
            ID: r.id,
            AllowedOrigins: r.allowedOrigins,
            AllowedMethods: r.allowedMethods,
            AllowedHeaders: r.allowedHeaders,
            ExposeHeaders: r.exposeHeaders,
            MaxAgeSeconds: r.maxAgeSeconds,
          })),
        },
      }),
    )
  }

  async putBucketLifecycle(
    bucket: string,
    rules: LifecycleRuleView[],
    opts?: { transitionMinSize?: string },
  ): Promise<void> {
    if (rules.length === 0) {
      await this.client.send(new DeleteBucketLifecycleCommand({ Bucket: bucket }))
      return
    }
    const Rules = rules.map((r) => serializeS3LifecycleRule(r) as never)
    await this.assertLifecycleUnderstood(bucket)
    await this.client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules,
        },
        TransitionDefaultMinimumObjectSize: opts?.transitionMinSize as
          | TransitionDefaultMinimumObjectSize
          | undefined,
      }),
    )
  }

  /** The write replaces everything, so settings that the SDK did not show us would be deleted. */
  private async assertLifecycleUnderstood(bucket: string): Promise<void> {
    const cmd = new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })
    let xml = ''
    cmd.middlewareStack.add(
      (next) => async (args) => {
        const result = await next(args)
        const response = result.response as { body?: unknown }
        const body = Buffer.from(await bodyToUint8Array(response.body))
        xml = body.toString('utf8')
        response.body = Readable.from([body])
        return result
      },
      { step: 'deserialize', name: 'keepXml', priority: 'low' },
    )
    try {
      await this.client.send(cmd)
    } catch (err) {
      if (storageErrorCode(err) === 'NoSuchLifecycleConfiguration') return
      throw err
    }
    const names = [...xml.matchAll(/<([A-Za-z][\w.-]*)/g)].map((m) => m[1]!)
    const unknown = [...new Set(names)].filter((n) => !LIFECYCLE_ELEMENTS.has(n))
    if (unknown.length > 0) {
      throw new Error(
        `The lifecycle rules of "${bucket}" use settings this version does not know (${unknown.join(', ')}). Writing would delete them, so nothing was written.`,
      )
    }
  }

  async putBucketEncryption(bucket: string, cfg: EncryptionConfig | null): Promise<void> {
    if (!cfg) {
      await this.client.send(new DeleteBucketEncryptionCommand({ Bucket: bucket }))
      return
    }
    // The write replaces the whole rule, so keep the bucket's SSE-C block, which `cfg` cannot express.
    const current = await this.client
      .send(new GetBucketEncryptionCommand({ Bucket: bucket }))
      .catch((err) => {
        if (storageErrorCode(err) === 'ServerSideEncryptionConfigurationNotFoundError') return null
        throw err
      })
    await this.client.send(
      new PutBucketEncryptionCommand({
        Bucket: bucket,
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: {
                SSEAlgorithm: cfg.algorithm,
                KMSMasterKeyID: cfg.kmsKeyId,
              },
              BucketKeyEnabled: cfg.bucketKeyEnabled,
              BlockedEncryptionTypes:
                current?.ServerSideEncryptionConfiguration?.Rules?.[0]?.BlockedEncryptionTypes,
            },
          ],
        },
      }),
    )
  }

  async listBucketInventories(bucket: string): Promise<BucketInventoryConfig[]> {
    const out: BucketInventoryConfig[] = []
    let token: string | undefined
    do {
      const res = await this.client.send(
        new ListBucketInventoryConfigurationsCommand({ Bucket: bucket, ContinuationToken: token }),
      )
      for (const cfg of res.InventoryConfigurationList || []) {
        const dest = cfg.Destination?.S3BucketDestination
        const prefix = (dest?.Prefix || '').replace(/^\/+/, '')
        out.push({
          id: cfg.Id || 'inventory',
          destinationBucket: (dest?.Bucket || '').replace(/^arn:aws[^:]*:s3:::/i, '') || bucket,
          destinationPrefix: prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix,
          format: dest?.Format,
          enabled: cfg.IsEnabled !== false,
        })
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)
    return out
  }
}

/** The canned-ACL name that matches the public part of the grants. */
function describeAcl(grants: Grant[]): string {
  const to = (group: string) =>
    new Set(
      grants
        .filter((g) => g.Grantee?.URI === `http://acs.amazonaws.com/groups/global/${group}`)
        .map((g) => g.Permission),
    )
  const everyone = to('AllUsers')
  if (['WRITE', 'WRITE_ACP', 'FULL_CONTROL'].some((p) => everyone.has(p as Permission))) {
    return 'public-read-write'
  }
  if (everyone.size > 0) return 'public-read'
  const signedIn = to('AuthenticatedUsers')
  if (signedIn.size > 0) {
    return [...signedIn].every((p) => p?.startsWith('READ'))
      ? 'authenticated-read'
      : 'authenticated-read-write'
  }
  return 'private'
}

function parseS3LifecycleRule(r: LifecycleRule, idx: number): LifecycleRuleView {
  return {
    id: r.ID || `rule-${idx + 1}`,
    status: r.Status === 'Enabled' ? 'Enabled' : 'Disabled',
    prefix: r.Filter?.Prefix ?? r.Prefix ?? r.Filter?.And?.Prefix ?? '',
    minObjectSizeBytes: r.Filter?.ObjectSizeGreaterThan ?? r.Filter?.And?.ObjectSizeGreaterThan,
    transitions: (r.Transitions || [])
      .filter((t) => Boolean(t.StorageClass))
      .map((t) => ({ days: t.Days, storageClass: t.StorageClass! })),
    expirationDays: r.Expiration?.Days,
    noncurrentExpirationDays: r.NoncurrentVersionExpiration?.NoncurrentDays,
    abortIncompleteMultipartDays: r.AbortIncompleteMultipartUpload?.DaysAfterInitiation,
    raw: r,
  }
}

function reviveS3DateFields(rule: Record<string, unknown>): void {
  const reviveDate = (obj: Record<string, unknown> | undefined) => {
    if (!obj || typeof obj !== 'object') return
    if (typeof obj.Date === 'string' && obj.Date) {
      const parsed = new Date(obj.Date)
      if (!Number.isNaN(parsed.getTime())) obj.Date = parsed
    }
  }
  reviveDate(rule.Expiration as Record<string, unknown> | undefined)
  if (Array.isArray(rule.Transitions)) {
    for (const t of rule.Transitions) reviveDate(t as Record<string, unknown>)
  }
}

export function serializeS3LifecycleRule(r: LifecycleRuleView): Record<string, unknown> {
  if (r.raw && typeof r.raw === 'object') {
    const base = structuredClone(r.raw) as LifecycleRule & Record<string, unknown>
    reviveS3DateFields(base)
    assertRuleMatchesRaw(r, parseS3LifecycleRule(base, 0), Boolean(base.ID))
    return base
  }

  const filter: Record<string, unknown> = {}
  if (r.prefix && r.minObjectSizeBytes !== undefined) {
    filter.And = {
      Prefix: r.prefix,
      ObjectSizeGreaterThan: r.minObjectSizeBytes,
    }
  } else if (r.minObjectSizeBytes !== undefined) {
    filter.ObjectSizeGreaterThan = r.minObjectSizeBytes
  } else {
    filter.Prefix = r.prefix ?? ''
  }
  return {
    ID: r.id,
    Status: r.status,
    Filter: filter,
    ...(r.transitions?.length
      ? {
          Transitions: r.transitions.map((t) => ({
            Days: t.days,
            StorageClass: t.storageClass as TransitionStorageClass,
          })),
        }
      : {}),
    ...(r.expirationDays !== undefined ? { Expiration: { Days: r.expirationDays } } : {}),
    ...(r.noncurrentExpirationDays !== undefined
      ? { NoncurrentVersionExpiration: { NoncurrentDays: r.noncurrentExpirationDays } }
      : {}),
    ...(r.abortIncompleteMultipartDays !== undefined
      ? {
          AbortIncompleteMultipartUpload: {
            DaysAfterInitiation: r.abortIncompleteMultipartDays,
          },
        }
      : {}),
  }
}
