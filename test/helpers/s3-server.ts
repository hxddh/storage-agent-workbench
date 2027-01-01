/** A small S3 HTTP server on localhost, so tests use the real SDK, signatures and XML. */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { bucketOf } from './bucket.js'

const NOT_SET: Record<string, string> = {
  encryption: 'ServerSideEncryptionConfigurationNotFoundError',
  lifecycle: 'NoSuchLifecycleConfiguration',
  publicAccessBlock: 'NoSuchPublicAccessBlockConfiguration',
  policy: 'NoSuchBucketPolicy',
  cors: 'NoSuchCORSConfiguration',
  ownershipControls: 'OwnershipControlsNotFoundError',
}
const LISTS = ['uploads', 'versions', 'versioning', 'logging', 'acl', 'tagging']

const etagOf = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`
const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export interface S3Server {
  endpoint: string
  /** Objects by bucket. */
  buckets: Map<string, Map<string, Buffer>>
  /** Stored bucket settings as sent, by `<bucket>?<section>`. */
  settings: Map<string, string>
  ranges: string[]
  close(): void
}

export async function startS3Server(): Promise<S3Server> {
  const buckets: S3Server['buckets'] = new Map()
  const settings: S3Server['settings'] = new Map()
  const ranges: string[] = []

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const url = new URL(req.url!, 'http://localhost')
    const [, bucket = '', key = ''] = /^\/([^/]*)\/?(.*)$/s.exec(decodeURIComponent(url.pathname))!
    const send = (status: number, content?: string | Buffer, headers = {}) => {
      res.writeHead(status, headers).end(req.method === 'HEAD' ? undefined : content)
    }
    const fail = (code: string) => send(404, `<Error><Code>${code}</Code></Error>`)

    if (!bucket) {
      const names = [...buckets.keys()].map((n) => `<Bucket><Name>${n}</Name></Bucket>`).join('')
      return send(
        200,
        `<ListAllMyBucketsResult><Buckets>${names}</Buckets></ListAllMyBucketsResult>`,
      )
    }
    const section = [...Object.keys(NOT_SET), ...LISTS].find((s) => url.searchParams.has(s))
    if (section && !(key && section !== 'tagging')) {
      const id = `${bucket}?${section}`
      if (req.method === 'PUT') settings.set(id, body.toString())
      else if (req.method === 'DELETE') settings.delete(id)
      else if (settings.has(id)) return send(200, settings.get(id))
      else return NOT_SET[section] ? fail(NOT_SET[section]) : send(200, '<Result></Result>')
      return send(200)
    }
    if (!key && req.method === 'PUT') {
      buckets.set(bucket, new Map())
      return send(200)
    }
    const objects = buckets.get(bucket)
    if (!objects) return fail('NoSuchBucket')
    if (!key && req.method === 'POST' && url.searchParams.has('delete')) {
      const keys = [...body.toString().matchAll(/<Key>(.*?)<\/Key>/gs)].map((m) => m[1]!)
      for (const k of keys) objects.delete(k)
      const gone = keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join('')
      return send(200, `<DeleteResult>${gone}</DeleteResult>`)
    }
    if (!key) {
      const q = url.searchParams
      const page = await bucketOf(objects).listObjects(bucket, {
        prefix: q.get('prefix') ?? '',
        delimiter: q.get('delimiter') ?? '',
        cursor: q.get('continuation-token') ?? undefined,
        maxKeys: Number(q.get('max-keys') ?? 1000),
      })
      const contents = page.objects.map(
        (o) =>
          `<Contents><Key>${escapeXml(o.key)}</Key><Size>${o.size}</Size><LastModified>${o.lastModified}</LastModified><ETag>${etagOf(objects.get(o.key)!)}</ETag><StorageClass>STANDARD</StorageClass></Contents>`,
      )
      const prefixes = page.folders.map(
        (f) => `<CommonPrefixes><Prefix>${escapeXml(f.key)}</Prefix></CommonPrefixes>`,
      )
      const next = page.nextCursor
        ? `<NextContinuationToken>${escapeXml(page.nextCursor)}</NextContinuationToken>`
        : ''
      return send(
        200,
        `<ListBucketResult><IsTruncated>${page.truncated}</IsTruncated>${next}${contents.join('')}${prefixes.join('')}</ListBucketResult>`,
      )
    }
    const from = req.headers['x-amz-copy-source']
    if (req.method === 'PUT' && from) {
      const [, b = '', k = ''] = /^\/?([^/]*)\/(.*)$/s.exec(decodeURIComponent(String(from)))!
      const source = buckets.get(b)?.get(k)
      if (!source) return fail('NoSuchKey')
      const want = req.headers['x-amz-copy-source-if-match']
      const clean = (s: string) => s.replaceAll('"', '')
      if (
        (want && clean(String(want)) !== clean(etagOf(source))) ||
        (req.headers['if-none-match'] === '*' && objects.has(key))
      )
        return send(412, '<Error><Code>PreconditionFailed</Code></Error>')
      objects.set(key, source)
      return send(
        200,
        `<CopyObjectResult><ETag>${etagOf(source)}</ETag><LastModified>2026-01-01T00:00:00.000Z</LastModified></CopyObjectResult>`,
      )
    }
    if (req.method === 'PUT') {
      objects.set(key, body)
      return send(200, undefined, { etag: etagOf(body) })
    }
    const stored = objects.get(key)
    if (!stored) return fail('NoSuchKey')
    const etag = etagOf(stored)
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!range)
      return send(200, stored, {
        etag,
        'content-length': stored.length,
        'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
      })
    ranges.push(req.headers.range!)
    const start = Number(range[1])
    const end = Math.min(stored.length - 1, range[2] ? Number(range[2]) : Number.POSITIVE_INFINITY)
    send(206, stored.subarray(start, end + 1), {
      etag,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${stored.length}`,
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    buckets,
    settings,
    ranges,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
