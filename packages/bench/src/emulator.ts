/**
 * Realistic local S3-compatible HTTP emulator for `storage-bench` and integration tests.
 *
 * Supports path-style S3 operations:
 * - ListBuckets, ListObjectsV2 (with Prefix, Delimiter, ContinuationToken)
 * - GetObject, PutObject, CopyObject (REPLACE metadata / StorageClass), DeleteObject
 * - ListObjectVersions (with delete markers & noncurrent versions)
 * - ListMultipartUploads & AbortMultipartUpload
 * - Bucket configs: PublicAccessBlock, BucketPolicy, Encryption, Versioning, Lifecycle, CORS
 * - Optional transient 503 SlowDown injection to test adaptive backoff
 */
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'

export interface EmulatedObject {
  key: string
  body: Buffer
  contentType: string
  cacheControl?: string
  storageClass: string
  lastModified: Date
  versionId: string
  isDeleteMarker?: boolean
}

export interface EmulatedMultipart {
  key: string
  uploadId: string
  initiated: Date
}

export interface EmulatedBucket {
  name: string
  createdAt: Date
  versioning: 'Enabled' | 'Suspended' | ''
  publicAccessBlock?: {
    BlockPublicAcls: boolean
    IgnorePublicAcls: boolean
    BlockPublicPolicy: boolean
    RestrictPublicBuckets: boolean
  } | null
  policy?: string | null
  encryptionXml?: string | null
  lifecycleXml?: string | null
  objects: EmulatedObject[]
  multiparts: EmulatedMultipart[]
}

export interface RunningEmulator {
  endpoint: string
  buckets: Map<string, EmulatedBucket>
  /** Inject N transient 503 SlowDown responses on CopyObject to test retry/backoff. */
  injectSlowDownCount: number
  close(): Promise<void>
}

