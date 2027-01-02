/** Helpers the S3, OSS and COS drivers have in common. */
import { addAbortSignal, Readable } from 'node:stream'
import {
  classifyStorageError,
  requireEtag,
  storageErrorCode,
  storageErrorStatus,
} from './errors.js'
import type {
  DeleteObjectItem,
  DeleteObjectsResult,
  GovernanceSection,
  LifecycleRuleView,
  ObjectStart,
  ObjectVersion,
  PutObjectOptions,
} from './types.js'

export function cleanEtag(etag?: string): string | undefined {
  return etag ? etag.replace(/^"+|"+$/g, '') : undefined
}

export function toFiniteNumber(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string' && v.trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export function clamp(value: number | undefined, fallback: number, max: number): number {
  return Math.min(max, Math.max(1, value ?? fallback))
}

/** Listings that page by two markers (key + version or upload id) share one opaque cursor. */
export function encodeMarkers(key?: string | null, id?: string | null): string {
  if (!key) throw new Error('The listing is truncated but the provider returned no next marker.')
  return JSON.stringify([key, id || ''])
}

export function decodeMarkers(cursor?: string): { key?: string; id?: string } {
  if (!cursor) return {}
  const [key, id] = JSON.parse(cursor) as [string, string]
  return { key, id: id || undefined }
}

/** Groups versions by key, newest first. */
export function sortVersions(versions: ObjectVersion[]): ObjectVersion[] {
  return versions.sort(
    (a, b) =>
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
      Number(b.isLatest) - Number(a.isLatest) ||
      b.lastModified.localeCompare(a.lastModified) ||
      Number(b.isDeleteMarker) - Number(a.isDeleteMarker),
  )
}

export function encodeTags(tags: Record<string, string>): string {
  return Object.entries(tags)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
}

/**
 * The entry a listing has for the prefix itself. Only a folder marker is hidden: a file can be named
 * exactly like the prefix that was asked for.
 */
export function isFolderMarker(key: string, size: number, prefix: string): boolean {
  return key === prefix && prefix.endsWith('/') && size === 0
}

/** Object attributes as the request headers OSS (`x-oss-`) and COS (`x-cos-`) use. */
export function objectHeaders(prefix: string, o: PutObjectOptions = {}): Record<string, string> {
  const h: Record<string, string> = {}
  if (o.contentType) h['Content-Type'] = o.contentType
  if (o.cacheControl) h['Cache-Control'] = o.cacheControl
  if (o.contentEncoding) h['Content-Encoding'] = o.contentEncoding
  if (o.contentDisposition) h['Content-Disposition'] = o.contentDisposition
  if (o.contentLanguage) h['Content-Language'] = o.contentLanguage
  if (o.storageClass) h[`${prefix}storage-class`] = o.storageClass
  for (const [k, v] of Object.entries(o.metadata || {})) h[`${prefix}meta-${k}`] = v
  if (o.tags && Object.keys(o.tags).length > 0) h[`${prefix}tagging`] = encodeTags(o.tags)
  if (o.acl) h[prefix === 'x-oss-' ? 'x-oss-object-acl' : `${prefix}acl`] = o.acl
  return { ...h, ...(o.native as Record<string, string> | undefined) }
}

/** Node reads response headers as latin1, but OSS and COS send UTF-8, e.g. Chinese file names. */
export function fromWire(value: string): string
export function fromWire(value: string | undefined): string | undefined
export function fromWire(value: string | undefined): string | undefined {
  if (!value || !/[\x80-\xff]/.test(value)) return value
  const text = Buffer.from(value, 'latin1').toString('utf8')
  return text.includes('\ufffd') ? value : text
}

/** The reverse of `objectHeaders`, for a HEAD response. */
export function parseObjectHeaders(prefix: string, h: Record<string, string | undefined>) {
  const native: Record<string, string> = {}
  if (h.expires) native.Expires = h.expires
  for (const [k, v] of Object.entries(h)) {
    // Both stores drop encryption from a copy that does not ask for it again.
    if (v && k.startsWith(`${prefix}server-side-`) && !k.includes('customer')) native[k] = v
  }
  const metadata: Record<string, string> = {}
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase().startsWith(`${prefix}meta-`)) {
      metadata[k.slice(prefix.length + 5)] = fromWire(String(v))
    }
  }
  return {
    size: Number(h['content-length'] || 0),
    etag: cleanEtag(h.etag),
    contentType: h['content-type'],
    lastModified: h['last-modified'] ? new Date(h['last-modified']).toISOString() : undefined,
    cacheControl: h['cache-control'],
    contentEncoding: h['content-encoding'],
    contentDisposition: fromWire(h['content-disposition']),
    contentLanguage: h['content-language'],
    versionId: h[`${prefix}version-id`],
    metadata,
    native,
  }
}

