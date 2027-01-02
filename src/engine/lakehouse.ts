/**
 * Direct cloud lakehouse inspector (Delta Lake, Apache Iceberg, Lance). Read-only, bounded cost.
 *
 * It lists folders with `delimiter: '/'` to find tables, then reads only table metadata.
 * File and byte counts are reported only when the metadata was read completely. Otherwise the table
 * is still returned, with `metadataComplete: false`, the reasons, and no counts.
 * It never lists "orphan" files: that needs every retained version, which it does not read.
 */
import { gunzipSync } from 'node:zlib'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import { isNotFound } from '../drivers/errors.js'
import type { StorageDriver } from '../drivers/types.js'
import {
  type IncompleteReason,
  inspectCloudLanceTable,
  type LanceTableStats,
  MetadataIncompleteError,
} from './lance.js'

export interface LakehouseSnapshot {
  /** Exact ID. Iceberg IDs exceed 2^53, so this is always the original digits. */
  id: string
  /** ISO time, or '' when the table does not record one. */
  timestamp: string
  operation: string
  summary: string
}

export interface LakehouseColumn {
  name: string
  type: string
  nullable: boolean
}

export interface LakehouseApiCost {
  listCalls: number
  getCalls: number
  elapsedMs: number
  estimatedUsd: number
}

export interface LakehouseTableReport {
  format: 'delta' | 'iceberg' | 'lance'
  bucket: string
  tablePath: string
  tableName: string
  formatVersion?: string
  /** False: counts are absent, and schema/history (if any) may be out of date. */
  metadataComplete: boolean
  incompleteReasons: IncompleteReason[]
  schema: LakehouseColumn[]
  partitions: string[]
  snapshots: LakehouseSnapshot[]
  /** Absent means unknown, never zero. */
  activeDataFiles?: number
  activeBytes?: number
  smallFilesUnder32MiB?: number
  healthStatus: 'healthy' | 'needs-compaction' | 'unknown'
  recommendations: string[]
  safeSqlCommands: string[]
  lanceStats?: LanceTableStats
}

export interface LakehouseInspectionResult {
  tables: LakehouseTableReport[]
  apiCost: LakehouseApiCost
  scannedDirs: number
  scanTruncated: boolean
}

export interface LakehouseInspectOptions {
  maxDepth?: number
  maxListCalls?: number
  signal?: AbortSignal
}

type Format = LakehouseTableReport['format']

interface Ctx {
  driver: StorageDriver
  bucket: string
  signal?: AbortSignal
  counter: { listCalls: number; getCalls: number }
  /** Set when a folder could not be ruled out as a table within the budget. */
  undecided: boolean
}

interface LogObject {
  key: string
  size: number
  lastModified?: string
}

const MIB = 1024 * 1024
const SMALL_FILE_BYTES = 32 * MIB
const MAX_DELTA_CHECKPOINT_ROWS = 50_000
const MAX_DELTA_CHECKPOINT_BYTES = 16 * MIB
const MAX_DELTA_REPLAY_COMMITS = 250
const MAX_DELTA_REPLAY_BYTES = 64 * MIB
const MAX_ICEBERG_METADATA_BYTES = 32 * MIB
const MAX_METADATA_LIST_PAGES = 10
const COMMIT_FETCH_CONCURRENCY = 6

