/**
 * Deterministic Truth Engine #3: Lakehouse Table Format Health Inspector
 * (Parquet / Apache Iceberg / Delta Lake).
 *
 * Inspects object-level layouts and Iceberg/Delta metadata WITHOUT needing Spark/Trino:
 * - Small-file problem quantification (<16 MiB, <128 MiB vs optimal 128–512 MiB)
 * - Unreferenced orphan data file detection (data files not in active Iceberg/Delta metadata)
 * - Snapshot / transaction log retention bloat
 * - Partition skew detection
 */
import type { ListObjectsItem } from '../storage/broker.js'

export interface TableHealthReport {
  tableFormat: 'iceberg' | 'delta' | 'parquet_prefix' | 'unknown'
  totalDataFiles: number
  totalDataBytes: number
  avgFileSizeMb: number
  p50FileSizeMb: number
  smallFilesUnder16Mb: number
  smallFilesUnder128Mb: number
  smallFileRatioPct: number
  metadataFileCount: number
  snapshotCount: number | null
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
   * Delta log `add` actions. When provided, orphan data files are computed exactly.
   */
  referencedDataKeys?: string[]
  snapshotCount?: number
}

const MB = 1024 * 1024

export function analyzeTableHealth(input: InspectTableInput): TableHealthReport {
  const prefix = input.prefix.replace(/\/+$/, '')
  const rel = (key: string) =>
    prefix && key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : key

  const hasIcebergMeta = input.objects.some((o) =>
    /(?:^|\/)metadata\/.*\.metadata\.json$/i.test(o.key),
  )
  const hasDeltaLog = input.objects.some((o) => /(?:^|\/)_delta_log\/\d+\.json$/i.test(o.key))
  const parquetFiles = input.objects.filter((o) => /\.(parquet|pq)$/i.test(o.key))

  const tableFormat: TableHealthReport['tableFormat'] = hasIcebergMeta
    ? 'iceberg'
    : hasDeltaLog
      ? 'delta'
      : parquetFiles.length > 0
        ? 'parquet_prefix'
        : 'unknown'

  const metadataFiles = input.objects.filter((o) => /(?:^|\/)(metadata|_delta_log)\//i.test(o.key))

  const dataFiles = parquetFiles.filter((o) => !/(?:^|\/)(metadata|_delta_log)\//i.test(o.key))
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

  // Orphan data file calculation (when active manifest/delta references are provided)
  let orphanFileCount: number | null = null
  let orphanBytes: number | null = null
  let orphanSampleKeys: string[] = []
  if (input.referencedDataKeys) {
    const refSet = new Set(input.referencedDataKeys.map((k) => k.replace(/^s3a?:\/\/[^/]+\//, '')))
    const orphans = dataFiles.filter((f) => !refSet.has(f.key) && !refSet.has(rel(f.key)))
    orphanFileCount = orphans.length
    orphanBytes = orphans.reduce((sum, f) => sum + f.size, 0)
    orphanSampleKeys = orphans.slice(0, 20).map((f) => f.key)
  }

  const findings: TableHealthReport['findings'] = []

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
      detail: `${orphanFileCount} data files (${((orphanBytes ?? 0) / MB).toFixed(2)} MiB) exist in storage but are not referenced by active table metadata.`,
      action:
        tableFormat === 'iceberg'
          ? 'Run remove_orphan_files (with safe retention window >= 72h) after verifying no active writers.'
          : 'Run Delta VACUUM (respecting retention threshold) to reclaim orphan storage.',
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
    orphanFileCount,
    orphanBytes,
    orphanSampleKeys,
    partitionSkewTop5,
    findings,
  }
}

/**
 * Parse an Apache Iceberg `metadata/v*.metadata.json` document to extract
 * active snapshot count and any directly listed file references.
 */
export function parseIcebergMetadataJson(raw: string): {
  snapshotCount: number
  currentSnapshotId: string | number | null
  referencedPaths: string[]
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
    const refs: string[] = []
    if (Array.isArray(parsed['active-data-files'])) {
      refs.push(...parsed['active-data-files'])
    }
    for (const s of snapshots) {
      if (Array.isArray(s.files)) refs.push(...s.files)
    }
    return {
      snapshotCount: snapshots.length,
      currentSnapshotId: parsed['current-snapshot-id'] ?? null,
      referencedPaths: refs,
    }
  } catch {
    return { snapshotCount: 0, currentSnapshotId: null, referencedPaths: [] }
  }
}

/**
 * Replay Delta Lake `_delta_log/*.json` commit files (in version order) to compute
 * the exact set of currently active data file paths (`add` minus `remove`).
 */
export function parseDeltaLogCommits(commitContents: string[]): {
  commitCount: number
  activePaths: string[]
} {
  const active = new Set<string>()
  for (const content of commitContents) {
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const entry = JSON.parse(trimmed) as {
          add?: { path?: string }
          remove?: { path?: string }
        }
        if (entry.add?.path) active.add(entry.add.path)
        if (entry.remove?.path) active.delete(entry.remove.path)
      } catch {
        // ignore malformed line
      }
    }
  }
  return { commitCount: commitContents.length, activePaths: [...active] }
}
