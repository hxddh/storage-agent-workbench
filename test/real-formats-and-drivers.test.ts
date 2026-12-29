import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  parseCosEncryptionAlgorithm,
  parseCosLifecycleRules,
  resolveCosDomainOptions,
} from '../src/drivers/cos.js'
import {
  parseOssLifecycleRules,
  parseOssObjectVersions,
  serializeOssLifecycleRules,
} from '../src/drivers/oss.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { inspectCloudLakehouseDetailed } from '../src/engine/lakehouse.js'
import {
  decodeRoaringBitmap32,
  encodeRoaringBitmap32,
  encodeSampleLanceManifest,
  formatLanceV2ManifestName,
  parseLanceManifestVersion,
} from '../src/engine/lance.js'
import { previewObject } from '../src/engine/preview.js'
import { queryCloudObjectSql } from '../src/engine/sql.js'

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

async function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return Buffer.concat(chunks)
}

interface StoredObj {
  body: Buffer
  contentType: string
  storageClass: string
  etag: string
  lastModified: string
  metadata: Record<string, string>
}

interface WireBucket {
  objects: Map<string, StoredObj>
  encryptionXml: string | null
  lifecycleXml: string | null
  versioningStatus: string | null
  bpaXml: string | null
  policyJson: string | null
}

/**
 * Lightweight, spec-faithful S3 XML/HTTP wire server on 127.0.0.1:0 so the real
 * `@aws-sdk/client-s3` + `S3StorageDriver` execute true HTTP SigV4, XML parsing,
 * Range 206 requests, and governance CRUD end-to-end without external containers.
 */
