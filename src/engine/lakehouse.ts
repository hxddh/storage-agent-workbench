/**
 * Direct Cloud Lakehouse Inspector (Delta Lake, Apache Iceberg & Lance AI Datasets).
 *
 * Designed for TB/PB-scale production buckets:
 * - Bounded `delimiter: '/'` BFS discovery skips millions of data files in O(1) LISTs
 *   instead of flat-scanning the first 5,000 keys (zero lexicographical blind-spot).
 * - O(1) metadata-first inspection:
 *   - Delta Lake: reads `_delta_log/_last_checkpoint` first + bounded concurrent commit replay
 *   - Apache Iceberg: lists only `metadata/` + uses `current-snapshot.summary` when available
 *   - Lance: reads `latest_version_hint.json` / V2 reversed `_versions/*.manifest` via 1 Range GET
 * - Full AbortSignal cancellation & exact LIST/GET API cost telemetry.
 */
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import type { StorageDriver } from '../drivers/types.js'
import { inspectCloudLanceTable, type LanceTableStats } from './lance.js'

export interface LakehouseSnapshot {
  id: string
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
  metricsSource?: 'metadata-exact' | 'listing-scan'
  schema: LakehouseColumn[]
  partitions: string[]
  snapshots: LakehouseSnapshot[]
  activeDataFiles: number
  activeBytes: number
  smallFilesUnder32MiB: number
  orphanCandidates: Array<{ key: string; size: number }>
  healthStatus: 'healthy' | 'needs-compaction' | 'orphan-risk'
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

const MAX_DELTA_CHECKPOINT_ROWS = 50_000
const MAX_FULL_DELTA_REPLAY = 250
const COMMIT_FETCH_CONCURRENCY = 6

function estimateApiUsd(listCalls: number, getCalls: number): number {
  // AWS S3 standard reference rates: $0.005 / 1,000 LIST, $0.0004 / 1,000 GET
  const usd = (listCalls * 0.005 + getCalls * 0.0004) / 1000
  return Math.round(usd * 1_000_000) / 1_000_000
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      if (signal?.aborted) throw new Error('Scan aborted')
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

async function readCloudText(
  driver: StorageDriver,
  bucket: string,
  key: string,
  counter: { getCalls: number },
  maxBytes = 512 * 1024,
): Promise<string> {
  counter.getCalls++
  const bytes = await driver.getObjectRange(bucket, key, 0, maxBytes - 1)
  return Buffer.from(bytes).toString('utf8')
}

async function readDeltaCheckpointRows(
  driver: StorageDriver,
  bucket: string,
  key: string,
  size: number,
  counter: { getCalls: number },
): Promise<Array<Record<string, any>> | null> {
  if (size <= 0 || size > 16 * 1024 * 1024) return null
  try {
    counter.getCalls++
    const bytes = await driver.getObjectRange(bucket, key, 0, size - 1)
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer
    const meta = await parquetMetadataAsync(ab)
    const totalRows = Number(meta.num_rows ?? 0)
    if (!Number.isFinite(totalRows) || totalRows > MAX_DELTA_CHECKPOINT_ROWS) {
      return null
    }
    const rows = await parquetReadObjects({
      file: ab,
      compressors,
      rowStart: 0,
      rowEnd: totalRows,
    })
    if (rows.length < totalRows) return null
    return rows as Array<Record<string, any>>
  } catch {
    return null
  }
}

/**
 * Parses an explicit Iceberg sequential metadata version prefix:
 * - `v12.metadata.json` -> 12
 * - `00012-<uuid>.metadata.json` (1-6 digits before hyphen) -> 12
 * - `<uuid>.metadata.json` (e.g. `12345678-aaaa-...metadata.json`) -> -1
 */
export function parseIcebergMetaVersion(key: string): number {
  const file = key.split('/').pop() || ''
  const vStyle = /^v(\d+)\.metadata\.json$/i.exec(file)
  if (vStyle) return Number(vStyle[1])
  const seqUuidStyle = /^(\d{1,6})-[^/]+\.metadata\.json$/i.exec(file)
  if (seqUuidStyle) return Number(seqUuidStyle[1])
  return -1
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

export async function inspectCloudLakehouseDetailed(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
  opts?: LakehouseInspectOptions,
): Promise<LakehouseInspectionResult> {
  const startedAt = Date.now()
  const rawMaxDepth = opts?.maxDepth
  const maxDepth = Math.min(
    5,
    Math.max(
      1,
      typeof rawMaxDepth === 'number' && Number.isFinite(rawMaxDepth) ? Math.trunc(rawMaxDepth) : 3,
    ),
  )
  const rawMaxList = opts?.maxListCalls
  const maxListCalls = Math.min(
    120,
    Math.max(
      5,
      typeof rawMaxList === 'number' && Number.isFinite(rawMaxList) ? Math.trunc(rawMaxList) : 40,
    ),
  )
  const signal = opts?.signal
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Scan aborted')
  }

  const counter = { listCalls: 0, getCalls: 0 }
  const deltaRoots = new Set<string>()
  const icebergRoots = new Set<string>()
  const lanceRoots = new Set<string>()
  const flatObjectsByRoot = new Map<
    string,
    Array<{ key: string; size: number; lastModified?: string }>
  >()
  let scanTruncated = false
  let scannedDirs = 0

  // Handle user already scoped inside a table metadata subdirectory
  const normPrefix = normalizeDirPrefix(prefix)
  if (normPrefix.endsWith('_delta_log/')) {
    deltaRoots.add(normPrefix.slice(0, -'_delta_log/'.length))
  } else if (normPrefix.endsWith('metadata/')) {
    icebergRoots.add(normPrefix.slice(0, -'metadata/'.length))
  } else if (normPrefix.endsWith('_versions/')) {
    lanceRoots.add(normPrefix.slice(0, -'_versions/'.length))
  }

  // Phase 1: Bounded delimiter-first BFS directory discovery (skips millions of data files in O(1)!)
  const queue: Array<{ dir: string; depth: number }> = [{ dir: normPrefix, depth: 0 }]
  const visitedDirs = new Set<string>([normPrefix])
  const skipSubdirs = new Set([
    '_inventory/',
    '_deletions/',
    '_indices/',
    '_transactions/',
    '_refs/',
    '_blobs/',
  ])

  while (queue.length > 0) {
    checkAbort()
    if (counter.listCalls >= maxListCalls) {
      scanTruncated = true
      break
    }
    const { dir, depth } = queue.shift()!
    scannedDirs++

    let cursor: string | undefined
    let dirPages = 0
    const childFolders: string[] = []
    let isTableRoot = false

    while (dirPages < 2 && counter.listCalls < maxListCalls) {
      checkAbort()
      dirPages++
      counter.listCalls++
      const page = await driver.listObjects(bucket, {
        prefix: dir,
        delimiter: '/',
        cursor,
        maxKeys: 1000,
      })

      for (const f of page.folders) {
        const fKey = f.key.endsWith('/') ? f.key : `${f.key}/`
        const rel = fKey.slice(dir.length)
        if (rel === '_delta_log/') {
          deltaRoots.add(dir)
          isTableRoot = true
        } else if (rel === 'metadata/') {
          icebergRoots.add(dir)
          isTableRoot = true
        } else if (rel === '_versions/') {
          lanceRoots.add(dir)
          isTableRoot = true
        } else if (!skipSubdirs.has(rel)) {
          childFolders.push(fKey)
        }
      }

      // Compatibility path for mock/flat drivers that ignore delimiter='/' and return full keys in page.objects
      for (const o of page.objects) {
        if (o.isFolder) continue
        const deltaIdx = o.key.indexOf('_delta_log/')
        if (deltaIdx >= 0 && (o.key.endsWith('.json') || o.key.includes('.checkpoint.'))) {
          const root = o.key.slice(0, deltaIdx)
          deltaRoots.add(root)
          const arr = flatObjectsByRoot.get(root) || []
          arr.push(o)
          flatObjectsByRoot.set(root, arr)
          continue
        }
        const iceMatch = /^(.*)metadata\/[^/]+\.metadata\.json$/i.exec(o.key)
        if (iceMatch) {
          const root = iceMatch[1] || ''
          icebergRoots.add(root)
          const arr = flatObjectsByRoot.get(root) || []
          arr.push(o)
          flatObjectsByRoot.set(root, arr)
          continue
        }
        const lanceMatch = /^(.*)_versions\/(?:\d+\.manifest|latest_version_hint\.json)$/i.exec(
          o.key,
        )
        if (lanceMatch) {
          const root = lanceMatch[1] || ''
          lanceRoots.add(root)
          const arr = flatObjectsByRoot.get(root) || []
          arr.push(o)
          flatObjectsByRoot.set(root, arr)
        }
      }

      if (!page.truncated) break
      if (!page.nextCursor || dirPages >= 2 || counter.listCalls >= maxListCalls) {
        scanTruncated = true
        break
      }
      cursor = page.nextCursor
    }

    // Do not recurse into data/ partitions of an already-discovered table root!
    if (!isTableRoot && childFolders.length > 0) {
      if (depth >= maxDepth) {
        scanTruncated = true
      } else {
        // Prioritize folders that look like lakehouse containers (`.lance/`, `warehouse/`, `tables/`, etc.)
        childFolders.sort((a, b) => {
          const aHint = /\.lance\/$|warehouse\/|tables?\/|lake|delta|iceberg/i.test(a) ? 0 : 1
          const bHint = /\.lance\/$|warehouse\/|tables?\/|lake|delta|iceberg/i.test(b) ? 0 : 1
          return aHint - bHint || a.localeCompare(b)
        })
        for (const cf of childFolders) {
          if (visitedDirs.has(cf)) continue
          visitedDirs.add(cf)
          queue.push({ dir: cf, depth: depth + 1 })
        }
      }
    }
  }

  const reports: LakehouseTableReport[] = []

  // Phase 2: Inspect Delta Lake tables (O(1) _last_checkpoint first + concurrent commit replay)
  for (const root of deltaRoots) {
    checkAbort()
    const logPrefix = `${root}_delta_log/`
    const logObjects: Array<{ key: string; size: number; lastModified?: string }> = []
    let logListingTruncated = false
    let logCursor: string | undefined

    for (let p = 0; p < 5; p++) {
      checkAbort()
      counter.listCalls++
      const page = await driver.listObjects(bucket, {
        prefix: logPrefix,
        delimiter: '',
        cursor: logCursor,
        maxKeys: 1000,
      })
      for (const o of page.objects) {
        if (!o.isFolder && o.key.startsWith(logPrefix)) logObjects.push(o)
      }
      if (!page.truncated) {
        logListingTruncated = false
        break
      }
      logListingTruncated = true
      if (!page.nextCursor) break
      logCursor = page.nextCursor
    }

    const allDeltaCommits = logObjects
      .filter((o) => /\/\d+\.json$/.test(`/${o.key}`))
      .map((o) => ({
        key: o.key,
        ver: Number(o.key.slice(logPrefix.length, -'.json'.length)),
      }))
      .filter((c) => Number.isFinite(c.ver))
      .sort((a, b) => a.ver - b.ver)

    // Discover single-part or multi-part Parquet checkpoints in _delta_log/
    const checkpointGroups = new Map<
      number,
      { expectedParts: number; files: Array<{ key: string; size: number }> }
    >()
    let hasUnknownCheckpoint = false
    let hasLastCheckpointPointer = false
    for (const o of logObjects) {
      const base = o.key.slice(logPrefix.length)
      if (base === '_last_checkpoint') {
        hasLastCheckpointPointer = true
        continue
      }
      if (!base.includes('.checkpoint.')) continue
      const single = /^(\d+)\.checkpoint\.parquet$/.exec(base)
      const multi = /^(\d+)\.checkpoint\.(\d+)\.(\d+)\.parquet$/.exec(base)
      if (single) {
        const ver = Number(single[1])
        checkpointGroups.set(ver, { expectedParts: 1, files: [{ key: o.key, size: o.size }] })
      } else if (multi) {
        const ver = Number(multi[1])
        const total = Number(multi[3])
        const grp = checkpointGroups.get(ver) || { expectedParts: total, files: [] }
        grp.files.push({ key: o.key, size: o.size })
        checkpointGroups.set(ver, grp)
      } else {
        hasUnknownCheckpoint = true
      }
    }

    // O(1) fast path: consult `_delta_log/_last_checkpoint` when present (especially on truncated logs!)
    let hintedCheckpointVer: number | undefined
    if (hasLastCheckpointPointer || logListingTruncated) {
      const rawLastCp = await readCloudText(
        driver,
        bucket,
        `${logPrefix}_last_checkpoint`,
        counter,
        64 * 1024,
      ).catch(() => '')
      if (rawLastCp) {
        try {
          const parsedCp = JSON.parse(rawLastCp) as { version?: number; parts?: number }
          if (typeof parsedCp.version === 'number' && Number.isInteger(parsedCp.version)) {
            hintedCheckpointVer = parsedCp.version
            if (!checkpointGroups.has(parsedCp.version)) {
              const padVer = String(parsedCp.version).padStart(20, '0')
              const parts =
                typeof parsedCp.parts === 'number' &&
                Number.isInteger(parsedCp.parts) &&
                parsedCp.parts > 1
                  ? parsedCp.parts
                  : 1
              if (parts <= 16) {
                const cpFiles: Array<{ key: string; size: number }> = []
                for (let partIdx = 1; partIdx <= parts; partIdx++) {
                  checkAbort()
                  const cpKey =
                    parts === 1
                      ? `${logPrefix}${padVer}.checkpoint.parquet`
                      : `${logPrefix}${padVer}.checkpoint.${String(partIdx).padStart(10, '0')}.${String(parts).padStart(10, '0')}.parquet`
                  try {
                    counter.getCalls++
                    const st = await driver.statObject(bucket, cpKey)
                    cpFiles.push({ key: cpKey, size: st.size })
                  } catch {
                    break
                  }
                }
                if (cpFiles.length === parts) {
                  checkpointGroups.set(parsedCp.version, { expectedParts: parts, files: cpFiles })
                }
              }
            }
          }
        } catch {
          // ignore invalid _last_checkpoint JSON
        }
      }
    }

    const decodeDeltaPath = (p: string) => {
      try {
        return decodeURIComponent(p)
      } catch {
        return p
      }
    }

    const activeFiles = new Map<string, number>()
    let schema: LakehouseColumn[] = []
    let partitions: string[] = []
    let formatVersion = 'Delta'
    const snapshots: LakehouseSnapshot[] = []

    const safeIsoFromMs = (val: unknown): string => {
      const ms = Number(val)
      if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return ''
      return new Date(ms).toISOString()
    }

    const applyDeltaEntry = (entry: Record<string, any>) => {
      let added = 0
      let removed = 0
      let commitTs = ''
      if (entry.protocol) {
        formatVersion = `Delta r${entry.protocol.minReaderVersion}/w${entry.protocol.minWriterVersion}`
      }
      if (entry.metaData) {
        partitions = Array.isArray(entry.metaData.partitionColumns)
          ? entry.metaData.partitionColumns.map(String)
          : []
        if (typeof entry.metaData.schemaString === 'string') {
          const parsedSchema = JSON.parse(entry.metaData.schemaString) as {
            fields?: Array<{ name: string; type: unknown; nullable?: boolean }>
          }
          schema = (parsedSchema.fields || []).map((f) => ({
            name: f.name,
            type: typeof f.type === 'string' ? f.type : JSON.stringify(f.type),
            nullable: f.nullable !== false,
          }))
        }
      }
      if (entry.add?.path) {
        activeFiles.set(decodeDeltaPath(String(entry.add.path)), Number(entry.add.size || 0))
        added++
        if (entry.add.modificationTime) {
          commitTs = safeIsoFromMs(entry.add.modificationTime)
        }
      }
      if (entry.remove?.path) {
        activeFiles.delete(decodeDeltaPath(String(entry.remove.path)))
        removed++
        if (entry.remove.deletionTimestamp) {
          commitTs = safeIsoFromMs(entry.remove.deletionTimestamp)
        }
      }
      return { added, removed, commitTs }
    }

    let completeHistory = false
    let commitsToReplay = allDeltaCommits
    const hintedGroup =
      hintedCheckpointVer !== undefined ? checkpointGroups.get(hintedCheckpointVer) : undefined
    const latestCompleteCheckpointVer =
      hintedGroup && hintedGroup.files.length === hintedGroup.expectedParts
        ? hintedCheckpointVer
        : [...checkpointGroups.entries()]
            .filter(([, g]) => g.files.length === g.expectedParts)
            .map(([v]) => v)
            .sort((a, b) => b - a)[0]

    if (latestCompleteCheckpointVer !== undefined && !hasUnknownCheckpoint) {
      const grp = checkpointGroups.get(latestCompleteCheckpointVer)!
      let cpOk = true
      let cpCommitTs = ''
      for (const f of grp.files) {
        checkAbort()
        const rows = await readDeltaCheckpointRows(driver, bucket, f.key, f.size, counter)
        if (!rows) {
          cpOk = false
          break
        }
        for (const row of rows) {
          try {
            const res = applyDeltaEntry(row)
            if (res.commitTs && (!cpCommitTs || res.commitTs > cpCommitTs)) {
              cpCommitTs = res.commitTs
            }
          } catch {
            // ignore malformed checkpoint row
          }
        }
      }
      if (cpOk) {
        snapshots.push({
          id: `v${latestCompleteCheckpointVer}`,
          timestamp: cpCommitTs || new Date().toISOString(),
          operation: 'CHECKPOINT',
          summary: `${activeFiles.size} active file(s) at checkpoint`,
        })
        const postCp = allDeltaCommits.filter((c) => c.ver > latestCompleteCheckpointVer)
        const isContiguous = postCp.every((c, i) => c.ver === latestCompleteCheckpointVer + 1 + i)
        if (!logListingTruncated && postCp.length <= MAX_FULL_DELTA_REPLAY && isContiguous) {
          commitsToReplay = postCp
          completeHistory = true
        } else {
          commitsToReplay = postCp.slice(-50)
          completeHistory = false
        }
      } else {
        activeFiles.clear()
        commitsToReplay = allDeltaCommits.slice(-50)
        completeHistory = false
      }
    } else if (
      !logListingTruncated &&
      checkpointGroups.size === 0 &&
      !hasUnknownCheckpoint &&
      allDeltaCommits.length > 0 &&
      allDeltaCommits.length <= MAX_FULL_DELTA_REPLAY &&
      allDeltaCommits[0]!.ver === 0 &&
      allDeltaCommits.every((c, i) => c.ver === i)
    ) {
      commitsToReplay = allDeltaCommits
      completeHistory = true
    } else {
      commitsToReplay = allDeltaCommits.slice(-50)
      completeHistory = false
    }

    // Fetch commit JSONs concurrently (6x faster than serial!), then apply strictly in commit order
    const commitTexts = await mapConcurrent(
      commitsToReplay,
      COMMIT_FETCH_CONCURRENCY,
      (ck) => readCloudText(driver, bucket, ck.key, counter).catch(() => ''),
      signal,
    )

    for (let i = 0; i < commitsToReplay.length; i++) {
      const ck = commitsToReplay[i]!
      const text = commitTexts[i] || ''
      let added = 0
      let removed = 0
      let commitTs = ''
      for (const ln of text.split(/\r?\n/)) {
        if (!ln.trim()) continue
        try {
          const res = applyDeltaEntry(JSON.parse(ln) as Record<string, any>)
          added += res.added
          removed += res.removed
          if (res.commitTs) commitTs = res.commitTs
        } catch {
          // ignore malformed line
        }
      }
      snapshots.push({
        id: `v${ck.ver}`,
        timestamp: commitTs || new Date().toISOString(),
        operation: removed > 0 && added > 0 ? 'OPTIMIZE / MERGE' : added > 0 ? 'WRITE' : 'DELETE',
        summary: `+${added} file(s), -${removed} file(s)`,
      })
    }

    // Fail-closed bounded orphan check: only list data Parquet files on small/complete tables (<=2 pages)
    let orphanCandidates: Array<{ key: string; size: number }> = []
    let dataFilesCount = 0
    let dataListingTruncated = false
    if (completeHistory && activeFiles.size <= 1000) {
      const dataFiles: Array<{ key: string; size: number }> = []
      let dCursor: string | undefined
      for (let p = 0; p < 2; p++) {
        checkAbort()
        counter.listCalls++
        const page = await driver.listObjects(bucket, {
          prefix: root,
          delimiter: '',
          cursor: dCursor,
          maxKeys: 1000,
        })
        for (const o of page.objects) {
          if (!o.isFolder && !o.key.startsWith(logPrefix) && o.key.endsWith('.parquet')) {
            dataFiles.push({ key: o.key, size: o.size })
          }
        }
        if (!page.truncated) {
          dataListingTruncated = false
          break
        }
        dataListingTruncated = true
        if (!page.nextCursor) break
        dCursor = page.nextCursor
      }
      dataFilesCount = dataFiles.length
      if (!dataListingTruncated) {
        orphanCandidates = dataFiles.filter((o) => !activeFiles.has(o.key.slice(root.length)))
      }
    }

    let activeBytes = 0
    let smallFiles = 0
    for (const sz of activeFiles.values()) {
      activeBytes += sz
      if (sz < 32 * 1024 * 1024) smallFiles++
    }

    const tableName = root.replace(/\/$/, '').split('/').pop() || bucket
    const recs: string[] = []
    if (!completeHistory || dataListingTruncated) {
      recs.push(
        logListingTruncated || dataListingTruncated
          ? 'Table listing exceeded fast-budget cap; orphan file detection skipped to avoid false positives and excess LIST cost (run VACUUM DRY RUN in Spark/Databricks).'
          : `Delta log exceeds ${MAX_FULL_DELTA_REPLAY} commits without a readable checkpoint or has commit gaps; orphan file detection skipped to avoid false positives (run VACUUM DRY RUN in Spark/Databricks for full state).`,
      )
    }
    if (orphanCandidates.length > 0) {
      recs.push(
        `Detected ${orphanCandidates.length} unreferenced Parquet file(s) outside active Delta state — run VACUUM (never raw s3 rm) after verifying retention window.`,
      )
    }
    if (smallFiles > 0 && activeFiles.size > 0 && smallFiles / activeFiles.size >= 0.5) {
      recs.push(
        `${smallFiles}/${activeFiles.size} active files are < 32 MiB — schedule OPTIMIZE compaction to reduce List/Get request costs and speed up scans.`,
      )
    }
    if (recs.length === 0) recs.push('Delta table metadata and file layout look healthy.')

    reports.push({
      format: 'delta',
      bucket,
      tablePath: root || '/',
      tableName,
      formatVersion,
      metricsSource: completeHistory ? 'metadata-exact' : 'listing-scan',
      schema,
      partitions,
      snapshots: snapshots.slice(-50).reverse(),
      activeDataFiles: completeHistory
        ? activeFiles.size
        : Math.max(activeFiles.size, dataFilesCount),
      activeBytes,
      smallFilesUnder32MiB: smallFiles,
      orphanCandidates,
      healthStatus:
        orphanCandidates.length > 0
          ? 'orphan-risk'
          : smallFiles > 2
            ? 'needs-compaction'
            : 'healthy',
      recommendations: recs,
      safeSqlCommands: (() => {
        const safeLoc = escapeSqlBacktick(`s3://${bucket}/${root.replace(/\/$/, '')}`)
        return [
          `OPTIMIZE delta.\`${safeLoc}\`;`,
          `VACUUM delta.\`${safeLoc}\` RETAIN 168 HOURS DRY RUN;`,
        ]
      })(),
    })
  }

  // Phase 3: Inspect Apache Iceberg tables (LIST metadata/ only + O(1) snapshot summary metrics!)
  for (const root of icebergRoots) {
    checkAbort()
    const metaPrefix = `${root}metadata/`
    const metaEntries: Array<{ key: string; lastModified?: string }> = []
    let hasVersionHint = false
    let mCursor: string | undefined

    for (let p = 0; p < 2; p++) {
      checkAbort()
      counter.listCalls++
      const page = await driver.listObjects(bucket, {
        prefix: metaPrefix,
        delimiter: '',
        cursor: mCursor,
        maxKeys: 1000,
      })
      for (const o of page.objects) {
        if (o.isFolder) continue
        if (o.key === `${metaPrefix}version-hint.text`) {
          hasVersionHint = true
          continue
        }
        if (/\.metadata\.json$/i.test(o.key)) {
          metaEntries.push({ key: o.key, lastModified: o.lastModified })
        }
      }
      if (!page.truncated || !page.nextCursor) break
      mCursor = page.nextCursor
    }

    if (metaEntries.length === 0) continue

    let hintedVer: number | null = null
    if (hasVersionHint) {
      const hintTxt = await readCloudText(
        driver,
        bucket,
        `${metaPrefix}version-hint.text`,
        counter,
        1024,
      ).catch(() => '')
      const trimmed = hintTxt.trim()
      if (/^\d+$/.test(trimmed)) hintedVer = Number(trimmed)
    }

    const ranked = [...metaEntries].sort((a, b) => {
      const va = parseIcebergMetaVersion(a.key)
      const vb = parseIcebergMetaVersion(b.key)
      if (hintedVer !== null) {
        const aHint = va === hintedVer ? 1 : 0
        const bHint = vb === hintedVer ? 1 : 0
        if (aHint !== bHint) return bHint - aHint
      }
      if (va !== vb) return vb - va
      const ta = a.lastModified ? Date.parse(a.lastModified) : 0
      const tb = b.lastModified ? Date.parse(b.lastModified) : 0
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
      return b.key.localeCompare(a.key)
    })

    const topVer = parseIcebergMetaVersion(ranked[0]!.key)
    const tiedTop = ranked
      .filter((e) => parseIcebergMetaVersion(e.key) === topVer)
      .slice(0, topVer === -1 ? 5 : 3)

    let parsed: Record<string, any> | null = null
    let bestUpdatedMs = -1
    for (const cand of tiedTop) {
      checkAbort()
      const text = await readCloudText(driver, bucket, cand.key, counter, 4 * 1024 * 1024).catch(
        () => '',
      )
      try {
        const json = JSON.parse(text) as Record<string, any>
        const updatedMs = Number(json['last-updated-ms'] ?? 0)
        const lmMs = cand.lastModified ? Date.parse(cand.lastModified) : 0
        const effectiveTs =
          Number.isFinite(updatedMs) && updatedMs > 0 ? updatedMs : Number.isFinite(lmMs) ? lmMs : 0
        if (!parsed || effectiveTs > bestUpdatedMs) {
          parsed = json
          bestUpdatedMs = effectiveTs
        }
      } catch {
        // skip invalid metadata JSON
      }
    }
    if (!parsed) continue

    const schemas = Array.isArray(parsed.schemas) ? parsed.schemas : []
    const curSchema =
      schemas.find((s: any) => s['schema-id'] === parsed['current-schema-id']) ||
      schemas[schemas.length - 1] ||
      parsed.schema ||
      {}
    const schema: LakehouseColumn[] = (curSchema.fields || []).map((f: any) => ({
      name: String(f.name || ''),
      type: typeof f.type === 'string' ? f.type : JSON.stringify(f.type),
      nullable: !f.required,
    }))

    const specs = Array.isArray(parsed['partition-specs']) ? parsed['partition-specs'] : []
    const curSpec =
      specs.find((s: any) => s['spec-id'] === parsed['default-spec-id']) ||
      specs[specs.length - 1] ||
      {}
    const partitions: string[] = (curSpec.fields || []).map(
      (f: any) => `${f.name} (${f.transform})`,
    )

    const rawSnaps = Array.isArray(parsed.snapshots) ? parsed.snapshots : []
    const currentSnap =
      rawSnaps.find((s: any) => s['snapshot-id'] === parsed['current-snapshot-id']) ||
      rawSnaps[rawSnaps.length - 1]

    const snapshots: LakehouseSnapshot[] = rawSnaps
      .map((s: any) => ({
        id: String(s['snapshot-id']),
        timestamp: s['timestamp-ms'] ? new Date(Number(s['timestamp-ms'])).toISOString() : '',
        operation: String(s.summary?.operation || 'append').toUpperCase(),
        summary: s.summary?.['total-records']
          ? `${s.summary['total-data-files'] ?? s.summary['added-data-files'] ?? '?'} files · ${s.summary['total-records']} rows`
          : JSON.stringify(s.summary || {}),
      }))
      .reverse()

    // O(1) PB-scale accuracy: prefer current-snapshot.summary (`total-data-files`, `total-files-size`)
    // without scanning millions of objects under data/!
    const rawSnapFiles = currentSnap?.summary?.['total-data-files']
    const rawSnapBytes = currentSnap?.summary?.['total-files-size']
    const snapTotalFiles =
      rawSnapFiles != null && String(rawSnapFiles).trim() !== '' ? Number(rawSnapFiles) : Number.NaN
    const snapTotalBytes =
      rawSnapBytes != null && String(rawSnapBytes).trim() !== '' ? Number(rawSnapBytes) : Number.NaN
    let activeDataFiles = 0
    let activeBytes = 0
    let smallFiles = 0
    let metricsSource: 'metadata-exact' | 'listing-scan' = 'listing-scan'

    if (
      Number.isFinite(snapTotalFiles) &&
      snapTotalFiles >= 0 &&
      Number.isFinite(snapTotalBytes) &&
      snapTotalBytes >= 0
    ) {
      activeDataFiles = snapTotalFiles
      activeBytes = snapTotalBytes
      metricsSource = 'metadata-exact'
      // Heuristic average file size alert without paying for data/ LISTs on huge tables
      if (snapTotalFiles > 2 && snapTotalBytes / snapTotalFiles < 32 * 1024 * 1024) {
        smallFiles = snapTotalFiles
      }
    } else {
      // Fallback: 1 bounded page under data/ (never loops through millions of files)
      checkAbort()
      counter.listCalls++
      const dataPage = await driver.listObjects(bucket, {
        prefix: `${root}data/`,
        delimiter: '',
        maxKeys: 1000,
      })
      const dataFiles = dataPage.objects.filter(
        (o) => !o.isFolder && /\.(parquet|orc|avro)$/i.test(o.key),
      )
      activeDataFiles = dataFiles.length
      activeBytes = dataFiles.reduce((s, f) => s + f.size, 0)
      smallFiles = dataFiles.filter((f) => f.size < 32 * 1024 * 1024).length
    }

    const tableName = root.replace(/\/$/, '').split('/').pop() || bucket
    const recs: string[] = []
    if (snapshots.length > 10) {
      recs.push(
        `Table has ${snapshots.length} retained snapshots — schedule expire_snapshots to bound metadata bloat.`,
      )
    }
    if (smallFiles > 0) {
      recs.push(
        metricsSource === 'metadata-exact'
          ? `Average active file size is under 32 MiB across ${activeDataFiles.toLocaleString()} files — consider Iceberg rewrite_data_files compaction.`
          : `${smallFiles} data file(s) under 32 MiB — consider Iceberg rewrite_data_files compaction.`,
      )
    }
    if (recs.length === 0) recs.push('Iceberg v2 metadata and snapshot lineage look healthy.')

    reports.push({
      format: 'iceberg',
      bucket,
      tablePath: root || '/',
      tableName,
      formatVersion: `Iceberg v${parsed['format-version'] ?? 2}`,
      metricsSource,
      schema,
      partitions,
      snapshots,
      activeDataFiles,
      activeBytes,
      smallFilesUnder32MiB: smallFiles,
      orphanCandidates: [],
      healthStatus: smallFiles > 2 ? 'needs-compaction' : 'healthy',
      recommendations: recs,
      safeSqlCommands: (() => {
        const safeTbl = escapeSqlSingleQuote(tableName)
        return [
          `CALL system.rewrite_data_files(table => '${safeTbl}');`,
          `CALL system.expire_snapshots(table => '${safeTbl}', older_than => TIMESTAMP '${new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 19)}');`,
          `CALL system.remove_orphan_files(table => '${safeTbl}', dry_run => true);`,
        ]
      })(),
    })
  }

  // Phase 4: Inspect Lance AI-Native Datasets (O(1) V2 manifest Range GET!)
  for (const root of lanceRoots) {
    checkAbort()
    let lanceRes: Awaited<ReturnType<typeof inspectCloudLanceTable>> = null
    try {
      lanceRes = await inspectCloudLanceTable(driver, bucket, root, {
        counter,
        signal,
        prefetchedVersions: flatObjectsByRoot.get(root),
      })
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'Scan aborted')) throw err
      continue
    }
    if (!lanceRes) continue
    reports.push({
      format: 'lance',
      bucket,
      tablePath: root || '/',
      tableName: lanceRes.tableName,
      formatVersion: lanceRes.formatVersion,
      metricsSource: 'metadata-exact',
      schema: lanceRes.schema,
      partitions: lanceRes.lanceStats.branch ? [`branch:${lanceRes.lanceStats.branch}`] : [],
      snapshots: lanceRes.snapshots,
      activeDataFiles: lanceRes.activeDataFiles,
      activeBytes: lanceRes.activeBytes,
      smallFilesUnder32MiB: lanceRes.smallFilesUnder32MiB,
      orphanCandidates: lanceRes.orphanCandidates,
      healthStatus: lanceRes.healthStatus,
      recommendations: lanceRes.recommendations,
      safeSqlCommands: lanceRes.safeSqlCommands,
      lanceStats: lanceRes.lanceStats,
    })
  }

  return {
    tables: reports,
    apiCost: {
      listCalls: counter.listCalls,
      getCalls: counter.getCalls,
      elapsedMs: Date.now() - startedAt,
      estimatedUsd: estimateApiUsd(counter.listCalls, counter.getCalls),
    },
    scannedDirs,
    scanTruncated,
  }
}

export async function inspectCloudLakehouseTables(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
): Promise<LakehouseTableReport[]> {
  const res = await inspectCloudLakehouseDetailed(driver, bucket, prefix)
  return res.tables
}
