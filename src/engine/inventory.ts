/**
 * Offline Bucket Inventory Analyzer (AWS S3 Inventory / Aliyun OSS Inventory / Tencent COS Inventory).
 *
 * Enables ZERO full-bucket LIST analytics on 10M–1B+ object buckets by streaming
 * Inventory `manifest.json` + `.csv.gz` / `.csv` / `.parquet` data files directly
 * into the same streaming O(1) `SpaceAggregator` used by Space Lens.
 */
import { createInterface } from 'node:readline'
import { type Readable, Transform } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import { isNotFound } from '../drivers/errors.js'
import type { ObjectEntry, StorageDriver } from '../drivers/types.js'
import {
  type DiscoveredInventoryRef,
  estimateSpaceApiUsd,
  SpaceAggregator,
  type SpaceAnalyticsReport,
} from './analytics.js'

const COMMON_INVENTORY_PREFIXES = [
  '_inventory/',
  'inventory/',
  's3-inventory/',
  'oss-inventory/',
  'cos-inventory/',
]

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const MAX_INVENTORY_FILES = 12
const MAX_PROBE_PAGES = 20
const MAX_PARQUET_FILE_BYTES = 64 * 1024 * 1024
const PARQUET_ROW_BATCH = 50_000
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024 // 256 MiB gunzip/stream cap (prevents gzip bomb OOM)
const MAX_LINE_BYTES = 1024 * 1024 // 1 MiB single-line cap (prevents newline-free OOM)
const DEFAULT_MAX_ROWS = 500_000

/** Thrown for malformed or unsupported user-supplied inventory manifests/files (maps to HTTP 400). */
export class InventoryValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InventoryValidationError'
  }
}

function createBoundedLineGuard(maxTotalBytes: number, maxLineBytes: number): Transform {
  let totalBytes = 0
  let currentLineBytes = 0
  return new Transform({
    transform(chunk: Buffer | string, _enc, cb) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      totalBytes += buf.length
      if (totalBytes > maxTotalBytes) {
        cb(
          new InventoryValidationError(
            `Inventory file exceeded maximum decompressed size limit (${Math.round(maxTotalBytes / (1024 * 1024))} MiB).`,
          ),
        )
        return
      }
      let offset = 0
      while (offset < buf.length) {
        const nlIdx = buf.indexOf(0x0a, offset)
        if (nlIdx === -1) {
          currentLineBytes += buf.length - offset
          if (currentLineBytes > maxLineBytes) {
            cb(
              new InventoryValidationError(
                `Inventory CSV line exceeded maximum allowed length (${Math.round(maxLineBytes / 1024)} KiB).`,
              ),
            )
            return
          }
          break
        }
        currentLineBytes += nlIdx - offset
        if (currentLineBytes > maxLineBytes) {
          cb(
            new InventoryValidationError(
              `Inventory CSV line exceeded maximum allowed length (${Math.round(maxLineBytes / 1024)} KiB).`,
            ),
          )
          return
        }
        currentLineBytes = 0
        offset = nlIdx + 1
      }
      cb(null, buf)
    },
  })
}

/**
 * Discovers offline inventory `manifest.json` files via:
 * 1. Native bucket inventory configuration (`driver.listBucketInventories`, e.g. AWS S3)
 * 2. Lightweight delimiter probes on standard inventory prefixes (`_inventory/`, `inventory/`, etc.)
 */