export async function startS3Emulator(seed?: {
  buckets?: Array<Partial<EmulatedBucket> & { name: string }>
}): Promise<RunningEmulator> {
  const buckets = new Map<string, EmulatedBucket>()
  for (const b of seed?.buckets ?? []) {
    buckets.set(b.name, {
      name: b.name,
      createdAt: b.createdAt ?? new Date('2026-01-01T00:00:00Z'),
      versioning: b.versioning ?? '',
      publicAccessBlock: b.publicAccessBlock ?? null,
      policy: b.policy ?? null,
      encryptionXml: b.encryptionXml ?? null,
      lifecycleXml: b.lifecycleXml ?? null,
      objects: b.objects ?? [],
      multiparts: b.multiparts ?? [],
    })
  }

  const state = { injectSlowDownCount: 0 }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = req.method ?? 'GET'
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)

    // MinIO native health endpoints
    if (method === 'GET' && url.pathname.startsWith('/minio/health/')) {
      res.writeHead(200)
      res.end('ok')
      return
    }

    // GCS JSON v1 native endpoints
    if (method === 'GET' && url.pathname.startsWith('/storage/v1/b')) {
      if (url.pathname === '/storage/v1/b') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'gcs-public-media',
                location: 'US',
                iamConfiguration: {
                  publicAccessPrevention: 'inherited',
                  uniformBucketLevelAccess: { enabled: true },
                },
              },
              {
                name: 'gcs-private-vault',
                location: 'US',
                iamConfiguration: {
                  publicAccessPrevention: 'enforced',
                  uniformBucketLevelAccess: { enabled: true },
                },
              },
            ],
          }),
        )
        return
      }
      if (url.pathname === '/storage/v1/b/gcs-public-media/iam') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            version: 3,
            bindings: [{ role: 'roles/storage.objectViewer', members: ['allUsers'] }],
          }),
        )
        return
      }
    }

    // Cloudflare R2 Admin REST endpoints
    if (method === 'GET' && url.pathname.startsWith('/client/v4/accounts/')) {
      if (url.pathname.endsWith('/domains/managed')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({ success: true, result: { enabled: true, domain: 'pub-demo.r2.dev' } }),
        )
        return
      }
      if (url.pathname.endsWith('/domains/custom')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ success: true, result: { domains: [] } }))
        return
      }
    }

    // Azure Blob REST container list (`/?comp=list`)
    if (method === 'GET' && url.pathname === '/' && url.searchParams.get('comp') === 'list') {
      return xml(
        res,
        200,
        `<EnumerationResults><Containers><Container><Name>az-logs</Name></Container><Container><Name>az-secret</Name></Container></Containers></EnumerationResults>`,
      )
    }

    const bucketName = parts[0]
    const key = parts.slice(1).join('/')
    const body = await readBody(req)

    // GET / -> ListBuckets
    if (method === 'GET' && !bucketName) {
      const items = [...buckets.values()]
        .map(
          (b) =>
            `<Bucket><Name>${esc(b.name)}</Name><CreationDate>${b.createdAt.toISOString()}</CreationDate></Bucket>`,
        )
        .join('')
      return xml(
        res,
        200,
        `<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Owner><ID>owner-1</ID></Owner><Buckets>${items}</Buckets></ListAllMyBucketsResult>`,
      )
    }

    const bucket = bucketName ? buckets.get(bucketName) : undefined
    if (!bucket) {
      return xmlError(res, 404, 'NoSuchBucket', `Bucket ${bucketName} does not exist.`)
    }

    // Bucket-level subresources
    if (!key) {
      if (url.searchParams.has('publicAccessBlock')) {
        if (method === 'GET') {
          if (!bucket.publicAccessBlock) {
            return xmlError(
              res,
              404,
              'NoSuchPublicAccessBlockConfiguration',
              'The public access block configuration was not found.',
            )
          }
          const p = bucket.publicAccessBlock
          return xml(
            res,
            200,
            `<PublicAccessBlockConfiguration><BlockPublicAcls>${p.BlockPublicAcls}</BlockPublicAcls><IgnorePublicAcls>${p.IgnorePublicAcls}</IgnorePublicAcls><BlockPublicPolicy>${p.BlockPublicPolicy}</BlockPublicPolicy><RestrictPublicBuckets>${p.RestrictPublicBuckets}</RestrictPublicBuckets></PublicAccessBlockConfiguration>`,
          )
        }
        if (method === 'PUT') {
          const text = body.toString('utf8')
          const flag = (tag: string) => new RegExp(`<${tag}>true</${tag}>`, 'i').test(text)
          bucket.publicAccessBlock = {
            BlockPublicAcls: flag('BlockPublicAcls'),
            IgnorePublicAcls: flag('IgnorePublicAcls'),
            BlockPublicPolicy: flag('BlockPublicPolicy'),
            RestrictPublicBuckets: flag('RestrictPublicBuckets'),
          }
          res.writeHead(200)
          res.end()
          return
        }
        if (method === 'DELETE') {
          bucket.publicAccessBlock = null
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (url.searchParams.has('policy')) {
        if (method === 'GET') {
          if (!bucket.policy) {
            return xmlError(res, 404, 'NoSuchBucketPolicy', 'The bucket policy does not exist.')
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(bucket.policy)
          return
        }
        if (method === 'PUT') {
          bucket.policy = body.toString('utf8')
          res.writeHead(204)
          res.end()
          return
        }
        if (method === 'DELETE') {
          bucket.policy = null
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (url.searchParams.has('encryption')) {
        if (method === 'GET') {
          if (!bucket.encryptionXml) {
            return xmlError(
              res,
              404,
              'ServerSideEncryptionConfigurationNotFoundError',
              'The server side encryption configuration was not found.',
            )
          }
          return xml(res, 200, bucket.encryptionXml)
        }
        if (method === 'PUT') {
          bucket.encryptionXml = body.toString('utf8')
          res.writeHead(200)
          res.end()
          return
        }
        if (method === 'DELETE') {
          bucket.encryptionXml = null
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (url.searchParams.has('versioning')) {
        if (method === 'GET') {
          return xml(
            res,
            200,
            `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${bucket.versioning ? `<Status>${bucket.versioning}</Status>` : ''}</VersioningConfiguration>`,
          )
        }
        if (method === 'PUT') {
          const text = body.toString('utf8')
          bucket.versioning = /Suspended/i.test(text) ? 'Suspended' : 'Enabled'
          res.writeHead(200)
          res.end()
          return
        }
      }

      if (url.searchParams.has('uploads') && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const matching = bucket.multiparts.filter((u) => u.key.startsWith(prefix))
        const uploadsXml = matching
          .map(
            (u) =>
              `<Upload><Key>${esc(u.key)}</Key><UploadId>${esc(u.uploadId)}</UploadId><Initiated>${u.initiated.toISOString()}</Initiated></Upload>`,
          )
          .join('')
        return xml(
          res,
          200,
          `<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${esc(bucket.name)}</Bucket><IsTruncated>false</IsTruncated>${uploadsXml}</ListMultipartUploadsResult>`,
        )
      }

      if (url.searchParams.has('versions') && method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const matching = bucket.objects.filter((o) => o.key.startsWith(prefix))
        // Determine latest per key
        const latestIdx = new Map<string, number>()
        matching.forEach((o, i) => {
          latestIdx.set(o.key, i)
        })
        const versionsXml = matching
          .map((o, i) => {
            const isLatest = latestIdx.get(o.key) === i
            if (o.isDeleteMarker) {
              return `<DeleteMarker><Key>${esc(o.key)}</Key><VersionId>${esc(o.versionId)}</VersionId><IsLatest>${isLatest}</IsLatest><LastModified>${o.lastModified.toISOString()}</LastModified></DeleteMarker>`
            }
            return `<Version><Key>${esc(o.key)}</Key><VersionId>${esc(o.versionId)}</VersionId><IsLatest>${isLatest}</IsLatest><LastModified>${o.lastModified.toISOString()}</LastModified><Size>${o.body.length}</Size><StorageClass>${esc(o.storageClass)}</StorageClass></Version>`
          })
          .join('')
        return xml(
          res,
          200,
          `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${esc(bucket.name)}</Name><IsTruncated>false</IsTruncated>${versionsXml}</ListVersionsResult>`,
        )
      }

      // ListObjectsV2
      if (method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const delimiter = url.searchParams.get('delimiter') ?? ''
        const maxKeys = Math.min(Number(url.searchParams.get('max-keys') ?? 1000), 1000)
        const startOffset = Number(url.searchParams.get('continuation-token') ?? 0) || 0

        // Latest non-delete-marker version per key
        const latestMap = new Map<string, EmulatedObject>()
        for (const o of bucket.objects) latestMap.set(o.key, o)
        const live = [...latestMap.values()]
          .filter((o) => !o.isDeleteMarker && o.key.startsWith(prefix))
          .sort((a, b) => a.key.localeCompare(b.key))

        const commonPrefixes = new Set<string>()
        const contents: EmulatedObject[] = []
        for (const obj of live) {
          if (delimiter) {
            const rest = obj.key.slice(prefix.length)
            const idx = rest.indexOf(delimiter)
            if (idx >= 0) {
              commonPrefixes.add(prefix + rest.slice(0, idx + delimiter.length))
              continue
            }
          }
          contents.push(obj)
        }

        const page = contents.slice(startOffset, startOffset + maxKeys)
        const truncated = startOffset + maxKeys < contents.length
        const contentsXml = page
          .map(
            (o) =>
              `<Contents><Key>${esc(o.key)}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><ETag>"etag-${o.body.length}"</ETag><Size>${o.body.length}</Size><StorageClass>${esc(o.storageClass)}</StorageClass></Contents>`,
          )
          .join('')
        const prefixesXml = [...commonPrefixes]
          .sort()
          .map((p) => `<CommonPrefixes><Prefix>${esc(p)}</Prefix></CommonPrefixes>`)
          .join('')

        return xml(
          res,
          200,
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${esc(bucket.name)}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${startOffset + maxKeys}</NextContinuationToken>` : ''}${contentsXml}${prefixesXml}</ListBucketResult>`,
        )
      }
    }

    // Object-level operations
    if (key) {
      // CreateMultipartUpload (POST ?uploads)
      if (method === 'POST' && url.searchParams.has('uploads')) {
        const uploadId = `mpu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        bucket.multiparts.push({ key, uploadId, initiated: new Date() })
        ;(bucket as unknown as { _parts?: Map<string, Map<number, Buffer>> })._parts ??= new Map()
        ;(bucket as unknown as { _parts: Map<string, Map<number, Buffer>> })._parts.set(
          uploadId,
          new Map(),
        )
        return xml(
          res,
          200,
          `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${esc(bucket.name)}</Bucket><Key>${esc(key)}</Key><UploadId>${esc(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
        )
      }

      // UploadPart (PUT ?partNumber=N&uploadId=U)
      if (
        method === 'PUT' &&
        url.searchParams.has('uploadId') &&
        url.searchParams.has('partNumber')
      ) {
        const uid = url.searchParams.get('uploadId') ?? ''
        const partNum = Number(url.searchParams.get('partNumber') ?? 1)
        const partsMap = (
          bucket as unknown as { _parts?: Map<string, Map<number, Buffer>> }
        )._parts?.get(uid)
        if (!partsMap) return xmlError(res, 404, 'NoSuchUpload', 'Upload not found.')
        partsMap.set(partNum, body)
        const etag = `"${createHash('md5').update(body).digest('hex')}"`
        const shaB64 = createHash('sha256').update(body).digest('base64')
        res.writeHead(200, { ETag: etag, 'x-amz-checksum-sha256': shaB64 })
        res.end()
        return
      }

      // CompleteMultipartUpload (POST ?uploadId=U)
      if (method === 'POST' && url.searchParams.has('uploadId')) {
        const uid = url.searchParams.get('uploadId') ?? ''
        const partsMap = (
          bucket as unknown as { _parts?: Map<string, Map<number, Buffer>> }
        )._parts?.get(uid)
        if (!partsMap) return xmlError(res, 404, 'NoSuchUpload', 'Upload not found.')
        const ordered = [...partsMap.entries()].sort((a, b) => a[0] - b[0]).map(([, buf]) => buf)
        const fullBody = Buffer.concat(ordered)
        if (bucket.versioning !== 'Enabled') {
          bucket.objects = bucket.objects.filter((o) => o.key !== key)
        }
        bucket.objects.push({
          key,
          body: fullBody,
          contentType: 'application/octet-stream',
          storageClass: 'STANDARD',
          lastModified: new Date(),
          versionId: `v-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        })
        bucket.multiparts = bucket.multiparts.filter((u) => !(u.key === key && u.uploadId === uid))
        ;(bucket as unknown as { _parts?: Map<string, Map<number, Buffer>> })._parts?.delete(uid)
        const etag = `"${createHash('md5').update(fullBody).digest('hex')}-${ordered.length}"`
        return xml(
          res,
          200,
          `<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${esc(bucket.name)}</Bucket><Key>${esc(key)}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`,
        )
      }

      // AbortMultipartUpload
      if (method === 'DELETE' && url.searchParams.has('uploadId')) {
        const uid = url.searchParams.get('uploadId')
        bucket.multiparts = bucket.multiparts.filter((u) => !(u.key === key && u.uploadId === uid))
        res.writeHead(204)
        res.end()
        return
      }

      // DeleteObject (with optional versionId)
      if (method === 'DELETE') {
        const versionId = url.searchParams.get('versionId')
        if (versionId) {
          bucket.objects = bucket.objects.filter(
            (o) => !(o.key === key && o.versionId === versionId),
          )
        } else {
          bucket.objects = bucket.objects.filter((o) => o.key !== key)
        }
        res.writeHead(204)
        res.end()
        return
      }

      // CopyObject (PUT with x-amz-copy-source)
      if (method === 'PUT' && req.headers['x-amz-copy-source']) {
        if (state.injectSlowDownCount > 0) {
          state.injectSlowDownCount -= 1
          return xmlError(res, 503, 'SlowDown', 'Please reduce your request rate.')
        }
        const rawSource = decodeURIComponent(String(req.headers['x-amz-copy-source'])).replace(
          /^\/+/,
          '',
        )
        const slash = rawSource.indexOf('/')
        const srcBucketName = rawSource.slice(0, slash)
        const srcKey = rawSource.slice(slash + 1)
        const srcBucket = buckets.get(srcBucketName)
        const srcObj = [...(srcBucket?.objects ?? [])]
          .reverse()
          .find((o) => o.key === srcKey && !o.isDeleteMarker)
        if (!srcObj) {
          return xmlError(res, 404, 'NoSuchKey', `Source key ${srcKey} not found.`)
        }
        const replace = String(req.headers['x-amz-metadata-directive'] ?? 'COPY') === 'REPLACE'
        const newObj: EmulatedObject = {
          key,
          body: Buffer.from(srcObj.body),
          contentType: replace
            ? String(req.headers['content-type'] ?? 'application/octet-stream')
            : srcObj.contentType,
          cacheControl: replace
            ? (req.headers['cache-control'] as string | undefined)
            : srcObj.cacheControl,
          storageClass: String(req.headers['x-amz-storage-class'] ?? srcObj.storageClass),
          lastModified: new Date(),
          versionId: `v-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        }
        if (bucket.versioning !== 'Enabled') {
          bucket.objects = bucket.objects.filter((o) => o.key !== key)
        }
        bucket.objects.push(newObj)
        return xml(
          res,
          200,
          `<CopyObjectResult><LastModified>${newObj.lastModified.toISOString()}</LastModified><ETag>"etag-${newObj.body.length}"</ETag></CopyObjectResult>`,
        )
      }

      // PutObject (plain PUT without x-amz-copy-source)
      if (method === 'PUT') {
        if (state.injectSlowDownCount > 0) {
          state.injectSlowDownCount -= 1
          return xmlError(res, 503, 'SlowDown', 'Please reduce your request rate.')
        }
        const newObj: EmulatedObject = {
          key,
          body: Buffer.from(body),
          contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
          cacheControl: req.headers['cache-control'] as string | undefined,
          storageClass: String(req.headers['x-amz-storage-class'] ?? 'STANDARD'),
          lastModified: new Date(),
          versionId: `v-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        }
        if (bucket.versioning !== 'Enabled') {
          bucket.objects = bucket.objects.filter((o) => o.key !== key)
        }
        bucket.objects.push(newObj)
        res.writeHead(200, { etag: `"etag-${newObj.body.length}"` })
        res.end()
        return
      }

      // GetObject / HeadObject
      if (method === 'GET' || method === 'HEAD') {
        const obj = [...bucket.objects].reverse().find((o) => o.key === key && !o.isDeleteMarker)
        if (!obj) return xmlError(res, 404, 'NoSuchKey', `Key ${key} not found.`)
        res.writeHead(200, {
          'content-type': obj.contentType,
          'content-length': String(obj.body.length),
          etag: `"etag-${obj.body.length}"`,
          ...(obj.cacheControl ? { 'cache-control': obj.cacheControl } : {}),
        })
        res.end(method === 'HEAD' ? undefined : obj.body)
        return
      }
    }

    xmlError(
      res,
      501,
      'NotImplemented',
      `Operation ${method} ${url.pathname}${url.search} not implemented.`,
    )
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    endpoint: `http://127.0.0.1:${port}`,
    buckets,
    get injectSlowDownCount() {
      return state.injectSlowDownCount
    },
    set injectSlowDownCount(v: number) {
      state.injectSlowDownCount = v
    },
    close: () => new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res()))),
  }
}

function xml(res: import('node:http').ServerResponse, status: number, body: string) {
  res.writeHead(status, { 'content-type': 'application/xml; charset=utf-8' })
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`)
}

function xmlError(
  res: import('node:http').ServerResponse,
  status: number,
  code: string,
  message: string,
) {
  xml(res, status, `<Error><Code>${esc(code)}</Code><Message>${esc(message)}</Message></Error>`)
}

function esc(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

async function readBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}
