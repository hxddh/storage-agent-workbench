/**
 * Unified Industrial Multi-Cloud StorageDriver Contract.
 *
 * Implemented natively by official SDKs:
 * - S3Driver  (@aws-sdk/client-s3 + @aws-sdk/lib-storage + @aws-sdk/s3-request-presigner)
 * - OssDriver (ali-oss)
 * - CosDriver (cos-nodejs-sdk-v5)
 * - SandboxDriver (real local Parquet/Delta/Iceberg sandbox for zero-cred instant UX)
 */
import type { Readable } from 'node:stream'

export type CloudProvider =
  'aws' | 'oss' | 'cos' | 'r2' | 'minio' | 'bos' | 's3-compatible' | 'sandbox'

export interface BucketInfo {
  name: string
  region?: string
  creationDate?: string
  storageClass?: string
}

export interface ObjectEntry {
  key: string
  name: string
  isFolder: boolean
  size: number
  lastModified?: string
  storageClass?: string
  etag?: string
  versionId?: string
}

export interface ListPage {
  bucket: string
  prefix: string
  folders: ObjectEntry[]
  objects: ObjectEntry[]
  nextCursor?: string
  truncated: boolean
}

/** What is needed to read the content. */
export type ContentInfo = Pick<ObjectStat, 'size' | 'etag' | 'contentType' | 'contentEncoding'>
export interface ObjectStart extends ContentInfo {
  bytes: Uint8Array
}

export interface ObjectStat {
  key: string
  size: number
  etag?: string
  contentType?: string
  lastModified?: string
  storageClass?: string
  cacheControl?: string
  contentEncoding?: string
  contentDisposition?: string
  contentLanguage?: string
  versionId?: string
  metadata: Record<string, string>
  tags: Record<string, string>
  /** The tag read failed: `tags` is empty because it is unknown, not because there are none. */
  tagsUnreadable?: boolean
  /** The driver's own request fields that a rewrite must repeat, or they are lost: encryption, expiry. */
  native?: Record<string, unknown>
}

export interface ObjectVersion {
  key: string
  versionId: string
  isLatest: boolean
  isDeleteMarker: boolean
  size: number
  lastModified: string
  etag?: string
  storageClass?: string
}

/** One page of versions + delete markers. `truncated` must be honoured: never treat a page as everything. */
export interface ObjectVersionPage {
  versions: ObjectVersion[]
  truncated: boolean
  nextCursor?: string
}

export interface MultipartUploadInfo {
  key: string
  uploadId: string
  initiated?: string
}

export interface MultipartUploadPage {
  uploads: MultipartUploadInfo[]
  truncated: boolean
  nextCursor?: string
}

export interface CorsRule {
  id?: string
  allowedOrigins: string[]
  allowedMethods: string[]
  allowedHeaders?: string[]
  exposeHeaders?: string[]
  maxAgeSeconds?: number
}

export interface LifecycleRuleView {
  id: string
  status: 'Enabled' | 'Disabled'
  prefix?: string
  minObjectSizeBytes?: number
  transitions?: Array<{ days?: number; storageClass: string }>
  expirationDays?: number
  noncurrentExpirationDays?: number
  abortIncompleteMultipartDays?: number
  raw?: unknown
}

export interface PublicAccessBlockConfig {
  blockPublicAcls: boolean
  ignorePublicAcls: boolean
  blockPublicPolicy: boolean
  restrictPublicBuckets: boolean
}

export interface RefererConfig {
  allowEmpty: boolean
  referers: string[]
}

export type GovernanceSection =
  | 'publicAccessBlock'
  | 'policy'
  | 'cors'
  | 'lifecycle'
  | 'versioning'
  | 'encryption'
  | 'acl'
  | 'referer'
  | 'ownership'
  | 'logging'
  | 'multiparts'

