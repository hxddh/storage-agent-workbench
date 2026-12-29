/**
 * Zero-Download Object Preview Engine.
 *
 * - Parquet: reads schema, row groups, and first N rows via HTTP Range requests using `hyparquet`
 *   + `hyparquet-compressors` — never downloads a multi-GB Parquet file just to inspect it!
 * - CSV / TSV / JSON / JSONL / Gzip: bounded Range peek + structured table / pretty JSON rendering.
 * - Images / SVG / Text / Logs / Code: instant preview with byte/line safety limits.
 */
import { createGunzip, constants as zlibConstants } from 'node:zlib'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import type { StorageDriver } from '../drivers/types.js'

function boundedGunzip(
  raw: Uint8Array,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean } | null> {
  return new Promise((resolve) => {
    const gunzip = createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH })
    const chunks: Buffer[] = []
    let total = 0
    let truncated = false
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (!ok && total === 0) {
        resolve(null)
        return
      }
      resolve({ bytes: new Uint8Array(Buffer.concat(chunks).subarray(0, maxBytes)), truncated })
    }
    gunzip.on('data', (chunk: Buffer) => {
      const remaining = maxBytes - total
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
        total = maxBytes
        truncated = true
        gunzip.destroy()
        finish(true)
        return
      }
      chunks.push(chunk)
      total += chunk.length
    })
    gunzip.on('end', () => finish(true))
    gunzip.on('error', () => finish(total > 0))
    gunzip.end(Buffer.from(raw))
  })
}

export interface ParquetColumnSchema {
  name: string
  type: string
  repetition?: string
  convertedType?: string
}

export type ObjectPreviewResult =
  | {
      kind: 'parquet'
      key: string
      size: number
      rangeBytesFetched: number
      rowCount: number
      rowGroupCount: number
      schema: ParquetColumnSchema[]
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
    }
  | {
      kind: 'table'
      format: 'csv' | 'tsv' | 'jsonl'
      key: string
      size: number
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
    }
  | {
      kind: 'json'
      key: string
      size: number
      text: string
      truncated: boolean
    }
  | {
      kind: 'image'
      key: string
      size: number
      contentType: string
      dataUrl: string
    }
  | {
      kind: 'text'
      key: string
      size: number
      language: string
      text: string
      truncated: boolean
    }
  | {
      kind: 'binary'
      key: string
      size: number
      contentType: string
      hexPreview: string
    }

function sanitizeValue(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Date) return v.toISOString()
  if (v instanceof Uint8Array) return `<bytes:${v.byteLength}>`
  if (Array.isArray(v)) return v.map(sanitizeValue)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = sanitizeValue(val)
    }
    return out
  }
  return v
}

function parseCsvLine(line: string, delim: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delim) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

function detectLanguage(key: string): string {
  const lower = key.toLowerCase().replace(/\.gz$/, '')
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml'
  if (lower.endsWith('.sql')) return 'sql'
  if (lower.endsWith('.xml')) return 'xml'
  if (lower.endsWith('.md')) return 'markdown'
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript'
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript'
  if (lower.endsWith('.tf') || lower.endsWith('.hcl')) return 'hcl'
  if (lower.endsWith('.sh')) return 'bash'
  return 'text'
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < 1) return fallback
  return Math.min(max, Math.max(min, n))
}

