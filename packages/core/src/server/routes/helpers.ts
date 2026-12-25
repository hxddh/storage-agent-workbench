/**
 * Shared HTTP helpers for modular RPC route handlers.
 */
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

export function serveStatic(root: string, reqPath: string, res: ServerResponse): void {
  const clean = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '')
  let target = resolve(root, clean)
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = resolve(root, 'index.html')
  }
  if (!existsSync(target)) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const ext = extname(target)
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' })
  res.end(readFileSync(target))
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

export async function readJson(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) {
      throw new Error(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`)
    }
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

export function buildSigV4PresignedGetUrl(params: {
  endpoint?: string
  region: string
  forcePathStyle: boolean
  bucket: string
  key: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiresIn: number
}): string {
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`
  const encodedKey = params.key.replace(/^\/+/, '').split('/').map(encodeRfc3986).join('/')

  let origin: string
  let host: string
  let canonicalUri: string
  if (params.endpoint) {
    const parsed = new URL(params.endpoint)
    origin = `${parsed.protocol}//${parsed.host}`
    host = parsed.host
    const basePath = parsed.pathname.replace(/\/+$/, '')
    canonicalUri = `${basePath}/${encodeRfc3986(params.bucket)}/${encodedKey}`
  } else if (params.forcePathStyle) {
    host = `s3.${params.region}.amazonaws.com`
    origin = `https://${host}`
    canonicalUri = `/${encodeRfc3986(params.bucket)}/${encodedKey}`
  } else {
    host = `${params.bucket}.s3.${params.region}.amazonaws.com`
    origin = `https://${host}`
    canonicalUri = `/${encodedKey}`
  }

  const queryPairs: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(params.expiresIn)],
    ['X-Amz-SignedHeaders', 'host'],
  ]
  if (params.sessionToken) queryPairs.push(['X-Amz-Security-Token', params.sessionToken])
  queryPairs.sort((a, b) => a[0].localeCompare(b[0]))
  const canonicalQuery = queryPairs
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')

  const hmac = (key: Buffer | string, data: string) =>
    createHmac('sha256', key).update(data).digest()
  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, params.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  return `${origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}
