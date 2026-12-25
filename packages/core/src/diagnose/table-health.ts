/**
 * Deterministic Truth Engine #3: Lakehouse Table Format Health Inspector
 * (Parquet / Apache Iceberg / Delta Lake).
 *
 * Inspects object-level layouts and REAL production Iceberg/Delta metadata WITHOUT Spark/Trino:
 * - Apache Iceberg v1/v2: parses `metadata/*.metadata.json` -> Avro `manifest-list` (`snap-*.avro`)
 *   -> Avro `manifest` (`*-m*.avro`) across ALL retained snapshots to protect time-travel files.
 * - Delta Lake: replays `_delta_log/*.checkpoint.parquet` (via embedded DuckDB) + subsequent
 *   `_delta_log/*.json` commits in exact version order.
 * - Fail-Closed Safety Guarantee: whenever complete metadata lineage cannot be proven (e.g.
 *   corrupt/unreadable Avro manifest or missing Delta checkpoint version gap), `lineageComplete`
 *   is set to `false` and `orphanFileCount` stays `null` so no live data file is EVER misclassified
 *   as an orphan.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DuckDbEngine } from '../analytics/duckdb.js'
import type { ListObjectsItem } from '../storage/broker.js'
import { decodeAvroContainer } from './avro.js'

export type LineageSource =
  | 'explicit'
  | 'iceberg_avro'
  | 'iceberg_json'
  | 'delta_checkpoint_and_json'
  | 'delta_json_only'
  | 'hudi_commits'
  | 'incomplete'
  | 'not_applicable'

export interface TableHealthReport {
  tableFormat: 'iceberg' | 'delta' | 'hudi' | 'parquet_prefix' | 'unknown'
  totalDataFiles: number
  totalDataBytes: number
  avgFileSizeMb: number
  p50FileSizeMb: number
  smallFilesUnder16Mb: number
  smallFilesUnder128Mb: number
  smallFileRatioPct: number
  metadataFileCount: number
  snapshotCount: number | null
  /** True only when complete table lineage was verified; fail-closed gate for orphan cleanup. */
  lineageComplete: boolean
  lineageSource: LineageSource
  lineageReason?: string
  orphanFileCount: number | null
  orphanBytes: number | null
  orphanSampleKeys: string[]
  partitionSkewTop5: Array<{ partition: string; files: number; bytes: number }>
  findings: Array<{
    severity: 'high' | 'medium' | 'low'
    title: string
    detail: string
    action: string
  }>
}

export interface InspectTableInput {
  prefix: string
  objects: ListObjectsItem[]
  /**
   * Optional list of data file keys referenced by active Iceberg manifests or
   * Delta log `add` actions. When provided with `lineageComplete !== false`,
   * orphan data files are computed deterministically.
   */
  referencedDataKeys?: string[]
  snapshotCount?: number
  lineageComplete?: boolean
  lineageSource?: LineageSource
  lineageReason?: string
}

const MB = 1024 * 1024