export async function previewObject(
  driver: StorageDriver,
  bucket: string,
  key: string,
  opts?: { maxRows?: number; maxBytes?: number },
): Promise<ObjectPreviewResult> {
  const maxRows = clampFiniteInt(opts?.maxRows, 100, 1, 10_000)
  const maxBytes = clampFiniteInt(opts?.maxBytes, 256 * 1024, 16 * 1024, 4 * 1024 * 1024)
  const stat = await driver.statObject(bucket, key)
  const lower = key.toLowerCase()

  // 1. Parquet via zero-download HTTP Range AsyncBuffer (single read for small files <= 256 KiB)
  if (lower.endsWith('.parquet') || stat.contentType?.includes('parquet')) {
    if (stat.size === 0) {
      throw new Error('Cannot preview empty (0-byte) Parquet object.')
    }
    const MAX_PARQUET_RANGE_BYTES = 16 * 1024 * 1024
    let rangeBytesFetched = 0
    let fullSmallBuf: Uint8Array | null = null
    if (stat.size <= 256 * 1024) {
      fullSmallBuf = await driver.getObjectRange(bucket, key, 0, stat.size - 1)
      rangeBytesFetched = fullSmallBuf.byteLength
    }
    const asyncBuffer = {
      byteLength: stat.size,
      slice: async (start: number, end?: number): Promise<ArrayBuffer> => {
        const s = Math.max(0, start)
        const e = Math.min(stat.size, end ?? stat.size) - 1
        if (s > e) return new ArrayBuffer(0)
        if (fullSmallBuf) {
          const sub = fullSmallBuf.subarray(s, e + 1)
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength) as ArrayBuffer
        }
        const reqLen = e - s + 1
        if (rangeBytesFetched + reqLen > MAX_PARQUET_RANGE_BYTES) {
          throw new Error(
            `Parquet preview exceeded ${Math.round(MAX_PARQUET_RANGE_BYTES / 1024 / 1024)} MiB range read safety budget.`,
          )
        }
        const chunk = await driver.getObjectRange(bucket, key, s, e)
        rangeBytesFetched += chunk.byteLength
        return chunk.buffer.slice(
          chunk.byteOffset,
          chunk.byteOffset + chunk.byteLength,
        ) as ArrayBuffer
      },
    }
    const meta = await parquetMetadataAsync(asyncBuffer)
    const schema: ParquetColumnSchema[] = (meta.schema || [])
      .filter((s) => Boolean(s.type))
      .map((s) => ({
        name: s.name,
        type: String(s.type || 'UNKNOWN'),
        repetition: s.repetition_type,
        convertedType: s.converted_type ? String(s.converted_type) : undefined,
      }))

    const rawRows = await parquetReadObjects({
      file: asyncBuffer,
      compressors,
      rowStart: 0,
      rowEnd: maxRows,
    })
    const rows = rawRows.map((r) => sanitizeValue(r) as Record<string, unknown>)
    const columns = rows.length > 0 ? Object.keys(rows[0]!) : schema.map((s) => s.name)
    const totalRows = Number(meta.num_rows ?? rows.length)
    return {
      kind: 'parquet',
      key,
      size: stat.size,
      rangeBytesFetched,
      rowCount: totalRows,
      rowGroupCount: meta.row_groups?.length ?? 0,
      schema,
      columns,
      rows,
      truncated: totalRows > rows.length,
    }
  }

  // 2. Images (up to 4 MiB)
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/i.test(lower) || stat.contentType?.startsWith('image/')) {
    const cap = Math.min(stat.size, 4 * 1024 * 1024)
    const bytes = cap > 0 ? await driver.getObjectRange(bucket, key, 0, cap - 1) : new Uint8Array(0)
    const mime =
      stat.contentType ||
      (lower.endsWith('.svg')
        ? 'image/svg+xml'
        : lower.endsWith('.png')
          ? 'image/png'
          : lower.endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg')
    return {
      kind: 'image',
      key,
      size: stat.size,
      contentType: mime,
      dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
    }
  }

  // 3. Range-read bytes (with transparent gzip decompression when file is small enough)
  const isGz = lower.endsWith('.gz') || stat.contentEncoding === 'gzip'
  const fetchLimit = isGz ? Math.min(stat.size, 2 * 1024 * 1024) : Math.min(stat.size, maxBytes)
  const rawBytes =
    fetchLimit > 0 ? await driver.getObjectRange(bucket, key, 0, fetchLimit - 1) : new Uint8Array(0)
  let bytes = rawBytes
  let truncated = stat.size > fetchLimit

  if (isGz && rawBytes.byteLength >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
    const gunzipped = await boundedGunzip(rawBytes, maxBytes)
    if (gunzipped) {
      bytes = gunzipped.bytes
      if (gunzipped.truncated) truncated = true
    }
  }

  const effectiveLower = lower.replace(/\.gz$/, '')
  const text = Buffer.from(bytes)
    .toString('utf8')
    .replace(/^\uFEFF/, '')

  // Detect non-text binary (null byte in first 4 KiB)
  const probeLen = Math.min(bytes.byteLength, 4096)
  let nullBytes = 0
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) nullBytes++
  }
  if (nullBytes > 0) {
    const hexLines: string[] = []
    const slice = bytes.subarray(0, 512)
    for (let off = 0; off < slice.length; off += 16) {
      const part = slice.subarray(off, off + 16)
      const hex = [...part].map((b) => b.toString(16).padStart(2, '0')).join(' ')
      const ascii = [...part]
        .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
        .join('')
      hexLines.push(`${off.toString(16).padStart(6, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`)
    }
    return {
      kind: 'binary',
      key,
      size: stat.size,
      contentType: stat.contentType || 'application/octet-stream',
      hexPreview: hexLines.join('\n'),
    }
  }

  // 4. JSONL / NDJSON table
  if (effectiveLower.endsWith('.jsonl') || effectiveLower.endsWith('.ndjson')) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim())
    const rows: Array<Record<string, unknown>> = []
    const colSet = new Set<string>()
    for (const ln of lines.slice(0, maxRows)) {
      try {
        const obj = JSON.parse(ln) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const rec = sanitizeValue(obj) as Record<string, unknown>
          for (const k of Object.keys(rec)) colSet.add(k)
          rows.push(rec)
        }
      } catch {
        // skip truncated final line
      }
    }
    if (rows.length > 0) {
      return {
        kind: 'table',
        format: 'jsonl',
        key,
        size: stat.size,
        columns: [...colSet],
        rows,
        truncated: truncated || lines.length > maxRows,
      }
    }
  }

  // 5. CSV / TSV table
  if (effectiveLower.endsWith('.csv') || effectiveLower.endsWith('.tsv')) {
    const delim = effectiveLower.endsWith('.tsv') ? '\t' : ','
    const lines = text.split(/\r?\n/).filter((l) => l.trim())
    if (lines.length >= 1) {
      const columns = parseCsvLine(lines[0]!, delim).map((c, i) => c || `col_${i + 1}`)
      const rows: Array<Record<string, unknown>> = []
      for (const ln of lines.slice(1, 1 + maxRows)) {
        const vals = parseCsvLine(ln, delim)
        const rec: Record<string, unknown> = {}
        columns.forEach((col, i) => {
          rec[col] = vals[i] ?? ''
        })
        rows.push(rec)
      }
      return {
        kind: 'table',
        format: effectiveLower.endsWith('.tsv') ? 'tsv' : 'csv',
        key,
        size: stat.size,
        columns,
        rows,
        truncated: truncated || lines.length - 1 > maxRows,
      }
    }
  }

  // 6. Pretty JSON
  if (effectiveLower.endsWith('.json')) {
    try {
      const parsed = JSON.parse(text)
      return {
        kind: 'json',
        key,
        size: stat.size,
        text: JSON.stringify(parsed, null, 2),
        truncated,
      }
    } catch {
      // truncated JSON or JSONL
    }
  }

  return {
    kind: 'text',
    key,
    size: stat.size,
    language: detectLanguage(key),
    text,
    truncated,
  }
}
