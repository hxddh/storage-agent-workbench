/**
 * Object previews: Parquet, CSV, TSV and JSONL as tables, text and JSON as their exact source text,
 * images inline, anything else as hex. Reads are bounded and every cut is reported.
 */
import { gunzipSync } from 'node:zlib'
import type { ContentInfo, StorageDriver } from '../drivers/types.js'
import {
  assertUnchanged,
  type Cell,
  ExactNumber,
  type ObjectRef,
  openObjectBytes,
  openParquet,
  ParquetBudgetError,
  type ParquetColumnSchema,
  prettyJson,
  readTextTable,
  type TextTableFormat,
  textTableFormat,
  utf16Encoding,
} from './tabular.js'

export type { ParquetColumnSchema } from './tabular.js'

const MiB = 1024 * 1024
const MAX_PARQUET_FETCH_BYTES = 16 * MiB
const MAX_IMAGE_BYTES = 4 * MiB
const MAX_TEXT_BYTES = 4 * MiB
const MAX_GZIP_FETCH_BYTES = 2 * MiB

/**
 * Why a text cannot be saved back byte for byte:
 * `truncated` - only part was read, a larger `maxBytes` would read all of it;
 * `too_large` - larger than the 4 MiB any preview can read;
 * `mixed_eol` - it mixes line-break styles, which a text editor would unify.
 */
export type ReadOnlyReason = 'truncated' | 'too_large' | 'gzip' | 'not_utf8' | 'mixed_eol'

/**
 * The exact source text. To save an edit: use `eol` for every line break, put a byte order mark
 * back when `hasBom`, and send `etag` as the write precondition.
 */
export interface EditableText {
  /** Decoded source without the byte order mark. Never reformatted. */
  text: string
  editable: boolean
  readOnlyReason?: ReadOnlyReason
  etag?: string
  hasBom: boolean
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
}

interface PreviewBase {
  key: string
  size: number
  /** Things the reader must know, such as skipped rows or damaged data. */
  warnings: string[]
}

export type ObjectPreviewResult =
  | (PreviewBase & {
      kind: 'parquet'
      rangeBytesFetched: number
      rowCount: number
      rowGroupCount: number
      schema: ParquetColumnSchema[]
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
      /** The rows were too large to read. `rows` is empty because of that, not because there are none. */
      schemaOnly: boolean
    })
  | (PreviewBase & {
      kind: 'table'
      format: TextTableFormat
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
      badRows: number
    })
  | (PreviewBase & EditableText & { kind: 'json'; pretty: string; truncated: boolean })
  | (PreviewBase & {
      kind: 'image'
      contentType: string
      dataUrl: string
      truncated: boolean
    })
  | (PreviewBase & EditableText & { kind: 'text'; language: string; truncated: boolean })
  | (PreviewBase & { kind: 'binary'; contentType: string; hexPreview: string })

/** Values as they are shown: numbers JSON would round become text. */
function display(v: Cell | unknown): unknown {
  // JSON would turn these into null, which reads as "no value".
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  if (v instanceof ExactNumber) return String(Number(v.text)) === v.text ? Number(v.text) : v.text
  if (v instanceof Uint8Array) return `<bytes:${v.byteLength}>`
  if (Array.isArray(v)) return v.map(display)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, display(val)]))
  }
  return v
}

function toRecords(columns: string[], rows: Cell[][], missing: unknown) {
  return rows.map((row) =>
    Object.fromEntries(columns.map((c, i) => [c, i < row.length ? display(row[i]) : missing])),
  )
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

const IMAGE_TYPES: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
}

function hexDump(bytes: Uint8Array): string {
  const lines: string[] = []
  for (let off = 0; off < Math.min(512, bytes.length); off += 16) {
    const part = [...bytes.subarray(off, Math.min(512, off + 16))]
    const hex = part.map((b) => b.toString(16).padStart(2, '0')).join(' ')
    const ascii = part.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')
    lines.push(`${off.toString(16).padStart(6, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`)
  }
  return lines.join('\n')
}

function describeText(
  bytes: Uint8Array,
  stat: ContentInfo,
  read: { truncated: boolean; gzip: boolean },
): EditableText {
  const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const utf16 = utf16Encoding(bytes)
  let valid = !utf16 && !bytes.includes(0)
  let text: string
  try {
    // `stream` tolerates a character split by the cut, which is not an encoding problem.
    text = new TextDecoder(utf16 ?? 'utf-8', { fatal: true }).decode(bytes, {
      stream: read.truncated,
    })
  } catch {
    valid = false
    text = new TextDecoder(utf16 ?? 'utf-8').decode(bytes)
  }
  const crlf = text.match(/\r\n/g)?.length ?? 0
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf
  const cr = (text.match(/\r/g)?.length ?? 0) - crlf
  const eol = cr > 0 || (crlf > 0 && lf > 0) ? 'mixed' : crlf > 0 ? 'crlf' : lf > 0 ? 'lf' : 'none'
  const readOnlyReason: ReadOnlyReason | undefined = read.gzip
    ? 'gzip'
    : stat.size > MAX_TEXT_BYTES
      ? 'too_large'
      : read.truncated
        ? 'truncated'
        : !valid
          ? 'not_utf8'
          : eol === 'mixed'
            ? 'mixed_eol'
            : undefined
  return {
    text,
    editable: readOnlyReason === undefined,
    ...(readOnlyReason ? { readOnlyReason } : {}),
    ...(stat.etag ? { etag: stat.etag } : {}),
    hasBom,
    eol,
  }
}