function estimateApiUsd(listCalls: number, getCalls: number): number {
  // AWS S3 standard reference rates: $0.005 / 1,000 LIST, $0.0004 / 1,000 GET
  const usd = (listCalls * 0.005 + getCalls * 0.0004) / 1000
  return Math.round(usd * 1_000_000) / 1_000_000
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Scan aborted')
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function toReason(err: unknown, key: string): IncompleteReason {
  if (err instanceof MetadataIncompleteError) return { code: err.code, detail: err.message }
  return { code: 'unreadable', detail: `${key}: ${errorText(err)}` }
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      checkAbort(signal)
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

async function listAll(
  ctx: Ctx,
  prefix: string,
): Promise<{ objects: LogObject[]; truncated: boolean }> {
  const objects: LogObject[] = []
  let cursor: string | undefined
  for (let p = 0; p < MAX_METADATA_LIST_PAGES; p++) {
    checkAbort(ctx.signal)
    ctx.counter.listCalls++
    const page = await ctx.driver.listObjects(ctx.bucket, {
      prefix,
      delimiter: '/',
      cursor,
      maxKeys: 1000,
    })
    for (const o of page.objects) {
      if (!o.isFolder && o.key.startsWith(prefix)) objects.push(o)
    }
    if (!page.truncated) return { objects, truncated: false }
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  return { objects, truncated: true }
}

/** Reads the whole object or throws. A short read is a failure, not a smaller file. */
async function readWhole(ctx: Ctx, obj: LogObject, maxBytes: number): Promise<Uint8Array> {
  checkAbort(ctx.signal)
  if (obj.size > maxBytes) {
    throw new MetadataIncompleteError(
      'too-large',
      `${obj.key} is ${Math.ceil(obj.size / MIB)} MiB (limit ${maxBytes / MIB} MiB)`,
    )
  }
  if (!(obj.size > 0)) throw new MetadataIncompleteError('unreadable', `${obj.key} is empty`)
  ctx.counter.getCalls++
  const bytes = await ctx.driver.getObjectRange(ctx.bucket, obj.key, 0, obj.size - 1)
  if (bytes.byteLength !== obj.size) {
    throw new MetadataIncompleteError(
      'unreadable',
      `${obj.key}: got ${bytes.byteLength} of ${obj.size} bytes`,
    )
  }
  return bytes
}

/** JSON.parse that keeps integers of 16+ digits as strings, so 64-bit IDs are not rounded. */
export function parseJsonExactInts(text: string): any {
  return JSON.parse(
    text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gs, (token) =>
      /^-?\d{16,}$/.test(token) ? `"${token}"` : token,
    ),
  )
}

/**
 * Parses an explicit Iceberg sequential metadata version prefix:
 * - `v12.metadata.json`, `v12.gz.metadata.json` -> 12
 * - `00012-<uuid>.metadata.json` (1-6 digits before hyphen) -> 12
 * - `<uuid>.metadata.json` (e.g. `12345678-aaaa-...metadata.json`) -> -1
 */
export function parseIcebergMetaVersion(key: string): number {
  const file = key.split('/').pop() || ''
  const m = /^(?:v(\d+)(?:\.gz)?|(\d{1,6})-[^/]+)\.metadata\.json(?:\.gz)?$/i.exec(file)
  return m ? Number(m[1] ?? m[2]) : -1
}

function normalizeDirPrefix(p: string): string {
  const trimmed = p.replace(/^\/+/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

function escapeSqlBacktick(s: string): string {
  return s.replace(/[\r\n]/g, ' ').replace(/`/g, '``')
}

function escapeSqlSingleQuote(s: string): string {
  return s.replace(/[\r\n]/g, ' ').replace(/'/g, "''")
}

function isoFromMs(val: unknown): string {
  if (val == null || val === '') return ''
  const ms = Number(val)
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return ''
  return new Date(ms).toISOString()
}

function tableIdentity(bucket: string, root: string) {
  return {
    bucket,
    tablePath: root || '/',
    tableName: root.replace(/\/$/, '').split('/').pop() || bucket,
  }
}

function unknownTable(
  format: Format,
  bucket: string,
  root: string,
  reasons: IncompleteReason[],
): LakehouseTableReport {
  return {
    format,
    ...tableIdentity(bucket, root),
    metadataComplete: false,
    incompleteReasons: reasons,
    schema: [],
    partitions: [],
    snapshots: [],
    healthStatus: 'unknown',
    recommendations: [],
    safeSqlCommands: [],
  }
}

// ── Delta Lake ───────────────────────────────────────────────────────────────────────────────

/** Table state from replaying Delta actions, following the protocol's action reconciliation. */
class DeltaState {
  /** Keyed by (path, deletionVector.uniqueId): a DELETE re-adds the same path with a new vector. */
  readonly files = new Map<string, number>()
  schema: LakehouseColumn[] = []
  partitions: string[] = []
  formatVersion = 'Delta'

  private fileKey(action: Record<string, any>): string {
    let path = String(action.path)
    try {
      path = decodeURIComponent(path)
    } catch {
      // keep the raw path
    }
    const dv = action.deletionVector
    if (!dv?.storageType) return path
    const offset = dv.offset == null ? '' : `@${dv.offset}`
    return `${path}\0${dv.storageType}${dv.pathOrInlineDv}${offset}`
  }

  apply(entry: Record<string, any>): void {
    if (entry.sidecar) {
      throw new MetadataIncompleteError('unsupported', 'Delta V2 checkpoint with sidecar files')
    }
    if (entry.protocol) {
      const { minReaderVersion, minWriterVersion, readerFeatures } = entry.protocol
      this.formatVersion = `Delta r${minReaderVersion}/w${minWriterVersion}`
      if (Number(minReaderVersion) > 3) {
        throw new MetadataIncompleteError(
          'unsupported',
          `Delta reader version ${minReaderVersion} is newer than this tool understands`,
        )
      }
      if (Array.isArray(readerFeatures) && readerFeatures.some((f) => /^catalog/i.test(f))) {
        throw new MetadataIncompleteError(
          'unsupported',
          'Catalog-managed Delta table: the newest commits may exist only in the catalog',
        )
      }
    }
    if (entry.metaData) {
      this.partitions = Array.isArray(entry.metaData.partitionColumns)
        ? entry.metaData.partitionColumns.map(String)
        : []
      if (typeof entry.metaData.schemaString === 'string') {
        const parsed = JSON.parse(entry.metaData.schemaString) as {
          fields?: Array<{ name: string; type: unknown; nullable?: boolean }>
        }
        this.schema = (parsed.fields || []).map((f) => ({
          name: f.name,
          type: typeof f.type === 'string' ? f.type : JSON.stringify(f.type),
          nullable: f.nullable !== false,
        }))
      }
    }
    if (entry.remove?.path) this.files.delete(this.fileKey(entry.remove))
    if (entry.add?.path) {
      const size = Number(entry.add.size)
      if (entry.add.size == null || !Number.isFinite(size) || size < 0) {
        throw new MetadataIncompleteError('unreadable', `No size recorded for ${entry.add.path}`)
      }
      this.files.set(this.fileKey(entry.add), size)
    }
  }
}

async function readDeltaCheckpoint(ctx: Ctx, files: LogObject[], state: DeltaState) {
  for (const f of files) {
    const bytes = await readWhole(ctx, f, MAX_DELTA_CHECKPOINT_BYTES)
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer
    const totalRows = Number((await parquetMetadataAsync(ab)).num_rows ?? 0)
    if (totalRows > MAX_DELTA_CHECKPOINT_ROWS) {
      throw new MetadataIncompleteError(
        'too-large',
        `${f.key} has ${totalRows} rows (limit ${MAX_DELTA_CHECKPOINT_ROWS})`,
      )
    }
    const rows = await parquetReadObjects({ file: ab, compressors, rowStart: 0, rowEnd: totalRows })
    if (rows.length !== totalRows) {
      throw new MetadataIncompleteError(
        'unreadable',
        `${f.key}: decoded ${rows.length} of ${totalRows} rows`,
      )
    }
    for (const row of rows) state.apply(row as Record<string, any>)
  }
}

/** Newest checkpoint whose parts are all present. Its file list replaces all earlier commits. */
function newestCheckpoint(
  logObjects: LogObject[],
  logPrefix: string,
): { version: number; files: LogObject[] } | null {
  const groups = new Map<string, { version: number; parts: number; files: LogObject[] }>()
  for (const o of logObjects) {
    const m = /^(\d+)\.checkpoint(?:\.(\d+)\.(\d+))?\.parquet$/.exec(o.key.slice(logPrefix.length))
    if (!m) continue
    const parts = m[3] ? Number(m[3]) : 1
    const id = `${Number(m[1])}/${m[3] ? parts : 'single'}`
    const group = groups.get(id) || { version: Number(m[1]), parts, files: [] }
    group.files.push(o)
    groups.set(id, group)
  }
  const complete = [...groups.values()].filter((g) => g.files.length === g.parts)
  return complete.sort((a, b) => b.version - a.version)[0] ?? null
}

async function inspectDelta(ctx: Ctx, root: string): Promise<LakehouseTableReport | null> {
  const logPrefix = `${root}_delta_log/`
  const log = await listAll(ctx, logPrefix)
  if (log.truncated) {
    throw new MetadataIncompleteError(
      'listing-truncated',
      `${logPrefix} has more than ${log.objects.length} entries`,
    )
  }
  const commits = log.objects
    .filter((o) => /^\d+\.json$/.test(o.key.slice(logPrefix.length)))
    .map((o) => ({ ...o, version: Number.parseInt(o.key.slice(logPrefix.length), 10) }))
    .sort((a, b) => a.version - b.version)
  const hasCheckpointFiles = log.objects.some((o) => o.key.includes('.checkpoint.'))
  if (commits.length === 0 && !hasCheckpointFiles) return null

  const reasons: IncompleteReason[] = []
  const snapshots: LakehouseSnapshot[] = []
  let state = new DeltaState()
  let base: number | null = null

  const checkpoint = newestCheckpoint(log.objects, logPrefix)
  if (checkpoint) {
    try {
      await readDeltaCheckpoint(ctx, checkpoint.files, state)
      base = checkpoint.version
      snapshots.push({
        id: `v${checkpoint.version}`,
        timestamp: checkpoint.files[0]?.lastModified || '',
        operation: 'CHECKPOINT',
        summary: `${state.files.size} active file(s) at checkpoint`,
      })
    } catch (err) {
      checkAbort(ctx.signal)
      reasons.push(toReason(err, checkpoint.files[0]!.key))
      state = new DeltaState()
    }
  }
  // Without a usable checkpoint, the full history from version 0 is just as good.
  if (base === null && commits[0]?.version === 0) base = -1

  let replay = commits.filter((c) => c.version > (base ?? -1))
  const start = base
  const gapless = start !== null && replay.every((c, i) => c.version === start + 1 + i)
  const replayBytes = replay.reduce((s, c) => s + c.size, 0)
  if (
    gapless &&
    replay.length <= MAX_DELTA_REPLAY_COMMITS &&
    replayBytes <= MAX_DELTA_REPLAY_BYTES
  ) {
    reasons.length = 0
  } else {
    if (gapless) {
      reasons.push({
        code: 'too-large',
        detail: `${replay.length} commits (${Math.ceil(replayBytes / MIB)} MiB) to replay since the last readable checkpoint`,
      })
    } else if (reasons.length === 0) {
      reasons.push(
        hasCheckpointFiles && !checkpoint
          ? { code: 'unsupported', detail: 'Only Delta V2 or incomplete checkpoints were found' }
          : { code: 'history-gap', detail: 'Commits are missing from _delta_log/' },
      )
    }
    // Only for the schema and recent history shown next to the "incomplete" notice.
    replay = replay.slice(-50)
    if (replay.reduce((s, c) => s + c.size, 0) > MAX_DELTA_REPLAY_BYTES) replay = []
  }

  const texts = await mapConcurrent(
    replay,
    COMMIT_FETCH_CONCURRENCY,
    async (c): Promise<string | IncompleteReason> => {
      try {
        return Buffer.from(await readWhole(ctx, c, MAX_DELTA_REPLAY_BYTES)).toString('utf8')
      } catch (err) {
        return toReason(err, c.key)
      }
    },
    ctx.signal,
  )
  checkAbort(ctx.signal)

  for (const [i, commit] of replay.entries()) {
    const text = texts[i]!
    if (typeof text !== 'string') {
      reasons.push(text)
      continue
    }
    let added = 0
    let removed = 0
    let info: Record<string, any> = {}
    try {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        const entry = JSON.parse(line) as Record<string, any>
        if (entry.commitInfo) info = entry.commitInfo
        if (entry.add?.path) added++
        if (entry.remove?.path) removed++
        state.apply(entry)
      }
    } catch (err) {
      reasons.push(toReason(err, commit.key))
      continue
    }
    snapshots.push({
      id: `v${commit.version}`,
      timestamp: isoFromMs(info.inCommitTimestamp ?? info.timestamp) || commit.lastModified || '',
      operation: typeof info.operation === 'string' && info.operation ? info.operation : 'COMMIT',
      summary: `+${added} file(s), -${removed} file(s)`,
    })
  }

  const report: LakehouseTableReport = {
    ...unknownTable('delta', ctx.bucket, root, reasons),
    formatVersion: state.formatVersion,
    schema: state.schema,
    partitions: state.partitions,
    snapshots: snapshots.slice(-50).reverse(),
  }
  if (reasons.length > 0) return report

  const sizes = [...state.files.values()]
  const smallFiles = sizes.filter((s) => s < SMALL_FILE_BYTES).length
  const recs: string[] = []
  // Few small files are normal: every write makes some.
  const needsCompaction = smallFiles > 2 && smallFiles / sizes.length >= 0.5
  if (needsCompaction) {
    recs.push(
      `${smallFiles}/${sizes.length} active files are < 32 MiB — schedule OPTIMIZE compaction to reduce List/Get request costs and speed up scans.`,
    )
  }
  if (recs.length === 0) recs.push('Delta table metadata and file layout look healthy.')
  const scheme =
    ctx.driver.provider === 'oss'
      ? 'oss'
      : ctx.driver.provider === 'cos'
        ? 'cos'
        : ctx.driver.provider === 'bos'
          ? 'bos'
          : 's3'
  const location = escapeSqlBacktick(`${scheme}://${ctx.bucket}/${root.replace(/\/$/, '')}`)
  return {
    ...report,
    metadataComplete: true,
    activeDataFiles: sizes.length,
    activeBytes: sizes.reduce((s, n) => s + n, 0),
    smallFilesUnder32MiB: smallFiles,
    healthStatus: needsCompaction ? 'needs-compaction' : 'healthy',
    recommendations: recs,
    safeSqlCommands: [
      `OPTIMIZE delta.\`${location}\`;`,
      `VACUUM delta.\`${location}\` RETAIN 168 HOURS DRY RUN;`,
    ],
  }
}

// ── Apache Iceberg ───────────────────────────────────────────────────────────────────────────

async function readIcebergMetadata(ctx: Ctx, obj: LogObject): Promise<Record<string, any>> {
  let bytes = await readWhole(ctx, obj, MAX_ICEBERG_METADATA_BYTES)
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = gunzipSync(bytes, { maxOutputLength: 4 * MAX_ICEBERG_METADATA_BYTES })
  }
  const json = parseJsonExactInts(Buffer.from(bytes).toString('utf8'))
  if (!json || typeof json !== 'object') throw new Error('not a JSON object')
  return json
}

/** Hadoop-catalog tables: `version-hint.text` may lag, so walk up from it to the newest version. */
async function latestFromVersionHint(ctx: Ctx, metaPrefix: string): Promise<LogObject | null> {
  try {
    ctx.counter.getCalls++
    const raw = await ctx.driver.getObjectRange(ctx.bucket, `${metaPrefix}version-hint.text`, 0, 63)
    const hint = Buffer.from(raw).toString('utf8').trim()
    if (!/^\d+$/.test(hint)) return null
    let latest: LogObject | null = null
    for (let step = 0; step < 20; step++) {
      checkAbort(ctx.signal)
      const base = `${metaPrefix}v${Number(hint) + step}.metadata.json`
      let found: LogObject | null = null
      for (const key of [base, `${base}.gz`]) {
        ctx.counter.getCalls++
        try {
          const st = await ctx.driver.statObject(ctx.bucket, key)
          found = { key, size: st.size, lastModified: st.lastModified }
          break
        } catch (err) {
          if (!isNotFound(err)) return null
        }
      }
      if (!found) return latest
      latest = found
    }
    return latest
  } catch {
    checkAbort(ctx.signal)
  }
  return null
}

async function inspectIceberg(ctx: Ctx, root: string): Promise<LakehouseTableReport | null> {
  const metaPrefix = `${root}metadata/`
  const listing = await listAll(ctx, metaPrefix)
  const metaFiles = listing.objects.filter((o) => /\.metadata\.json(\.gz)?$/i.test(o.key))

  const reasons: IncompleteReason[] = []
  let parsed: Record<string, any> | null = null
  if (listing.truncated) {
    const latest = await latestFromVersionHint(ctx, metaPrefix)
    if (!latest) {
      if (metaFiles.length === 0 && !listing.objects.some((o) => o.key.endsWith('.avro'))) {
        ctx.undecided = true
        return null
      }
      throw new MetadataIncompleteError(
        'listing-truncated',
        `${metaPrefix} has more than ${listing.objects.length} entries, so the newest metadata file is not known`,
      )
    }
    parsed = await readIcebergMetadata(ctx, latest)
  } else {
    if (metaFiles.length === 0) return null
    const topVersion = metaFiles.reduce((m, f) => Math.max(m, parseIcebergMetaVersion(f.key)), -1)
    const newest = metaFiles
      .filter((f) => parseIcebergMetaVersion(f.key) === topVersion)
      .sort((a, b) => (b.lastModified || '').localeCompare(a.lastModified || ''))
    if (newest.length === 1) {
      parsed = await readIcebergMetadata(ctx, newest[0]!)
    } else {
      reasons.push({
        code: 'ambiguous-latest',
        detail: `${newest.length} metadata files could be the current one; only the catalog knows which`,
      })
      for (const cand of newest.slice(0, 5)) {
        try {
          const json = await readIcebergMetadata(ctx, cand)
          if (
            !parsed ||
            Number(json['last-updated-ms'] || 0) > Number(parsed['last-updated-ms'] || 0)
          ) {
            parsed = json
          }
        } catch (err) {
          checkAbort(ctx.signal)
          reasons.push(toReason(err, cand.key))
        }
      }
      if (!parsed) return unknownTable('iceberg', ctx.bucket, root, reasons)
    }
  }

  const list = (v: unknown): any[] => (Array.isArray(v) ? v : [])
  const schemas = list(parsed.schemas)
  const curSchema =
    schemas.find((s) => s['schema-id'] === parsed['current-schema-id']) ||
    schemas[schemas.length - 1] ||
    parsed.schema ||
    {}
  const specs = list(parsed['partition-specs'])
  const curSpec =
    specs.find((s) => s['spec-id'] === parsed['default-spec-id']) || specs[specs.length - 1] || {}

  const rawSnaps = list(parsed.snapshots)
  const snapshots: LakehouseSnapshot[] = rawSnaps
    .map((s) => ({
      id: String(s['snapshot-id']),
      timestamp: isoFromMs(s['timestamp-ms']),
      operation: String(s.summary?.operation || 'unknown').toUpperCase(),
      summary: s.summary?.['total-records']
        ? `${s.summary['total-data-files'] ?? '?'} files · ${s.summary['total-records']} rows`
        : JSON.stringify(s.summary || {}),
    }))
    .reverse()

  const currentId = parsed['current-snapshot-id']
  const isEmptyTable =
    currentId === null || Number(currentId) === -1 || (currentId === undefined && !rawSnaps.length)
  let files: number | undefined
  let bytes: number | undefined
  if (isEmptyTable) {
    files = 0
    bytes = 0
  } else {
    const current = rawSnaps.find((s) => String(s['snapshot-id']) === String(currentId))
    const total = (name: string) => {
      const v = String(current?.summary?.[name] ?? '')
      return /^\d+$/.test(v) ? Number(v) : undefined
    }
    files = total('total-data-files')
    bytes = total('total-files-size')
    if (files === undefined || bytes === undefined) {
      reasons.push({
        code: 'no-totals',
        detail: current
          ? 'The current snapshot does not record its file totals'
          : 'The current snapshot is missing from the table metadata',
      })
    }
  }

  const report: LakehouseTableReport = {
    ...unknownTable('iceberg', ctx.bucket, root, reasons),
    formatVersion: `Iceberg v${parsed['format-version'] ?? '?'}`,
    schema: list(curSchema.fields).map((f) => ({
      name: String(f.name || ''),
      type: typeof f.type === 'string' ? f.type : JSON.stringify(f.type),
      nullable: !f.required,
    })),
    partitions: list(curSpec.fields).map((f) => `${f.name} (${f.transform})`),
    snapshots,
  }
  if (reasons.length > 0 || files === undefined || bytes === undefined) return report

  const needsCompaction = files > 2 && bytes / files < SMALL_FILE_BYTES
  const recs: string[] = []
  if (snapshots.length > 10) {
    recs.push(
      `Table has ${snapshots.length} retained snapshots — schedule expire_snapshots to bound metadata bloat.`,
    )
  }
  if (needsCompaction) {
    recs.push(
      `Average active file size is under 32 MiB across ${files.toLocaleString()} files — consider Iceberg rewrite_data_files compaction.`,
    )
  }
  if (recs.length === 0) recs.push('Iceberg metadata and snapshot history look healthy.')
  const table = escapeSqlSingleQuote(report.tableName)
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 19)
  return {
    ...report,
    metadataComplete: true,
    activeDataFiles: files,
    activeBytes: bytes,
    healthStatus: needsCompaction ? 'needs-compaction' : 'healthy',
    recommendations: recs,
    safeSqlCommands: [
      `CALL system.rewrite_data_files(table => '${table}');`,
      `CALL system.expire_snapshots(table => '${table}', older_than => TIMESTAMP '${weekAgo}');`,
      `CALL system.remove_orphan_files(table => '${table}', dry_run => true);`,
    ],
  }
}

// ── Discovery ────────────────────────────────────────────────────────────────────────────────

const MARKERS: Record<string, Format> = {
  '_delta_log/': 'delta',
  'metadata/': 'iceberg',
  '_versions/': 'lance',
}

/** Folders that never contain tables. */
const SKIP_FOLDERS = new Set([
  '_inventory/',
  '_deletions/',
  '_indices/',
  '_transactions/',
  '_refs/',
  '_blobs/',
])

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, n))
}

