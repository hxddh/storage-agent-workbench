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

export type CloudProvider = 'aws' | 'oss' | 'cos' | 'r2' | 'minio' | 's3-compatible' | 'sandbox'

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

export interface ObjectStat {
  key: string
  size: number
  etag?: string
  contentType?: string
  lastModified?: string
  storageClass?: string
  cacheControl?: string
  contentEncoding?: string
  versionId?: string
  metadata: Record<string, string>
  tags: Record<string, string>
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

export interface MultipartUploadInfo {
  key: string
  uploadId: string
  initiated?: string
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

export interface BucketGovernance {
  bucket: string
  provider: CloudProvider
  region: string
  versioning: 'Enabled' | 'Suspended' | 'Disabled' | 'Unknown'
  encryption: string
  encryptionKmsKeyId?: string
  ownership?: string
  acl?: string
  publicAccessBlock?: PublicAccessBlockConfig | null
  referer?: RefererConfig | null
  policy?: Record<string, unknown> | null
  lifecycleRules: LifecycleRuleView[]
  corsRules: CorsRule[]
  loggingEnabled?: boolean
  incompleteMultiparts: MultipartUploadInfo[]
  /** Sections denied with 403 AccessDenied so audit & Safe Fix never overwrite unseen rules. */
  unreadableSections?: GovernanceSection[]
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
  metadata?: Record<string, string>
  onProgress?: (loaded: number, total?: number) => void
}

export interface StorageDriver {
  readonly id: string
  readonly provider: CloudProvider
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string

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
  getObjectStream(
    bucket: string,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType?: string }>
  putObject(
    bucket: string,
    key: string,
    body: Buffer | Uint8Array | Readable,
    opts?: PutObjectOptions,
  ): Promise<{ etag?: string }>
  copyObject(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
    opts?: { storageClass?: string; metadata?: Record<string, string>; contentType?: string },
  ): Promise<{ etag?: string }>
  deleteObjects(
    bucket: string,
    items: Array<{ key: string; versionId?: string }>,
  ): Promise<{ deleted: number; errors: Array<{ key: string; message: string }> }>
  getPresignedUrl(
    bucket: string,
    key: string,
    expiresInSec?: number,
    method?: 'GET' | 'PUT',
  ): Promise<string>
  listObjectVersions(
    bucket: string,
    opts?: { prefix?: string; maxKeys?: number },
  ): Promise<ObjectVersion[]>
  listMultipartUploads(bucket: string, maxUploads?: number): Promise<MultipartUploadInfo[]>
  abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void>
  setObjectTags(bucket: string, key: string, tags: Record<string, string>): Promise<void>
  getBucketGovernance(bucket: string): Promise<BucketGovernance>
  putBucketPublicAccessBlock?(bucket: string, cfg: PublicAccessBlockConfig): Promise<void>
  putBucketPolicy?(bucket: string, policy: Record<string, unknown> | null): Promise<void>
  putBucketCors?(bucket: string, rules: CorsRule[]): Promise<void>
  putBucketLifecycle?(bucket: string, rules: LifecycleRuleView[]): Promise<void>
  putBucketEncryption?(
    bucket: string,
    algorithm: 'AES256' | 'aws:kms',
    kmsKeyId?: string,
  ): Promise<void>
  deleteBucketEncryption?(bucket: string): Promise<void>
  putBucketReferer?(bucket: string, cfg: RefererConfig): Promise<void>
  /** O(1) cloud-native bucket statistics (e.g. Aliyun OSS getBucketStat) for billion-object buckets. */
  getBucketStat?(bucket: string): Promise<NativeBucketStat | null>
  /** Discover configured offline bucket inventory exports (e.g. AWS S3 Inventory). */
  listBucketInventories?(bucket: string): Promise<BucketInventoryConfig[]>
}

export interface NativeBucketStat {
  source: string
  totalBytes: number
  totalBillableBytes: number
  objectCount: number
  multipartUploadCount: number
  lastModifiedAt?: string
  storageClasses: Array<{
    storageClass: string
    count: number
    bytes: number
    billableBytes: number
  }>
}

export interface BucketInventoryConfig {
  id: string
  destinationBucket: string
  destinationPrefix: string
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
  forcePathStyle?: boolean
  defaultBucket?: string
  detail: string
}
