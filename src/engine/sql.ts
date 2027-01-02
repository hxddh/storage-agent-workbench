/**
 * SQL over one Parquet, CSV, TSV or JSONL object. The rows are loaded into an in-memory SQLite
 * table called `data` in a separate process, which then runs exactly one SELECT.
 *
 * How values are stored:
 *   - 64-bit integers are exact; results beyond 2^53 come back as strings.
 *   - Dates are `YYYY-MM-DD` and timestamps `YYYY-MM-DD HH:MM:SS[.fff]` in UTC, the ISO form that
 *     SQLite's own date functions produce, so they sort and compare correctly.
 *   - Booleans are 1 and 0. Lists and objects are JSON text. NaN is NULL.
 *   - Empty CSV cells are NULL. A CSV column is numeric only if every value is a plain number.
 *   - Numbers SQLite cannot hold exactly are rounded in `col` and kept as text in `col_exact`.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname, parse } from 'node:path'
import type { StorageDriver } from '../drivers/types.js'
import { SQL_CHILD_SOURCE } from './sql-child.js'
import {
  assertUnchanged,
  type Cell,
  type ColumnHint,
  ExactNumber,
  type ObjectRef,
  openObjectBytes,
  openParquet,
  ParquetBudgetError,
  readTextTable,
  textTableFormat,
  toJsonText,
  uniqueColumnNames,
} from './tabular.js'

const MiB = 1024 * 1024
const TIMEOUT_MS = 10_000
const FEW_ROWS = 5000
const MAX_CELLS = 3_000_000
const MAX_CONCURRENT = 2
const MAX_WAITING = 16
const MAX_MEMORY_BYTES = 768 * MiB
const MAX_RESULT_BYTES = 8 * MiB
const MAX_FETCH_BYTES = 64 * MiB
const MAX_TEXT_BYTES = 64 * MiB
/** `COUNT(*)` needs no cell data, only the row count from the Parquet footer. */
const MAX_BLANK_ROWS = 5_000_000

export interface CloudSqlOptions {
  maxScanRows?: number
  maxResultRows?: number
  signal?: AbortSignal
}

export interface SqlQueryResult {
  sql: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  /** Rows the statement produces over the scanned rows. Absent when counting them took too long. */
  totalMatched?: number
  /** More result rows exist than `rows` holds. */
  resultTruncated: boolean
  scannedRows: number
  /** The object has rows that were not scanned, so every count, sum and extreme is partial. */
  truncatedSource: boolean
  elapsedMs: number
  engine: 'sqlite'
  /** Plain-language facts the reader needs to interpret the result. */
  notes: string[]
}

// ---------------------------------------------------------------------------------------------
// Statement checks
// ---------------------------------------------------------------------------------------------

interface SqlToken {
  kind: 'word' | 'quoted' | 'string' | 'symbol'
  text: string
}

const TOKEN_RE =
  /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'((?:[^']|'')*)'|"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[([^\]]*)\]|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(\d[\w.]*|\.\d[\w.]*)|([\s\S])/gy

/** Splits a statement into tokens and rejects everything except one SELECT or WITH query. */
export function checkSelect(sql: string): SqlToken[] {
  if (sql.includes('\0')) throw new Error('The SQL contains a NUL character.')
  const tokens: SqlToken[] = []
  let ended = false
  for (const m of sql.matchAll(TOKEN_RE)) {
    const [, str, dq, tick, bracket, word, num, symbol] = m
    if (
      str === undefined &&
      dq === undefined &&
      tick === undefined &&
      bracket === undefined &&
      word === undefined &&
      num === undefined &&
      symbol === undefined
    ) {
      continue
    }
    if (symbol === ';') {
      ended = true
      continue
    }
    if (ended) throw new Error('Only one SQL statement can be run at a time.')
    if (symbol && `'"\`[`.includes(symbol)) throw new Error(`Unterminated ${symbol} in the SQL.`)
    if (symbol && '?@:$'.includes(symbol)) {
      throw new Error(`SQL parameters are not supported (found "${symbol}").`)
    }
    if (word !== undefined) tokens.push({ kind: 'word', text: word })
    else if (str !== undefined) tokens.push({ kind: 'string', text: str.replaceAll("''", "'") })
    else if (dq !== undefined) tokens.push({ kind: 'quoted', text: dq.replaceAll('""', '"') })
    else if (tick !== undefined) tokens.push({ kind: 'quoted', text: tick.replaceAll('``', '`') })
    else if (bracket !== undefined) tokens.push({ kind: 'quoted', text: bracket })
    else tokens.push({ kind: 'symbol', text: num ?? symbol! })
  }
  const first = tokens[0]
  if (first?.kind !== 'word' || !/^(select|with)$/i.test(first.text)) {
    throw new Error('Only read-only SELECT (or WITH ... SELECT) queries are supported.')
  }
  return tokens
}

