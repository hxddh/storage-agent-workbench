/**
 * Official AWS SDK v3 StorageDriver covering AWS S3, Cloudflare R2, MinIO, Ceph RGW, Baidu BOS,
 * and S3-compatible stores. Zero hand-rolled XML regexes — full native SDK reliability.
 */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand,
  type BucketCannedACL,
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
  PutBucketAclCommand,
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
import { rememberKms, type StorageProfile, serverLacksKms } from '../state/files.js'
import { AwsAccount } from './account.js'
import { BosSettings, serializeBosLifecycleRule } from './bos.js'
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
import {
  bosBatch,
  bosBucketTotals,
  bosOneByOne,
  bosTotals,
  cloudWatchBucketTotals,
} from './monitoring.js'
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
  fromWire,
  isFolderMarker,
  providerWords,
  runMultipart,
  sectionReader,
  sizeOfRange,
  sortVersions,
} from './shared.js'
import type {
  BucketGovernance,
  BucketInfo,
  BucketInventoryConfig,
  BucketTotals,
  CloudProvider,
  ConnectionTestResult,
  CopyObjectOptions,
  CorsRule,
  DeleteObjectItem,
  DeleteObjectsResult,
  EncryptionConfig,
  GovernanceSection,
  LifecycleRuleView,
  ListPage,
  MultipartUploadPage,
  ObjectBody,
  ObjectEntry,
  ObjectStart,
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

/** The regions BOS documents for its S3 API. https://cloud.baidu.com/doc/BOS/s/xjwvyq9l4 */
const BOS_HTTP_ONLY = ['fwh', 'hkg']
// https://cloud.baidu.com/doc/BOS/s/akrqd2wcx and https://cloud.baidu.com/doc/BCM/s/5jwvym49g
const BOS_HOST =
  /^(https?:\/\/)?(?:(.+?)\.)??(?:s3\.)?(bj|bd|gz|su|cd|yq|nj|sin|fwh|hkg|hb-fsg)\.bcebos\.com\/*$/i

/**
 * The profile as a BOS connection when its address is one of BOS, whatever type it was saved as:
 * before v62 the only choice was "S3-compatible". The address becomes the one for the S3 protocol.
 */
export function asBosProfile(profile: StorageProfile): StorageProfile {
  const match = BOS_HOST.exec(profile.endpoint?.trim() ?? '')
  if (!match) return profile
  const [, scheme, bucket] = match
  const region = match[3]!.toLowerCase()
  return {
    ...profile,
    provider: 'bos',
    region,
    // These regions do not answer the S3 protocol over HTTPS, whatever was typed.
    endpoint:
      scheme && !BOS_HTTP_ONLY.includes(region)
        ? `${scheme}s3.${region}.bcebos.com`
        : bosEndpoint(region),
    defaultBucket: profile.defaultBucket || bucket,
  }
}

export const bosEndpoint = (region: string): string =>
  `${BOS_HTTP_ONLY.includes(region) ? 'http' : 'https'}://s3.${region}.bcebos.com`

/**
 * What BOS does not document for its S3 API. CORS and lifecycle rules go through its own API.
 * https://cloud.baidu.com/doc/BOS/s/Njwvyq8ho
 */
const BOS_UNSUPPORTED: GovernanceSection[] = [
  'publicAccessBlock',
  'policy',
  'encryption',
  'ownership',
]
const BOS_UNSUPPORTED_WRITES = {
  putBucketPublicAccessBlock: undefined,
  putBucketPolicy: undefined,
  putBucketEncryption: undefined,
  listBucketInventories: undefined,
}

/**
 * Headers can only hold ASCII. S3 documents RFC 2047 for metadata, in words of at most 75 characters.
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingMetadata.html
 */
function encodeMetadata(meta?: Record<string, string>): Record<string, string> | undefined {
  const encode = (value: string) => {
    if (!/[^\x20-\x7e\t]/.test(value)) return value
    const words = ['']
    for (const char of value) {
      if (Buffer.byteLength(words.at(-1)! + char) > 45) words.push('')
      words[words.length - 1] += char
    }
    return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ')
  }
  return meta && Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, encode(v)]))
}

function decodeMetadata(meta: Record<string, string> = {}): Record<string, string> {
  const word = /=\?utf-8\?([bq])\?([^?]*)\?=/gi
  const decode = (value: string) =>
    fromWire(
      value.replace(/(\?=)\s+(?==\?)/g, '$1').replace(word, (_, kind: string, text: string) =>
        kind.toLowerCase() === 'b'
          ? Buffer.from(text, 'base64').toString('utf8')
          : Buffer.from(
              text
                .replace(/_/g, ' ')
                .replace(/=([0-9a-f]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16))),
              'latin1',
            ).toString('utf8'),
      ),
    )
  return Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, decode(v)]))
}

