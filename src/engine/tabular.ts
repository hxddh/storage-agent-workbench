/**
 * Reads CSV, TSV, JSONL and Parquet objects into typed cells. Shared by previews and SQL so both
 * see the same rows. Nothing here rounds a number or hides a dropped row.
 */
import { pipeline, Readable } from 'node:stream'
import { createGunzip, constants as zlibConstants } from 'node:zlib'
import {
  type FileMetaData,
  parquetMetadataAsync,
  parquetReadObjects,
  parquetSchema,
  type SchemaElement,
} from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import type { ContentInfo, StorageDriver } from '../drivers/types.js'

/** A number whose exact digits do not fit a JS number. */
export class ExactNumber {
  constructor(readonly text: string) {}
}

export type Cell =
  | null
  | string
  | number
  | bigint
  | boolean
  | ExactNumber
  | Uint8Array
  | Record<string, unknown>
  | unknown[]

export interface ObjectRef {
  driver: StorageDriver
  bucket: string
  key: string
  stat: ContentInfo
  /** The first bytes, when they are already there. */
  start?: Uint8Array
}

// ---------------------------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------------------------

export interface ByteSource {
  chunks: AsyncIterable<Uint8Array>
  /** Final once `chunks` has been consumed. */
  state: { gzip: boolean; truncated: boolean; damaged: boolean; requests: number }
}

/**
 * Streams an object through Range requests, transparently gunzipping it. `truncated` is set when
 * either limit cut the data; `damaged` when the gzip stream is corrupt or ends early.
 */
export function openObjectBytes(
  ref: ObjectRef,
  opts: { maxFetchBytes: number; maxBytes: number; chunkBytes: number; signal?: AbortSignal },
): ByteSource {
  const { driver, bucket, key, stat } = ref
  const limit = Math.min(stat.size, opts.maxFetchBytes)
  const state = { gzip: false, truncated: stat.size > limit, damaged: false, requests: 0 }

  async function* ranges(): AsyncGenerator<Uint8Array> {
    let chunkBytes = opts.chunkBytes
    for (let pos = 0; pos < limit; ) {
      opts.signal?.throwIfAborted()
      const end = Math.min(limit, pos + chunkBytes)
      const chunk =
        pos === 0 && ref.start && ref.start.byteLength >= end
          ? ref.start.subarray(0, end)
          : await driver.getObjectRange(bucket, key, pos, end - 1)
      state.requests++
      if (chunk.byteLength > 0) yield chunk
      if (chunk.byteLength < end - pos) {
        state.truncated = true
        return
      }
      pos = end
      chunkBytes = Math.min(8 * 1024 * 1024, chunkBytes * 2)
    }
  }

  async function* decoded(): AsyncGenerator<Uint8Array> {
    const source = ranges()
    const first = await source.next()
    if (first.done) return
    const all = (async function* () {
      yield first.value
      yield* source
    })()
    const named = key.toLowerCase().endsWith('.gz') || stat.contentEncoding === 'gzip'
    if (!named || first.value[0] !== 0x1f || first.value[1] !== 0x8b) {
      yield* all
      return
    }
    state.gzip = true
    // Only a deliberately cut range may end mid-stream; a whole object that does so is damaged.
    const gunzip = createGunzip({
      chunkSize: 64 * 1024,
      finishFlush: state.truncated ? zlibConstants.Z_SYNC_FLUSH : zlibConstants.Z_FINISH,
    })
    pipeline(Readable.from(all), gunzip, () => {})
    try {
      for await (const chunk of gunzip) yield chunk as Uint8Array
    } catch (err) {
      const code = String((err as { code?: unknown }).code ?? '')
      if (!code.startsWith('Z_')) throw err
      state.damaged = true
    }
  }

  async function* bounded(): AsyncGenerator<Uint8Array> {
    let left = opts.maxBytes
    for await (const chunk of decoded()) {
      if (chunk.byteLength > left) {
        state.truncated = true
        if (left > 0) yield chunk.subarray(0, left)
        return
      }
      left -= chunk.byteLength
      yield chunk
    }
  }

  return { chunks: bounded(), state }
}

/** Several Range reads of an object that was replaced in between would mix two versions. */
export async function assertUnchanged(ref: ObjectRef): Promise<void> {
  const now = await ref.driver.statObject(ref.bucket, ref.key)
  if (now.size !== ref.stat.size || now.etag !== ref.stat.etag) {
    throw new Error('The object changed while it was being read. Try again.')
  }
}