/** The columns a query can touch, or every column when that cannot be known from its text. */
function neededColumns(tokens: SqlToken[], columns: string[]): string[] {
  const names = new Set<string>()
  for (let i = 0; i < tokens.length; i++) {
    const { kind, text } = tokens[i]!
    const prev = tokens[i - 1]
    if (kind !== 'symbol') {
      const name = text.toLowerCase()
      if (kind === 'word' && (name === 'natural' || /^(pragma|sqlite)_/.test(name))) return columns
      names.add(name)
    } else if (text === '*') {
      const isStar =
        (prev?.kind === 'word' && /^(select|distinct|all)$/i.test(prev.text)) ||
        (prev?.kind === 'symbol' && (prev.text === ',' || prev.text === '.'))
      const isCount = prev?.text === '(' && /^count$/i.test(tokens[i - 2]?.text ?? '')
      if (isStar || (prev?.text === '(' && !isCount)) return columns
    }
  }
  return columns.filter((c) => names.has(c.toLowerCase()) || names.has(`${c.toLowerCase()}_exact`))
}

// ---------------------------------------------------------------------------------------------
// Column typing
// ---------------------------------------------------------------------------------------------

interface SqlTable {
  columns: Array<{ name: string; type: 'INTEGER' | 'REAL' | 'TEXT' | '' }>
  rows: Cell[][]
  notes: string[]
}

const INT_RE = /^(?:0|-?[1-9]\d*)$/
const REAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
/** "1,234.50", "$5", "12%": numbers to a reader, but not to SQLite. */
const FORMATTED_NUMBER_RE = /^[-+]?[$¥€£]?\s?\d[\d,]*(?:\.\d+)?\s?%?$/
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

const isInt64 = (v: bigint) => v >= INT64_MIN && v <= INT64_MAX
const digits = (text: string) =>
  text
    .replace(/[eE].*$/, '')
    .replace(/[-.]/g, '')
    .replace(/^0+/, '')
const digitCount = (text: string) => digits(text).length

/** A double always holds 15 digits. It holds 16 or 17 only when they are those of a double. */
function keepsDigits(text: string): boolean {
  const own = digits(text)
  return (
    own.length <= 15 || (own.length <= 17 && digits(Number(text).toPrecision(own.length)) === own)
  )
}

function isCsvNumber(text: string): boolean {
  if (INT_RE.test(text)) return isInt64(BigInt(text))
  return REAL_RE.test(text) && Number.isFinite(Number(text)) && keepsDigits(text)
}