function clampFiniteInt(value: number | undefined, fallback: number, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

async function previewParquet(ref: ObjectRef, maxRows: number): Promise<ObjectPreviewResult> {
  const file = await openParquet(ref, MAX_PARQUET_FETCH_BYTES)
  const columns = file.columns.map((c) => c.name)
  const warnings: string[] = []
  let rows: Cell[][] = []
  let schemaOnly = false
  try {
    rows = (await file.readRows({ columns, maxRows })).rows
  } catch (err) {
    if (!(err instanceof ParquetBudgetError)) throw err
    schemaOnly = true
    warnings.push(`Only the schema is shown. ${err.message} A SQL query on a few columns may work.`)
  }
  await assertUnchanged(ref)
  return {
    kind: 'parquet',
    key: ref.key,
    size: ref.stat.size,
    warnings,
    rangeBytesFetched: file.bytesFetched(),
    rowCount: file.rowCount,
    rowGroupCount: file.rowGroupCount,
    schema: file.schema,
    columns,
    rows: toRecords(columns, rows, null),
    truncated: file.rowCount > rows.length,
    schemaOnly,
  }
}

export async function previewObject(
  driver: StorageDriver,
  bucket: string,
  key: string,
  opts?: { maxRows?: number; maxBytes?: number },
): Promise<ObjectPreviewResult> {
  const maxRows = clampFiniteInt(opts?.maxRows, 100, 1, 10_000)
  const maxBytes = clampFiniteInt(opts?.maxBytes, 256 * 1024, 16 * 1024, MAX_TEXT_BYTES)
  const lower = key.toLowerCase()
  const imageExt = /\.(png|jpe?g|gif|webp|svg|ico)$/.exec(lower)?.[1]
  const first = imageExt ? MAX_IMAGE_BYTES : lower.endsWith('.gz') ? MAX_GZIP_FETCH_BYTES : maxBytes
  // One request instead of two, and the content surely belongs to the etag.
  const start = lower.endsWith('.parquet')
    ? undefined
    : await driver.getObjectStart?.(bucket, key, first)
  const stat = start ?? (await driver.statObject(bucket, key))
  const ref: ObjectRef = { driver, bucket, key, stat, start: start?.bytes }
  const base = { key, size: stat.size }

  if (lower.endsWith('.parquet') || stat.contentType?.includes('parquet')) {
    return previewParquet(ref, maxRows)
  }

  if (imageExt || stat.contentType?.startsWith('image/')) {
    const cap = Math.min(stat.size, MAX_IMAGE_BYTES)
    const rawBytes =
      start && start.bytes.byteLength >= cap
        ? start.bytes
        : cap > 0
          ? await driver.getObjectRange(bucket, key, 0, cap - 1)
          : new Uint8Array(0)
    const contentType = stat.contentType?.startsWith('image/')
      ? stat.contentType
      : IMAGE_TYPES[imageExt ?? 'jpg']!
    let bytes = rawBytes
    const truncated = rawBytes.byteLength < stat.size
    const warnings: string[] = []
    if (
      contentType.includes('svg') &&
      (stat.contentEncoding === 'gzip' || (rawBytes[0] === 0x1f && rawBytes[1] === 0x8b))
    ) {
      try {
        bytes = gunzipSync(rawBytes, { maxOutputLength: MAX_IMAGE_BYTES })
      } catch {
        warnings.push('The compressed SVG could not be decompressed cleanly.')
      }
    }
    if (truncated) warnings.push('Only the first 4 MiB were read, so the image is incomplete.')
    return {
      kind: 'image',
      ...base,
      warnings,
      contentType,
      dataUrl: `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`,
      truncated,
    }
  }

  const named = lower.endsWith('.gz') || stat.contentEncoding === 'gzip'
  const maxFetchBytes = named ? MAX_GZIP_FETCH_BYTES : maxBytes
  const source = openObjectBytes(ref, { maxFetchBytes, maxBytes, chunkBytes: maxFetchBytes })
  const parts: Uint8Array[] = []
  for await (const chunk of source.chunks) parts.push(chunk)
  const bytes = Buffer.concat(parts)
  const { truncated: cut, damaged, gzip } = source.state

  if (bytes.subarray(0, 4096).includes(0) && !utf16Encoding(bytes)) {
    return {
      kind: 'binary',
      ...base,
      warnings: damaged ? ['The gzip data is damaged.'] : [],
      contentType: stat.contentType || 'application/octet-stream',
      hexPreview: hexDump(bytes),
    }
  }

  const format = textTableFormat(key)
  if (format) {
    const chunks = (async function* () {
      yield bytes
    })()
    const data = await readTextTable({ chunks, state: source.state }, format, maxRows)
    if (format === 'jsonl' ? data.rows.length > 0 : data.columns.length > 0) {
      return {
        kind: 'table',
        format,
        ...base,
        warnings: data.warnings,
        columns: data.columns,
        rows: toRecords(data.columns, data.rows, ''),
        truncated: data.truncated,
        badRows: data.badRows,
      }
    }
  }

  const truncated = cut || damaged
  const text = describeText(bytes, stat, { truncated, gzip })
  const warnings = damaged
    ? ['The gzip data is damaged. Only the part before the damage is shown.']
    : []
  if (detectLanguage(key) === 'json' && !truncated) {
    try {
      JSON.parse(text.text)
      return { kind: 'json', ...base, warnings, ...text, pretty: prettyJson(text.text), truncated }
    } catch {
      // Not valid JSON: show it as plain text.
    }
  }
  return { kind: 'text', ...base, warnings, ...text, language: detectLanguage(key), truncated }
}