export function normalizeStorageUriToKey(raw: string, tablePrefix?: string): string {
  const trimmed = raw.trim()
  const wasAbsoluteUri = /^[a-z0-9+.-]+:\/\//i.test(trimmed)
  let cleaned = trimmed.replace(/^[a-z0-9+.-]+:\/\/[^/]+\//i, '')
  cleaned = cleaned.replace(/^\/+/, '')
  if (!wasAbsoluteUri && tablePrefix && !cleaned.startsWith(tablePrefix)) {
    // Delta log stores paths relative to table root (e.g. "part-0001.parquet" or "dt=2026/a.parquet")
    const p = tablePrefix.replace(/\/+$/, '')
    return p ? `${p}/${cleaned}` : cleaned
  }
  return cleaned
}

function safeDecodePath(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

export function analyzeTableHealth(input: InspectTableInput): TableHealthReport {
  const prefix = input.prefix.replace(/\/+$/, '')
  const rel = (key: string) =>
    prefix && key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : key

  const hasIcebergMeta = input.objects.some((o) =>
    /(?:^|\/)metadata\/.*\.metadata\.json$/i.test(o.key),
  )
  const hasDeltaLog = input.objects.some((o) =>
    /(?:^|\/)_delta_log\/(?:\d+\.json|\d+\.checkpoint(?:\.\d+\.\d+)?\.parquet|_last_checkpoint)$/i.test(
      o.key,
    ),
  )
  const hasHudiTimeline = input.objects.some((o) =>
    /(?:^|\/)\.hoodie\/(?:hoodie\.properties|\d+\.(?:commit|deltacommit|clean|compaction).*)$/i.test(
      o.key,
    ),
  )
  const parquetFiles = input.objects.filter((o) => /\.(parquet|pq)$/i.test(o.key))

  const tableFormat: TableHealthReport['tableFormat'] = hasIcebergMeta
    ? 'iceberg'
    : hasDeltaLog
      ? 'delta'
      : hasHudiTimeline
        ? 'hudi'
        : parquetFiles.length > 0
          ? 'parquet_prefix'
          : 'unknown'

  const metadataFiles = input.objects.filter((o) =>
    /(?:^|\/)(metadata|_delta_log|\.hoodie)\//i.test(o.key),
  )
  const dataFiles = parquetFiles.filter(
    (o) => !/(?:^|\/)(metadata|_delta_log|\.hoodie)\//i.test(o.key),
  )
  const sizes = dataFiles.map((f) => f.size).sort((a, b) => a - b)
  const totalDataBytes = sizes.reduce((sum, s) => sum + s, 0)
  const avgFileSizeMb = dataFiles.length > 0 ? totalDataBytes / dataFiles.length / MB : 0
  const p50FileSizeMb = sizes.length > 0 ? sizes[Math.floor(sizes.length / 2)]! / MB : 0

  const smallUnder16 = dataFiles.filter((f) => f.size < 16 * MB).length
  const smallUnder128 = dataFiles.filter((f) => f.size < 128 * MB).length
  const smallFileRatioPct = dataFiles.length > 0 ? (smallUnder16 / dataFiles.length) * 100 : 0

  // Partition skew analysis (group by parent directory relative to table prefix)
  const partMap = new Map<string, { files: number; bytes: number }>()
  for (const f of dataFiles) {
    const r = rel(f.key)
    const idx = r.lastIndexOf('/')
    const partition = idx >= 0 ? r.slice(0, idx) : '(root)'
    const entry = partMap.get(partition) ?? { files: 0, bytes: 0 }
    entry.files += 1
    entry.bytes += f.size
    partMap.set(partition, entry)
  }
  const partitionSkewTop5 = [...partMap.entries()]
    .map(([partition, stats]) => ({ partition, ...stats }))
    .sort((a, b) => b.files - a.files)
    .slice(0, 5)

  const lineageComplete =
    input.lineageComplete !== undefined ? input.lineageComplete : Boolean(input.referencedDataKeys)
  const lineageSource: LineageSource =
    input.lineageSource ??
    (input.referencedDataKeys
      ? 'explicit'
      : tableFormat === 'iceberg' || tableFormat === 'delta' || tableFormat === 'hudi'
        ? 'incomplete'
        : 'not_applicable')

  // Fail-closed orphan computation: ONLY compute orphans when lineageComplete is true!
  let orphanFileCount: number | null = null
  let orphanBytes: number | null = null
  let orphanSampleKeys: string[] = []
  if (lineageComplete && input.referencedDataKeys) {
    const refSet = new Set<string>()
    for (const raw of input.referencedDataKeys) {
      const stripped = raw
        .trim()
        .replace(/^[a-z0-9+.-]+:\/\/[^/]+\//i, '')
        .replace(/^\/+/, '')
      for (const variant of [stripped, safeDecodePath(stripped)]) {
        refSet.add(variant)
        if (prefix && !variant.startsWith(`${prefix}/`)) {
          refSet.add(`${prefix}/${variant}`)
        }
      }
    }
    const orphans = dataFiles.filter((f) => !refSet.has(f.key) && !refSet.has(rel(f.key)))
    orphanFileCount = orphans.length
    orphanBytes = orphans.reduce((sum, f) => sum + f.size, 0)
    orphanSampleKeys = orphans.slice(0, 50).map((f) => f.key)
  }

  const findings: TableHealthReport['findings'] = []

  if (
    !lineageComplete &&
    (tableFormat === 'iceberg' || tableFormat === 'delta' || tableFormat === 'hudi')
  ) {
    findings.push({
      severity: 'medium',
      title: 'Incomplete metadata lineage (orphan cleanup fail-closed)',
      detail:
        input.lineageReason ??
        `Could not verify complete ${tableFormat} manifest/checkpoint lineage; orphan detection suppressed to prevent live data loss.`,
      action:
        'Ensure read access to all Iceberg Avro manifests, Delta _delta_log checkpoints, or Hudi commits before running orphan cleanup.',
    })
  }

  if (dataFiles.length >= 20 && smallFileRatioPct >= 50) {
    findings.push({
      severity: 'high',
      title: 'Severe small-file fragmentation',
      detail: `${smallUnder16}/${dataFiles.length} Parquet files (${smallFileRatioPct.toFixed(1)}%) are < 16 MiB (avg ${avgFileSizeMb.toFixed(2)} MiB). Causes excessive S3 LIST/GET request fees and slow query planning.`,
      action:
        tableFormat === 'iceberg'
          ? 'Run Iceberg rewrite_data_files compaction targeting 128–512 MiB files.'
          : tableFormat === 'delta'
            ? 'Run Delta OPTIMIZE compaction targeting 128–512 MiB files.'
            : 'Compact Parquet partitions to 128–512 MiB target file size.',
    })
  } else if (
    dataFiles.length >= 20 &&
    smallUnder128 / dataFiles.length > 0.7 &&
    avgFileSizeMb < 32
  ) {
    findings.push({
      severity: 'medium',
      title: 'Sub-optimal Parquet file sizes',
      detail: `Average data file size is ${avgFileSizeMb.toFixed(2)} MiB (recommended 128–512 MiB for cloud object storage).`,
      action: 'Schedule periodic file compaction on hot write partitions.',
    })
  }

  if (orphanFileCount !== null && orphanFileCount > 0) {
    findings.push({
      severity: orphanBytes && orphanBytes > 1024 * MB ? 'high' : 'medium',
      title: 'Unreferenced orphan data files detected',
      detail: `${orphanFileCount} data files (${((orphanBytes ?? 0) / MB).toFixed(2)} MiB) exist in storage but are not referenced by any active ${tableFormat} metadata (${lineageSource}).`,
      action:
        tableFormat === 'iceberg'
          ? 'Propose cleanup_lakehouse_orphans (with >= 24h-72h safety retention guard) or run Iceberg remove_orphan_files.'
          : 'Propose cleanup_lakehouse_orphans (with >= 24h-72h safety retention guard) or run Delta VACUUM.',
    })
  }

  if (input.snapshotCount !== undefined && input.snapshotCount > 50) {
    findings.push({
      severity: 'medium',
      title: 'Snapshot metadata bloat',
      detail: `${input.snapshotCount} active snapshots retained (${metadataFiles.length} metadata files). Inflates planning latency and keeps expired data files pinned.`,
      action: 'Run expire_snapshots to retain only required time-travel window (e.g. 7 days).',
    })
  }

  return {
    tableFormat,
    totalDataFiles: dataFiles.length,
    totalDataBytes,
    avgFileSizeMb: Math.round(avgFileSizeMb * 100) / 100,
    p50FileSizeMb: Math.round(p50FileSizeMb * 100) / 100,
    smallFilesUnder16Mb: smallUnder16,
    smallFilesUnder128Mb: smallUnder128,
    smallFileRatioPct: Math.round(smallFileRatioPct * 10) / 10,
    metadataFileCount: metadataFiles.length,
    snapshotCount: input.snapshotCount ?? null,
    lineageComplete,
    lineageSource,
    ...(input.lineageReason ? { lineageReason: input.lineageReason } : {}),
    orphanFileCount,
    orphanBytes,
    orphanSampleKeys,
    partitionSkewTop5,
    findings,
  }
}

/**
 * Parse an Apache Iceberg `metadata/v*.metadata.json` document to extract
 * snapshot count, ALL Avro `manifest-list` URIs (to protect time-travel snapshots),
 * and any inline file references.
 */
export function parseIcebergMetadataJson(raw: string): {
  snapshotCount: number
  currentSnapshotId: string | number | null
  manifestListPaths: string[]
  directManifestPaths: string[]
  referencedPaths: string[]
  parseError: boolean
} {
  try {
    const parsed = JSON.parse(raw) as {
      'current-snapshot-id'?: string | number
      snapshots?: Array<{
        'snapshot-id'?: string | number
        'manifest-list'?: string
        summary?: Record<string, string>
        files?: string[]
      }>
      'active-data-files'?: string[]
    }
    const snapshots = Array.isArray(parsed.snapshots) ? parsed.snapshots : []
    const manifestLists = new Set<string>()
    const manifestPaths = new Set<string>()
    const refs: string[] = []
    if (Array.isArray(parsed['active-data-files'])) {
      refs.push(...parsed['active-data-files'])
    }
    for (const s of snapshots) {
      if (typeof s['manifest-list'] === 'string' && s['manifest-list'].trim()) {
        manifestLists.add(s['manifest-list'].trim())
      }
      if (Array.isArray((s as { manifests?: string[] }).manifests)) {
        for (const mp of (s as { manifests: string[] }).manifests) {
          if (typeof mp === 'string' && mp.trim()) manifestPaths.add(mp.trim())
        }
      }
      if (Array.isArray(s.files)) refs.push(...s.files)
    }
    return {
      snapshotCount: snapshots.length,
      currentSnapshotId: parsed['current-snapshot-id'] ?? null,
      manifestListPaths: [...manifestLists],
      directManifestPaths: [...manifestPaths],
      referencedPaths: refs,
      parseError: false,
    }
  } catch {
    return {
      snapshotCount: 0,
      currentSnapshotId: null,
      manifestListPaths: [],
      directManifestPaths: [],
      referencedPaths: [],
      parseError: true,
    }
  }
}

/**
 * Decode an Apache Iceberg Avro `manifest-list` (`snap-*.avro`) binary buffer
 * and return all referenced manifest file paths (`manifest_path`).
 */
export function parseIcebergManifestListAvro(buf: Uint8Array): string[] {
  const decoded = decodeAvroContainer(buf)
  if (decoded.truncated) {
    throw new Error('Iceberg manifest-list Avro exceeded record cap (fail-closed).')
  }
  const paths: string[] = []
  for (const rec of decoded.records) {
    const p = rec.manifest_path
    if (typeof p === 'string' && p.trim()) paths.push(p.trim())
  }
  return paths
}

/**
 * Decode an Apache Iceberg Avro `manifest` (`*-m*.avro`) binary buffer
 * and return all non-deleted data/delete file paths (`status !== 2`).
 * Per Iceberg spec: status 0 = EXISTING, 1 = ADDED, 2 = DELETED.
 */
export function parseIcebergManifestAvro(buf: Uint8Array): string[] {
  const decoded = decodeAvroContainer(buf)
  if (decoded.truncated) {
    throw new Error('Iceberg manifest Avro exceeded record cap (fail-closed).')
  }
  const paths: string[] = []
  for (const rec of decoded.records) {
    const status = typeof rec.status === 'number' ? rec.status : 1
    if (status === 2) continue // DELETED entry
    const dataFile = rec.data_file as Record<string, unknown> | undefined
    const filePath = dataFile?.file_path ?? rec.file_path
    if (typeof filePath === 'string' && filePath.trim()) {
      paths.push(filePath.trim())
    }
  }
  return paths
}

const DEFAULT_DELTA_RETENTION_MS = 7 * 86_400_000

function parseDeltaIntervalMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const m = /interval\s+(\d+)\s*(days?|hours?|minutes?|weeks?)/i.exec(raw.trim())
  if (!m?.[1] || !m[2]) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 0) return null
  const unit = m[2].toLowerCase()
  if (unit.startsWith('week')) return n * 7 * 86_400_000
  if (unit.startsWith('day')) return n * 86_400_000
  if (unit.startsWith('hour')) return n * 3_600_000
  if (unit.startsWith('minute')) return n * 60_000
  return null
}

/**
 * Replay Delta Lake `_delta_log/*.json` commit files (in version order) on top of
 * an optional checkpoint active-file set to compute the exact set of active + time-travel-protected data paths.
 *
 * Protects `remove` tombstones whose `deletionTimestamp` is within `delta.deletedFileRetentionDuration`
 * (default 7 days) so orphan cleanup NEVER breaks Delta time-travel queries.
 */
export function parseDeltaLogCommits(
  commitContents: string[],
  initialActivePaths: string[] = [],
  options?: { nowMs?: number; defaultRetentionMs?: number },
): {
  commitCount: number
  activePaths: string[]
  retainedTombstoneCount: number
  parseErrors: number
} {
  const nowMs = options?.nowMs ?? Date.now()
  let retentionMs = options?.defaultRetentionMs ?? DEFAULT_DELTA_RETENTION_MS
  const active = new Set<string>(initialActivePaths)
  const retainedTombstones = new Set<string>()
  let parseErrors = 0

  for (const content of commitContents) {
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const entry = JSON.parse(trimmed) as {
          metaData?: { configuration?: Record<string, string> }
          add?: { path?: string }
          remove?: { path?: string; deletionTimestamp?: number }
        }
        const cfgRetention = parseDeltaIntervalMs(
          entry.metaData?.configuration?.['delta.deletedFileRetentionDuration'],
        )
        if (cfgRetention !== null) retentionMs = cfgRetention
        if (entry.add?.path) {
          active.add(entry.add.path)
          retainedTombstones.delete(entry.add.path)
        }
        if (entry.remove?.path) {
          active.delete(entry.remove.path)
          if (
            typeof entry.remove.deletionTimestamp === 'number' &&
            entry.remove.deletionTimestamp > nowMs - retentionMs
          ) {
            retainedTombstones.add(entry.remove.path)
          }
        }
      } catch {
        parseErrors += 1
      }
    }
  }

  for (const p of retainedTombstones) active.add(p)
  return {
    commitCount: commitContents.length,
    activePaths: [...active],
    retainedTombstoneCount: retainedTombstones.size,
    parseErrors,
  }
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      out[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return out
}