/** What programs write into a column of numbers when there is no value. */
const NO_VALUE_RE = /^(?:null|n\/a|#n\/a|na|nan|none|nil|\\n|-)$/i

/** Turns a text column into numbers when, and only when, no value loses anything by it. */
function typeCsvColumn(name: string, raw: Cell[], notes: string[]): Cell[] {
  let cells = raw
  let values = cells.filter((c): c is string => typeof c === 'string')
  if (values.length === 0) return cells
  const nonBlank = values.filter((v) => v.trim() !== '')
  if (nonBlank.length === 0) return cells
  // "a, b": the space belongs to the separator, not to the values. Next to a number it means nothing.
  const allSpaced = nonBlank.every((v) => /^\s/.test(v))
  const allNumericOrMissing = nonBlank.every(
    (v) => isCsvNumber(v.trim()) || NO_VALUE_RE.test(v.trim()),
  )
  if (allSpaced || allNumericOrMissing) {
    cells = cells.map((c) => (typeof c === 'string' ? c.trim() || null : c))
    values = values.map((v) => v.trim()).filter(Boolean)
  }
  const missing = values.filter((v) => NO_VALUE_RE.test(v.trim()))
  const present = values.filter((v) => !NO_VALUE_RE.test(v.trim()))
  if (missing.length > 0 && present.length > 0 && present.every((v) => isCsvNumber(v.trim()))) {
    notes.push(
      `Column "${name}" holds numbers, and ${missing.length} times "${missing[0]!.trim()}" or the like. Those count as empty (NULL).`,
    )
    values = present.map((v) => v.trim())
    cells = cells.map((c) => {
      if (typeof c !== 'string') return c
      const v = c.trim()
      return !v || NO_VALUE_RE.test(v) ? null : v
    })
  }
  const odd = values.find((v) => !isCsvNumber(v))
  if (odd === undefined) {
    const allInts = values.every((v) => INT_RE.test(v))
    if (allInts) return cells.map((c) => (c === null ? null : BigInt(c as string)))
    if (values.every((v) => !INT_RE.test(v) || digitCount(v) <= 15)) {
      return cells.map((c) => (c === null ? null : Number(c)))
    }
  } else if (
    values.filter((v) => isCsvNumber(v) || FORMATTED_NUMBER_RE.test(v)).length >
    values.length / 2
  ) {
    notes.push(
      `Column "${name}" is text because it holds values such as "${odd.slice(0, 40)}". So comparisons, ORDER BY, MIN and MAX go by letters: "9" is more than "10". CAST, SUM and AVG count such a value as 0 or by its first digits only. Exclude them with WHERE, or remove thousands separators with REPLACE(..., ',', ''), before CAST(... AS REAL).`,
    )
  }
  return cells
}

function buildTable(
  source: Array<{ name: string; hint?: ColumnHint; csv?: boolean }>,
  rows: Cell[][],
  allNames: string[],
): SqlTable {
  const notes: string[] = []
  const columns: SqlTable['columns'] = []
  const data: Cell[][] = []
  const taken = [...allNames]
  const booleans: string[] = []

  source.forEach(({ name, hint, csv }, index) => {
    let cells = rows.map((r) => r[index] ?? null)
    if (csv) {
      cells = cells.map((c) => (c === '' ? null : c))
      const typed = typeCsvColumn(name, cells, notes)
      if (typed !== cells && typed.some((c) => typeof c === 'number')) hint = 'float'
      cells = typed
    }
    if (hint === 'timestamp') {
      cells = cells.map((c) => (typeof c === 'string' ? c.replace('T', ' ').replace(/Z$/, '') : c))
    }

    let ints = false
    let reals = hint === 'float'
    let texts = false
    let blobs = false
    let bools = false
    let lossy = false
    for (const c of cells) {
      if (c === null) continue
      if (typeof c === 'boolean') bools = true
      else if (typeof c === 'number') {
        if (Number.isSafeInteger(c)) ints = true
        else reals = true
      } else if (typeof c === 'bigint') {
        ints = true
        if (!isInt64(c)) lossy = true
      } else if (c instanceof ExactNumber) {
        if (INT_RE.test(c.text) || /^-?0$/.test(c.text)) {
          ints = true
          if (!isInt64(BigInt(c.text))) lossy = true
        } else {
          reals = true
          if (digitCount(c.text) > 15) lossy = true
        }
      } else if (c instanceof Uint8Array) blobs = true
      else texts = true
    }
    const numeric = ints || reals
    // An integer beyond 2^53 next to fractions would be rounded by the REAL column.
    if (reals && !lossy) {
      lossy = cells.some(
        (c) =>
          (typeof c === 'bigint' && !Number.isSafeInteger(Number(c))) ||
          (c instanceof ExactNumber && !c.text.includes('.') && digitCount(c.text) > 15),
      )
    }
    if (bools && !texts) booleans.push(name)
    const mixed = [numeric || bools, texts, blobs].filter(Boolean).length > 1
    if (mixed) notes.push(`Column "${name}" mixes numbers and text; they never compare as equal.`)
    const asReal = numeric && (reals || lossy)
    columns.push({
      name,
      type: mixed || blobs ? '' : asReal ? 'REAL' : numeric || bools ? 'INTEGER' : 'TEXT',
    })
    data.push(
      cells.map((c) => {
        if (typeof c === 'boolean') return c ? 1 : 0
        if (typeof c === 'bigint') return asReal ? Number(c) : c
        if (c instanceof ExactNumber) return asReal ? Number(c.text) : BigInt(c.text)
        if (c !== null && typeof c === 'object' && !(c instanceof Uint8Array)) return toJsonText(c)
        return c
      }),
    )
    if (lossy) {
      const exact = uniqueColumnNames([...taken, `${name}_exact`]).at(-1)!
      taken.push(exact)
      columns.push({ name: exact, type: 'TEXT' })
      data.push(
        cells.map((c) =>
          c instanceof ExactNumber
            ? c.text
            : c === null
              ? null
              : toJsonText(c).replace(/^"|"$/g, ''),
        ),
      )
      notes.push(
        `Column "${name}" holds numbers too long for SQLite, so it is rounded. "${exact}" keeps the exact digits as text.`,
      )
    }
  })
  if (booleans.length > 0) notes.push(`Booleans are 1 and 0: ${booleans.join(', ')}.`)
  return { columns, rows: rows.map((_, r) => data.map((col) => col[r]!)), notes }
}

function encodeCell(v: Cell): unknown {
  if (typeof v === 'bigint') return { i: v.toString() }
  if (typeof v === 'number' && !Number.isFinite(v)) return Number.isNaN(v) ? null : { f: String(v) }
  if (v instanceof Uint8Array) return { b: Buffer.from(v).toString('base64') }
  return v
}

// ---------------------------------------------------------------------------------------------
// Child process
// ---------------------------------------------------------------------------------------------

let running = 0
const waiting: Array<() => void> = []

async function withSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  if (running >= MAX_CONCURRENT) {
    if (waiting.length >= MAX_WAITING)
      throw new Error('Too many SQL queries are running. Try again.')
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        waiting.splice(waiting.indexOf(grant), 1)
        reject(signal!.reason)
      }
      waiting.push(grant)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  } else running++
  try {
    return await fn()
  } finally {
    // Hand the slot over directly so a newcomer cannot take it first.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

interface ChildResult {
  error?: string
  columns: string[]
  rows: unknown[][]
  total: number | null
}

async function runChild(
  header: Record<string, unknown>,
  tables: Cell[][][],
  signal?: AbortSignal,
): Promise<ChildResult> {
  signal?.throwIfAborted()
  const isBun = Boolean(process.versions.bun)
  // Only what the runtime needs: never this process's environment, which holds cloud credentials.
  const env: Record<string, string> = {}
  if (isBun) env.BUN_BE_BUN = '1'
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const child = spawn(
    process.execPath,
    isBun
      ? ['-e', SQL_CHILD_SOURCE]
      : ['--no-warnings', '--input-type=commonjs', '-e', SQL_CHILD_SOURCE],
    {
      env,
      // Not the user's folder: Bun would load .env and bunfig.toml from it.
      cwd: parse(dirname(process.execPath)).root,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  )
  let timedOut = false
  const kill = () => child.kill('SIGKILL')
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, TIMEOUT_MS)
  signal?.addEventListener('abort', kill, { once: true })

  const out: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
  // The child may exit early with an error message; its closed pipe is not a failure of its own.
  child.stdin.on('error', () => {})
  const closed = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => resolve())
  })
  const gone = closed.catch(() => {})
  try {
    let batch = `${JSON.stringify(header)}\n`
    sending: for (const [i, rows] of tables.entries()) {
      batch += `${i}\n`
      for (const row of rows) {
        batch += `${JSON.stringify(row.map(encodeCell))}\n`
        if (batch.length > 256 * 1024) {
          const ready = child.stdin.write(batch)
          batch = ''
          if (!ready) await Promise.race([once(child.stdin, 'drain').catch(() => {}), gone])
          if (child.exitCode !== null || child.signalCode !== null) break sending
        }
      }
    }
    child.stdin.end(batch)
    await closed
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', kill)
  }
  signal?.throwIfAborted()
  if (timedOut) throw new Error(`The query was stopped after ${TIMEOUT_MS / 1000} seconds.`)
  const text = Buffer.concat(out).toString('utf8')
  if (child.signalCode !== null || !text) {
    throw new Error('The query was stopped because it used too much memory or crashed.')
  }
  return JSON.parse(text) as ChildResult
}