/** Table root for a metadata object key, e.g. `a/t/_delta_log/000.json` -> delta at `a/t/`. */
function tableFromMetadataKey(key: string): { format: Format; root: string } | null {
  const m =
    /^((?:.*\/)?)(?:(_delta_log)\/[^/]*(?:\.json|\.checkpoint\.[^/]*)|(metadata)\/[^/]+\.metadata\.json(?:\.gz)?|(_versions)\/\d+\.manifest)$/i.exec(
      key,
    )
  if (!m) return null
  return { root: m[1] || '', format: m[2] ? 'delta' : m[3] ? 'iceberg' : 'lance' }
}

export async function inspectCloudLakehouseDetailed(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
  opts?: LakehouseInspectOptions,
): Promise<LakehouseInspectionResult> {
  const startedAt = Date.now()
  const maxDepth = clampInt(opts?.maxDepth, 3, 1, 5)
  const maxDirLists = clampInt(opts?.maxListCalls, 40, 5, 120)
  const signal = opts?.signal
  const ctx: Ctx = {
    driver,
    bucket,
    signal,
    counter: { listCalls: 0, getCalls: 0 },
    undecided: false,
  }
  const inspected = new Map<string, LakehouseTableReport | null>()

  /** Returns whether `root` really is a table of this format. A table that fails to read still is. */
  const inspectTable = async (format: Format, root: string): Promise<boolean> => {
    const id = `${format}\0${root}`
    if (!inspected.has(id)) {
      let report: LakehouseTableReport | null
      try {
        report =
          format === 'delta'
            ? await inspectDelta(ctx, root)
            : format === 'iceberg'
              ? await inspectIceberg(ctx, root)
              : await inspectCloudLanceTable(driver, bucket, root, { counter: ctx.counter, signal })
      } catch (err) {
        checkAbort(signal)
        report = unknownTable(format, bucket, root, [toReason(err, root || bucket)])
      }
      inspected.set(id, report)
    }
    return inspected.get(id) !== null
  }

  let scanTruncated = false
  let scannedDirs = 0
  let dirLists = 0
  const startDir = normalizeDirPrefix(prefix)
  const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }]
  const visited = new Set<string>([startDir])

  // The user may already be inside a table's metadata folder.
  for (const [marker, format] of Object.entries(MARKERS)) {
    if (startDir !== marker && !startDir.endsWith(`/${marker}`)) continue
    if (await inspectTable(format, startDir.slice(0, -marker.length))) queue.length = 0
  }

  while (queue.length > 0) {
    checkAbort(signal)
    if (dirLists >= maxDirLists) {
      scanTruncated = true
      break
    }
    const { dir, depth } = queue.shift()!
    scannedDirs++
    const childFolders: string[] = []
    let isTable = false
    let cursor: string | undefined

    for (let page = 1; ; page++) {
      checkAbort(signal)
      dirLists++
      ctx.counter.listCalls++
      const res = await driver.listObjects(bucket, {
        prefix: dir,
        delimiter: '/',
        cursor,
        maxKeys: 1000,
      })
      for (const f of res.folders) {
        const folder = f.key.endsWith('/') ? f.key : `${f.key}/`
        const name = folder.slice(dir.length)
        if (SKIP_FOLDERS.has(name)) continue
        // Any folder may be called "metadata": it is a table only if the files inside say so.
        if (MARKERS[name] && (await inspectTable(MARKERS[name], dir))) isTable = true
        else childFolders.push(folder)
      }
      for (const o of res.objects) {
        const found = o.isFolder ? null : tableFromMetadataKey(o.key)
        if (found) await inspectTable(found.format, found.root)
      }
      if (!res.truncated) break
      if (!res.nextCursor || page >= 2 || dirLists >= maxDirLists) {
        scanTruncated = true
        break
      }
      cursor = res.nextCursor
    }

    // Do not walk the data partitions of a table.
    if (isTable || childFolders.length === 0) continue
    if (depth >= maxDepth) {
      scanTruncated = true
      continue
    }
    const looksLikeLake = (k: string) =>
      /\.lance\/$|warehouse\/|tables?\/|lake|delta|iceberg/i.test(k) ? 0 : 1
    childFolders.sort((a, b) => looksLikeLake(a) - looksLikeLake(b) || a.localeCompare(b))
    for (const child of childFolders) {
      if (visited.has(child)) continue
      visited.add(child)
      queue.push({ dir: child, depth: depth + 1 })
    }
  }

  const order: Format[] = ['delta', 'iceberg', 'lance']
  return {
    tables: [...inspected.values()]
      .filter((t) => t !== null)
      .sort((a, b) => order.indexOf(a.format) - order.indexOf(b.format)),
    apiCost: {
      listCalls: ctx.counter.listCalls,
      getCalls: ctx.counter.getCalls,
      elapsedMs: Date.now() - startedAt,
      estimatedUsd: estimateApiUsd(ctx.counter.listCalls, ctx.counter.getCalls),
    },
    scannedDirs,
    scanTruncated: scanTruncated || ctx.undecided,
  }
}