// ---------------------------------------------------------------------------------------------
// Column names
// ---------------------------------------------------------------------------------------------

/** Column names compare case-insensitively in SQL, so `Id` and `ID` need distinct names. */
export function uniqueColumnNames(names: string[]): string[] {
  const taken = new Set(names.map((n) => n.toLowerCase()))
  const used = new Set<string>()
  return names.map((name, i) => {
    let out = name || `col_${i + 1}`
    for (let n = 2; used.has(out.toLowerCase()); n++) {
      const candidate = `${name || `col_${i + 1}`}_${n}`
      if (!taken.has(candidate.toLowerCase())) out = candidate
    }
    used.add(out.toLowerCase())
    return out
  })
}

// ---------------------------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------------------------

/** Incremental RFC 4180 record parser. Quotes may contain delimiters and line breaks. */
export class CsvRecordParser {
  private fields: string[] = []
  private field = ''
  private state: 'start' | 'plain' | 'quoted' | 'afterQuote' = 'start'
  private afterCr = false

  constructor(private readonly delimiter: string) {}

  push(text: string): string[][] {
    const out: string[][] = []
    const special = this.delimiter
    let i = 0
    while (i < text.length) {
      const ch = text[i]!
      if (this.afterCr) {
        this.afterCr = false
        if (ch === '\n') {
          i++
          continue
        }
      }
      if (this.state === 'quoted') {
        const end = text.indexOf('"', i)
        if (end === -1) {
          this.field += text.slice(i)
          break
        }
        this.field += text.slice(i, end)
        this.state = 'afterQuote'
        i = end + 1
        continue
      }
      if (this.state === 'afterQuote' && ch === '"') {
        this.field += '"'
        this.state = 'quoted'
        i++
      } else if (this.state === 'start' && ch === '"') {
        this.state = 'quoted'
        i++
      } else if (ch === special) {
        this.endField()
        i++
      } else if (ch === '\n' || ch === '\r') {
        this.afterCr = ch === '\r'
        this.endRecord(out)
        i++
      } else {
        let end = i + 1
        while (
          end < text.length &&
          text[end] !== special &&
          text[end] !== '\n' &&
          text[end] !== '\r'
        ) {
          end++
        }
        this.field += text.slice(i, end)
        this.state = 'plain'
        i = end
      }
    }
    return out
  }

  /** The last record when the input ends without a line break. Skip this when input was cut. */
  end(): { records: string[][]; unterminatedQuote: boolean } {
    const unterminatedQuote = this.state === 'quoted'
    const records: string[][] = []
    this.endRecord(records)
    return { records, unterminatedQuote }
  }

  private endField(): void {
    this.fields.push(this.field)
    this.field = ''
    this.state = 'start'
  }

  private endRecord(out: string[][]): void {
    const blank = this.fields.length === 0 && this.state === 'start'
    this.endField()
    if (!blank) out.push(this.fields)
    this.fields = []
  }
}

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

const JSON_TOKEN_RE = /"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g
const EXACT_MARK = '\u0000n'
const EXACT_JSON_RE = /"\\u0000n([^"]*)"/g

function significantDigits(text: string): number {
  return text
    .replace(/[eE].*$/, '')
    .replace(/[-.]/g, '')
    .replace(/^0+/, '').length
}