/** A table made by this program. */
export interface OwnTable {
  name: string
  columns: Array<{ name: string; type: 'TEXT' | 'INTEGER' | 'REAL' }>
  rows: Cell[][]
}

/** One SELECT over tables of this program, in the same separate process. */
export async function queryTables(
  sql: string,
  tables: OwnTable[],
  opts: { maxRows: number; signal?: AbortSignal },
): Promise<{ columns: string[]; rows: unknown[][]; total: number | null }> {
  checkSelect(sql)
  const res = await withSlot(opts.signal, () =>
    runChild(
      {
        sql,
        tables: tables.map(({ name, columns }) => ({ name, columns })),
        blankRows: 0,
        maxRows: opts.maxRows,
        maxResultBytes: MAX_RESULT_BYTES,
        maxMemoryBytes: MAX_MEMORY_BYTES,
        timeoutMs: TIMEOUT_MS,
      },
      tables.map((t) => t.rows),
      opts.signal,
    ),
  )
  if (res.error !== undefined) throw new Error(`SQL error: ${res.error}`)
  return { ...res, columns: uniqueColumnNames(res.columns) }
}

/** Every name in the statement, to load only the tables it can be about. */
export const namesIn = (sql: string): Set<string> =>
  new Set(
    checkSelect(sql).flatMap((t) =>
      t.kind === 'word' || t.kind === 'quoted' ? [t.text.toLowerCase()] : [],
    ),
  )

