/**
 * Direct Cloud Lakehouse Inspector (Apache Iceberg & Delta Lake).
 *
 * Reads `_delta_log/*.json` and `metadata/*.metadata.json` directly from cloud buckets
 * via StorageDriver (zero local download required!).
 * Produces table schema, partitions, snapshot timeline, small-file ratio, orphan-file
 * risk, and safe engine-native maintenance SQL commands.
 */
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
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

const MAX_DELTA_CHECKPOINT_ROWS = 50_000

async function readDeltaCheckpointRows(
  driver: StorageDriver,
  bucket: string,
  key: string,
  size: number,
): Promise<Array<Record<string, any>> | null> {
  if (size <= 0 || size > 16 * 1024 * 1024) return null
  try {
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
    if (!page.truncated) {
      listingTruncated = false
      break
    }
    listingTruncated = true
    if (!page.nextCursor) {
      break
    }
    cursor = page.nextCursor
  }

  // Detect Delta tables (`.../_delta_log/<n>.json`) and Iceberg tables (`.../metadata/*.metadata.json`)
  const deltaRoots = new Set<string>()
  const icebergRoots = new Map<string, Array<{ key: string; lastModified?: string }>>()

  for (const o of allObjects) {
    const deltaIdx = o.key.indexOf('_delta_log/')
    if (deltaIdx >= 0 && (o.key.endsWith('.json') || o.key.includes('.checkpoint.'))) {
      deltaRoots.add(o.key.slice(0, deltaIdx))
    }
    const iceMatch = /^(.*)metadata\/[^/]+\.metadata\.json$/i.exec(o.key)
    if (iceMatch) {
      const root = iceMatch[1] || ''
      const arr = icebergRoots.get(root) || []
      arr.push({ key: o.key, lastModified: o.lastModified })
      icebergRoots.set(root, arr)
    }
  }

  const reports: LakehouseTableReport[] = []
  const MAX_FULL_DELTA_REPLAY = 250

  // 1. Inspect Delta Lake tables
  for (const root of deltaRoots) {
    const logPrefix = `${root}_delta_log/`
    const allDeltaCommits = allObjects
      .filter((o) => o.key.startsWith(logPrefix) && /\/\d+\.json$/.test(`/${o.key}`))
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
    for (const o of allObjects) {
      if (!o.key.startsWith(logPrefix)) continue
      const base = o.key.slice(logPrefix.length)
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
      return { added, removed, commitTs }
    }

    let completeHistory = false
    let commitsToReplay = allDeltaCommits
    const latestCompleteCheckpointVer = [...checkpointGroups.entries()]
      .filter(([, g]) => g.files.length === g.expectedParts)
      .map(([v]) => v)
      .sort((a, b) => b - a)[0]

    if (!listingTruncated && latestCompleteCheckpointVer !== undefined && !hasUnknownCheckpoint) {
      const grp = checkpointGroups.get(latestCompleteCheckpointVer)!
      let cpOk = true
      for (const f of grp.files) {
        const rows = await readDeltaCheckpointRows(driver, bucket, f.key, f.size)
        if (!rows) {
          cpOk = false
          break
        }
        for (const row of rows) {
          try {
            applyDeltaEntry(row)
          } catch {
            // ignore malformed checkpoint row
          }
        }
      }
      if (cpOk) {
        const postCp = allDeltaCommits.filter((c) => c.ver > latestCompleteCheckpointVer)
        const isContiguous = postCp.every((c, i) => c.ver === latestCompleteCheckpointVer + 1 + i)
        if (postCp.length <= MAX_FULL_DELTA_REPLAY && isContiguous) {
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
      !listingTruncated &&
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

    for (const ck of commitsToReplay) {
      const text = await readCloudText(driver, bucket, ck.key).catch(() => '')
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

    const dataFiles = allObjects.filter(
      (o) => o.key.startsWith(root) && !o.key.startsWith(logPrefix) && o.key.endsWith('.parquet'),
    )
    // Fail-closed: only flag orphan Parquet files when full Delta state was reconstructed without truncation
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
          ? 'Bucket listing was truncated; orphan file detection skipped to avoid false positives (narrow prefix or run VACUUM DRY RUN in Spark/Databricks).'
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
      schema,
      partitions,
      snapshots: snapshots.slice(-50).reverse(),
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
  const allObjectKeys = new Set(allObjects.map((o) => o.key))
  for (const [root, metaEntries] of icebergRoots.entries()) {
    // 2a. Prefer explicit version-hint.text when present and matched
    let hintedVer: number | null = null
    const hintKey = `${root}metadata/version-hint.text`
    if (allObjectKeys.has(hintKey)) {
      const hintTxt = await readCloudText(driver, bucket, hintKey, 1024).catch(() => '')
      const parsedHint = Number(hintTxt.trim())
      if (Number.isInteger(parsedHint) && parsedHint >= 0) hintedVer = parsedHint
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

    // When top candidates share the same version (or are UUID-named with ver === -1),
    // inspect their JSON `last-updated-ms` to pick the genuine latest metadata file.
    const topVer = parseIcebergMetaVersion(ranked[0]!.key)
    const tiedTop = ranked
      .filter((e) => parseIcebergMetaVersion(e.key) === topVer)
      .slice(0, topVer === -1 ? 5 : 3)

    let parsed: Record<string, any> | null = null
    let bestUpdatedMs = -1
    for (const cand of tiedTop) {
      const text = await readCloudText(driver, bucket, cand.key, 4 * 1024 * 1024).catch(() => '')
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