export async function discoverBucketInventories(
  driver: StorageDriver,
  bucket: string,
  signal?: AbortSignal,
  /** Filled with the places that could not be read, so "none found" is not mistaken for "none". */
  problems: string[] = [],
): Promise<DiscoveredInventoryRef[]> {
  const unreadable = (what: string, err: unknown) => {
    if (isNotFound(err)) return
    problems.push(`${what} could not be read: ${err instanceof Error ? err.message : String(err)}`)
  }
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Scan aborted')
  }
  const found: DiscoveredInventoryRef[] = []
  const seen = new Set<string>()

  const pushRef = (ref: DiscoveredInventoryRef) => {
    const id = `${ref.bucket}\0${ref.manifestKey}`
    if (seen.has(id)) return
    seen.add(id)
    found.push(ref)
  }

  const probePrefixForManifests = async (
    targetBucket: string,
    prefix: string,
    source: 'bucket-config' | 'prefix-probe',
    configId?: string,
    formatHint?: string,
  ): Promise<number> => {
    checkAbort()
    let added = 0
    try {
      const all: ObjectEntry[] = []
      let cursor: string | undefined
      let pages = 0
      do {
        checkAbort()
        const page = await driver.listObjects(targetBucket, {
          prefix,
          delimiter: '',
          cursor,
          maxKeys: 1000,
        })
        all.push(
          ...page.objects.filter((o) => !o.isFolder && /(?:^|\/)manifest\.json$/i.test(o.key)),
        )
        cursor = page.truncated ? page.nextCursor : undefined
      } while (cursor && ++pages < MAX_PROBE_PAGES)
      if (cursor) {
        problems.push(
          `${targetBucket}/${prefix} holds many objects and was not read to the end, so a newer inventory may exist.`,
        )
      }
      const manifests = all.sort((a, b) => {
        const ta = a.lastModified ? Date.parse(a.lastModified) : 0
        const tb = b.lastModified ? Date.parse(b.lastModified) : 0
        if (ta !== tb) return tb - ta
        return b.key.localeCompare(a.key)
      })
      for (const m of manifests.slice(0, 3)) {
        const segs = m.key.split('/')
        const derivedId =
          configId || (segs.length >= 2 ? segs[segs.length - 2]! : 'inventory-manifest')
        const before = found.length
        pushRef({
          id: derivedId,
          bucket: targetBucket,
          manifestKey: m.key,
          format: formatHint,
          source,
        })
        if (found.length > before) added++
      }
    } catch (err) {
      unreadable(`${targetBucket}/${prefix}`, err)
    }
    return added
  }

  // AWS S3 Inventory layout: `{destPrefix}{sourceBucket}/{configId}/{YYYY-MM-DDTHH-MMZ}/manifest.json`
  const probeAwsDateFolders = async (
    targetBucket: string,
    basePrefix: string,
    configId: string,
    formatHint?: string,
  ): Promise<number> => {
    checkAbort()
    let added = 0
    try {
      const dateFolders: string[] = []
      let cursor: string | undefined
      for (let p = 0; p < 3; p++) {
        checkAbort()
        const page = await driver.listObjects(targetBucket, {
          prefix: basePrefix,
          delimiter: '/',
          cursor,
          maxKeys: 1000,
        })
        for (const f of page.folders) {
          const fKey = f.key.endsWith('/') ? f.key : `${f.key}/`
          const rel = fKey.slice(basePrefix.length).replace(/\/$/, '')
          // Skip `data/`, `hive/`, `symlink.txt`, keep ISO date folders (`2026-12-28T01-00Z`)
          if (/^\d{4}-\d{2}-\d{2}/.test(rel)) dateFolders.push(fKey)
        }
        if (!page.truncated || !page.nextCursor) break
        cursor = page.nextCursor
      }
      dateFolders.sort((a, b) => b.localeCompare(a))
      for (const df of dateFolders.slice(0, 3)) {
        checkAbort()
        const manifestKey = `${df}manifest.json`
        try {
          await driver.statObject(targetBucket, manifestKey)
          const before = found.length
          pushRef({
            id: configId,
            bucket: targetBucket,
            manifestKey,
            format: formatHint,
            source: 'bucket-config',
          })
          if (found.length > before) added++
        } catch (err) {
          // The newest folder may have no finished manifest yet.
          unreadable(`${targetBucket}/${manifestKey}`, err)
        }
      }
    } catch (err) {
      unreadable(`Inventory bucket ${targetBucket}`, err)
    }
    return added
  }

  // 1. Native bucket inventory configuration (e.g. AWS S3)
  if (typeof driver.listBucketInventories === 'function') {
    const configs = await driver.listBucketInventories(bucket).catch((err) => {
      unreadable('The inventory settings of the bucket', err)
      return []
    })
    for (const cfg of configs.slice(0, 4)) {
      if (cfg.enabled === false) continue
      const normDestPrefix = cfg.destinationPrefix
        ? cfg.destinationPrefix.endsWith('/')
          ? cfg.destinationPrefix
          : `${cfg.destinationPrefix}/`
        : ''
      const awsLayoutPrefix = `${normDestPrefix}${bucket}/${cfg.id}/`
      const hits = await probeAwsDateFolders(
        cfg.destinationBucket,
        awsLayoutPrefix,
        cfg.id,
        cfg.format,
      )
      if (hits === 0) {
        await probePrefixForManifests(
          cfg.destinationBucket,
          cfg.destinationPrefix,
          'bucket-config',
          cfg.id,
          cfg.format,
        )
      }
    }
  }

  // 2. Quick probe on standard top-level prefixes (only checks folders that actually exist at root!)
  try {
    checkAbort()
    const rootPage = await driver.listObjects(bucket, {
      prefix: '',
      delimiter: '/',
      maxKeys: 1000,
    })
    const existingFolders = new Set(
      rootPage.folders.map((f) => (f.key.endsWith('/') ? f.key : `${f.key}/`)),
    )
    for (const p of COMMON_INVENTORY_PREFIXES) {
      if (existingFolders.has(p)) {
        await probePrefixForManifests(bucket, p, 'prefix-probe')
      }
    }
  } catch (err) {
    unreadable(bucket, err)
  }

  return found
}

