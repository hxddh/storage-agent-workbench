/** Small HTTP helpers: JSON in and out, static assets, and one mapping from errors to statuses. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ChangeError, type ChangeErrorCode } from '../change/errors.js'
import { classifyStorageError, type StorageErrorKind, storageErrorCode } from '../drivers/errors.js'
import { InventoryValidationError } from '../engine/inventory.js'
import { EMBEDDED_WEB_ASSETS } from '../generated/assets.js'
import { redactSecrets } from '../safety/redact.js'
import { InvalidSessionError, NoConnectionError } from '../state/files.js'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

const CHANGE_STATUS: Record<ChangeErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  noop: 409,
  state: 409,
  confirm_required: 409,
  goal: 409,
  unreadable: 422,
  unsupported: 422,
}

const STORAGE_STATUS: Record<StorageErrorKind, number> = {
  not_found: 404,
  bucket_not_found: 404,
  forbidden: 403,
  precondition: 409,
  exists: 409,
  throttled: 503,
  network: 502,
  other: 500,
}

export function errorResponse(err: unknown): { status: number; body: Record<string, unknown> } {
  const error = redactSecrets(err instanceof Error ? err.message : String(err))
  if (err instanceof HttpError) return { status: err.status, body: { error, ...err.extra } }
  if (err instanceof ChangeError) {
    return { status: CHANGE_STATUS[err.code], body: { error, code: err.code } }
  }
  if (err instanceof InvalidSessionError) return { status: 400, body: { error } }
  if (err instanceof InventoryValidationError) return { status: 400, body: { error } }
  if (err instanceof NoConnectionError) return { status: 404, body: { error, code: 'connection' } }
  if (storageErrorCode(err) === 'InvalidObjectState') {
    return { status: 409, body: { error, code: 'archived' } }
  }
  const kind = classifyStorageError(err)
  return { status: STORAGE_STATUS[kind], body: { error, code: kind } }
}

export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(data))
}

export async function readJson(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > maxBytes) throw new HttpError(413, 'Request body too large')
    chunks.push(chunk as Buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'Invalid JSON request body')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/** The request body, given up when the sender is silent for `ms`. Time spent on our side is free. */
export function withIdleLimit(req: IncomingMessage, ms: number): PassThrough {
  const out = new PassThrough()
  // A refused change never reads it, and an error nobody listens to ends the process.
  out.on('error', () => {})
  let last = Date.now()
  const timer = setInterval(() => {
    // A full buffer means the storage is slow, not the sender.
    if (out.writableNeedDrain || req.readableLength > 0) last = Date.now()
    else if (Date.now() - last > ms) {
      out.destroy(new Error(`The upload was given up: no data arrived for ${ms / 1000} seconds.`))
    }
  }, ms / 10)
  const interrupted = () => out.destroy(new Error('The upload was interrupted by the sender.'))
  req.on('data', () => {
    last = Date.now()
  })
  req.on('aborted', interrupted)
  req.on('error', interrupted)
  req.on('end', () => clearInterval(timer))
  out.on('close', () => {
    clearInterval(timer)
    req.unpipe(out)
  })
  req.pipe(out)
  return out
}

/** Opens a server-sent event stream. */
export function openEvents(res: ServerResponse): (event: string, data: unknown) => void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  res.on('error', () => {})
  return (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
}

function diskAsset(path: string): { contentType: string; body: Buffer } | null {
  try {
    const root = join(fileURLToPath(new URL('../..', import.meta.url)), 'dist-web')
    const file = resolve(root, `.${path}`)
    if (!file.startsWith(`${resolve(root)}${sep}`)) return null
    if (!existsSync(file) || !statSync(file).isFile()) return null
    return {
      contentType: MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      body: readFileSync(file),
    }
  } catch {
    return null
  }
}

/** Allows exactly the inline scripts that are in this page. */
export function scriptHashes(html: string): string {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, code]) => `'sha256-${createHash('sha256').update(code!).digest('base64')}'`)
    .join(' ')
}

const pagePolicy = (html: string) =>
  [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes(html)}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    // The desktop shell answers its own calls under these.
    "connect-src 'self' ipc: http://ipc.localhost",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')

/** Another local page could otherwise show this one in a frame and lead clicks astray. */
export function protect(res: ServerResponse): void {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
}

export function serveAsset(path: string, res: ServerResponse): boolean {
  const key = path === '/' ? '/index.html' : path
  const embedded = EMBEDDED_WEB_ASSETS[key]
  const asset =
    diskAsset(key) ??
    (embedded && {
      contentType: embedded.contentType,
      body: Buffer.from(embedded.data, embedded.encoding === 'base64' ? 'base64' : 'utf8'),
    })
  if (!asset) return false
  res.writeHead(200, {
    'content-type': asset.contentType,
    ...(asset.contentType.startsWith('text/html')
      ? { 'content-security-policy': pagePolicy(asset.body.toString('utf8')) }
      : {}),
    'cache-control': key.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  })
  res.end(asset.body)
  return true
}

export function parseCookies(header = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const value = part.slice(eq + 1).trim()
    try {
      out[part.slice(0, eq).trim()] = decodeURIComponent(value)
    } catch {
      out[part.slice(0, eq).trim()] = value
    }
  }
  return out
}