function explainError(message: string, columns: string[]): string {
  const unknown = /^no such column: (.+?)(?: - should this be .*)?$/.exec(message)
  if (unknown) {
    const list = columns.slice(0, 50).map((c) => (/^[a-z_]\w*$/i.test(c) ? c : `"${c}"`))
    const more = columns.length > list.length ? ', ...' : ''
    return `Unknown column ${unknown[1]}. Columns: ${list.join(', ')}${more}. Text values need single quotes.`
  }
  const table = /^no such table: (.+)$/.exec(message)
  if (table) return `Unknown table ${table[1]}. The object is available as the table "data".`
  if (/readonly database|not authorized|prohibited/i.test(message)) {
    return 'Only read-only SELECT (or WITH ... SELECT) queries are supported.'
  }
  return `SQL error: ${message}`
}

// ---------------------------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------------------------

function clampRows(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
  return Math.min(max, Math.trunc(value))
}

interface LoadedSource {
  allColumns: string[]
  table: SqlTable
  scannedRows: number
  blankRows?: number
  truncated: boolean
  warnings: string[]
}

async function loadParquet(
  ref: ObjectRef,
  tokens: SqlToken[],
  maxRows: number,
  signal?: AbortSignal,
): Promise<LoadedSource> {
  const file = await openParquet(ref, MAX_FETCH_BYTES)
  const allColumns = file.columns.map((c) => c.name)
  const needed = neededColumns(tokens, allColumns)
  if (needed.length === 0) {
    const blankRows = Math.min(file.rowCount, MAX_BLANK_ROWS)
    return {
      allColumns,
      // SQLite needs one column. Any name the query does not mention will do.
      table: {
        columns: [
          { name: uniqueColumnNames([...tokens.map((t) => t.text), '_row']).at(-1)!, type: '' },
        ],
        rows: [],
        notes: [],
      },
      scannedRows: blankRows,
      blankRows,
      truncated: blankRows < file.rowCount,
      warnings: [],
    }
  }
  const source = file.columns.filter((c) => needed.includes(c.name))
  const literal = tokens.find(
    (t) => t.kind === 'string' && /^\d{4}-\d\d-\d\d(?:T\d|.*\d(?:Z|[+-]\d\d:?\d\d)$)/.test(t.text),
  )
  if (literal && source.some((c) => c.hint === 'timestamp')) {
    throw new Error(
      `Timestamps are UTC text like '2024-01-31 09:00:00'. Write '${literal.text}' in that form.`,
    )
  }
  try {
    const { rows, truncated } = await file.readRows({ columns: needed, maxRows, signal })
    return {
      allColumns,
      table: buildTable(source, rows, allColumns),
      scannedRows: rows.length,
      truncated,
      warnings: [],
    }
  } catch (err) {
    if (!(err instanceof ParquetBudgetError)) throw err
    const list = file.columns.slice(0, 50).map((c) => c.name)
    throw new Error(
      `${err.message} The query was not run. Select fewer columns. The file has ${file.rowCount} rows and ${allColumns.length} columns: ${list.join(', ')}${allColumns.length > 50 ? ', ...' : ''}.`,
    )
  }
}