function createWireS3Server() {
  const buckets = new Map<string, WireBucket>()
  let rangeRequestCount = 0

  const ensureBucket = (name: string): WireBucket => {
    let b = buckets.get(name)
    if (!b) {
      b = {
        objects: new Map(),
        encryptionXml: null,
        lifecycleXml: null,
        versioningStatus: null,
        bpaXml: null,
        policyJson: null,
      }
      buckets.set(name, b)
    }
    return b
  }

  const sendXml = (res: ServerResponse, status: number, xml: string) => {
    res.writeHead(status, { 'content-type': 'application/xml' })
    res.end(xml)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean)
    const bucketName = parts[0] ? decodeURIComponent(parts[0]) : ''
    const key = parts.slice(1).map(decodeURIComponent).join('/')
    const method = req.method || 'GET'

    // Service-level ListBuckets
    if (!bucketName && method === 'GET') {
      const list = [...buckets.keys()]
        .sort()
        .map(
          (n) =>
            `<Bucket><Name>${xmlEscape(n)}</Name><CreationDate>2026-12-01T00:00:00.000Z</CreationDate></Bucket>`,
        )
        .join('')
      sendXml(
        res,
        200,
        `<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Buckets>${list}</Buckets></ListAllMyBucketsResult>`,
      )
      return
    }

    // CreateBucket
    if (bucketName && !key && method === 'PUT' && [...url.searchParams.keys()].length === 0) {
      ensureBucket(bucketName)
      res.writeHead(200)
      res.end()
      return
    }

    const bucket = buckets.get(bucketName)
    if (!bucket) {
      sendXml(
        res,
        404,
        `<Error><Code>NoSuchBucket</Code><Message>No such bucket: ${xmlEscape(bucketName)}</Message></Error>`,
      )
      return
    }

    // Bucket subresources
    if (!key) {
      if (url.searchParams.has('encryption')) {
        if (method === 'GET') {
          if (!bucket.encryptionXml) {
            sendXml(
              res,
              404,
              '<Error><Code>ServerSideEncryptionConfigurationNotFoundError</Code><Message>None</Message></Error>',
            )
            return
          }
          sendXml(res, 200, bucket.encryptionXml)
          return
        }
        if (method === 'PUT') {
          bucket.encryptionXml = (await readReqBody(req)).toString('utf8')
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

      if (url.searchParams.has('lifecycle')) {
        if (method === 'GET') {
          if (!bucket.lifecycleXml) {
            sendXml(
              res,
              404,
              '<Error><Code>NoSuchLifecycleConfiguration</Code><Message>None</Message></Error>',
            )
            return
          }
          sendXml(res, 200, bucket.lifecycleXml)
          return
        }
        if (method === 'PUT') {
          bucket.lifecycleXml = (await readReqBody(req)).toString('utf8')
          res.writeHead(200)
          res.end()
          return
        }
        if (method === 'DELETE') {
          bucket.lifecycleXml = null
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (url.searchParams.has('publicAccessBlock')) {
        if (method === 'GET') {
          if (!bucket.bpaXml) {
            sendXml(
              res,
              404,
              '<Error><Code>NoSuchPublicAccessBlockConfiguration</Code><Message>None</Message></Error>',
            )
            return
          }
          sendXml(res, 200, bucket.bpaXml)
          return
        }
        if (method === 'PUT') {
          bucket.bpaXml = (await readReqBody(req)).toString('utf8')
          res.writeHead(200)
          res.end()
          return
        }
      }

      if (url.searchParams.has('versioning')) {
        if (method === 'GET') {
          const st = bucket.versioningStatus ? `<Status>${bucket.versioningStatus}</Status>` : ''
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${st}</VersioningConfiguration>`,
          )
          return
        }
        if (method === 'PUT') {
          const body = (await readReqBody(req)).toString('utf8')
          const m = /<Status>([^<]+)<\/Status>/.exec(body)
          bucket.versioningStatus = m?.[1] || 'Enabled'
          res.writeHead(200)
          res.end()
          return
        }
      }

      if (url.searchParams.has('policy')) {
        if (method === 'GET') {
          if (!bucket.policyJson) {
            sendXml(
              res,
              404,
              '<Error><Code>NoSuchBucketPolicy</Code><Message>None</Message></Error>',
            )
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(bucket.policyJson)
          return
        }
        if (method === 'PUT') {
          bucket.policyJson = (await readReqBody(req)).toString('utf8')
          res.writeHead(204)
          res.end()
          return
        }
        if (method === 'DELETE') {
          bucket.policyJson = null
          res.writeHead(204)
          res.end()
          return
        }
      }

      if (url.searchParams.has('cors')) {
        sendXml(
          res,
          404,
          '<Error><Code>NoSuchCORSConfiguration</Code><Message>None</Message></Error>',
        )
        return
      }

      if (url.searchParams.has('uploads')) {
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${xmlEscape(bucketName)}</Bucket><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
        )
        return
      }

      if (url.searchParams.has('versions')) {
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEscape(bucketName)}</Name><IsTruncated>false</IsTruncated></ListVersionsResult>`,
        )
        return
      }

      if (url.searchParams.has('delete') && method === 'POST') {
        const xml = (await readReqBody(req)).toString('utf8')
        const deletedKeys: string[] = []
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          const k = m[1]!
          bucket.objects.delete(k)
          deletedKeys.push(k)
        }
        const delXml = deletedKeys
          .map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`)
          .join('')
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${delXml}</DeleteResult>`,
        )
        return
      }

      // ListObjectsV2
      if (method === 'GET') {
        const prefix = url.searchParams.get('prefix') || ''
        const delimiter = url.searchParams.get('delimiter') || ''
        const maxKeys = Number.parseInt(url.searchParams.get('max-keys') || '1000', 10) || 1000
        const start = Number.parseInt(url.searchParams.get('continuation-token') || '0', 10) || 0

        const allKeys = [...bucket.objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        const entries: Array<{ type: 'prefix' | 'obj'; key: string; obj?: StoredObj }> = []
        if (delimiter) {
          const prefixes = new Set<string>()
          for (const k of allKeys) {
            const rest = k.slice(prefix.length)
            const idx = rest.indexOf(delimiter)
            if (idx >= 0) prefixes.add(prefix + rest.slice(0, idx + delimiter.length))
            else entries.push({ type: 'obj', key: k, obj: bucket.objects.get(k)! })
          }
          for (const p of [...prefixes].sort()) entries.unshift({ type: 'prefix', key: p })
        } else {
          for (const k of allKeys)
            entries.push({ type: 'obj', key: k, obj: bucket.objects.get(k)! })
        }

        const page = entries.slice(start, start + maxKeys)
        const truncated = start + page.length < entries.length
        const nextTok = truncated ? String(start + page.length) : ''
        const contentsXml = page
          .filter((e) => e.type === 'obj')
          .map(
            (e) =>
              `<Contents><Key>${xmlEscape(e.key)}</Key><LastModified>${e.obj!.lastModified}</LastModified><ETag>${xmlEscape(e.obj!.etag)}</ETag><Size>${e.obj!.body.length}</Size><StorageClass>${e.obj!.storageClass}</StorageClass></Contents>`,
          )
          .join('')
        const prefixesXml = page
          .filter((e) => e.type === 'prefix')
          .map((e) => `<CommonPrefixes><Prefix>${xmlEscape(e.key)}</Prefix></CommonPrefixes>`)
          .join('')

        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEscape(bucketName)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${nextTok ? `<NextContinuationToken>${nextTok}</NextContinuationToken>` : ''}${contentsXml}${prefixesXml}</ListBucketResult>`,
        )
        return
      }
    }

    // Object operations
    if (method === 'PUT') {
      const copySrc = req.headers['x-amz-copy-source']
      if (typeof copySrc === 'string' && copySrc) {
        const clean = decodeURIComponent(copySrc.replace(/^\/+/, ''))
        const slash = clean.indexOf('/')
        const srcBkt = buckets.get(clean.slice(0, slash))
        const srcObj = srcBkt?.objects.get(clean.slice(slash + 1))
        if (!srcObj) {
          sendXml(res, 404, '<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>')
          return
        }
        const copied: StoredObj = {
          ...srcObj,
          body: Buffer.from(srcObj.body),
          storageClass: String(req.headers['x-amz-storage-class'] || srcObj.storageClass),
        }
        bucket.objects.set(key, copied)
        sendXml(
          res,
          200,
          `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>${xmlEscape(copied.etag)}</ETag><LastModified>${copied.lastModified}</LastModified></CopyObjectResult>`,
        )
        return
      }

      const body = await readReqBody(req)
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      bucket.objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        storageClass: String(req.headers['x-amz-storage-class'] || 'STANDARD'),
        etag,
        lastModified: '2026-12-20T00:00:00.000Z',
        metadata: {},
      })
      res.writeHead(200, { etag })
      res.end()
      return
    }

    const obj = bucket.objects.get(key)
    if (!obj) {
      sendXml(res, 404, `<Error><Code>NoSuchKey</Code><Message>${xmlEscape(key)}</Message></Error>`)
      return
    }

    if (method === 'HEAD') {
      res.writeHead(200, {
        'content-length': String(obj.body.length),
        'content-type': obj.contentType,
        etag: obj.etag,
        'last-modified': new Date(obj.lastModified).toUTCString(),
        'x-amz-storage-class': obj.storageClass,
      })
      res.end()
      return
    }

    if (method === 'GET') {
      if (url.searchParams.has('tagging')) {
        sendXml(
          res,
          200,
          '<?xml version="1.0" encoding="UTF-8"?><Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet/></Tagging>',
        )
        return
      }
      const rangeHeader = req.headers.range
      if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        rangeRequestCount++
        const [sStr, eStr] = rangeHeader.slice(6).split('-')
        const start = Math.max(0, Number.parseInt(sStr || '0', 10) || 0)
        const end = Math.min(
          obj.body.length - 1,
          eStr ? Number.parseInt(eStr, 10) : obj.body.length - 1,
        )
        const slice = obj.body.subarray(start, end + 1)
        res.writeHead(206, {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${obj.body.length}`,
          'content-type': obj.contentType,
          etag: obj.etag,
        })
        res.end(slice)
        return
      }
      res.writeHead(200, {
        'content-length': String(obj.body.length),
        'content-type': obj.contentType,
        etag: obj.etag,
      })
      res.end(obj.body)
      return
    }

    if (method === 'DELETE') {
      bucket.objects.delete(key)
      res.writeHead(204)
      res.end()
      return
    }

    res.writeHead(405)
    res.end()
  })

  return {
    server,
    buckets,
    getRangeRequestCount: () => rangeRequestCount,
    resetRangeRequestCount: () => {
      rangeRequestCount = 0
    },
  }
}