interface ParsedInventoryManifest {
  sourceBucket?: string
  format: 'CSV' | 'PARQUET' | 'ORC'
  columns: string[]
  files: Array<{ key: string; size?: number }>
}

function parseInventoryManifestJson(raw: string): ParsedInventoryManifest {
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(raw)
  } catch {
    throw new InventoryValidationError('Inventory manifest is not valid JSON.')
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new InventoryValidationError('Inventory manifest must be a JSON object.')
  }
  const json = parsedRaw as Record<string, unknown>
  const fmtRaw = String(json.fileFormat || json.format || 'CSV').toUpperCase()
  const format: 'CSV' | 'PARQUET' | 'ORC' = fmtRaw.includes('PARQUET')
    ? 'PARQUET'
    : fmtRaw.includes('ORC')
      ? 'ORC'
      : 'CSV'

  const schemaStr = String(json.fileSchema || json.schema || '')
  const columns = schemaStr
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const rawFiles = Array.isArray(json.files)
    ? (json.files as Array<Record<string, unknown>>)
    : Array.isArray(json.fileLocations)
      ? (json.fileLocations as Array<Record<string, unknown>>)
      : []

  const files = rawFiles
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({
      key: String(f.key || f.Key || '').replace(/^\/+/, ''),
      size: typeof f.size === 'number' ? f.size : Number(f.size || 0) || undefined,
    }))
    .filter((f) => Boolean(f.key))

  return {
    sourceBucket: typeof json.sourceBucket === 'string' ? json.sourceBucket : undefined,
    format,
    columns,
    files,
  }
}

/** RFC 4180 CSV single-line parser supporting quoted fields with commas and `""` escapes. */
function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true
    } else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

function safeDecodeInventoryKey(raw: string): string {
  // CSV inventories URL-encode keys (space -> `+` or `%20`, literal `+` -> `%2B`). Parquet does not.
  if (!raw.includes('%') && !raw.includes('+')) return raw
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '))
  } catch {
    return raw
  }
}

function normalizeColName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function resolveColumnMap(columns: string[]): {
  keyIdx: number
  sizeIdx: number
  classIdx: number
  lastModIdx: number
  isLatestIdx: number
  isDeleteMarkerIdx: number
} {
  const norm = columns.map(normalizeColName)
  const find = (...candidates: string[]) => norm.findIndex((c) => candidates.includes(c))
  const keyIdx = find('key', 'objectkey', 'object', 'name', 'path')
  const sizeIdx = find('size', 'objectsize', 'bytes', 'contentlength')
  const classIdx = find('storageclass', 'class', 'tier')
  const lastModIdx = find('lastmodifieddate', 'lastmodified', 'mtime', 'modifiedat')
  const isLatestIdx = find('islatest', 'latest')
  const isDeleteMarkerIdx = find('isdeletemarker', 'deletemarker')
  if (keyIdx < 0 || sizeIdx < 0) {
    throw new InventoryValidationError(
      `Inventory has no ${keyIdx < 0 ? 'Key' : 'Size'} column, so space use cannot be computed. Add it to the inventory configuration.`,
    )
  }
  return {
    keyIdx,
    sizeIdx,
    classIdx,
    lastModIdx,
    isLatestIdx,
    isDeleteMarkerIdx,
  }
}