async function loadText(
  ref: ObjectRef,
  maxRows: number,
  signal?: AbortSignal,
): Promise<LoadedSource & { requests: number }> {
  const format = textTableFormat(ref.key)
  if (!format) {
    throw new Error('SQL works on Parquet, CSV, TSV and JSONL objects (optionally gzipped).')
  }
  const source = openObjectBytes(ref, {
    maxFetchBytes: MAX_FETCH_BYTES,
    maxBytes: MAX_TEXT_BYTES,
    chunkBytes: MiB,
    signal,
  })
  const data = await readTextTable(source, format, maxRows)
  if (data.columns.length === 0) throw new Error('No rows could be read from this object.')
  const csv = format !== 'jsonl'
  return {
    allColumns: data.columns,
    table: buildTable(
      data.columns.map((name) => ({ name, csv })),
      data.rows,
      data.columns,
    ),
    scannedRows: data.rows.length,
    truncated: data.truncated,
    warnings: data.warnings,
    requests: source.state.requests,
  }
}

export async function queryCloudObjectSql(
  driver: StorageDriver,
  bucket: string,
  key: string,
  sql: string,
  opts: CloudSqlOptions = {},
): Promise<SqlQueryResult> {
  const start = Date.now()
  const tokens = checkSelect(sql)
  const maxScanRows = clampRows(opts.maxScanRows, 50_000, 50_000)
  const maxResultRows = clampRows(opts.maxResultRows, 1000, 5000)
  const { signal } = opts

  return withSlot(signal, async () => {
    const ref: ObjectRef = { driver, bucket, key, stat: await driver.statObject(bucket, key) }
    const isParquet =
      key.toLowerCase().endsWith('.parquet') || Boolean(ref.stat.contentType?.includes('parquet'))
    let source: LoadedSource
    if (isParquet) {
      try {
        source = await loadParquet(ref, tokens, maxScanRows, signal)
      } catch (err) {
        // Wide rows can be too much to read all at once. The first ones are still worth something.
        if (maxScanRows <= FEW_ROWS || !/read budget/.test(String(err))) throw err
        source = await loadParquet(ref, tokens, FEW_ROWS, signal)
      }
      await assertUnchanged(ref)
    } else {
      const loaded = await loadText(ref, maxScanRows, signal)
      if (loaded.requests > 1) await assertUnchanged(ref)
      source = loaded
    }
    const width = source.table.columns.length
    if (width > 2000) {
      throw new Error('This object has more than 2,000 columns. Name the columns you need.')
    }
    // Filling a very wide table takes longer than a query may.
    const most = Math.max(FEW_ROWS, Math.floor(MAX_CELLS / Math.max(1, width)))
    if (source.table.rows.length > most) {
      source.table.rows.length = most
      source.scannedRows = most
      source.truncated = true
    }

    const res = await runChild(
      {
        sql,
        tables: [{ name: 'data', columns: source.table.columns }],
        blankRows: source.blankRows ?? 0,
        maxRows: maxResultRows,
        maxResultBytes: MAX_RESULT_BYTES,
        maxMemoryBytes: MAX_MEMORY_BYTES,
        timeoutMs: TIMEOUT_MS,
      },
      [source.table.rows],
      signal,
    )
    if (res.error !== undefined) throw new Error(explainError(res.error, source.allColumns))

    const columns = uniqueColumnNames(res.columns)
    return {
      sql,
      columns,
      rows: res.rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))),
      ...(res.total === null ? {} : { totalMatched: res.total }),
      resultTruncated: res.total === null || res.total > res.rows.length,
      scannedRows: source.scannedRows,
      truncatedSource: source.truncated,
      elapsedMs: Date.now() - start,
      engine: 'sqlite' as const,
      notes: [...source.warnings, ...source.table.notes],
    }
  })
}
