/**
 * Official AWS SDK v3 StorageDriver covering AWS S3, Cloudflare R2, MinIO, Ceph RGW,
 * and S3-compatible stores. Zero hand-rolled XML regexes — full native SDK reliability.
 */
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCorsCommand,
  DeleteBucketEncryptionCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectsCommand,
  GetBucketCorsCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketLoggingCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketInventoryConfigurationsCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type StorageClass,
  type TransitionStorageClass,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { assertSafeExternalUrl } from '../safety/url.js'
import type { StorageProfile } from '../state/files.js'
import type {
  BucketGovernance,
  BucketInfo,
  BucketInventoryConfig,
  CloudProvider,
  ConnectionTestResult,
  CorsRule,
  LifecycleRuleView,
  ListPage,
  MultipartUploadInfo,
  ObjectEntry,
  ObjectStat,
  ObjectVersion,
  PublicAccessBlockConfig,
  PutObjectOptions,
  StorageDriver,
} from './types.js'

function cleanEtag(etag?: string): string | undefined {
  return etag ? etag.replace(/^"+|"+$/g, '') : undefined
}

function isS3NotConfiguredOrUnsupported(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } }
  const code = String(e?.Code || e?.name || '')
  if (code === 'NoSuchBucket') return false
  const status = e?.$metadata?.httpStatusCode
  if (status === 404 || status === 501) return true
  return /^(NoSuch(PublicAccessBlockConfiguration|BucketPolicy|LifecycleConfiguration|CORSConfiguration|WebsiteConfiguration)|ServerSideEncryptionConfigurationNotFoundError|OwnershipControlsNotFoundError|NotImplemented|MethodNotAllowed)$/i.test(
    code,
  )
}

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

    this.client = new S3Client({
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
    })
  }

  destroy(): void {
    this.client.destroy()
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
    const res = await this.client.send(new ListBucketsCommand({}))
    return (res.Buckets || [])
      .filter((b) => Boolean(b.Name))
      .map((b) => ({
        name: b.Name!,
        region: b.BucketRegion || this.region,
        creationDate: b.CreationDate?.toISOString(),
      }))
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

  async statObject(bucket: string, key: string): Promise<ObjectStat> {
    const [head, tagRes] = await Promise.all([
      this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      this.client
        .send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }))
        .catch(() => ({ TagSet: [] })),
    ])
    const tags: Record<string, string> = {}
    for (const t of tagRes.TagSet || []) {
      if (t.Key) tags[t.Key] = t.Value ?? ''
    }
    return {
      key,
      size: head.ContentLength ?? 0,
      etag: cleanEtag(head.ETag),
      contentType: head.ContentType,
      lastModified: head.LastModified?.toISOString(),
      storageClass: head.StorageClass || 'STANDARD',
      cacheControl: head.CacheControl,
      contentEncoding: head.ContentEncoding,
      versionId: head.VersionId,
      metadata: head.Metadata || {},
      tags,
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
  ): Promise<{ stream: Readable; size: number; contentType?: string }> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    return {
      stream: toReadable(res.Body),
      size: res.ContentLength ?? 0,
      contentType: res.ContentType,
    }
  }

  async putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions,
  ): Promise<{ etag?: string }> {
    const isLargeOrStream = body instanceof Readable || body.byteLength > 8 * 1024 * 1024
    if (isLargeOrStream) {
      const upload = new Upload({
        client: this.client,
        params: {
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: opts?.contentType,
          StorageClass: opts?.storageClass as StorageClass | undefined,
          CacheControl: opts?.cacheControl,
          Metadata: opts?.metadata,
        },
        queueSize: 4,
        partSize: 8 * 1024 * 1024,
      })
      if (opts?.onProgress) {
        upload.on('httpUploadProgress', (p) => {
          opts.onProgress?.(p.loaded ?? 0, p.total)
        })
      }
      const done = await upload.done()
      return { etag: cleanEtag(done.ETag) }
    }
    const res = await this.client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: opts?.contentType,
        StorageClass: opts?.storageClass as StorageClass | undefined,
        CacheControl: opts?.cacheControl,
        Metadata: opts?.metadata,
      }),
    )
    opts?.onProgress?.(body.byteLength, body.byteLength)
    return { etag: cleanEtag(res.ETag) }
  }

  async copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: { storageClass?: string; metadata?: Record<string, string>; contentType?: string },
  ): Promise<{ etag?: string }> {
    const replaceMeta = Boolean(opts?.metadata || opts?.contentType)
    const res = await this.client.send(
      new CopyObjectCommand({
        Bucket: destBucket,
        Key: destKey,
        CopySource: encodeCopySource(sourceBucket, sourceKey),
        StorageClass: opts?.storageClass as StorageClass | undefined,
        MetadataDirective: replaceMeta ? 'REPLACE' : 'COPY',
        Metadata: opts?.metadata,
        ContentType: opts?.contentType,
      }),
    )
    return { etag: cleanEtag(res.CopyObjectResult?.ETag) }
  }

  async deleteObjects(
    bucket: string,
    items: Array<{ key: string; versionId?: string }>,
  ): Promise<{ deleted: number; errors: Array<{ key: string; message: string }> }> {
    let deleted = 0
    const errors: Array<{ key: string; message: string }> = []
    for (let i = 0; i < items.length; i += 1000) {
      const batch = items.slice(i, i + 1000)
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: batch.map((it) => ({
              Key: it.key,
              ...(it.versionId ? { VersionId: it.versionId } : {}),
            })),
            Quiet: false,
          },
        }),
      )
      deleted += res.Deleted?.length ?? 0
      for (const e of res.Errors || []) {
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
    const cmd =
      method === 'PUT'
        ? new PutObjectCommand({ Bucket: bucket, Key: key })
        : new GetObjectCommand({ Bucket: bucket, Key: key })
    return getSignedUrl(this.client, cmd, {
      expiresIn: Math.max(60, Math.min(7 * 86400, expiresInSec)),
    })
  }

  async listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; maxKeys?: number },
  ): Promise<ObjectVersion[]> {
    const res = await this.client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: opts?.prefix || undefined,
        MaxKeys: Math.min(1000, opts?.maxKeys ?? 500),
      }),
    )
    const out: ObjectVersion[] = []
    for (const v of res.Versions || []) {
      if (!v.Key || !v.VersionId) continue
      out.push({
        key: v.Key,
        versionId: v.VersionId,
        isLatest: Boolean(v.IsLatest),
        isDeleteMarker: false,
        size: v.Size ?? 0,
        lastModified: v.LastModified?.toISOString() || '',
        etag: cleanEtag(v.ETag),
        storageClass: v.StorageClass,
      })
    }
    for (const d of res.DeleteMarkers || []) {
      if (!d.Key || !d.VersionId) continue
      out.push({
        key: d.Key,
        versionId: d.VersionId,
        isLatest: Boolean(d.IsLatest),
        isDeleteMarker: true,
        size: 0,
        lastModified: d.LastModified?.toISOString() || '',
      })
    }
    out.sort(
      (a, b) =>
        b.lastModified.localeCompare(a.lastModified) || Number(b.isLatest) - Number(a.isLatest),
    )
    return out
  }

  async listMultipartUploads(bucket: string, maxUploads = 200): Promise<MultipartUploadInfo[]> {
    try {
      const res = await this.client.send(
        new ListMultipartUploadsCommand({ Bucket: bucket, MaxUploads: maxUploads }),
      )
      return (res.Uploads || [])
        .filter((u) => Boolean(u.Key && u.UploadId))
        .map((u) => ({
          key: u.Key!,
          uploadId: u.UploadId!,
          initiated: u.Initiated?.toISOString(),
        }))
    } catch {
      return []
    }
  }

  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
    )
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
    const unreadable = new Set<NonNullable<BucketGovernance['unreadableSections']>[number]>()
    const isS3Forbidden = (err: unknown): boolean => {
      const e = err as { $metadata?: { httpStatusCode?: number }; name?: string; Code?: string }
      const code = String(e?.name || e?.Code || '')
      return (
        e?.$metadata?.httpStatusCode === 403 ||
        code === 'AccessDenied' ||
        code === 'Forbidden' ||
        code === 'AllAccessDisabled'
      )
    }
    const readSection = <T>(
      section: NonNullable<BucketGovernance['unreadableSections']>[number],
      p: Promise<T>,
    ): Promise<T | null> =>
      p.catch((err) => {
        if (isS3NotConfiguredOrUnsupported(err)) return null
        if (isS3Forbidden(err)) {
          unreadable.add(section)
          return null
        }
        throw err
      })

    const [bpa, pol, enc, ver, own, lc, cors, log, mpu] = await Promise.all([
      readSection(
        'publicAccessBlock',
        this.client.send(new GetPublicAccessBlockCommand({ Bucket: bucket })),
      ),
      readSection('policy', this.client.send(new GetBucketPolicyCommand({ Bucket: bucket }))),
      readSection(
        'encryption',
        this.client.send(new GetBucketEncryptionCommand({ Bucket: bucket })),
      ),
      readSection(
        'versioning',
        this.client.send(new GetBucketVersioningCommand({ Bucket: bucket })),
      ),
      this.client.send(new GetBucketOwnershipControlsCommand({ Bucket: bucket })).catch(() => null),
      readSection(
        'lifecycle',
        this.client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })),
      ),
      readSection('cors', this.client.send(new GetBucketCorsCommand({ Bucket: bucket }))),
      this.client.send(new GetBucketLoggingCommand({ Bucket: bucket })).catch(() => null),
      this.listMultipartUploads(bucket, 200),
    ])

    let parsedPolicy: Record<string, unknown> | null = null
    if (pol?.Policy) {
      try {
        parsedPolicy = JSON.parse(pol.Policy) as Record<string, unknown>
      } catch {
        parsedPolicy = null
      }
    }

    const encDefault =
      enc?.ServerSideEncryptionConfiguration?.Rules?.[0]?.ApplyServerSideEncryptionByDefault
    const encAlgo = unreadable.has('encryption') ? 'Unknown' : encDefault?.SSEAlgorithm || 'None'
    const encKmsKeyId = unreadable.has('encryption') ? undefined : encDefault?.KMSMasterKeyID

    const lifecycleRules: LifecycleRuleView[] = (lc?.Rules || []).map((r, idx) => ({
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
    }))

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
      encryption: encAlgo,
      ...(encKmsKeyId ? { encryptionKmsKeyId: encKmsKeyId } : {}),
      ownership: own?.OwnershipControls?.Rules?.[0]?.ObjectOwnership,
      publicAccessBlock: bpa?.PublicAccessBlockConfiguration
        ? {
            blockPublicAcls: Boolean(bpa.PublicAccessBlockConfiguration.BlockPublicAcls),
            ignorePublicAcls: Boolean(bpa.PublicAccessBlockConfiguration.IgnorePublicAcls),
            blockPublicPolicy: Boolean(bpa.PublicAccessBlockConfiguration.BlockPublicPolicy),
            restrictPublicBuckets: Boolean(
              bpa.PublicAccessBlockConfiguration.RestrictPublicBuckets,
            ),
          }
        : null,
      policy: parsedPolicy,
      lifecycleRules,
      corsRules,
      loggingEnabled: Boolean(log?.LoggingEnabled?.TargetBucket),
      incompleteMultiparts: mpu,
      ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    }
  }

  async putBucketPublicAccessBlock(bucket: string, cfg: PublicAccessBlockConfig): Promise<void> {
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

  async putBucketLifecycle(bucket: string, rules: LifecycleRuleView[]): Promise<void> {
    if (rules.length === 0) {
      await this.client.send(new DeleteBucketLifecycleCommand({ Bucket: bucket }))
      return
    }
    await this.client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules: rules.map((r) => serializeS3LifecycleRule(r) as never),
        },
      }),
    )
  }

  async putBucketEncryption(
    bucket: string,
    algorithm: 'AES256' | 'aws:kms',
    kmsKeyId?: string,
  ): Promise<void> {
    await this.client.send(
      new PutBucketEncryptionCommand({
        Bucket: bucket,
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: {
                SSEAlgorithm: algorithm,
                ...(algorithm === 'aws:kms' && kmsKeyId ? { KMSMasterKeyID: kmsKeyId } : {}),
              },
              BucketKeyEnabled: algorithm === 'aws:kms',
            },
          ],
        },
      }),
    )
  }

  async deleteBucketEncryption(bucket: string): Promise<void> {
    await this.client.send(new DeleteBucketEncryptionCommand({ Bucket: bucket }))
  }

  async listBucketInventories(bucket: string): Promise<BucketInventoryConfig[]> {
    try {
      const res = await this.client.send(
        new ListBucketInventoryConfigurationsCommand({ Bucket: bucket }),
      )
      const list = res.InventoryConfigurationList || []
      return list
        .map((cfg) => {
          const dest = cfg.Destination?.S3BucketDestination
          const rawBucket = dest?.Bucket || ''
          const destBucket = rawBucket.replace(/^arn:aws[^:]*:s3:::/i, '') || bucket
          const destPrefix = (dest?.Prefix || '').replace(/^\/+/, '')
          return {
            id: cfg.Id || 'inventory',
            destinationBucket: destBucket,
            destinationPrefix: destPrefix
              ? destPrefix.endsWith('/')
                ? destPrefix
                : `${destPrefix}/`
              : '',
            format: dest?.Format,
            enabled: cfg.IsEnabled !== false,
          }
        })
        .filter((c) => Boolean(c.destinationBucket))
    } catch {
      return []
    }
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
    const base = structuredClone(r.raw) as Record<string, unknown>
    reviveS3DateFields(base)
    if (typeof r.minObjectSizeBytes === 'number' && Number.isFinite(r.minObjectSizeBytes)) {
      const existingFilter =
        base.Filter && typeof base.Filter === 'object'
          ? (base.Filter as Record<string, unknown>)
          : {}
      const existingAnd =
        existingFilter.And && typeof existingFilter.And === 'object'
          ? (existingFilter.And as Record<string, unknown>)
          : undefined
      const currentMin = existingAnd?.ObjectSizeGreaterThan ?? existingFilter.ObjectSizeGreaterThan
      if (currentMin === r.minObjectSizeBytes) {
        return base
      }
      const existingPrefix =
        typeof existingFilter.Prefix === 'string'
          ? existingFilter.Prefix
          : typeof base.Prefix === 'string'
            ? base.Prefix
            : undefined
      delete base.Prefix
      const {
        And: _and,
        Prefix: _pref,
        Tag: existingTag,
        ObjectSizeLessThan: existingLessThan,
        ObjectSizeGreaterThan: _oldGt,
        ...extraFilterFields
      } = existingFilter
      if (existingAnd) {
        base.Filter = {
          ...extraFilterFields,
          And: {
            ...existingAnd,
            ObjectSizeGreaterThan: r.minObjectSizeBytes,
          },
        }
      } else if (existingTag || existingPrefix || existingLessThan !== undefined) {
        base.Filter = {
          ...extraFilterFields,
          And: {
            ...(existingPrefix ? { Prefix: existingPrefix } : {}),
            ...(existingTag ? { Tags: [existingTag] } : {}),
            ...(existingLessThan !== undefined ? { ObjectSizeLessThan: existingLessThan } : {}),
            ObjectSizeGreaterThan: r.minObjectSizeBytes,
          },
        }
      } else {
        base.Filter = {
          ...extraFilterFields,
          ObjectSizeGreaterThan: r.minObjectSizeBytes,
        }
      }
    }
    return base
  }

  const filter: Record<string, unknown> = {}
  if (r.prefix && r.minObjectSizeBytes) {
    filter.And = {
      Prefix: r.prefix,
      ObjectSizeGreaterThan: r.minObjectSizeBytes,
    }
  } else if (r.minObjectSizeBytes) {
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
    ...(r.expirationDays ? { Expiration: { Days: r.expirationDays } } : {}),
    ...(r.noncurrentExpirationDays
      ? { NoncurrentVersionExpiration: { NoncurrentDays: r.noncurrentExpirationDays } }
      : {}),
    ...(r.abortIncompleteMultipartDays
      ? {
          AbortIncompleteMultipartUpload: {
            DaysAfterInitiation: r.abortIncompleteMultipartDays,
          },
        }
      : {}),
  }
}