/** The size of the whole object, from the answer to a Range request: "bytes 0-9/100". */
export const sizeOfRange = (contentRange?: string): number | undefined => {
  const size = /\/(\d+)$/.exec(contentRange ?? '')?.[1]
  return size === undefined ? undefined : Number(size)
}

export function startOf(h: Record<string, string | undefined>, body: unknown): ObjectStart | null {
  const size = sizeOfRange(h['content-range'])
  requireEtag(h.etag)
  if (size === undefined) return null
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from((body as string) || '')
  const { etag, contentType, contentEncoding } = parseObjectHeaders('', h)
  return { bytes: new Uint8Array(bytes), size, etag, contentType, contentEncoding }
}

/** Makes `signal` end reads from `body`, including a read that is stuck waiting for its source. */
function abortable(body: Readable, signal?: AbortSignal): Readable {
  body.on('error', () => {}) // the reader sees the error; this stops it from also being uncaught
  return signal ? addAbortSignal(signal, body) : body
}

/** Streams a body, failing instead of completing when its length is not the announced one. */
export function bodyStream(
  body: Uint8Array | Readable,
  opts?: { contentLength?: number; signal?: AbortSignal },
): Readable {
  if (!(body instanceof Readable)) {
    const step = 64 * 1024
    const slices = function* () {
      for (let i = 0; i < body.byteLength; i += step) yield Buffer.from(body.subarray(i, i + step))
    }
    return abortable(Readable.from(slices(), { highWaterMark: 1 }), opts?.signal)
  }
  const source = abortable(body, opts?.signal)
  const expected = opts?.contentLength
  if (expected === undefined) return source
  const counted = async function* () {
    let seen = 0
    for await (const chunk of source) {
      seen += chunk.length
      if (seen > expected) break
      yield chunk
    }
    if (seen !== expected) {
      throw new Error(`The upload body is not the announced ${expected} bytes; nothing was stored.`)
    }
  }
  return abortable(Readable.from(counted()))
}

export async function* chunksOf(body: Uint8Array | Readable, size: number) {
  if (!(body instanceof Readable)) {
    for (let i = 0; i < body.byteLength; i += size) yield Buffer.from(body.subarray(i, i + size))
    return
  }
  let pending: Buffer[] = []
  let length = 0
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    pending.push(buf)
    length += buf.byteLength
    while (length >= size) {
      const all = Buffer.concat(pending)
      yield all.subarray(0, size)
      pending = [all.subarray(size)]
      length -= size
    }
  }
  if (length > 0) yield Buffer.concat(pending)
}

/** Runs the parts of one multipart upload. On any failure the upload is aborted before rethrowing. */
export async function runMultipart<Part, Done, Result>(o: {
  parts: Iterable<Part> | AsyncIterable<Part>
  concurrency: number
  signal?: AbortSignal
  upload: (part: Part, partNumber: number) => Promise<Done>
  complete: (done: Done[]) => Promise<Result>
  abort: () => Promise<unknown>
}): Promise<Result> {
  const parts = (async function* () {
    yield* o.parts
  })()
  const done: Done[] = []
  let count = 0
  let failed = false
  const worker = async () => {
    try {
      while (!failed) {
        o.signal?.throwIfAborted()
        const next = await parts.next()
        if (next.done || failed) return
        const n = ++count
        done[n - 1] = await o.upload(next.value, n)
      }
    } catch (err) {
      failed = true
      throw err
    }
  }
  try {
    const results = await Promise.allSettled(Array.from({ length: o.concurrency }, worker))
    const failure = results.find((r) => r.status === 'rejected')
    if (failure) throw failure.reason
    o.signal?.throwIfAborted()
    return await o.complete(done)
  } catch (err) {
    await parts.return(undefined).catch(() => {})
    // Parts already sent keep costing money until the upload is aborted, so say when that failed.
    await o.abort().catch((abortErr) => {
      if (classifyStorageError(abortErr) !== 'not_found' && err instanceof Error) {
        err.message += ' (the incomplete multipart upload could not be aborted)'
      }
    })
    throw err
  }
}

/** Inclusive byte ranges covering `size`, at most 10,000 of them. */
export function* copyRanges(size: number): Generator<string> {
  const step = Math.max(256 * 1024 * 1024, Math.ceil(size / 10_000))
  for (let start = 0; start < size; start += step) {
    yield `${start}-${Math.min(size, start + step) - 1}`
  }
}

interface ProviderDeleted {
  Key?: string
  VersionId?: string
  DeleteMarkerVersionId?: string
}