export interface BucketGovernance {
  bucket: string
  provider: CloudProvider
  /** Absent when the store does not tell. */
  region?: string
  versioning: 'Enabled' | 'Suspended' | 'Disabled' | 'Unknown'
  encryption: string
  encryptionKmsKeyId?: string
  encryptionBucketKey?: boolean
  ownership?: string
  acl?: string
  /** The ACL also has grants that this name does not say, for example to another account. */
  aclHasMore?: boolean
  publicAccessBlock?: PublicAccessBlockConfig | null
  /**
   * The same setting for the whole AWS account, which counts as well. Null when the account has
   * none, absent when it could not be read.
   */
  accountPublicAccessBlock?: PublicAccessBlockConfig | null
  referer?: RefererConfig | null
  policy?: Record<string, unknown> | null
  lifecycleRules: LifecycleRuleView[]
  /** AWS `TransitionDefaultMinimumObjectSize`; a lifecycle write that omits it silently resets it. */
  lifecycleTransitionMinSize?: string
  corsRules: CorsRule[]
  loggingEnabled?: boolean
  /** OSS: nothing in the bucket is public, whatever its ACL and policy say. */
  publicBlocked?: boolean
  incompleteMultiparts: MultipartUploadInfo[]
  incompleteMultipartsTruncated?: boolean
  /**
   * Sections whose read FAILED for any reason other than "not configured" (403, 5xx, unparsable).
   * Their value here is a placeholder: never show it as empty, never score it, never overwrite it.
   */
  unreadableSections?: GovernanceSection[]
  /**
   * Sections this store does not have, does not document, or that cannot be read here. Their value
   * is a placeholder too: it is neither a failed read nor a sign that the bucket is safe.
   */
  unsupportedSections?: GovernanceSection[]
  /** What the provider said for the sections above, in its own words. */
  sectionErrors?: Partial<Record<GovernanceSection, string>>
}

export interface ConnectionTestResult {
  ok: boolean
  latencyMs: number
  buckets?: BucketInfo[]
  checkedBucket?: string
  error?: string
  hint?: string
}

export interface PutObjectOptions {
  contentType?: string
  contentLength?: number
  storageClass?: string
  cacheControl?: string
  contentEncoding?: string
  contentDisposition?: string
  contentLanguage?: string
  metadata?: Record<string, string>
  tags?: Record<string, string>
  /** `ObjectStat.native` of the object being rewritten. Only valid within one connection. */
  native?: Record<string, unknown>
  acl?: string
  signal?: AbortSignal
  onProgress?: (loaded: number, total?: number) => void
}

/** Write preconditions. A driver sends the ones its provider documents and ignores the others. */
export interface WritePrecondition {
  /** Destination must currently have this ETag. */
  ifMatch?: string
  /** Destination must not exist. */
  ifNoneMatch?: '*'
}

export interface CopyObjectOptions extends WritePrecondition {
  acl?: string
  storageClass?: string
  metadata?: Record<string, string>
  contentType?: string
  /** Source must still have this ETag. */
  sourceIfMatch?: string
}

export interface DeleteObjectItem {
  key: string
  versionId?: string
  ifMatch?: string
}

export interface DeleteObjectsResult {
  deleted: number
  /** Per-key outcome; `deleteMarkerVersionId` is what makes a versioned delete undoable. */
  items: Array<{ key: string; versionId?: string; deleteMarkerVersionId?: string }>
  errors: Array<{ key: string; message: string }>
}

export interface EncryptionConfig {
  algorithm: 'AES256' | 'aws:kms' | 'aws:kms:dsse'
  kmsKeyId?: string
  bucketKeyEnabled?: boolean
}

/** The content of an object as it is stored. */
export interface ObjectBody {
  stream: Readable
  size: number
  contentType?: string
  contentEncoding?: string
  etag?: string
}

export interface StorageDriver {
  readonly id: string
  readonly provider: CloudProvider
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  /** The account behind the keys, where the cloud says so. */
  readonly accountId?: () => Promise<string | undefined>

