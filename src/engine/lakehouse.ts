/**
 * Direct Cloud Lakehouse Inspector (Apache Iceberg & Delta Lake).
 *
 * Reads `_delta_log/*.json` and `metadata/*.metadata.json` directly from cloud buckets
 * via StorageDriver (zero local download required!).
 * Produces table schema, partitions, snapshot timeline, small-file ratio, orphan-file
 * risk, and safe engine-native maintenance SQL commands.
 */
import type { StorageDriver } from '../drivers/types.js'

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

export interface LakehouseTableReport {
  format: 'delta' | 'iceberg'
  bucket: string
  tablePath: string
  tableName: string
  formatVersion?: string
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
}

async function readCloudText(
  driver: StorageDriver,
  bucket: string,
  key: string,
  maxBytes = 512 * 1024,
): Promise<string> {
  const bytes = await driver.getObjectRange(bucket, key, 0, maxBytes - 1)
  return Buffer.from(bytes).toString('utf8')
}

export async function inspectCloudLakehouseTables(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
): Promise<LakehouseTableReport[]> {
  const allObjects: Array<{ key: string; size: number; isFolder: boolean; lastModified?: string }> =
    []
  let cursor: string | undefined
  let listingTruncated = false
  for (let p = 0; p < 5; p++) {
    const page = await driver.listObjects(bucket, { prefix, delimiter: '', cursor, maxKeys: 1000 })
    for (const o of page.objects) {
      if (!o.isFolder) allObjects.push(o)
    }
    if (!page.truncated || !page.nextCursor) {
      listingTruncated = false
      break
    }
    listingTruncated = true
    cursor = page.nextCursor
  }

  // Detect Delta tables (`.../_delta_log/<n>.json`) and Iceberg tables (`.../metadata/*.metadata.json`)
  const deltaRoots = new Set<string>()
  const icebergRoots = new Map<string, string[]>()

  for (const o of allObjects) {
    const deltaIdx = o.key.indexOf('_delta_log/')
    if (deltaIdx >= 0 && o.key.endsWith('.json')) {
      deltaRoots.add(o.key.slice(0, deltaIdx))
    }
    const iceMatch = /^(.*)metadata\/[^/]+\.metadata\.json$/i.exec(o.key)
    if (iceMatch) {
      const root = iceMatch[1] || ''
      const arr = icebergRoots.get(root) || []
      arr.push(o.key)
      icebergRoots.set(root, arr)
    }
  }

  const reports: LakehouseTableReport[] = []

  // 1. Inspect Delta Lake tables
  for (const root of deltaRoots) {
    const allDeltaCommits = allObjects
      .filter((o) => o.key.startsWith(`${root}_delta_log/`) && /\/\d+\.json$/.test(`/${o.key}`))
      .map((o) => o.key)
      .sort()
    const hasCheckpoints = allObjects.some(
      (o) => o.key.startsWith(`${root}_delta_log/`) && o.key.includes('.checkpoint.'),
    )
    const firstCommitNum = Number(allDeltaCommits[0]?.split('/').pop()?.replace('.json', '') ?? '0')
    const completeHistory =
      !listingTruncated && allDeltaCommits.length <= 30 && !hasCheckpoints && firstCommitNum === 0
    const commitKeys = allDeltaCommits.slice(-30)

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

    for (const ck of commitKeys) {
      const text = await readCloudText(driver, bucket, ck).catch(() => '')
      let added = 0
      let removed = 0
      let commitTs = ''
      for (const ln of text.split(/\r?\n/)) {
        if (!ln.trim()) continue
        try {
          const entry = JSON.parse(ln) as Record<string, any>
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
              commitTs = new Date(Number(entry.add.modificationTime)).toISOString()
            }
          }
          if (entry.remove?.path) {
            activeFiles.delete(decodeDeltaPath(String(entry.remove.path)))
            removed++
            if (entry.remove.deletionTimestamp) {
              commitTs = new Date(Number(entry.remove.deletionTimestamp)).toISOString()
            }
          }
        } catch {
          // ignore malformed line
        }
      }
      const verNum = ck.split('/').pop()?.replace('.json', '') || ck
      snapshots.push({
        id: `v${Number(verNum)}`,
        timestamp: commitTs || new Date().toISOString(),
        operation: removed > 0 && added > 0 ? 'OPTIMIZE / MERGE' : added > 0 ? 'WRITE' : 'DELETE',
        summary: `+${added} file(s), -${removed} file(s)`,
      })
    }

    const dataFiles = allObjects.filter(
      (o) =>
        o.key.startsWith(root) &&
        !o.key.startsWith(`${root}_delta_log/`) &&
        o.key.endsWith('.parquet'),
    )
    // Fail-closed: only flag orphan Parquet files when full Delta log history from v0 was replayed without checkpoints
    const orphanCandidates = completeHistory
      ? dataFiles
          .filter((o) => !activeFiles.has(o.key.slice(root.length)))
          .map((o) => ({ key: o.key, size: o.size }))
      : []

    let activeBytes = 0
    let smallFiles = 0
    for (const sz of activeFiles.values()) {
      activeBytes += sz
      if (sz < 32 * 1024 * 1024) smallFiles++
    }

    const tableName = root.replace(/\/$/, '').split('/').pop() || bucket
    const recs: string[] = []
    if (!completeHistory) {
      recs.push(
        listingTruncated
          ? 'Bucket listing exceeded the 5,000-object scan cap; orphan file detection skipped to avoid false positives (narrow prefix or run VACUUM DRY RUN in Spark/Databricks).'
          : 'Delta log contains checkpoints or >30 commits; orphan file detection skipped to avoid false positives (run VACUUM DRY RUN in Spark/Databricks for full state).',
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
      schema,
      partitions,
      snapshots: snapshots.reverse(),
      activeDataFiles: completeHistory
        ? activeFiles.size
        : Math.max(activeFiles.size, dataFiles.length),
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
      safeSqlCommands: [
        `OPTIMIZE delta.\`s3://${bucket}/${root.replace(/\/$/, '')}\`;`,
        `VACUUM delta.\`s3://${bucket}/${root.replace(/\/$/, '')}\` RETAIN 168 HOURS DRY RUN;`,
      ],
    })
  }

  // 2. Inspect Apache Iceberg tables
  const parseIcebergMetaVersion = (key: string): number => {
    const file = key.split('/').pop() || ''
    const m = /^v?(\d+)(?:[-.].*)?\.metadata\.json$/i.exec(file)
    return m ? Number(m[1]) : -1
  }
  for (const [root, metaKeys] of icebergRoots.entries()) {
    const latestMetaKey = [...metaKeys]
      .sort((a, b) => {
        const va = parseIcebergMetaVersion(a)
        const vb = parseIcebergMetaVersion(b)
        if (va !== vb) return va - vb
        return a.localeCompare(b)
      })
      .pop()!
    const text = await readCloudText(driver, bucket, latestMetaKey, 4 * 1024 * 1024).catch(() => '')
    let parsed: Record<string, any> = {}
    try {
      parsed = JSON.parse(text) as Record<string, any>
    } catch {
      continue
    }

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

    const snapshots: LakehouseSnapshot[] = (Array.isArray(parsed.snapshots) ? parsed.snapshots : [])
      .map((s: any) => ({
        id: String(s['snapshot-id']),
        timestamp: s['timestamp-ms'] ? new Date(Number(s['timestamp-ms'])).toISOString() : '',
        operation: String(s.summary?.operation || 'append').toUpperCase(),
        summary: s.summary?.['total-records']
          ? `${s.summary['added-data-files'] ?? '?'} files · ${s.summary['total-records']} rows`
          : JSON.stringify(s.summary || {}),
      }))
      .reverse()

    const dataFiles = allObjects.filter(
      (o) => o.key.startsWith(`${root}data/`) && o.key.endsWith('.parquet'),
    )
    const activeBytes = dataFiles.reduce((s, f) => s + f.size, 0)
    const smallFiles = dataFiles.filter((f) => f.size < 32 * 1024 * 1024).length
    const tableName = root.replace(/\/$/, '').split('/').pop() || bucket
    const recs: string[] = []
    if (snapshots.length > 10) {
      recs.push(
        `Table has ${snapshots.length} retained snapshots — schedule expire_snapshots to bound metadata bloat.`,
      )
    }
    if (smallFiles > 0) {
      recs.push(
        `${smallFiles} data file(s) under 32 MiB — consider Iceberg rewrite_data_files compaction.`,
      )
    }
    if (recs.length === 0) recs.push('Iceberg v2 metadata and snapshot lineage look healthy.')

    reports.push({
      format: 'iceberg',
      bucket,
      tablePath: root || '/',
      tableName,
      formatVersion: `Iceberg v${parsed['format-version'] ?? 2}`,
      schema,
      partitions,
      snapshots,
      activeDataFiles: dataFiles.length,
      activeBytes,
      smallFilesUnder32MiB: smallFiles,
      orphanCandidates: [],
      healthStatus: smallFiles > 2 ? 'needs-compaction' : 'healthy',
      recommendations: recs,
      safeSqlCommands: [
        `CALL system.rewrite_data_files(table => '${tableName}');`,
        `CALL system.expire_snapshots(table => '${tableName}', older_than => TIMESTAMP '${new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 19)}');`,
        `CALL system.remove_orphan_files(table => '${tableName}', dry_run => true);`,
      ],
    })
  }

  return reports
}