/** Deletes in batches of 1,000. A failed batch is reported per key and does not hide the others. */
export async function deleteInBatches(
  items: DeleteObjectItem[],
  run: (batch: DeleteObjectItem[]) => Promise<{
    deleted: ProviderDeleted[]
    errors: Array<{ Key?: string; VersionId?: string; Code?: string; Message?: string }>
  }>,
): Promise<DeleteObjectsResult> {
  const out: DeleteObjectsResult = { deleted: 0, items: [], errors: [] }
  const find = <T extends { Key?: string; VersionId?: string }>(list: T[]) => {
    const byId = new Map(list.map((x) => [`${x.VersionId || ''}\n${x.Key}`, x]))
    const byKey = new Map(list.map((x) => [x.Key, x]))
    return (it: DeleteObjectItem) =>
      it.versionId ? byId.get(`${it.versionId}\n${it.key}`) : byKey.get(it.key)
  }
  for (let i = 0; i < items.length; i += 1000) {
    const batch = items.slice(i, i + 1000)
    try {
      const res = await run(batch)
      const deleted = find(res.deleted)
      const failed = find(res.errors)
      for (const it of batch) {
        const err = failed(it)
        const ok = deleted(it)
        if (err || !ok) {
          const reason = [err?.Code, err?.Message].filter(Boolean).join(': ')
          out.errors.push({
            key: it.key,
            message: reason || (err ? 'Delete failed' : 'The provider did not confirm this delete'),
          })
          continue
        }
        out.items.push({
          key: it.key,
          ...(it.versionId ? { versionId: it.versionId } : {}),
          // For a versioned delete this field names the marker that was removed, not a new one.
          ...(!it.versionId && ok.DeleteMarkerVersionId
            ? { deleteMarkerVersionId: ok.DeleteMarkerVersionId }
            : {}),
        })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      for (const it of batch) out.errors.push({ key: it.key, message })
    }
  }
  out.deleted = out.items.length
  return out
}

/**
 * Reads governance sections independently. `absent` codes mean "not configured" (null); anything
 * else marks the section unsupported or unreadable, except a missing bucket, which fails the whole
 * read. `never` lists the sections this driver has no way to read.
 */
/** Status, code and message as the provider gave them. */
export function providerWords(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  const code = storageErrorCode(err)
  const status = storageErrorStatus(err)
  return [
    status && `HTTP ${status}`,
    code && !message.startsWith(code) ? code : '',
    message.split('\n')[0]!.slice(0, 300),
  ]
    .filter(Boolean)
    .join(' · ')
}

export function sectionReader(
  never: GovernanceSection[] = [],
  isUnsupported: (err: unknown) => boolean = () => false,
) {
  const unreadable = new Set<GovernanceSection>()
  const unsupported = new Set<GovernanceSection>(never)
  /** What the provider said, by section. */
  const errors: Partial<Record<GovernanceSection, string>> = {}
  const read = async <T>(
    sections: GovernanceSection | GovernanceSection[],
    load: () => Promise<T>,
    absent?: RegExp,
  ): Promise<T | null> => {
    const all = [sections].flat()
    if (all.every((s) => unsupported.has(s))) return null
    try {
      return await load()
    } catch (err) {
      if (classifyStorageError(err) === 'bucket_not_found') throw err
      if (absent?.test(storageErrorCode(err))) return null
      for (const s of all) {
        ;(isUnsupported(err) ? unsupported : unreadable).add(s)
        errors[s] = providerWords(err)
      }
      return null
    }
  }
  const report = () => ({
    ...(unreadable.size > 0 ? { unreadableSections: [...unreadable] } : {}),
    ...(unsupported.size > 0 ? { unsupportedSections: [...unsupported] } : {}),
    ...(Object.keys(errors).length > 0 ? { sectionErrors: errors } : {}),
  })
  return { unreadable, unsupported, read, report }
}

/** A rule read from the provider is written back from `raw`, so edited fields would be lost. */
export function assertRuleMatchesRaw(
  rule: LifecycleRuleView,
  parsed: LifecycleRuleView,
  rawHasId: boolean,
): void {
  const facts = (r: LifecycleRuleView) =>
    JSON.stringify([
      r.status,
      r.prefix || '',
      r.minObjectSizeBytes,
      (r.transitions || []).map((t) => [t.days, t.storageClass]),
      r.expirationDays,
      r.noncurrentExpirationDays,
      r.abortIncompleteMultipartDays,
    ])
  const sameId = rule.id === parsed.id || (!rawHasId && /^rule-\d+$/.test(rule.id))
  if (!sameId || facts(rule) !== facts(parsed)) {
    throw new Error(
      `Lifecycle rule "${rule.id}" differs from its original definition. Edit "raw", or drop it to build the rule from its fields.`,
    )
  }
}