  testConnection(): Promise<ConnectionTestResult>
  listBuckets(): Promise<BucketInfo[]>
  createBucket?(name: string): Promise<void>
  listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage>
  statObject(bucket: string, key: string): Promise<ObjectStat>
  getObjectRange(
    bucket: string,
    key: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array>
  /**
   * The first `length` bytes and what they belong to, in one request. Null when that cannot be told,
   * as for an empty object, which has no first byte.
   */
  getObjectStart?(bucket: string, key: string, length: number): Promise<ObjectStart | null>
  /** `etag` is that of the content in the stream. */
  getObjectStream(bucket: string, key: string): Promise<ObjectBody>
  putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions & WritePrecondition,
  ): Promise<{ etag?: string }>
  copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: CopyObjectOptions,
  ): Promise<{ etag?: string }>
  deleteObjects(bucket: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult>
  getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec?: number,
    method?: 'GET' | 'PUT',
  ): Promise<string>
  listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; cursor?: string; maxKeys?: number },
  ): Promise<ObjectVersionPage>
  /** Throws on failure: a denied listing is not "no uploads". */
  listMultipartUploads(
    bucket: string,
    opts?: { cursor?: string; maxUploads?: number },
  ): Promise<MultipartUploadPage>
  abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void>
  /**
   * The object's own canned ACL, `custom` when it grants access to specific accounts, or null when it
   * has none. Rewriting an object resets it.
   */
  getObjectAcl(bucket: string, key: string): Promise<string | null>
  setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void>
  getBucketGovernance(bucket: string): Promise<BucketGovernance>
  /** Only this one setting. `Unknown` when it cannot be read. */
  getVersioning(bucket: string): Promise<BucketGovernance['versioning']>
  /** `null` removes the configuration. */
  putBucketPublicAccessBlock?(bucket: string, cfg: PublicAccessBlockConfig | null): Promise<void>
  putBucketPolicy?(bucket: string, policy: Record<string, unknown> | null): Promise<void>
  putBucketCors?(bucket: string, rules: CorsRule[]): Promise<void>
  putBucketLifecycle?(
    bucket: string,
    rules: LifecycleRuleView[],
    opts?: { transitionMinSize?: string },
  ): Promise<void>
  /** Throws when the store cannot hold these rules, before anything is proposed. */
  checkLifecycle?(bucket: string, rules: LifecycleRuleView[]): void
  /** This server said before that it has no keys to encrypt with. */
  readonly lacksKms?: boolean
  /** `null` removes the default-encryption configuration. */
  putBucketEncryption?(bucket: string, cfg: EncryptionConfig | null): Promise<void>
  /** A standard ACL. It replaces every grant there is. */
  putBucketAcl?(bucket: string, acl: string): Promise<void>
  /** `null` restores the provider default (no referer restriction). */
  putBucketReferer?(bucket: string, cfg: RefererConfig | null): Promise<void>
  /**
   * Whole-bucket totals from the provider's own monitoring, without listing. Costs the same for any
   * bucket size. Throws when they cannot be read (no permission, no data yet): that is "unknown".
   */
  getBucketTotals?(bucket: string, signal?: AbortSignal): Promise<BucketTotals>
  /** The same for many buckets in few requests, where the provider has that. */
  getManyTotals?(
    buckets: string[],
    signal?: AbortSignal,
  ): Promise<Map<string, BucketTotals | Error>>
  /** Requests of this provider that the connection check runs one by one. */
  probes?(bucket: string): Array<{ what: string; run: () => Promise<string> }>
  /** Discover configured offline bucket inventory exports (e.g. AWS S3 Inventory). */
  listBucketInventories?(bucket: string): Promise<BucketInventoryConfig[]>
}

export interface BucketTotals {
  /** e.g. "Amazon CloudWatch", "OSS GetBucketStat". */
  source: string
  /** When the provider measured this. Usually hours, sometimes a day or two, ago. */
  asOf: string
  totalBytes: number
  /** Absent when the provider does not report it. */
  objectCount?: number
  classes: Array<{ storageClass: string; bytes: number; objectCount?: number }>
  /** One point per day, oldest first. Empty when the provider keeps no history. */
  trend: Array<{ date: string; bytes: number; objectCount?: number }>
  /** What the numbers include or leave out, e.g. "includes old versions". */
  notes: string[]
}

export interface BucketInventoryConfig {
  id: string
  destinationBucket: string
  destinationPrefix: string
  /** It is only about objects below this. */
  sourcePrefix?: string
  format?: string
  enabled?: boolean
}

export interface DiscoveredConnection {
  source: 'aws-config' | 'aws-env' | 'ossutil' | 'cos-cli' | 'rclone' | 'minio-mc'
  suggestedName: string
  provider: Exclude<CloudProvider, 'sandbox'>
  region: string
  endpoint?: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /** Set for AWS credentials: then the import refers to them, and copies no key. */
  credentialsFrom?: string
  forcePathStyle?: boolean
  defaultBucket?: string
  detail: string
}