/** A live row without a valid size means the columns are not what we think: stop, do not count 0. */
function parseSizeField(v: unknown, row: number): number {
  const text = String(v ?? '').trim()
  if (!/^\d+$/.test(text)) {
    throw new InventoryValidationError(
      `Inventory row ${row} has no valid size ("${text.slice(0, 40)}"). If this file has no header, open its manifest.json instead so the columns are known.`,
    )
  }
  return Number(text)
}

function parseBoolField(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const low = v.trim().toLowerCase()
    if (low === 'true' || low === '1' || low === 'yes') return true
    if (low === 'false' || low === '0' || low === 'no') return false
  }
  return fallback
}

export interface AnalyzeInventoryOptions {
  /** Bucket containing the inventory manifest/data files (defaults to `bucket`). */
  inventoryBucket?: string
  /** Optional prefix filter applied to inventory keys. */
  prefix?: string
  maxRows?: number
  maxFiles?: number
  signal?: AbortSignal
}

/**
 * Streams an offline S3/OSS/COS Inventory manifest (`manifest.json`) or direct
 * `.csv` / `.csv.gz` / `.parquet` inventory file into a full `SpaceAnalyticsReport`
 * with ZERO full-bucket LIST calls!
 */
export async function analyzeBucketInventory(
  driver: StorageDriver,
  bucket: string,
  manifestOrFileKey: string,
  opts?: AnalyzeInventoryOptions,
): Promise<SpaceAnalyticsReport> {
  const startedAt = Date.now()
  const invBucket = opts?.inventoryBucket || bucket
  const prefix = opts?.prefix ?? ''
  const rawMaxRows = opts?.maxRows
  const parsedMaxRows =
    typeof rawMaxRows === 'number' && Number.isFinite(rawMaxRows) ? Math.trunc(rawMaxRows) : 0
  const maxRows = Math.min(
    2_000_000,
    Math.max(1, parsedMaxRows >= 1 ? parsedMaxRows : DEFAULT_MAX_ROWS),
  )
  const rawMaxFiles = opts?.maxFiles
  const parsedMaxFiles =
    typeof rawMaxFiles === 'number' && Number.isFinite(rawMaxFiles) ? Math.trunc(rawMaxFiles) : 0
  const maxFiles = Math.min(
    50,
    Math.max(1, parsedMaxFiles >= 1 ? parsedMaxFiles : MAX_INVENTORY_FILES),
  )
  const signal = opts?.signal
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Scan aborted')
  }

  let getCalls = 0
  const keyClean = manifestOrFileKey.replace(/^\/+/, '')
  if (!keyClean) {
    throw new InventoryValidationError('Inventory key is required.')
  }
  let format: 'CSV' | 'PARQUET' | 'ORC' = 'CSV'
  let columns: string[] = []
  let files: Array<{ key: string; size?: number }> = []

  if (keyClean.toLowerCase().endsWith('.json')) {
    checkAbort()
    getCalls++
    const rawBytes = await driver.getObjectRange(invBucket, keyClean, 0, MAX_MANIFEST_BYTES - 1)
    const parsed = parseInventoryManifestJson(Buffer.from(rawBytes).toString('utf8'))
    // One bucket often collects the inventories of several others.
    const source = parsed.sourceBucket?.split(':').at(-1)
    if (source && source !== bucket) {
      throw new InventoryValidationError(
        `This inventory describes the bucket "${source}", not "${bucket}". Open "${source}" to analyze it.`,
      )
    }
    format = parsed.format
    columns = parsed.columns
    files = parsed.files
    if (format === 'ORC') {
      throw new InventoryValidationError(
        'ORC inventory format is not supported directly; configure CSV or Parquet inventory output.',
      )
    }
    if (files.length === 0) {
      throw new InventoryValidationError(`Inventory manifest ${keyClean} lists 0 data files.`)
    }
  } else if (keyClean.toLowerCase().endsWith('.orc')) {
    throw new InventoryValidationError(
      'ORC inventory format is not supported directly; configure CSV or Parquet inventory output.',
    )
  } else if (keyClean.toLowerCase().endsWith('.parquet')) {
    format = 'PARQUET'
    files = [{ key: keyClean }]
  } else {
    format = 'CSV'
    files = [{ key: keyClean }]
  }

  const agg = new SpaceAggregator(bucket, prefix, driver.provider)
  let rowsProcessed = 0
  let filesProcessed = 0
  let truncated = false
  let allFilesHaveVersions = true

  const ingestRecord = (rec: {
    key: string
    size: number
    storageClass?: string
    lastModified?: string
    isLatest: boolean
    isDeleteMarker: boolean
  }) => {
    if (!rec.key) return
    if (prefix && !rec.key.startsWith(prefix)) return
    if (rec.isDeleteMarker) {
      agg.addDeleteMarker()
      return
    }
    if (!rec.isLatest) {
      agg.addNoncurrentVersion(rec.size, rec.storageClass)
      return
    }
    agg.addObject(rec.key, rec.size, rec.storageClass, rec.lastModified)
  }

  const filesToProcess = files.slice(0, maxFiles)
  if (files.length > filesToProcess.length) truncated = true

  for (const file of filesToProcess) {
    checkAbort()
    if (rowsProcessed >= maxRows) {
      truncated = true
      break
    }

    if (file.key.toLowerCase().endsWith('.orc')) {
      throw new InventoryValidationError(
        'ORC inventory format is not supported directly; configure CSV or Parquet inventory output.',
      )
    }

    if (format === 'PARQUET' || file.key.toLowerCase().endsWith('.parquet')) {
      let st: { size: number }
      if (file.size) {
        st = { size: file.size }
      } else {
        getCalls++
        st = await driver.statObject(invBucket, file.key)
      }
      if (st.size <= 0 || st.size > MAX_PARQUET_FILE_BYTES) {
        truncated = true
        continue
      }
      getCalls++
      const bytes = await driver.getObjectRange(invBucket, file.key, 0, st.size - 1)
      const ab = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer
      const meta = await parquetMetadataAsync(ab)
      const colNames = meta.schema.filter((c) => !c.num_children).map((c) => c.name)
      const cm = resolveColumnMap(colNames)
      if (cm.isLatestIdx < 0) allFilesHaveVersions = false
      const cell = (row: Record<string, unknown>, idx: number) =>
        idx >= 0 ? row[colNames[idx]!] : undefined
      const totalFileRows = Number(meta.num_rows ?? 0)
      const budgetLeft = maxRows - rowsProcessed
      const toRead = Math.min(totalFileRows, budgetLeft)
      if (totalFileRows > budgetLeft) truncated = true

      // Read Parquet rows in bounded 50k batches to keep peak heap flat and remain abortable
      for (let rowStart = 0; rowStart < toRead; rowStart += PARQUET_ROW_BATCH) {
        checkAbort()
        const rowEnd = Math.min(toRead, rowStart + PARQUET_ROW_BATCH)
        const rows = (await parquetReadObjects({
          file: ab,
          compressors,
          rowStart,
          rowEnd,
        })) as Array<Record<string, unknown>>

        for (const row of rows) {
          const lmVal = cell(row, cm.lastModIdx)
          const scVal = cell(row, cm.classIdx)
          const isDeleteMarker = parseBoolField(cell(row, cm.isDeleteMarkerIdx), false)
          ingestRecord({
            key: String(cell(row, cm.keyIdx) ?? ''),
            size: isDeleteMarker ? 0 : parseSizeField(cell(row, cm.sizeIdx), rowsProcessed + 1),
            storageClass: scVal ? String(scVal) : undefined,
            lastModified:
              lmVal instanceof Date ? lmVal.toISOString() : lmVal ? String(lmVal) : undefined,
            isLatest: parseBoolField(cell(row, cm.isLatestIdx), true),
            isDeleteMarker,
          })
          rowsProcessed++
        }
      }
      filesProcessed++
    } else {
      // Streaming CSV or CSV.GZ (O(1) memory via readline + bounded gunzip/line guard!)
      getCalls++
      const { stream } = await driver.getObjectStream(invBucket, file.key)
      const isGzip = file.key.toLowerCase().endsWith('.gz')
      const gunzip = isGzip ? createGunzip() : null
      const guard = createBoundedLineGuard(MAX_DECOMPRESSED_BYTES, MAX_LINE_BYTES)
      const lineStream: Readable = gunzip ? stream.pipe(gunzip).pipe(guard) : stream.pipe(guard)

      // Forward upstream errors so stream/gunzip failures reject `for await` instead of crashing Node
      const forwardErr = (err: Error) => {
        if (!guard.destroyed) guard.destroy(err)
      }
      stream.on('error', forwardErr)
      gunzip?.on('error', forwardErr)

      const rl = createInterface({ input: lineStream, crlfDelay: Number.POSITIVE_INFINITY })

      const teardown = () => {
        // Attach no-op error handlers before destroying so post-teardown errors stay silent
        stream.on('error', () => {})
        gunzip?.on('error', () => {})
        guard.on('error', () => {})
        rl.close()
        guard.destroy()
        gunzip?.destroy()
        stream.destroy()
      }
      const onAbort = () => {
        if (!guard.destroyed) guard.destroy(new Error('Scan aborted'))
        teardown()
      }
      if (signal) {
        if (signal.aborted) {
          teardown()
          throw new Error('Scan aborted')
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      let colMap = columns.length > 0 ? resolveColumnMap(columns) : null
      const expectedHeaderNorm = columns.length > 0 ? columns.map(normalizeColName) : null
      let isFirstLine = true

      try {
        for await (const rawLine of rl) {
          checkAbort()
          if (!rawLine.trim()) continue
          const fields = parseCsvLine(rawLine)
          if (isFirstLine) {
            isFirstLine = false
            if (!colMap) {
              // Require a complete header signature (both key + size column names, and no numeric size value)
              // so headerless data rows like `b,size,100,2026-01-01,STANDARD` are never mistaken for a header.
              const normFields = fields.map(normalizeColName)
              const hasKeyCol = normFields.some((c) =>
                ['key', 'objectkey', 'object', 'name', 'path'].includes(c),
              )
              const hasSizeCol = normFields.some((c) =>
                ['size', 'objectsize', 'bytes', 'contentlength'].includes(c),
              )
              const hasNumericCell = fields.some((f) => /^\d+$/.test(f.trim()))
              if (hasKeyCol && hasSizeCol && !hasNumericCell) {
                colMap = resolveColumnMap(fields)
                continue
              }
              // Standard AWS S3 headerless CSV fallback: Bucket,Key,Size,LastModifiedDate,StorageClass
              colMap = resolveColumnMap([
                'Bucket',
                'Key',
                'Size',
                'LastModifiedDate',
                'StorageClass',
              ])
            } else if (
              expectedHeaderNorm &&
              fields.length === expectedHeaderNorm.length &&
              fields.every((f, idx) => normalizeColName(f) === expectedHeaderNorm[idx])
            ) {
              // Skip explicit header row that matches manifest fileSchema verbatim
              continue
            }
          }
          // Only mark truncated when an actual extra data row exceeds maxRows (exact maxRows stays exact!)
          if (rowsProcessed >= maxRows) {
            truncated = true
            break
          }
          const cm = colMap!
          const scVal = cm.classIdx >= 0 ? fields[cm.classIdx] : undefined
          const lmVal = cm.lastModIdx >= 0 ? fields[cm.lastModIdx] : undefined
          const isLatest = cm.isLatestIdx >= 0 ? parseBoolField(fields[cm.isLatestIdx], true) : true
          const isDeleteMarker =
            cm.isDeleteMarkerIdx >= 0 ? parseBoolField(fields[cm.isDeleteMarkerIdx], false) : false

          ingestRecord({
            key: safeDecodeInventoryKey(fields[cm.keyIdx] || ''),
            size: isDeleteMarker ? 0 : parseSizeField(fields[cm.sizeIdx], rowsProcessed + 1),
            storageClass: scVal || undefined,
            lastModified: lmVal || undefined,
            isLatest,
            isDeleteMarker,
          })
          rowsProcessed++
        }
      } catch (err) {
        if (signal?.aborted) throw new Error('Scan aborted')
        throw err
      } finally {
        signal?.removeEventListener('abort', onAbort)
        teardown()
      }
      if (!colMap || colMap.isLatestIdx < 0) allFilesHaveVersions = false
      filesProcessed++
    }
  }

  return agg.finalize({
    coverage: 'inventory',
    scanMode: 'inventory',
    truncated,
    versionsRead:
      !allFilesHaveVersions || filesProcessed === 0 ? 'unreadable' : truncated ? 'partial' : 'full',
    // Inventories do not list incomplete uploads.
    multiparts: { read: 'unreadable', count: 0 },
    inventorySource: {
      manifestKey: keyClean,
      format,
      filesProcessed,
      totalFiles: files.length,
      rowsProcessed,
      truncated,
    },
    apiCost: {
      listCalls: 0,
      getCalls,
      elapsedMs: Date.now() - startedAt,
      estimatedUsd: estimateSpaceApiUsd(0, getCalls),
    },
  })
}