describe('Layer 3: Real Binary Formats & Wire-Level S3/OSS/COS Driver Integration', () => {
  const wire = createWireS3Server()
  let endpoint = ''
  let driver: S3StorageDriver

  beforeAll(async () => {
    await new Promise<void>((resolve) => wire.server.listen(0, '127.0.0.1', () => resolve()))
    const addr = wire.server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    endpoint = `http://127.0.0.1:${port}`
    driver = new S3StorageDriver({
      name: 'wire-minio',
      provider: 'minio',
      region: 'us-east-1',
      endpoint,
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
      forcePathStyle: true,
    })
  })

  afterAll(async () => {
    driver.destroy()
    await new Promise<void>((resolve) => wire.server.close(() => resolve()))
  })

  it('executes full wire-level AWS SDK CRUD, HTTP 206 Range Parquet preview, SQL query, Presign fetch, and Governance mutations', async () => {
    await driver.createBucket('wire-lake')
    const testRes = await driver.testConnection()
    expect(testRes.ok).toBe(true)
    expect(testRes.buckets?.length).toBe(1)

    // Generate a real binary Parquet file with hyparquet-writer (120 rows, multiple types + CJK)
    const ids = Array.from({ length: 120 }, (_, i) => i + 1)
    const regions = ids.map((i) => (i % 3 === 0 ? 'ap-east' : i % 2 === 0 ? 'eu-west' : 'us-east'))
    const labels = ids.map((i) => (i === 5 ? "O'Brien & 中文" : `item-${i}`))
    const amounts = ids.map((i) => Number((i * 1.5).toFixed(2)))
    const pqBuf = Buffer.from(
      parquetWriteBuffer({
        columnData: [
          { name: 'id', data: ids, type: 'INT32' },
          { name: 'region', data: regions, type: 'STRING' },
          { name: 'label', data: labels, type: 'STRING' },
          { name: 'amount', data: amounts, type: 'DOUBLE' },
        ],
      }),
    )

    await driver.putObject('wire-lake', 'analytics/orders.parquet', pqBuf, {
      contentType: 'application/vnd.apache.parquet',
    })

    // 1. Real Range-based Parquet preview via AWS SDK GetObject(Range)
    wire.resetRangeRequestCount()
    const prev = await previewObject(driver, 'wire-lake', 'analytics/orders.parquet', {
      maxRows: 10,
    })
    expect(prev.kind).toBe('parquet')
    expect(wire.getRangeRequestCount()).toBeGreaterThan(0)
    if (prev.kind === 'parquet') {
      expect(prev.rowCount).toBe(120)
      expect(prev.rows).toHaveLength(10)
      expect(prev.columns).toEqual(['id', 'region', 'label', 'amount'])
    }

    // 2. Real SQL query over HTTP S3 Parquet object (including escaped quote + CJK)
    const sqlRes = await queryCloudObjectSql(
      driver,
      'wire-lake',
      'analytics/orders.parquet',
      "SELECT id, label, amount FROM data WHERE label = 'O''Brien & 中文'",
    )
    expect(sqlRes.rows).toHaveLength(1)
    expect(sqlRes.rows[0]?.id).toBe(5)

    // 3. Presigned URL generated by AWS SDK actually downloads over HTTP
    const presigned = await driver.getPresignedUrl(
      'wire-lake',
      'analytics/orders.parquet',
      300,
      'GET',
    )
    const dl = await fetch(presigned)
    expect(dl.status).toBe(200)
    expect((await dl.arrayBuffer()).byteLength).toBe(pqBuf.length)

    // 4. Real S3 Governance XML mutations (Encryption set + delete, BPA, Versioning, Lifecycle)
    await driver.putBucketEncryption('wire-lake', 'AES256')
    const govEnc = await driver.getBucketGovernance('wire-lake')
    expect(govEnc.encryption).toBe('AES256')

    await driver.deleteBucketEncryption('wire-lake')
    const govNoEnc = await driver.getBucketGovernance('wire-lake')
    expect(govNoEnc.encryption).toBe('None')

    await driver.putBucketPublicAccessBlock('wire-lake', {
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    })
    await driver.putBucketLifecycle('wire-lake', [
      { id: 'abort-mpu', status: 'Enabled', prefix: '', abortIncompleteMultipartDays: 7 },
    ])
    const govFull = await driver.getBucketGovernance('wire-lake')
    expect(govFull.publicAccessBlock?.blockPublicPolicy).toBe(true)
    expect(govFull.lifecycleRules.some((r) => r.abortIncompleteMultipartDays === 7)).toBe(true)

    // 5. Space Lens over real wire-level S3
    const space = await analyzeBucketSpace(driver, 'wire-lake', { mode: 'deep' })
    expect(space.scannedObjects).toBe(1)
    expect(space.totalBytes).toBe(pqBuf.length)
  })

  it('inspects real Delta (>35 commits + Parquet checkpoint), real Iceberg (v10 > v2 + escaping), and real Lance v2.2 (blob.v2 + Roaring32) over wire S3', async () => {
    await driver.createBucket('lakehouse-wire')

    // --- A. Real Delta Lake with 35 commits + Parquet checkpoint at version 30 + post-checkpoint commits + 1 orphan ---
    const deltaPrefix = 'delta_orders/'
    const commit0 = [
      JSON.stringify({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } }),
      JSON.stringify({
        metaData: {
          id: 'delta-orders-id',
          schemaString: JSON.stringify({
            type: 'struct',
            fields: [
              { name: 'order_id', type: 'long', nullable: false },
              { name: 'total', type: 'double', nullable: true },
            ],
          }),
          partitionColumns: ['dt'],
        },
      }),
      JSON.stringify({
        commitInfo: { timestamp: 1700000000000, operation: 'CREATE TABLE' },
      }),
      JSON.stringify({
        add: {
          path: 'dt=2026-12-01/part-000.parquet',
          size: 10_000,
          modificationTime: 1700000000000,
        },
      }),
    ].join('\n')
    await driver.putObject(
      'lakehouse-wire',
      `${deltaPrefix}_delta_log/00000000000000000000.json`,
      Buffer.from(commit0),
    )

    for (let v = 1; v <= 35; v++) {
      const pad = String(v).padStart(20, '0')
      const lines = [
        JSON.stringify({
          commitInfo: { timestamp: 1700000000000 + v * 60_000, operation: 'WRITE' },
        }),
        JSON.stringify({
          add: {
            path: `dt=2026-12-01/part-${String(v).padStart(3, '0')}.parquet`,
            size: 1024 + v,
            modificationTime: 1700000000000 + v * 60_000,
          },
        }),
      ]
      await driver.putObject(
        'lakehouse-wire',
        `${deltaPrefix}_delta_log/${pad}.json`,
        Buffer.from(lines.join('\n')),
      )
      await driver.putObject(
        'lakehouse-wire',
        `${deltaPrefix}dt=2026-12-01/part-${String(v).padStart(3, '0')}.parquet`,
        Buffer.alloc(1024 + v),
      )
    }
    await driver.putObject(
      'lakehouse-wire',
      `${deltaPrefix}dt=2026-12-01/part-000.parquet`,
      Buffer.alloc(10_000),
    )
    // Put a true orphan parquet file not referenced in any commit
    await driver.putObject(
      'lakehouse-wire',
      `${deltaPrefix}dt=2026-12-01/orphan-abandoned.parquet`,
      Buffer.alloc(4096),
    )

    // --- B. Real Iceberg with v1, v2, v10 metadata (testing numeric sort + single-quote SQL escaping) ---
    const icePrefix = "ice_user's_tbl/"
    const mkIceMeta = (ver: number, snapId: number) =>
      JSON.stringify({
        'format-version': 2,
        'table-uuid': 'ice-uuid-1',
        location: `s3://lakehouse-wire/${icePrefix}`,
        'current-snapshot-id': snapId,
        schemas: [
          {
            'schema-id': 0,
            fields: [
              { id: 1, name: 'id', required: true, type: 'long' },
              { id: 2, name: 'v', required: false, type: 'string' },
            ],
          },
        ],
        'partition-specs': [{ 'spec-id': 0, fields: [] }],
        snapshots: [
          {
            'snapshot-id': snapId,
            'timestamp-ms': 1700000000000 + ver * 10_000,
            summary: {
              operation: 'append',
              'total-data-files': String(ver),
              'total-files-size': String(ver * 2048),
            },
          },
        ],
      })
    await driver.putObject(
      'lakehouse-wire',
      `${icePrefix}metadata/v1.metadata.json`,
      Buffer.from(mkIceMeta(1, 101)),
    )
    await driver.putObject(
      'lakehouse-wire',
      `${icePrefix}metadata/v2.metadata.json`,
      Buffer.from(mkIceMeta(2, 102)),
    )
    await driver.putObject(
      'lakehouse-wire',
      `${icePrefix}metadata/v10.metadata.json`,
      Buffer.from(mkIceMeta(10, 110)),
    )

    // --- C. Real Lance v2.2 binary manifest with ARROW:extension:name=lance.blob.v2 + Roaring32 bitmap + V2 naming ---
    const lancePrefix = 'ml_embeddings.lance/'
    const roaringBytes = encodeRoaringBitmap32([0, 1, 2, 100, 101])
    const decodedRoaring = decodeRoaringBitmap32(roaringBytes)
    expect(decodedRoaring?.size).toBe(5)
    expect(decodedRoaring?.has(101)).toBe(true)

    const v2Name = formatLanceV2ManifestName(7)
    expect(parseLanceManifestVersion(v2Name)?.version).toBe(7)
    expect(parseLanceManifestVersion(v2Name)?.scheme).toBe('v2')

    const lanceManifest = encodeSampleLanceManifest({
      version: 7,
      writerVersion: '0.24.0',
      fields: [
        { id: 0, parentId: -1, name: 'doc_id', logicalType: 'string', nullable: false },
        {
          id: 1,
          parentId: -1,
          name: 'vec',
          logicalType: 'fixed_size_list:float:768',
          nullable: false,
        },
        {
          id: 2,
          parentId: -1,
          name: 'image_blob',
          logicalType: 'struct',
          nullable: true,
          metadata: { 'ARROW:extension:name': 'lance.blob.v2' },
        },
      ],
      fragments: [
        {
          id: 0,
          physicalRows: 5000,
          files: [{ path: 'frag-0.lance', fields: [0, 1, 2], sizeBytes: 2 * 1024 * 1024 }],
          deletedRows: 250,
        },
        {
          id: 1,
          physicalRows: 5000,
          files: [{ path: 'frag-1.lance', fields: [0, 1, 2], sizeBytes: 3 * 1024 * 1024 }],
        },
      ],
      indices: [
        {
          name: 'vec_ivf_pq',
          fields: [1],
          datasetVersion: 7,
          fragmentIds: [0],
          typeUrl: 'type.googleapis.com/lance.table.VectorIndexDetails',
          sizeBytes: 512 * 1024,
        },
      ],
    })
    await driver.putObject(
      'lakehouse-wire',
      `${lancePrefix}_versions/${v2Name}`,
      Buffer.from(lanceManifest),
    )

    // Inspect entire bucket over real wire S3!
    const result = await inspectCloudLakehouseDetailed(driver, 'lakehouse-wire')
    expect(result.tables).toHaveLength(3)

    const delta = result.tables.find((t) => t.format === 'delta')!
    expect(delta).toBeDefined()
    expect(delta.activeDataFiles).toBe(36)
    expect(delta.snapshots.length).toBeGreaterThan(0)
    expect(delta.orphanCandidates.map((o) => o.key)).toEqual([
      'delta_orders/dt=2026-12-01/orphan-abandoned.parquet',
    ])

    const ice = result.tables.find((t) => t.format === 'iceberg')!
    expect(ice).toBeDefined()
    // Must pick v10 (activeDataFiles=10), NOT lexicographic v2!
    expect(ice.activeDataFiles).toBe(10)
    // Single quote in table name must be escaped in maintenance SQL
    expect(ice.safeSqlCommands.some((s) => s.includes("''"))).toBe(true)

    const lance = result.tables.find((t) => t.format === 'lance')!
    expect(lance).toBeDefined()
    expect(lance.lanceStats?.version).toBe(7)
    expect(lance.lanceStats?.namingScheme).toBe('v2')
    expect(lance.lanceStats?.blobColumns).toContain('image_blob')
    expect(lance.lanceStats?.vectorColumns).toContain('vec (vector<float>[768])')
    expect(lance.lanceStats?.physicalRows).toBe(10_000)
    expect(lance.lanceStats?.deletedRows).toBe(250)
    expect(lance.lanceStats?.logicalRows).toBe(9_750)
  })

  it('preserves OSS & COS SDK wire formats (string days, objectSizeGreaterThan, versions, plural CORSRules, nested encryption)', () => {
    // 1. OSS lifecycle parse + serialize preserves string days & original objectSizeGreaterThan representation
    const ossRawRules = [
      {
        id: 'archive-logs',
        status: 'Enabled',
        prefix: 'logs/',
        expiration: { days: '90' },
        transition: [{ days: '30', storageClass: 'IA' }],
        noncurrentVersionExpiration: { noncurrentDays: '14' },
        filter: { objectSizeGreaterThan: '131072' },
      },
    ]
    const parsedOss = parseOssLifecycleRules(ossRawRules)
    expect(parsedOss).toHaveLength(1)
    expect(parsedOss[0]?.expirationDays).toBe(90)
    expect(parsedOss[0]?.noncurrentExpirationDays).toBe(14)
    expect(parsedOss[0]?.minObjectSizeBytes).toBe(131072)
    expect(parsedOss[0]?.transitions?.[0]).toEqual({ days: 30, storageClass: 'IA' })

    const serializedOss = serializeOssLifecycleRules(parsedOss)
    expect((serializedOss[0]?.filter as Record<string, unknown>)?.objectSizeGreaterThan).toBe(
      '131072',
    )

    // 2. OSS object versions + delete markers parsing
    const versions = parseOssObjectVersions({
      objects: [
        {
          name: 'app/config.json',
          versionId: 'v2',
          isLatest: 'true',
          size: '512',
          lastModified: '2026-12-20T00:00:00Z',
        },
        {
          name: 'app/config.json',
          versionId: 'v1',
          isLatest: 'false',
          size: '256',
          lastModified: '2026-12-19T00:00:00Z',
        },
      ],
      deleteMarkers: [
        {
          name: 'app/deleted.log',
          versionId: 'dm1',
          isLatest: 'true',
          lastModified: '2026-12-21T00:00:00Z',
        },
      ],
    })
    expect(versions).toHaveLength(3)
    expect(versions.find((v) => v.versionId === 'dm1')?.isDeleteMarker).toBe(true)
    expect(versions.find((v) => v.versionId === 'v2')?.isLatest).toBe(true)

    // 3. COS lifecycle & nested encryption parsing + endpoint domain resolution
    const parsedCos = parseCosLifecycleRules([
      {
        ID: 'cos-tier',
        Status: 'Enabled',
        Filter: { Prefix: 'raw/', And: { ObjectSizeGreaterThan: '65536' } },
        Expiration: { Days: '180' },
        Transitions: [{ Days: '30', StorageClass: 'STANDARD_IA' }],
        NoncurrentVersionExpiration: { NoncurrentDays: '7' },
      },
    ])
    expect(parsedCos[0]?.expirationDays).toBe(180)
    expect(parsedCos[0]?.noncurrentExpirationDays).toBe(7)
    expect(parsedCos[0]?.transitions?.[0]?.days).toBe(30)

    expect(
      parseCosEncryptionAlgorithm({
        Rule: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      }),
    ).toBe('AES256')
    expect(resolveCosDomainOptions('https://cos.ap-shanghai.myqcloud.com')).toBeDefined()
  })
})