/** The form RFC 6266 gives a file name that is not ASCII. */
function asciiDisposition(value?: string): string | undefined {
  if (!value || !/[^\x20-\x7e]/.test(value)) return value
  const name = /;\s*filename=(?:"((?:\\.|[^"\\])*)"|([^;]*))/i.exec(value)
  const plain = (s: string) => s.replace(/[^\x20-\x7e]+/g, '_')
  if (!name || /filename\*=/i.test(value)) return plain(value)
  const text = (name[1]?.replace(/\\(.)/g, '$1') ?? name[2] ?? '').trim()
  const encoded = encodeURIComponent(text).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${plain(value)}; filename*=UTF-8''${encoded}`
}

function objectParams(opts?: PutObjectOptions) {
  return {
    ContentType: opts?.contentType,
    StorageClass: opts?.storageClass as StorageClass | undefined,
    CacheControl: opts?.cacheControl,
    ContentEncoding: opts?.contentEncoding,
    ContentDisposition: asciiDisposition(opts?.contentDisposition),
    ContentLanguage: opts?.contentLanguage,
    Metadata: encodeMetadata(opts?.metadata),
    Tagging: opts?.tags && Object.keys(opts.tags).length > 0 ? encodeTags(opts.tags) : undefined,
    ACL: opts?.acl as ObjectCannedACL | undefined,
    ...(opts?.native as ReturnType<typeof nativeFields> | undefined),
  }
}

function nativeFields(head: HeadObjectCommandOutput) {
  const expires = head.ExpiresString ? new Date(head.ExpiresString) : undefined
  return {
    // Only what is there: a copy through another connection warns about what it cannot keep.
    ...(expires && !Number.isNaN(expires.getTime()) ? { Expires: expires } : {}),
    ...(head.WebsiteRedirectLocation
      ? { WebsiteRedirectLocation: head.WebsiteRedirectLocation }
      : {}),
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

type Middleware = Parameters<S3Client['middlewareStack']['add']>[0]

/** Hangs up on an answer that is not an object. */
function assertObject(res: { ETag?: string; Body?: unknown }): void {
  if (!res.ETag) toReadable(res.Body).destroy()
  requireEtag(res.ETag)
}

/** https://cloud.baidu.com/doc/BOS/s/ukc4f0uif */
function bosLoggingAsXml(text: string): string {
  if (!text.trim() || /^\s*<\?xml[^>]*\?>\s*$/.test(text)) return '<BucketLoggingStatus/>'
  let told: { status?: unknown; targetBucket?: unknown }
  try {
    told = JSON.parse(text)
  } catch {
    throw notAStore()
  }
  if (told?.status === 'disabled') return '<BucketLoggingStatus/>'
  if (told?.status !== 'enabled') throw notAStore()
  const bucket = String(told.targetBucket ?? '').replace(/[^\w.-]/g, '') || 'unknown'
  return `<BucketLoggingStatus><LoggingEnabled><TargetBucket>${bucket}</TargetBucket></LoggingEnabled></BucketLoggingStatus>`
}

/** Without this the SDK reads a web page or an empty body as a result with nothing in it. */
const checkAnswer =
  (bos: boolean): Middleware =>
  (next, context) =>
  async (args) => {
    const result = await next(args)
    const command = context.commandName
    const response = result.response as { statusCode: number; body?: unknown }
    const { method } = args.request as { method: string }
    if (command === 'GetObjectCommand' || method === 'HEAD' || response.statusCode >= 300) {
      return result
    }
    const body = Buffer.from(await bodyToUint8Array(response.body))
    response.body = Readable.from([body])
    const text = body.toString('utf8')
    // BOS says "no access log" in ways that are not a document of S3: nothing at all, or its own JSON.
    if (bos && command === 'GetBucketLoggingCommand' && !isWebPage(text) && !isStoreAnswer(text)) {
      response.body = Readable.from([Buffer.from(bosLoggingAsXml(text))])
      return result
    }
    const isWrite = method === 'PUT' || method === 'DELETE' || response.statusCode === 204
    const ok =
      isWrite && !command?.includes('Copy')
        ? !isWebPage(text)
        : isStoreAnswer(text) || (command === 'GetBucketPolicyCommand' && /^\s*\{/.test(text))
    if (!ok) throw notAStore()
    return result
  }

/** AWS names the region of a bucket in every answer about it, also in a refusal. */
const regionIn = (err: unknown): string | undefined =>
  (err as { $response?: { headers?: Record<string, string> } })?.$response?.headers?.[
    'x-amz-bucket-region'
  ]

/**
 * The SDK sends a CRC32 where S3 wants a checksum of the body. Other stores document Content-MD5
 * there, and some refuse the request without it.
 */
const contentMd5: Middleware = (next) => (args) => {
  const { headers, body } = args.request as { headers: Record<string, string>; body?: unknown }
  const names = Object.keys(headers).filter((h) => /^x-amz-(checksum-|sdk-checksum-)/i.test(h))
  if (names.length > 0 && (typeof body === 'string' || body instanceof Uint8Array)) {
    for (const name of names) delete headers[name]
    headers['content-md5'] = createHash('md5').update(body).digest('base64')
  }
  return next(args)
}

/** Keys that a program renews on this computer are read again every minute. */
function credentialsOf(profile: StorageProfile): S3ClientConfig['credentials'] {
  const now = () => ({
    accessKeyId: profile.accessKeyId,
    secretAccessKey: profile.secretAccessKey,
    sessionToken: profile.sessionToken,
  })
  // The SDK asks again five minutes before the end.
  return profile.credentialsFrom
    ? async () => ({ ...now(), expiration: new Date(Date.now() + 6 * 60_000) })
    : now()
}

export class S3StorageDriver implements StorageDriver {
  readonly id: string
  readonly provider: CloudProvider
  readonly region: string
  readonly endpoint?: string
  readonly defaultBucket?: string
  readonly getBucketTotals?: StorageDriver['getBucketTotals']
  readonly probes?: StorageDriver['probes']
  readonly getManyTotals?: StorageDriver['getManyTotals']
  readonly checkLifecycle?: StorageDriver['checkLifecycle']
  private readonly profile: StorageProfile
  private readonly bos?: BosSettings
  private readonly bosByRegion = new Map<string, BosSettings>()
  private readonly officialBos: boolean
  private readonly account?: AwsAccount
  readonly accountId?: () => Promise<string | undefined>
  /** The one of the region of this connection: for what is about no bucket, or about a new one. */
  private readonly client: S3Client
  private readonly clientIn: (region: string) => S3Client
  private readonly clients = new Map<string, S3Client>()
  private readonly presignIn: (region: string) => S3Client
  private readonly presignClients = new Map<string, S3Client>()
  /** AWS itself, and with no address of its own: then each bucket is used in its own region. */
  private readonly cloud: boolean
  private readonly manyRegions: boolean
  /** Where buckets are, as far as that was told. */
  private readonly regions = new Map<string, string>()
  private readonly asking = new Map<string, Promise<string | undefined>>()

  constructor(profile: StorageProfile) {
    this.profile = profile
    this.id = profile.name
    this.provider = profile.provider
    const isBos = profile.provider === 'bos'
    this.region =
      profile.region || (isBos ? 'bj' : profile.provider === 'r2' ? 'auto' : 'us-east-1')
    this.endpoint =
      profile.endpoint?.trim() || (isBos ? bosEndpoint(this.region.trim()) : undefined)
    const host = this.endpoint?.replace(/^https?:\/\//i, '').split(/[/:]/)[0] ?? ''
    // Only the real clouds have monitoring: an AWS profile can also point at something else.
    this.cloud = profile.provider === 'aws' && (!host || /\.amazonaws\.com(\.cn)?$/i.test(host))
    const officialBos = isBos && /\.bcebos\.com$/i.test(host)
    this.officialBos = officialBos
    this.manyRegions = (this.cloud && !host) || officialBos
    if (this.cloud) {
      const account = new AwsAccount(profile, this.region)
      this.account = account
      this.accountId = () => account.id()
      this.getBucketTotals = async (bucket, signal) =>
        cloudWatchBucketTotals(profile, (await this.regionOf(bucket))!, bucket, { signal })
    } else if (isBos) {
      Object.assign(this, BOS_UNSUPPORTED_WRITES)
      this.bos = new BosSettings(profile, this.endpoint!)
      this.checkLifecycle = (bucket, rules) => {
        for (const rule of rules) serializeBosLifecycleRule(rule, bucket)
      }
      if (officialBos) {
        this.getBucketTotals = async (bucket, signal) => {
          // Cloud Monitor wants the account id, which is what BOS gives as the owner. A key may be
          // allowed to list buckets but not to read their ACL.
          const send = { abortSignal: signal }
          let region = this.regions.get(bucket) ?? this.region
          const { Owner } = await this.clientFor(region)
            .send(new GetBucketAclCommand({ Bucket: bucket }), send)
            .catch(async (err) => {
              if (signal?.aborted) throw err
              const redirected = regionIn(err)
              if (redirected && redirected !== region) {
                region = redirected
                this.regions.set(bucket, redirected)
                const retry = await this.clientFor(redirected)
                  .send(new GetBucketAclCommand({ Bucket: bucket }), send)
                  .catch(() => null)
                if (retry?.Owner?.ID) return retry
              }
              const list = await this.client
                .send(new ListBucketsCommand({}), send)
                .catch(() => null)
              if (!list?.Buckets?.some((b) => b.Name === bucket)) throw err
              for (const b of list.Buckets || []) {
                if (b.Name && b.BucketRegion) this.regions.set(b.Name, b.BucketRegion)
              }
              return list
            })
          if (!Owner?.ID) throw new Error('BOS did not say which account owns this bucket.')
          region = this.regions.get(bucket) ?? region
          return bosBucketTotals(profile, region, Owner.ID, bucket, { signal })
        }
        this.probes = (bucket) => {
          const owner = async () => {
            const { Owner } = await this.client.send(new ListBucketsCommand({}))
            if (!Owner?.ID) throw new Error('BOS did not say which account owns these buckets.')
            return Owner.ID
          }
          const told = (t?: BucketTotals) =>
            t
              ? `${t.trend.length} days, last one ${t.asOf.slice(0, 10)}`
              : 'The answer has no values for this bucket.'
          return [
            {
              what: 'Account that owns the buckets',
              run: async () => `${(await owner()).length} characters`,
            },
            {
              what: 'Cloud Monitor, one request for many buckets',
              run: async () => {
                const region = (await this.regionOf(bucket)) ?? this.region
                const all = await bosBatch(profile, region, await owner(), [bucket], {})
                if (!all.has(bucket)) throw new Error(told())
                return told(all.get(bucket))
              },
            },
            {
              what: 'Cloud Monitor, one request for each number',
              run: async () =>
                told(
                  await bosOneByOne(
                    profile,
                    (await this.regionOf(bucket)) ?? this.region,
                    await owner(),
                    bucket,
                    {},
                  ),
                ),
            },
          ]
        }
        this.getManyTotals = async (buckets, signal) => {
          const { Owner } = await this.client.send(new ListBucketsCommand({}), {
            abortSignal: signal,
          })
          if (!Owner?.ID) throw new Error('BOS did not say which account owns these buckets.')
          const byRegion = new Map<string, string[]>()
          for (const bucket of buckets) {
            const region = (await this.regionOf(bucket)) ?? this.region
            byRegion.set(region, [...(byRegion.get(region) ?? []), bucket])
          }
          const out = new Map<string, BucketTotals | Error>()
          for (const [region, group] of byRegion) {
            const part = await bosTotals(profile, region, Owner.ID, group, { signal })
            for (const [b, v] of part) out.set(b, v)
          }
          return out
        }
      }
    }
    if (this.endpoint) {
      assertSafeExternalUrl(
        this.endpoint.includes('://') ? this.endpoint : `https://${this.endpoint}`,
        'S3 endpoint',
      )
    }
    this.defaultBucket = profile.defaultBucket?.trim() || undefined

    // BOS takes the name of a bucket made since 2024-06 only in the host, whatever was saved. The SDK
    // still puts a name with dots in the path over HTTPS, where no certificate would match it.
    const forcePathStyle =
      (officialBos ? false : profile.forcePathStyle) ??
      (profile.provider === 'r2' ||
        profile.provider === 'minio' ||
        isBos ||
        profile.provider === 's3-compatible' ||
        Boolean(
          this.endpoint &&
            /localhost|127\.0\.0\.1|:\d+|\.r2\.cloudflarestorage\.com/i.test(this.endpoint),
        ))

    const config: S3ClientConfig = {
      region: this.region,
      endpoint: this.endpoint,
      forcePathStyle,
      credentials: credentialsOf(profile),
      // The SDK's own limit, which an environment variable can turn on, would also end a server-side copy.
      requestHandler: { ...limitedAgents(), socketTimeout: 0 },
      maxAttempts: 3,
      // AWS_ENDPOINT_URL and ~/.aws/config must not send a saved connection to another store.
      ignoreConfiguredEndpointUrls: true,
      // The newer default checksums are an AWS feature that other stores reject or mishandle.
      ...(profile.provider === 'aws' && !this.endpoint
        ? {}
        : {
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
          }),
    }
    this.clientIn = (region) => {
      const endpoint = officialBos ? bosEndpoint(region) : this.endpoint
      const client = new S3Client({ ...config, region, endpoint })
      client.middlewareStack.add(checkAnswer(isBos), {
        step: 'deserialize',
        name: 'checkAnswer',
        priority: 'low',
      })
      client.middlewareStack.add(
        (next) => async (args) => {
          try {
            return await next(args)
          } catch (err) {
            throw explainError(err)
          }
        },
        { step: 'initialize', name: 'explainError', priority: 'high' },
      )
      if (!this.cloud) {
        client.middlewareStack.add(contentMd5 as never, {
          step: 'build',
          name: 'contentMd5',
          priority: 'low',
        })
      }
      return client
    }
    this.client = this.clientFor(this.region)
    // By default a presigned PUT is signed with the checksum of an empty body, which no upload matches.
    this.presignIn = (region) =>
      new S3Client({
        ...config,
        region,
        endpoint: officialBos ? bosEndpoint(region) : this.endpoint,
        requestChecksumCalculation: 'WHEN_REQUIRED',
      })
  }

  destroy(): void {
    for (const client of this.clients.values()) client.destroy()
    for (const client of this.presignClients.values()) client.destroy()
  }

  /** Without an address the SDK would send the keys of another store to AWS. */
  private assertAddress(): void {
    if (!this.endpoint && /^(r2|minio|s3-compatible)$/.test(this.provider)) {
      throw new Error('This connection has no server address. Enter it in the connection settings.')
    }
  }

  private clientFor(region: string): S3Client {
    const client = this.clients.get(region) ?? this.clientIn(region)
    this.clients.set(region, client)
    return client
  }

  private async bosFor(bucket: string): Promise<BosSettings | undefined> {
    if (!this.bos) return undefined
    if (!this.officialBos) return this.bos
    const region = (await this.regionOf(bucket)) ?? this.region
    if (region === this.region) return this.bos
    let settings = this.bosByRegion.get(region)
    if (!settings) {
      settings = new BosSettings(this.profile, bosEndpoint(region))
      this.bosByRegion.set(region, settings)
    }
    return settings
  }

  /** Where a bucket is. Undefined when the store has more regions and does not tell. */
  private async regionOf(bucket: string): Promise<string | undefined> {
    const known = this.regions.get(bucket)
    if (known || (!this.cloud && !this.bos)) return known ?? this.region
    let asked = this.asking.get(bucket)
    if (!asked) {
      asked = (
        this.bos
          ? this.bos.getLocation(bucket).catch(() => undefined)
          : this.client
              .send(new HeadBucketCommand({ Bucket: bucket }))
              .then((head) => head.BucketRegion, regionIn)
      ).finally(() => this.asking.delete(bucket))
      this.asking.set(bucket, asked)
    }
    const region = await asked
    if (region) this.regions.set(bucket, region)
    return region ?? (this.cloud ? this.region : undefined)
  }

  /**
   * Sends a request about a bucket to the region of the bucket. The SDK can follow the redirects of
   * AWS too, but moves the whole client for that, and with it everything else that uses it.
   */
  private readonly send = (async (
    cmd: GetObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ) => {
    this.assertAddress()
    const bucket = cmd.input.Bucket
    if (!this.manyRegions || !bucket) return this.client.send(cmd, options)
    const region = (await this.regionOf(bucket)) ?? this.region
    try {
      return await this.clientFor(region).send(cmd, options)
    } catch (err) {
      // A bucket can be deleted and made again elsewhere.
      const real = regionIn(err)
      if (!real || real === region) throw err
      this.regions.set(bucket, real)
      return this.clientFor(real).send(cmd, options)
    }
  }) as S3Client['send']

  /** A signature names the region and nothing follows a redirect for it. */
  private async presignClientFor(bucket: string): Promise<S3Client> {
    this.assertAddress()
    const region = this.manyRegions ? ((await this.regionOf(bucket)) ?? this.region) : this.region
    const client = this.presignClients.get(region) ?? this.presignIn(region)
    this.presignClients.set(region, client)
    return client
  }

  get lacksKms(): boolean {
    return !this.cloud && this.endpoint !== undefined && serverLacksKms(this.endpoint)
  }

  /** Not an S3 feature here, as opposed to a read that failed. */
  private isUnsupported(err: unknown): boolean {
    if (storageErrorCode(err) === 'NotImplemented' || storageErrorStatus(err) === 501) return true
    // AWS answers 405 to callers outside the bucket owner's account: that is a denied read.
    return this.provider !== 'aws' && storageErrorStatus(err) === 405
  }

  /**
   * AWS documents If-Match / If-None-Match for PutObject, CompleteMultipartUpload and CopyObject, and
   * MinIO has both for uploads. R2 documents If-Match for PutObject only. Others may reject or ignore
   * it, so none is sent.
   */
  private preconditions(
    opts?: WritePrecondition,
    how: 'put' | 'multipart' | 'copy' = 'multipart',
  ): { IfMatch?: string; IfNoneMatch?: string } {
    const both = { IfMatch: opts?.ifMatch, IfNoneMatch: opts?.ifNoneMatch }
    if (this.provider === 'aws') return both
    if (how === 'copy') return {}
    if (this.provider === 'minio' || (this.provider === 'r2' && how === 'put')) return both
    return this.provider === 'r2' ? { IfNoneMatch: opts?.ifNoneMatch } : {}
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const start = Date.now()
    const hint =
      this.provider === 'bos' && this.endpoint?.startsWith('http://')
        ? 'BOS offers this region over HTTP only: the secret key is never sent, but object data is not encrypted on the way.'
        : undefined
    try {
      if (this.defaultBucket) {
        await this.send(new HeadBucketCommand({ Bucket: this.defaultBucket }))
        // Any web server can answer HEAD with 200. Not being allowed to list is fine here.
        await this.listObjects(this.defaultBucket, { maxKeys: 1 }).catch((err) => {
          if (isNotAStore(err)) throw err
        })
        return {
          ok: true,
          hint,
          latencyMs: Date.now() - start,
          checkedBucket: this.defaultBucket,
          buckets: [{ name: this.defaultBucket, region: await this.regionOf(this.defaultBucket) }],
        }
      }
      const buckets = await this.listBuckets()
      return { ok: true, latencyMs: Date.now() - start, buckets, hint }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      let hint: string | undefined
      if (/SignatureDoesNotMatch/i.test(`${storageErrorCode(err)} ${msg}`)) {
        hint =
          'Secret Access Key or Region/Endpoint mismatch — verify credentials and path-style setting.'
      } else if (classifyStorageError(err) === 'forbidden' && !this.defaultBucket) {
        hint =
          'If the key is right, it may lack s3:ListAllMyBuckets. Set a Default Bucket name in the connection settings.'
      } else if (classifyStorageError(err) === 'network') {
        hint =
          'Network/Endpoint unreachable — verify Endpoint URL and protocol (http:// vs https://).'
      }
      return { ok: false, latencyMs: Date.now() - start, error: msg, hint }
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    if (this.defaultBucket) {
      return [{ name: this.defaultBucket, region: await this.regionOf(this.defaultBucket) }]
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
      const res = await this.send(cmd)
      for (const b of res.Buckets || []) {
        if (!b.Name) continue
        if (b.BucketRegion) this.regions.set(b.Name, b.BucketRegion)
        buckets.push({
          name: b.Name,
          region: b.BucketRegion || (this.bos ? undefined : this.region),
          creationDate: b.CreationDate?.toISOString(),
        })
      }
      token = this.provider === 'aws' ? res.ContinuationToken : r2Next
    } while (token)
    if (this.bos && buckets.some((b) => !b.region)) {
      const told = await this.bos.getLocations().catch(() => new Map<string, string>())
      for (const [name, region] of told) this.regions.set(name, region)
      for (const b of buckets) b.region ??= told.get(b.name)
    }
    return buckets
  }

  async createBucket(name: string): Promise<void> {
    this.assertAddress()
    await this.client.send(
      new CreateBucketCommand({
        Bucket: name,
        ...(this.provider === 'aws' && this.region !== 'us-east-1'
          ? { CreateBucketConfiguration: { LocationConstraint: this.region as never } }
          : {}),
      }),
    )
    this.regions.set(name, this.region)
  }

  async listObjects(
    bucket: string,
    opts?: { prefix?: string; delimiter?: string; cursor?: string; maxKeys?: number },
  ): Promise<ListPage> {
    const prefix = opts?.prefix ?? ''
    const delimiter = opts?.delimiter === undefined ? '/' : opts.delimiter || undefined
    const res = await this.send(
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
      .filter((o) => o.Key && !isFolderMarker(o.Key, o.Size ?? 0, prefix))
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
      const res = await this.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }))
      return Object.fromEntries((res.TagSet || []).map((t) => [t.Key || '', t.Value ?? '']))
    } catch (err) {
      if (storageErrorCode(err) === 'NoSuchTagSet' || this.isUnsupported(err)) return {}
      throw err
    }
  }

  async statObject(bucket: string, key: string): Promise<ObjectStat> {
    const [head, tags] = await Promise.all([
      this.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      this.readTags(bucket, key).catch(() => null),
    ])
    return {
      key,
      size: head.ContentLength ?? 0,
      etag: cleanEtag(requireEtag(head.ETag)),
      contentType: head.ContentType,
      lastModified: head.LastModified?.toISOString(),
      storageClass: head.StorageClass || 'STANDARD',
      cacheControl: head.CacheControl,
      contentEncoding: head.ContentEncoding,
      contentDisposition: fromWire(head.ContentDisposition),
      contentLanguage: head.ContentLanguage,
      versionId: head.VersionId,
      metadata: decodeMetadata(head.Metadata),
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
    const res = await this.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=${Math.max(0, start)}-${Math.max(start, endInclusive)}`,
      }),
    )
    assertObject(res)
    return bodyToUint8Array(res.Body)
  }

  async getObjectStart(bucket: string, key: string, length: number): Promise<ObjectStart | null> {
    const res = await this.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${length - 1}` }),
    ).catch((err: unknown) => {
      if (storageErrorStatus(err) === 416) return null
      throw err
    })
    if (!res) return null
    assertObject(res)
    const size = sizeOfRange(res.ContentRange)
    // A server that ignores Range sends everything. Nobody knows how much that is.
    if (size === undefined || !res.ETag) {
      ;(res.Body as { destroy?: () => void } | undefined)?.destroy?.()
      return null
    }
    return {
      bytes: await bodyToUint8Array(res.Body),
      size,
      etag: cleanEtag(res.ETag),
      contentType: res.ContentType,
      contentEncoding: res.ContentEncoding,
    }
  }

  async getObjectStream(bucket: string, key: string): Promise<ObjectBody> {
    const res = await this.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    assertObject(res)
    return {
      stream: toReadable(res.Body),
      size: res.ContentLength ?? 0,
      contentType: res.ContentType,
      contentEncoding: res.ContentEncoding,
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
    const known = body instanceof Readable ? opts?.contentLength : body.byteLength
    const params = {
      Bucket: bucket,
      Key: key,
      ...objectParams(opts),
      // Less than one part is sent as one PutObject.
      ...this.preconditions(
        opts,
        known !== undefined && known < UPLOAD_PART_BYTES ? 'put' : 'multipart',
      ),
    }
    if (!(body instanceof Readable) && body.byteLength <= UPLOAD_PART_BYTES) {
      const res = await this.send(new PutObjectCommand({ ...params, Body: body }), {
        abortSignal: signal,
      })
      opts?.onProgress?.(body.byteLength, body.byteLength)
      return { etag: cleanEtag(requireEtag(res.ETag)) }
    }
    const size = body instanceof Readable ? opts?.contentLength : body.byteLength
    // Upload's own abort returns before the parts are cleaned up. Failing its requests instead makes
    // done() wait until the multipart upload has been aborted.
    const client = {
      config: this.clientFor((this.manyRegions && (await this.regionOf(bucket))) || this.region)
        .config,
      send: (cmd: never) =>
        this.send(
          cmd,
          // Ending the start of an upload would lose its id, and with it the way to remove its parts.
          (cmd as unknown) instanceof AbortMultipartUploadCommand ||
            (cmd as unknown) instanceof CreateMultipartUploadCommand
            ? {}
            : { abortSignal: signal },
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
    const head = await this.send(new HeadObjectCommand({ Bucket: sourceBucket, Key: sourceKey }))
    const size = head.ContentLength ?? 0
    const { Expires, ...unchanged } = nativeFields(head)
    const target = {
      Bucket: destBucket,
      Key: destKey,
      StorageClass: opts?.storageClass as StorageClass | undefined,
      ACL: opts?.acl as ObjectCannedACL | undefined,
      // S3 never copies these. A key can belong to a region or to what one bucket is for, so another
      // bucket uses its own.
      ...(sourceBucket === destBucket
        ? unchanged
        : { WebsiteRedirectLocation: unchanged.WebsiteRedirectLocation }),
    }
    const attributes = {
      ContentType: opts?.contentType ?? head.ContentType,
      Metadata: encodeMetadata(opts?.metadata ?? decodeMetadata(head.Metadata)),
      CacheControl: head.CacheControl,
      ContentEncoding: head.ContentEncoding,
      ContentDisposition: asciiDisposition(fromWire(head.ContentDisposition)),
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
      const res = await this.send(
        new CopyObjectCommand({
          ...target,
          ...source,
          ...(replace ? attributes : {}),
          MetadataDirective: replace ? 'REPLACE' : 'COPY',
          ...this.preconditions(opts, 'copy'),
        }),
      )
      return { etag: cleanEtag(res.CopyObjectResult?.ETag) }
    }

    const tags = await this.readTags(sourceBucket, sourceKey)
    const { UploadId } = await this.send(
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
        const res = await this.send(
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
        const res = await this.send(
          new CompleteMultipartUploadCommand({
            ...upload,
            MultipartUpload: { Parts },
            ...this.preconditions(opts),
          }),
        )
        return { etag: cleanEtag(res.ETag) }
      },
      abort: () => this.send(new AbortMultipartUploadCommand(upload)),
    })
  }

  async deleteObjects(bucket: string, items: DeleteObjectItem[]): Promise<DeleteObjectsResult> {
    return deleteInBatches(items, async (batch) => {
      const res = await this.send(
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
    const res = await this.send(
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
    const res = await this.send(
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
    await this.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
    )
  }

  async getObjectAcl(bucket: string, key: string): Promise<string | null> {
    try {
      const res = await this.send(new GetObjectAclCommand({ Bucket: bucket, Key: key }))
      const grants = res.Grants ?? []
      // MinIO has no object ACLs and answers with one grant to nobody in particular.
      const other = (g: Grant) => !g.Grantee?.URI && (g.Grantee?.ID || '') !== (res.Owner?.ID || '')
      if (grants.some(other)) return 'custom'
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
    await this.send(
      new PutObjectTaggingCommand({
        Bucket: bucket,
        Key: key,
        Tagging: {
          TagSet: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
        },
      }),
    )
  }

  async getVersioning(bucket: string): Promise<BucketGovernance['versioning']> {
    try {
      const res = await this.send(new GetBucketVersioningCommand({ Bucket: bucket }))
      return res.Status === 'Enabled' || res.Status === 'Suspended' ? res.Status : 'Disabled'
    } catch (err) {
      return this.isUnsupported(err) ? 'Disabled' : 'Unknown'
    }
  }

  async getBucketGovernance(bucket: string): Promise<BucketGovernance> {
    const { unreadable, unsupported, read, report } = sectionReader(
      this.provider === 'bos' ? ['referer', ...BOS_UNSUPPORTED] : ['referer'],
      (err) => this.isUnsupported(err),
    )
    const Bucket = bucket
    const [bpa, policy, enc, ver, own, lc, cors, log, acl, mpu, region, account] =
      await Promise.all([
        read(
          'publicAccessBlock',
          () => this.send(new GetPublicAccessBlockCommand({ Bucket })),
          /^NoSuchPublicAccessBlockConfiguration$/,
        ),
        read(
          'policy',
          async () => {
            const res = await this.send(new GetBucketPolicyCommand({ Bucket }))
            return res.Policy ? (JSON.parse(res.Policy) as Record<string, unknown>) : null
          },
          /^NoSuchBucketPolicy$/,
        ),
        read(
          'encryption',
          () => this.send(new GetBucketEncryptionCommand({ Bucket })),
          /^ServerSideEncryptionConfigurationNotFoundError$/,
        ),
        read('versioning', () => this.send(new GetBucketVersioningCommand({ Bucket }))),
        read(
          'ownership',
          () => this.send(new GetBucketOwnershipControlsCommand({ Bucket })),
          /^OwnershipControlsNotFoundError$/,
        ),
        read(
          'lifecycle',
          async () => {
            let refused: unknown
            const bos = await this.bosFor(bucket)
            if (bos) {
              try {
                return { rules: await bos.getLifecycle(bucket), minSize: undefined }
              } catch (err) {
                if (classifyStorageError(err) !== 'forbidden') throw err
                // BOS has been seen to refuse this and still answer the same question over S3.
                refused = err
              }
            }
            const res = await this.send(
              new GetBucketLifecycleConfigurationCommand({ Bucket }),
            ).catch((err) => {
              const none = /^No(Such)?LifecycleConfiguration$/.test(storageErrorCode(err))
              throw refused && !none ? refused : err
            })
            return {
              rules: (res.Rules || []).map(parseS3LifecycleRule),
              minSize: res.TransitionDefaultMinimumObjectSize,
            }
          },
          /^(NoSuchLifecycleConfiguration|NoLifecycleConfiguration)$/,
        ),
        read(
          'cors',
          async (): Promise<CorsRule[]> => {
            const bos = await this.bosFor(bucket)
            if (bos) return bos.getCors(bucket)
            const res = await this.send(new GetBucketCorsCommand({ Bucket }))
            return (res.CORSRules || []).map((c) => ({
              id: c.ID,
              allowedOrigins: c.AllowedOrigins || [],
              allowedMethods: c.AllowedMethods || [],
              allowedHeaders: c.AllowedHeaders,
              exposeHeaders: c.ExposeHeaders,
              maxAgeSeconds: c.MaxAgeSeconds,
            }))
          },
          /^No(Such)?CORSConfiguration$/,
        ),
        read('logging', () => this.send(new GetBucketLoggingCommand({ Bucket }))),
        read('acl', async () => {
          const bos = await this.bosFor(bucket)
          const [res, own] = await Promise.all([
            this.send(new GetBucketAclCommand({ Bucket })),
            bos?.getAcl(bucket),
          ])
          const grants = res.Grants ?? []
          const acl = describeAcl(grants, res.Owner)
          // Public in one of the two answers is public.
          if (own && !/public/.test(acl)) return own
          return { acl, hasMore: hasOtherGrants(grants, res.Owner) || Boolean(own?.hasMore) }
        }),
        read('multiparts', () => this.listMultipartUploads(bucket, { maxUploads: 200 })),
        this.regionOf(bucket),
        this.account?.publicAccessBlock((id) =>
          this.send(new HeadBucketCommand({ Bucket, ExpectedBucketOwner: id })),
        ),
      ])

    const encRule = enc?.ServerSideEncryptionConfiguration?.Rules?.[0]
    const encDefault = encRule?.ApplyServerSideEncryptionByDefault
    const pab = bpa?.PublicAccessBlockConfiguration

    return {
      bucket,
      provider: this.provider,
      region,
      // A store without versioning keeps no old versions, so "Disabled" is right for it.
      versioning: unreadable.has('versioning')
        ? 'Unknown'
        : ver?.Status === 'Enabled'
          ? 'Enabled'
          : ver?.Status === 'Suspended'
            ? 'Suspended'
            : 'Disabled',
      encryption:
        unreadable.has('encryption') || unsupported.has('encryption')
          ? 'Unknown'
          : encDefault?.SSEAlgorithm || 'None',
      encryptionKmsKeyId: encDefault?.KMSMasterKeyID,
      encryptionBucketKey: encRule?.BucketKeyEnabled,
      ownership: own?.OwnershipControls?.Rules?.[0]?.ObjectOwnership,
      acl: acl?.acl,
      aclHasMore: acl?.hasMore,
      publicAccessBlock: pab
        ? {
            blockPublicAcls: Boolean(pab.BlockPublicAcls),
            ignorePublicAcls: Boolean(pab.IgnorePublicAcls),
            blockPublicPolicy: Boolean(pab.BlockPublicPolicy),
            restrictPublicBuckets: Boolean(pab.RestrictPublicBuckets),
          }
        : null,
      accountPublicAccessBlock: account,
      policy,
      lifecycleRules: lc?.rules ?? [],
      lifecycleTransitionMinSize: lc?.minSize,
      corsRules: cors ?? [],
      loggingEnabled: log ? Boolean(log.LoggingEnabled?.TargetBucket) : undefined,
      incompleteMultiparts: mpu?.uploads || [],
      incompleteMultipartsTruncated: mpu?.truncated,
      ...report(),
    }
  }

  async putBucketPublicAccessBlock(
    bucket: string,
    cfg: PublicAccessBlockConfig | null,
  ): Promise<void> {
    if (!cfg) {
      await this.send(new DeletePublicAccessBlockCommand({ Bucket: bucket }))
      return
    }
    await this.send(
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

  async putBucketAcl(bucket: string, acl: string): Promise<void> {
    await this.send(new PutBucketAclCommand({ Bucket: bucket, ACL: acl as BucketCannedACL }))
  }

  async putBucketPolicy(bucket: string, policy: Record<string, unknown> | null): Promise<void> {
    if (!policy) {
      await this.send(new DeleteBucketPolicyCommand({ Bucket: bucket }))
      return
    }
    await this.send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }))
  }

  async putBucketCors(bucket: string, rules: CorsRule[]): Promise<void> {
    const bos = await this.bosFor(bucket)
    if (bos) return bos.putCors(bucket, rules)
    if (rules.length === 0) {
      await this.send(new DeleteBucketCorsCommand({ Bucket: bucket }))
      return
    }
    await this.send(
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
    const bos = await this.bosFor(bucket)
    if (bos) return bos.putLifecycle(bucket, rules)
    if (rules.length === 0) {
      await this.send(new DeleteBucketLifecycleCommand({ Bucket: bucket }))
      return
    }
    const Rules = rules.map((r) => serializeS3LifecycleRule(r) as never)
    await this.assertLifecycleUnderstood(bucket)
    await this.send(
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
      await this.send(cmd)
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
      await this.send(new DeleteBucketEncryptionCommand({ Bucket: bucket }))
      return
    }
    // The write replaces the whole rule, so keep the bucket's SSE-C block, which `cfg` cannot express.
    const current = await this.send(new GetBucketEncryptionCommand({ Bucket: bucket })).catch(
      (err) => {
        if (storageErrorCode(err) === 'ServerSideEncryptionConfigurationNotFoundError') return null
        throw err
      },
    )
    const write = this.send(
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
    if (this.cloud) return void (await write)
    await write.catch((err) => {
      if (/KMS.*not configured|KMSNotConfigured/i.test(providerWords(err))) {
        rememberKms(this.endpoint!, true)
      }
      throw err
    })
    rememberKms(this.endpoint!, false)
  }

  async listBucketInventories(bucket: string): Promise<BucketInventoryConfig[]> {
    const out: BucketInventoryConfig[] = []
    let token: string | undefined
    do {
      const res = await this.send(
        new ListBucketInventoryConfigurationsCommand({ Bucket: bucket, ContinuationToken: token }),
      )
      for (const cfg of res.InventoryConfigurationList || []) {
        const dest = cfg.Destination?.S3BucketDestination
        const prefix = (dest?.Prefix || '').replace(/^\/+/, '')
        out.push({
          id: cfg.Id || 'inventory',
          destinationBucket: (dest?.Bucket || '').replace(/^arn:aws[^:]*:s3:::/i, '') || bucket,
          destinationPrefix: prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix,
          sourcePrefix: cfg.Filter?.Prefix || undefined,
          format: dest?.Format,
          enabled: cfg.IsEnabled !== false,
        })
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (token)
    return out
  }
}

/** Grants to named accounts. Stores that do not name the owner cannot be judged. */
function sharedWithOthers(grants: Grant[], owner?: { ID?: string }): boolean {
  return Boolean(owner?.ID) && grants.some((g) => !g.Grantee?.URI && g.Grantee?.ID !== owner?.ID)
}

/** Grants that writing a standard ACL would silently remove. */
function hasOtherGrants(grants: Grant[], owner?: { ID?: string }): boolean {
  return (
    sharedWithOthers(grants, owner) ||
    grants.some(
      (g) => g.Grantee?.URI && !/\/global\/(AllUsers|AuthenticatedUsers)$/.test(g.Grantee.URI),
    )
  )
}

/** The canned-ACL name that matches the public grants, or "custom" for grants to other accounts. */
function describeAcl(grants: Grant[], owner?: { ID?: string }): string {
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
  return sharedWithOthers(grants, owner) ? 'custom' : 'private'
}

/**
 * The old form with `Prefix` beside the actions, and an empty filter, mean what a filter with the
 * prefix means. AWS refuses a configuration that has both forms, so everything here uses one.
 */
function withFilter(r: LifecycleRule): LifecycleRule {
  const { Prefix, Filter, ...rest } = r
  if (Filter ? Object.values(Filter).some((v) => v !== undefined) : Prefix === undefined) return r
  return { ...rest, Filter: { Prefix: Prefix ?? '' } } as LifecycleRule
}

function parseS3LifecycleRule(rule: LifecycleRule, idx: number): LifecycleRuleView {
  const r = withFilter(rule)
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
    const base = structuredClone(withFilter(r.raw as LifecycleRule)) as LifecycleRule &
      Record<string, unknown>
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
