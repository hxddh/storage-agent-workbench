/**
 * Shared HTTP helpers for modular RPC route handlers.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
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

export class PayloadTooLargeError extends Error {
  readonly status = 413
  constructor(maxBytes: number) {
    super(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`)
    this.name = 'PayloadTooLargeError'
  }
}

export function serveStatic(
  root: string,
  reqPath: string,
  res: ServerResponse,
  method = 'GET',
): void {
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end('Method Not Allowed')
    return
  }
  const absRoot = resolve(root)
  if (!existsSync(absRoot)) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const rootReal = realpathSync(absRoot)
  let decodedPath = reqPath
  try {
    decodedPath = decodeURIComponent(reqPath)
  } catch {
    res.writeHead(400)
    res.end('Bad Request')
    return
  }
  if (decodedPath.includes('\0')) {
    res.writeHead(400)
    res.end('Bad Request')
    return
  }
  const clean = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  let target = resolve(rootReal, clean)
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = resolve(rootReal, 'index.html')
  }
  if (!existsSync(target)) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const targetReal = realpathSync(target)
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  const ext = extname(targetReal)
  const content = readFileSync(targetReal)
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': content.length,
  })
  res.end(method === 'HEAD' ? undefined : content)
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

export async function readJson(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const declaredLen = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    req.resume()
    throw new PayloadTooLargeError(maxBytes)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) {
      req.resume()
      throw new PayloadTooLargeError(maxBytes)
    }
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}