const decimal = (text: string): string => {
  const [, sign, int, frac = '', exp = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(
    text,
  )!
  const digits = `${int}${frac}`.replace(/^0+/, '')
  const short = digits.replace(/0+$/, '')
  return short ? `${sign}${short}e${Number(exp) - frac.length + digits.length - short.length}` : '0'
}

/** Programs write a double with up to 17 digits. Then it is that double, and nothing is lost. */
function isDouble(text: string, num: number): boolean {
  if (!Number.isFinite(num)) return false
  const digits = significantDigits(text)
  if (digits > 17) return false
  const own = decimal(text)
  return own === decimal(String(num)) || own === decimal(num.toPrecision(Math.max(1, digits)))
}

/** JSON.parse, except that numbers a double would round come back as ExactNumber. */
export function parseJsonExact(text: string): unknown {
  if (!/\d(?:\.?\d){14}|[eE][+-]?\d{3}/.test(text)) return JSON.parse(text)
  let mark = EXACT_MARK
  while (text.includes(mark)) mark = `\u0000${Math.random().toString(36).slice(2)}:`
  const encodedMark = JSON.stringify(mark).slice(1, -1)
  let marked = false
  const safe = text.replace(JSON_TOKEN_RE, (token) => {
    if (token[0] === '"') return token
    const num = Number(token)
    const isInt = /^-?\d+$/.test(token)
    if (isInt ? Number.isSafeInteger(num) : isDouble(token, num)) return token
    marked = true
    return `"${encodedMark}${token}"`
  })
  if (!marked) return JSON.parse(text)
  return JSON.parse(safe, (_key, value) =>
    typeof value === 'string' && value.startsWith(mark)
      ? new ExactNumber(value.slice(mark.length))
      : value,
  )
}

/** JSON text with every digit of large numbers intact. */
export function toJsonText(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === 'bigint') return `${EXACT_MARK}${v}`
    if (v instanceof ExactNumber) return `${EXACT_MARK}${v.text}`
    if (v instanceof Uint8Array) return `<bytes:${v.byteLength}>`
    return v
  }).replace(EXACT_JSON_RE, '$1')
}

/** Re-indents valid JSON without touching a single value, key order or duplicate key. */
export function prettyJson(text: string): string {
  let out = ''
  let depth = 0
  const line = () => `\n${'  '.repeat(depth)}`
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === '{' || t === '[') {
      const close = tokens[i + 1]
      if (close === '}' || close === ']') {
        out += t + close
        i++
        continue
      }
      depth++
      out += t + line()
    } else if (t === '}' || t === ']') {
      depth--
      out += line() + t
    } else if (t === ',') out += t + line()
    else if (t === ':') out += ': '
    else out += t
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Delimited and JSONL tables
// ---------------------------------------------------------------------------------------------

export type TextTableFormat = 'csv' | 'tsv' | 'jsonl'

export interface TableData {
  columns: string[]
  rows: Cell[][]
  /** Rows exist beyond the ones returned. */
  truncated: boolean
  /** JSONL lines that are not JSON objects (dropped), or CSV records of the wrong width (kept). */
  badRows: number
  warnings: string[]
}

export function textTableFormat(key: string): TextTableFormat | undefined {
  const name = key.toLowerCase().replace(/\.gz$/, '')
  if (name.endsWith('.csv')) return 'csv'
  if (name.endsWith('.tsv')) return 'tsv'
  if (name.endsWith('.jsonl') || name.endsWith('.ndjson')) return 'jsonl'
  return undefined
}

/** Excel and Windows tools write UTF-16 text, always with one of these marks at the start. */
export function utf16Encoding(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return undefined
}

/** UTF-16 without its mark: about every second byte of plain text is zero. */
const looksUtf16 = (bytes: Uint8Array) => {
  const head = bytes.subarray(0, 1000)
  return head.filter((b) => b === 0).length > head.length / 4
}