function extractIcebergMetaVersion(key: string): number {
  const m = /(?:^|\/)v?(\d+)(?:-[a-f0-9-]+)?\.metadata\.json$/i.exec(key)
  return m?.[1] ? Number.parseInt(m[1], 10) : -1
}

export async function parseDeltaCheckpointParquet(
  duckdb: DuckDbEngine,
  checkpointBuffers: Uint8Array[],
  scratchRootDir: string,
  sessionId: string,
  retentionMs = DEFAULT_DELTA_RETENTION_MS,
): Promise<{ paths: string[]; truncated: boolean }> {
  if (checkpointBuffers.length === 0) return { paths: [], truncated: false }
  const tmpDir = mkdtempSync(join(scratchRootDir, 'delta-ckpt-'))
  try {
    const files: string[] = []
    for (let i = 0; i < checkpointBuffers.length; i++) {
      const file = join(tmpDir, `part-${i}.checkpoint.parquet`)
      writeFileSync(file, checkpointBuffers[i]!)
      files.push(file)
    }
    const paths = new Set<string>()
    let truncated = false
    const cutoffMs = Date.now() - retentionMs
    for (const f of files) {
      const escaped = f.replaceAll("'", "''")
      const res = await duckdb.query({
        sql: `SELECT add.path AS path FROM read_parquet('${escaped}') WHERE add IS NOT NULL AND add.path IS NOT NULL`,
        sessionId,
        maxRows: 50_000,
      })
      if (res.truncated) truncated = true
      for (const row of res.rows) {
        if (typeof row.path === 'string' && row.path.trim()) {
          paths.add(row.path.trim())
        }
      }
      // Also preserve recent `remove` tombstones inside the checkpoint within Delta's time-travel window
      try {
        const remRes = await duckdb.query({
          sql: `SELECT remove.path AS path, remove.deletionTimestamp AS ts FROM read_parquet('${escaped}') WHERE remove IS NOT NULL AND remove.path IS NOT NULL`,
          sessionId,
          maxRows: 50_000,
        })
        if (remRes.truncated) truncated = true
        for (const row of remRes.rows) {
          const ts = typeof row.ts === 'number' ? row.ts : Number(row.ts)
          if (
            typeof row.path === 'string' &&
            row.path.trim() &&
            Number.isFinite(ts) &&
            ts > cutoffMs
          ) {
            paths.add(row.path.trim())
          }
        }
      } catch {
        // Checkpoints without a `remove` struct column are valid
      }
    }
    return { paths: [...paths], truncated }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function extractDeltaLogVersion(key: string): number | null {
  const m = /(?:^|\/)_delta_log\/(\d+)\.(?:json|checkpoint(?:\.\d+\.\d+)?\.parquet)$/i.exec(key)
  return m?.[1] ? Number.parseInt(m[1], 10) : null
}

/**
 * Parse Apache Hudi `.hoodie/*.commit` / `.deltacommit` JSON metadata files to extract
 * active base data file paths (`partitionToWriteStats.*.path`). Tracks non-JSON/Avro commits
 * as `parseErrors` so callers fail closed instead of flagging 100% live files as orphans.
 */
export function parseHudiCommitJson(commitJsonList: string[]): {
  commitCount: number
  activePaths: string[]
  parseErrors: number
} {
  const active = new Set<string>()
  let parseErrors = 0
  for (const raw of commitJsonList) {
    try {
      const doc = JSON.parse(raw) as {
        partitionToWriteStats?: Record<string, Array<{ path?: string }>>
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        parseErrors += 1
        continue
      }
      for (const stats of Object.values(doc.partitionToWriteStats ?? {})) {
        for (const st of stats ?? []) {
          if (typeof st.path === 'string' && st.path.trim()) {
            active.add(st.path.trim())
          }
        }
      }
    } catch {
      parseErrors += 1
    }
  }
  return { commitCount: commitJsonList.length, activePaths: [...active], parseErrors }
}

/**
 * Live Lakehouse collector that auto-discovers & decodes Delta Lake (.checkpoint.parquet + JSON),
 * Apache Iceberg (metadata.json + deflate Avro OCF manifests), or Apache Hudi (.hoodie commits)
 * directly from a bucket prefix with strict fail-closed orphan guards.
 */
export async function inspectLiveTableHealth(
  deps: {
    broker: {
      listObjectsParallel: (input: {
        accountId?: string
        bucket: string
        prefix?: string
        sessionId: string
        signal?: AbortSignal
      }) => Promise<{ objects: InspectTableInput['objects']; truncated?: boolean }>
      getObjectBytes: (input: {
        accountId?: string
        bucket: string
        key: string
        sessionId: string
        actor: 'agent' | 'mcp' | 'daemon'
        signal?: AbortSignal
      }) => Promise<Uint8Array>
    }
    duckdb: DuckDbEngine
    workspaceDir: string
  },
  input: {
    accountId?: string
    bucket: string
    prefix?: string
    referencedDataKeys?: string[]
    snapshotCount?: number
    sessionId: string
    actor: 'agent' | 'mcp' | 'daemon'
    signal?: AbortSignal
  },
): Promise<TableHealthReport> {
  const prefix = input.prefix ?? ''
  const listed = await deps.broker.listObjectsParallel({
    accountId: input.accountId,
    bucket: input.bucket,
    prefix,
    sessionId: input.sessionId,
    signal: input.signal,
  })

  const fetchKey = (key: string) =>
    deps.broker.getObjectBytes({
      accountId: input.accountId,
      bucket: input.bucket,
      key,
      sessionId: input.sessionId,
      actor: input.actor,
      signal: input.signal,
    })

  let referencedDataKeys = input.referencedDataKeys
  let snapshotCount = input.snapshotCount
  let lineageComplete: boolean | undefined = referencedDataKeys ? true : undefined
  let lineageSource: LineageSource | undefined = referencedDataKeys ? 'explicit' : undefined
  let lineageReason: string | undefined

  if (listed.truncated && !referencedDataKeys) {
    lineageComplete = false
    lineageSource = 'incomplete'
    lineageReason =
      'Bucket listing was truncated before reaching all objects — refusing orphan classification (fail-closed).'
  } else if (!referencedDataKeys) {
    const icebergMetas = listed.objects
      .filter((o) => /(?:^|\/)metadata\/.*\.metadata\.json$/i.test(o.key))
      .sort((a, b) => {
        const va = extractIcebergMetaVersion(a.key)
        const vb = extractIcebergMetaVersion(b.key)
        if (va >= 0 && vb >= 0 && va !== vb) return va - vb
        const ta = a.lastModified ? Date.parse(a.lastModified) : 0
        const tb = b.lastModified ? Date.parse(b.lastModified) : 0
        if (ta !== tb) return ta - tb
        return a.key.localeCompare(b.key)
      })
    const deltaJsonLogs = listed.objects
      .filter((o) => /(?:^|\/)_delta_log\/\d+\.json$/i.test(o.key))
      .map((o) => ({ obj: o, ver: extractDeltaLogVersion(o.key) ?? -1 }))
      .filter((x) => x.ver >= 0)
      .sort((a, b) => a.ver - b.ver)
    const deltaCheckpoints = listed.objects
      .filter((o) => /(?:^|\/)_delta_log\/\d+\.checkpoint(?:\.\d+\.\d+)?\.parquet$/i.test(o.key))
      .map((o) => ({ obj: o, ver: extractDeltaLogVersion(o.key) ?? -1 }))
      .filter((x) => x.ver >= 0)
      .sort((a, b) => a.ver - b.ver)
    // Delta 3.0 V2 checkpoints (`*.checkpoint.<uuid>.parquet`/`.json`) & `_delta_log/_sidecars/`
    const hasDeltaV2Checkpoint = listed.objects.some((o) =>
      /(?:^|\/)_delta_log\/(?:\d+\.checkpoint\.[0-9a-f-]{8,}\.(?:parquet|json)|_sidecars\/)/i.test(
        o.key,
      ),
    )

    if (deltaJsonLogs.length > 0 || deltaCheckpoints.length > 0 || hasDeltaV2Checkpoint) {
      try {
        if (hasDeltaV2Checkpoint) {
          lineageComplete = false
          lineageSource = 'incomplete'
          lineageReason =
            'Delta 3.0 V2 checkpoint / _sidecars detected — refusing orphan classification (fail-closed).'
        } else {
          let baseActive: string[] = []
          let startAfterVer = -1
          let checkpointTruncated = false
          let checkpointIncomplete = false
          if (deltaCheckpoints.length > 0) {
            const maxCkptVer = deltaCheckpoints.at(-1)!.ver
            const parts = deltaCheckpoints.filter((c) => c.ver === maxCkptVer)
            // Verify multi-part checkpoints (`NNNN.checkpoint.0001.0005.parquet`) have all N parts present
            const multiMatch = /\.checkpoint\.(\d+)\.(\d+)\.parquet$/i.exec(parts[0]!.obj.key)
            if (multiMatch?.[2]) {
              const expectedParts = Number.parseInt(multiMatch[2], 10)
              if (parts.length !== expectedParts) {
                checkpointIncomplete = true
              }
            }
            if (!checkpointIncomplete) {
              const ckptBuffers = await mapConcurrent(parts, 6, (p) => fetchKey(p.obj.key))
              const parsedCkpt = await parseDeltaCheckpointParquet(
                deps.duckdb,
                ckptBuffers,
                deps.workspaceDir,
                input.sessionId,
              )
              baseActive = parsedCkpt.paths
              checkpointTruncated = parsedCkpt.truncated
              startAfterVer = maxCkptVer
            }
          }
          const replayLogs = deltaJsonLogs.filter((l) => l.ver > startAfterVer)
          // Verify contiguous commit sequence without version gaps
          let versionGap: string | null = null
          let expectedVer = startAfterVer + 1
          for (const log of replayLogs) {
            if (log.ver !== expectedVer) {
              versionGap = `Missing Delta commit version v${expectedVer} (found v${log.ver}).`
              break
            }
            expectedVer += 1
          }
          if (checkpointIncomplete) {
            lineageComplete = false
            lineageSource = 'incomplete'
            lineageReason =
              'Incomplete multi-part Delta checkpoint — refusing orphan classification (fail-closed).'
          } else if (checkpointTruncated) {
            lineageComplete = false
            lineageSource = 'incomplete'
            lineageReason =
              'Delta checkpoint exceeded 50,000 active files — refusing orphan classification (fail-closed).'
          } else if (startAfterVer < 0 && replayLogs.length > 0 && replayLogs[0]!.ver > 0) {
            lineageComplete = false
            lineageSource = 'incomplete'
            lineageReason = `Delta _delta_log starts at v${replayLogs[0]!.ver} without checkpoint.parquet.`
          } else if (versionGap) {
            lineageComplete = false
            lineageSource = 'incomplete'
            lineageReason = `${versionGap} Refusing orphan classification (fail-closed).`
          } else {
            const commitBuffers = await mapConcurrent(replayLogs, 6, (e) => fetchKey(e.obj.key))
            const commits = commitBuffers.map((b) => Buffer.from(b).toString('utf8'))
            const parsedCommits = parseDeltaLogCommits(commits, baseActive)
            if (parsedCommits.parseErrors > 0) {
              lineageComplete = false
              lineageSource = 'incomplete'
              lineageReason = `Delta _delta_log contained ${parsedCommits.parseErrors} corrupt/unparseable JSON line(s) — refusing orphan classification (fail-closed).`
            } else {
              referencedDataKeys = parsedCommits.activePaths
              snapshotCount ??= (replayLogs.at(-1)?.ver ?? startAfterVer) + 1
              lineageComplete = true
              lineageSource = startAfterVer >= 0 ? 'delta_checkpoint_and_json' : 'delta_json_only'
            }
          }
        }
      } catch (err) {
        lineageComplete = false
        lineageSource = 'incomplete'
        lineageReason = `Delta lineage decode error: ${err instanceof Error ? err.message : String(err)}`
      }
    } else if (icebergMetas.length > 0) {
      try {
        // Respect Hadoop-catalog metadata/version-hint.text when present
        let selectedMeta = icebergMetas.at(-1)!
        const versionHintObj = listed.objects.find((o) =>
          /(?:^|\/)metadata\/version-hint\.text$/i.test(o.key),
        )
        if (versionHintObj) {
          try {
            const hintNum = Number.parseInt(
              Buffer.from(await fetchKey(versionHintObj.key))
                .toString('utf8')
                .trim(),
              10,
            )
            if (Number.isInteger(hintNum)) {
              const hinted = icebergMetas.find((m) => extractIcebergMetaVersion(m.key) === hintNum)
              if (hinted) selectedMeta = hinted
            }
          } catch {
            // Fall back to latest sorted metadata JSON
          }
        }
        const metaBytes = await fetchKey(selectedMeta.key)
        const parsedIce = parseIcebergMetadataJson(Buffer.from(metaBytes).toString('utf8'))
        if (parsedIce.parseError) {
          throw new Error(`Malformed Iceberg metadata JSON in ${selectedMeta.key}`)
        }
        snapshotCount ??= parsedIce.snapshotCount
        if (parsedIce.manifestListPaths.length > 0 || parsedIce.directManifestPaths.length > 0) {
          const allRefs = new Set<string>(parsedIce.referencedPaths)
          const manifestPaths = new Set<string>(parsedIce.directManifestPaths)
          if (parsedIce.manifestListPaths.length > 0) {
            const mlBuffers = await mapConcurrent(parsedIce.manifestListPaths, 6, (mlPath) =>
              fetchKey(normalizeStorageUriToKey(mlPath, prefix)),
            )
            for (const mlBytes of mlBuffers) {
              for (const mp of parseIcebergManifestListAvro(mlBytes)) manifestPaths.add(mp)
            }
          }
          const mBuffers = await mapConcurrent([...manifestPaths], 6, (mPath) =>
            fetchKey(normalizeStorageUriToKey(mPath, prefix)),
          )
          for (const mBytes of mBuffers) {
            for (const dp of parseIcebergManifestAvro(mBytes)) allRefs.add(dp)
          }
          referencedDataKeys = [...allRefs]
          lineageComplete = true
          lineageSource = 'iceberg_avro'
        } else if (parsedIce.referencedPaths.length > 0 || parsedIce.snapshotCount === 0) {
          referencedDataKeys = parsedIce.referencedPaths
          lineageComplete = true
          lineageSource = 'iceberg_json'
        } else {
          lineageComplete = false
          lineageSource = 'incomplete'
          lineageReason = 'Iceberg metadata has snapshots without readable Avro manifest lists.'
        }
      } catch (err) {
        lineageComplete = false
        lineageSource = 'incomplete'
        lineageReason = `Iceberg lineage decode error: ${err instanceof Error ? err.message : String(err)}`
      }
    } else {
      const hudiCommits = listed.objects
        .filter((o) => /(?:^|\/)\.hoodie\/\d+\.(?:commit|deltacommit)$/i.test(o.key))
        .sort((a, b) => a.key.localeCompare(b.key))
      const hasHudiComplexTimeline = listed.objects.some((o) =>
        /(?:^|\/)\.hoodie\/(?:archived\/|\d+\.(?:replacecommit|compaction|clean|rollback|savepoint|restore))/i.test(
          o.key,
        ),
      )
      const hasHudiMorLogs = listed.objects.some((o) => /\.log\.\d+_/i.test(o.key))
      if (hudiCommits.length > 0) {
        try {
          const slice = hudiCommits.slice(-30)
          const bufs = await mapConcurrent(slice, 6, (hc) => fetchKey(hc.key))
          const contents = bufs.map((b) => Buffer.from(b).toString('utf8'))
          const parsedHudi = parseHudiCommitJson(contents)
          snapshotCount = hudiCommits.length
          if (
            hasHudiComplexTimeline ||
            hasHudiMorLogs ||
            hudiCommits.length > 30 ||
            parsedHudi.parseErrors > 0
          ) {
            lineageComplete = false
            lineageSource = 'incomplete'
            lineageReason =
              parsedHudi.parseErrors > 0
                ? `Hudi timeline contains ${parsedHudi.parseErrors} binary/Avro or unparseable commit file(s) — refusing orphan classification (fail-closed).`
                : hasHudiMorLogs
                  ? 'Hudi Merge-On-Read (.log.*) delta files detected — refusing orphan classification (fail-closed).'
                  : hasHudiComplexTimeline
                    ? 'Hudi table has archived/replacecommit/compaction/clean/rollback timeline entries — refusing orphan classification (fail-closed).'
                    : 'Hudi table exceeds 30 commits — refusing orphan classification (fail-closed).'
          } else {
            referencedDataKeys = parsedHudi.activePaths
            lineageComplete = true
            lineageSource = 'hudi_commits'
          }
        } catch (err) {
          lineageComplete = false
          lineageSource = 'incomplete'
          lineageReason = `Hudi commit decode error: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
  }

  return analyzeTableHealth({
    prefix,
    objects: listed.objects,
    referencedDataKeys,
    snapshotCount,
    lineageComplete,
    lineageSource,
    lineageReason,
  })
}