export async function readTextTable(
  source: ByteSource,
  format: TextTableFormat,
  maxRows: number,
): Promise<TableData> {
  let decoder: TextDecoder | undefined
  const csv = format === 'jsonl' ? null : new CsvRecordParser(format === 'tsv' ? '\t' : ',')
  const warnings: string[] = []
  let header: string[] | undefined
  const records: string[][] = []
  const objects: Array<Record<string, Cell>> = []
  let badRows = 0
  let more = false
  let partialLine = ''

  const addRecords = (batch: string[][]) => {
    for (const record of batch) {
      if (!header) {
        header = uniqueColumnNames(record.map((c) => c.trim()))
        continue
      }
      if (records.length >= maxRows) {
        more = true
        return
      }
      if (record.length !== header.length) badRows++
      records.push(record)
    }
  }
  const addLine = (line: string) => {
    if (!line.trim()) return
    if (objects.length >= maxRows) {
      more = true
      return
    }
    try {
      const value = parseJsonExact(line)
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof ExactNumber)
      ) {
        objects.push(value as Record<string, Cell>)
        return
      }
    } catch {
      // counted below
    }
    badRows++
  }
  let garbled = false
  const addText = (text: string) => {
    garbled ||= text.includes('\ufffd')
    if (csv) {
      addRecords(csv.push(text))
      return
    }
    const lines = (partialLine + text).split('\n')
    partialLine = lines.pop()!
    for (const line of lines) {
      if (more) return
      addLine(line)
    }
  }

  for await (const chunk of source.chunks) {
    if (!decoder) {
      const utf16 = utf16Encoding(chunk)
      if (!utf16 && looksUtf16(chunk)) {
        throw new Error(
          'This file is not UTF-8 text: it holds many zero bytes. It may be UTF-16 without a byte order mark. Convert it to UTF-8 first.',
        )
      }
      decoder = new TextDecoder(utf16 ?? 'utf-8')
    }
    addText(decoder.decode(chunk, { stream: true }))
    if (more) break
  }
  const cut = source.state.truncated || source.state.damaged
  if (!more && !cut) {
    addText(decoder?.decode() ?? '')
    if (csv) {
      const last = csv.end()
      addRecords(last.records)
      if (last.unterminatedQuote) {
        warnings.push('A quote is never closed, so the last row may hold several lines.')
      }
    } else addLine(partialLine)
  }
  if (garbled) {
    warnings.push(
      'This file is not valid UTF-8 (it may be GBK), so some text is wrong and searching for it finds nothing. Convert it to UTF-8 first.',
    )
  }
  if (source.state.damaged) {
    warnings.push('The gzip data is damaged. Only the rows before the damage are shown.')
  }
  if (badRows > 0) {
    warnings.push(
      csv
        ? `${badRows} row(s) do not have the same number of fields as the header.`
        : `${badRows} line(s) are not JSON objects and were skipped.`,
    )
  }

  const truncated = more || cut
  if (csv) return { columns: header ?? [], rows: records, truncated, badRows, warnings }

  const keys = [...new Set(objects.flatMap((o) => Object.keys(o)))]
  return {
    columns: uniqueColumnNames(keys),
    rows: objects.map((o) => keys.map((k) => (Object.hasOwn(o, k) ? (o[k] ?? null) : null))),
    truncated,
    badRows,
    warnings,
  }
}

// ---------------------------------------------------------------------------------------------
// Parquet
// ---------------------------------------------------------------------------------------------

export interface ParquetColumnSchema {
  name: string
  type: string
  repetition?: string
  convertedType?: string
}

/** What a top-level column holds, where the values alone cannot tell. */
export type ColumnHint = 'float' | 'timestamp' | undefined

export class ParquetBudgetError extends Error {}

export interface ParquetFile {
  rowCount: number
  rowGroupCount: number
  schema: ParquetColumnSchema[]
  columns: Array<{ name: string; source: string; hint: ColumnHint }>
  bytesFetched(): number
  /**
   * Reads whole row groups in order until `maxRows` or the byte budget is reached. Throws
   * ParquetBudgetError when not even the first rows fit.
   */
  readRows(opts: {
    columns: string[]
    maxRows: number
    signal?: AbortSignal
  }): Promise<{ rows: Cell[][]; truncated: boolean }>
}

const MAX_DATE_MS = 8.64e15

function isoDate(days: number): string {
  const ms = days * 86_400_000
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return `date(${days}d)`
  return new Date(ms).toISOString().slice(0, 10)
}

function isoTimestamp(value: bigint, unitsPerSecond: bigint, digits: number): string {
  let seconds = value / unitsPerSecond
  let rest = value % unitsPerSecond
  if (rest < 0n) {
    rest += unitsPerSecond
    seconds -= 1n
  }
  const ms = Number(seconds) * 1000
  const fraction = rest === 0n ? '' : `.${String(rest).padStart(digits, '0').replace(/0+$/, '')}`
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) {
    return `${seconds}${fraction}s`
  }
  const base = new Date(ms).toISOString().slice(0, -5)
  return `${base}${fraction}Z`
}

/** Parsers that keep microseconds and nanoseconds, which a JS Date would drop. */
const PARSERS = {
  timestampFromMilliseconds: (v: bigint) => (v == null ? v : isoTimestamp(BigInt(v), 1000n, 3)),
  timestampFromMicroseconds: (v: bigint) =>
    v == null ? v : isoTimestamp(BigInt(v), 1_000_000n, 6),
  timestampFromNanoseconds: (v: bigint) =>
    v == null ? v : isoTimestamp(BigInt(v), 1_000_000_000n, 9),
  dateFromDays: (v: number) => (v == null ? v : isoDate(v)),
  jsonFromBytes: (v: Uint8Array) => v && new TextDecoder().decode(v),
}

function decimalText(raw: unknown, scale: number): string | null {
  let unscaled: bigint
  if (raw instanceof Uint8Array) {
    unscaled = 0n
    for (const byte of raw) unscaled = (unscaled << 8n) | BigInt(byte)
    unscaled = BigInt.asIntN(raw.length * 8, unscaled)
  } else if (typeof raw === 'number' || typeof raw === 'bigint') unscaled = BigInt(raw)
  else return null
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString().padStart(scale + 1, '0')
  const sign = unscaled < 0n ? '-' : ''
  return scale === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`
}

type SchemaNode = ReturnType<typeof parquetSchema>

const isAnnotated = ({ element }: SchemaNode, name: 'DECIMAL' | 'LIST' | 'MAP') =>
  element.converted_type === name || element.logical_type?.type === name

/**
 * Decodes the decimals anywhere inside a column. Follows the shapes hyparquet builds for lists,
 * maps and structs, and adds every decimal it handles to `found`. Undefined when there are none.
 */
function decimalDecoder(
  node: SchemaNode,
  found: Set<SchemaElement>,
  unwrap = false,
): ((value: unknown) => unknown) | undefined {
  const { element, children } = node
  const [only] = children
  let decode: ((value: unknown) => unknown) | undefined
  if (!only) {
    if (isAnnotated(node, 'DECIMAL')) {
      found.add(element)
      const { logical_type: ltype } = element
      const scale = (ltype?.type === 'DECIMAL' ? ltype.scale : element.scale) ?? 0
      decode = (value) => {
        const text = decimalText(value, scale)
        return text === null ? null : new ExactNumber(text)
      }
    }
  } else if (unwrap && children.length === 1) decode = decimalDecoder(only, found)
  else if (
    isAnnotated(node, 'LIST') &&
    children.length === 1 &&
    only.children.length <= 1 &&
    only.element.repetition_type === 'REPEATED'
  ) {
    decode = decimalDecoder(only, found, true)
  } else if (
    isAnnotated(node, 'MAP') &&
    children.length === 1 &&
    only.children.length === 2 &&
    only.element.repetition_type === 'REPEATED'
  ) {
    // Keys become property names and are left alone.
    const inner = decimalDecoder(only.children[1]!, found)
    decode =
      inner &&
      ((value) =>
        Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, inner(v)])))
  } else {
    const fields = children.flatMap((child) => {
      const inner = decimalDecoder(child, found)
      return inner ? [[child.element.name, inner] as const] : []
    })
    if (fields.length > 0) {
      decode = (value) => {
        const struct = { ...(value as Record<string, unknown>) }
        for (const [name, inner] of fields) struct[name] = inner(struct[name])
        return struct
      }
    }
  }
  if (!decode) return undefined
  const inner = decode
  const known = (value: unknown) => (value === null || value === undefined ? null : inner(value))
  return element.repetition_type === 'REPEATED'
    ? (value) => (Array.isArray(value) ? value.map(known) : value)
    : known
}

function bytesOrText(raw: Uint8Array): string | Uint8Array {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  } catch {
    return raw
  }
}

export async function openParquet(ref: ObjectRef, maxFetchBytes: number): Promise<ParquetFile> {
  const { driver, bucket, key, stat } = ref
  if (stat.size === 0) throw new Error('This Parquet object is empty (0 bytes).')
  let fetched = 0
  const read = async (start: number, end: number): Promise<ArrayBuffer> => {
    if (end <= start) return new ArrayBuffer(0)
    // Reserve before awaiting: hyparquet reads columns in parallel.
    if (fetched + (end - start) > maxFetchBytes) {
      throw new ParquetBudgetError(
        `Reading this needs more than the ${Math.round(maxFetchBytes / 1024 / 1024)} MiB read budget.`,
      )
    }
    fetched += end - start
    const chunk = await driver.getObjectRange(bucket, key, start, end - 1)
    if (chunk.byteLength !== end - start) throw new Error('Short read from a Parquet object.')
    return chunk.slice().buffer as ArrayBuffer
  }
  const small = stat.size <= 256 * 1024 ? await read(0, stat.size) : null
  const file = {
    byteLength: stat.size,
    slice: async (start: number, end = stat.size) =>
      small ? small.slice(start, end) : read(Math.max(0, start), Math.min(stat.size, end)),
  }
  const meta = await parquetMetadataAsync(file)

  const top = parquetSchema(meta).children
  const decimals = new Set<SchemaElement>()
  const names = uniqueColumnNames(top.map((c) => c.element.name))
  const columns = top.map((child, i) => {
    const { type, converted_type: ctype, logical_type: ltype } = child.element
    const leaf = child.children.length === 0
    const flat = leaf && child.element.repetition_type !== 'REPEATED'
    const decodeDecimals = decimalDecoder(child, decimals)
    const isTimestamp =
      leaf && (type === 'INT96' || ltype?.type === 'TIMESTAMP' || /^TIMESTAMP/.test(ctype ?? ''))
    const isLocal = ltype?.type === 'TIMESTAMP' && ltype.isAdjustedToUTC === false
    return {
      name: names[i]!,
      source: child.element.name,
      element: child.element,
      rawBytes: flat && type === 'BYTE_ARRAY' && !ctype && !ltype,
      hint: (leaf && (type === 'DOUBLE' || type === 'FLOAT' || ltype?.type === 'FLOAT16')
        ? 'float'
        : isTimestamp
          ? 'timestamp'
          : undefined) as ColumnHint,
      convert(value: unknown): Cell {
        if (value === undefined || value === null) return null
        if (decodeDecimals) return decodeDecimals(value) as Cell
        if (isLocal && typeof value === 'string') return value.replace(/Z$/, '')
        if (this.rawBytes && value instanceof Uint8Array) return bytesOrText(value)
        return value as Cell
      },
    }
  })

  // hyparquet turns decimals into doubles and unannotated bytes into lossy text. Hiding those
  // annotations makes it hand over the raw values, which `convert` then decodes exactly.
  const raw = new Set(columns.filter((c) => c.rawBytes).map((c) => c.element))
  const readMeta: FileMetaData = {
    ...meta,
    schema: meta.schema.map((el) => {
      if (decimals.has(el)) return { ...el, converted_type: undefined, logical_type: undefined }
      if (el.type === 'BYTE_ARRAY' && !el.converted_type && !el.logical_type && !raw.has(el)) {
        return { ...el, converted_type: 'UTF8' as const }
      }
      return el
    }),
  }

  return {
    rowCount: Number(meta.num_rows),
    rowGroupCount: meta.row_groups.length,
    schema: meta.schema
      .filter((s) => Boolean(s.type))
      .map((s) => ({
        name: s.name,
        type: String(s.type),
        repetition: s.repetition_type,
        convertedType: s.converted_type ? String(s.converted_type) : undefined,
      })),
    columns: columns.map(({ name, source, hint }) => ({ name, source, hint })),
    bytesFetched: () => fetched,
    async readRows({ columns: wanted, maxRows, signal }) {
      const selected = wanted.map((name) => columns.find((c) => c.name === name)!)
      const sources = new Set(selected.map((c) => c.source))
      const rows: Cell[][] = []
      let groupStart = 0
      for (const group of meta.row_groups) {
        if (rows.length >= maxRows) break
        signal?.throwIfAborted()
        const count = Number(group.num_rows)
        const take = Math.min(count, maxRows - rows.length)
        const chunks = group.columns.filter((c) =>
          sources.has(c.meta_data?.path_in_schema[0] ?? ''),
        )
        const paged = take < count && chunks.every((c) => c.offset_index_offset !== undefined)
        const bytes = chunks.reduce(
          (n, c) => n + Number(c.meta_data?.total_compressed_size ?? 0),
          0,
        )
        try {
          if (!small && !paged && fetched + bytes > maxFetchBytes) {
            throw new ParquetBudgetError(
              `Reading the first rows needs ${Math.ceil(bytes / 1024 / 1024)} MiB, over the ${Math.round(maxFetchBytes / 1024 / 1024)} MiB read budget.`,
            )
          }
          const batch = await parquetReadObjects({
            file,
            metadata: readMeta,
            compressors,
            parsers: PARSERS,
            utf8: false,
            columns: [...sources],
            rowStart: groupStart,
            rowEnd: groupStart + take,
            useOffsetIndex: paged,
          })
          for (const row of batch) rows.push(selected.map((c) => c.convert(row[c.source])))
        } catch (err) {
          if (err instanceof ParquetBudgetError && rows.length > 0) break
          throw err
        }
        groupStart += count
      }
      return { rows, truncated: rows.length < Number(meta.num_rows) }
    },
  }
}
