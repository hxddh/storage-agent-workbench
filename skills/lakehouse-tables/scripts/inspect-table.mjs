#!/usr/bin/env node
/**
 * Deterministic Lakehouse Metadata & Orphan Inspector (Iceberg Avro OCF, Delta Lake, Apache Hudi).
 * Standalone zero-dependency CLI tool bundled with the `lakehouse-tables` Skill.
 *
 * It works on a local copy of the table and never deletes anything. Orphans are listed only when
 * every file reference could be read. Otherwise `lineageComplete` is false, the orphan fields are
 * null (unknown), and `warnings` says why.
 *
 * Usage:
 *   node inspect-table.mjs --format delta --dir /tmp/my-delta-table [--retention-days 7]
 *   node inspect-table.mjs --format iceberg --dir /tmp/my-iceberg-table
 *   node inspect-table.mjs --format hudi --dir /tmp/my-hudi-table
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, inflateRawSync } from 'node:zlib'

/** Also the minimum: a file younger than this may belong to a write that is still running. */
const MIN_RETENTION_MS = 7 * 24 * 3600 * 1000

// ---- Minimal Avro OCF (null + deflate) decoder for Iceberg manifests ----
function readVarInt(buf, st) {
  let n = 0n
  let shift = 0n
  while (true) {
    if (st.pos >= buf.length) throw new Error('Avro data ends early')
    const b = BigInt(buf[st.pos++])
    n |= (b & 0x7fn) << shift
    if ((b & 0x80n) === 0n) break
    shift += 7n
  }
  return Number((n >> 1n) ^ -(n & 1n))
}

function readBytes(buf, st) {
  const len = readVarInt(buf, st)
  if (len < 0 || st.pos + len > buf.length) throw new Error('Avro bounds error')
  const slice = buf.subarray(st.pos, st.pos + len)
  st.pos += len
  return slice
}

function readValue(buf, st, schema) {
  if (typeof schema === 'string') {
    switch (schema) {
      case 'null': return null
      case 'boolean': return buf[st.pos++] !== 0
      case 'int':
      case 'long': return readVarInt(buf, st)
      case 'float': { const v = buf.readFloatLE(st.pos); st.pos += 4; return v }
      case 'double': { const v = buf.readDoubleLE(st.pos); st.pos += 8; return v }
      case 'bytes': return readBytes(buf, st)
      case 'string': return readBytes(buf, st).toString('utf8')
      // Skipping an unknown type would misread every value after it.
      default: throw new Error(`Unsupported Avro type: ${schema}`)
    }
  }
  if (Array.isArray(schema)) {
    const idx = readVarInt(buf, st)
    if (schema[idx] === undefined) throw new Error('Avro union index out of range')
    return readValue(buf, st, schema[idx])
  }
  if (schema && typeof schema === 'object') {
    switch (schema.type) {
      case 'record': {
        const rec = {}
        for (const f of schema.fields || []) rec[f.name] = readValue(buf, st, f.type)
        return rec
      }
      case 'array': {
        const arr = []
        while (true) {
          let count = readVarInt(buf, st)
          if (count === 0) break
          if (count < 0) { count = -count; readVarInt(buf, st) }
          for (let i = 0; i < count; i++) arr.push(readValue(buf, st, schema.items))
        }
        return arr
      }
      case 'map': {
        const map = {}
        while (true) {
          let count = readVarInt(buf, st)
          if (count === 0) break
          if (count < 0) { count = -count; readVarInt(buf, st) }
          for (let i = 0; i < count; i++) {
            const k = readBytes(buf, st).toString('utf8')
            map[k] = readValue(buf, st, schema.values)
          }
        }
        return map
      }
      case 'enum': return (schema.symbols || [])[readVarInt(buf, st)] ?? null
      case 'fixed': { const s = buf.subarray(st.pos, st.pos + schema.size); st.pos += schema.size; return s }
      default: return readValue(buf, st, schema.type)
    }
  }
  throw new Error('Invalid Avro schema')
}

export function decodeAvroOcf(buf, maxRecords = 200_000) {
  if (buf.length < 4 || buf.subarray(0, 4).toString('binary') !== 'Obj\x01') {
    throw new Error('Invalid Avro OCF magic header')
  }
  const st = { pos: 4 }
  const meta = readValue(buf, st, { type: 'map', values: 'bytes' })
  const schema = JSON.parse(meta['avro.schema'].toString('utf8'))
  const codec = meta['avro.codec'] ? meta['avro.codec'].toString('utf8') : 'null'
  const sync = buf.subarray(st.pos, st.pos + 16)
  st.pos += 16

  const records = []
  let truncated = false
  while (st.pos < buf.length) {
    const count = readVarInt(buf, st)
    const blockLen = readVarInt(buf, st)
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !Number.isSafeInteger(blockLen) ||
      blockLen < 0 ||
      st.pos + blockLen + 16 > buf.length
    ) {
      throw new Error('Corrupt Avro OCF block header')
    }
    const raw = buf.subarray(st.pos, st.pos + blockLen)
    st.pos += blockLen
    const marker = buf.subarray(st.pos, st.pos + 16)
    st.pos += 16
    if (!marker.equals(sync)) throw new Error('Avro sync marker mismatch')
    let decoded = raw
    if (codec === 'deflate') decoded = inflateRawSync(raw, { maxOutputLength: 64 * 1024 * 1024 })
    else if (codec !== 'null') throw new Error(`Unsupported Avro codec: ${codec}`)
    const bst = { pos: 0 }
    for (let i = 0; i < count; i++) {
      if (records.length >= maxRecords) { truncated = true; break }
      records.push(readValue(decoded, bst, schema))
    }
    if (truncated) break
  }
  return { records, truncated }
}

/** Returns null when not set, NaN when set to something this script cannot read. */
function parseDeltaIntervalMs(val) {
  if (val === undefined || val === null) return null
  const m = /^\s*(?:interval\s+)?(\d+)\s+(second|minute|hour|day|week)s?\s*$/i.exec(String(val))
  if (!m) return Number.NaN
  const unit = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5 }[m[2].toLowerCase()]
  return Number(m[1]) * unit
}

/** Delta identifies a logical file by (path, deletionVector.uniqueId), not by path alone. */
function deltaFileKey(action) {
  const dv = action.deletionVector
  const dvId = dv?.storageType ? `${dv.storageType}${dv.pathOrInlineDv}@${dv.offset ?? ''}` : ''
  return `${decodeURIComponent(action.path)}\0${dvId}`
}

/**
 * Replays commits from version 0. `activePaths` are files in use or removed within the retention;
 * `expiredPaths` were removed longer ago than that.
 */
export function parseDeltaCommits(commitTexts, nowMs = Date.now(), requestedRetentionMs = MIN_RETENTION_MS) {
  let configuredRetentionMs = null
  const live = new Set()
  const removedAt = new Map()
  const problems = []
  let parseErrors = 0
  for (const text of commitTexts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry?.protocol) {
          const features = entry.protocol.readerFeatures || []
          if (entry.protocol.minReaderVersion > 3 || features.some((f) => /^catalog/i.test(f))) {
            problems.push('Delta table uses a protocol this script does not support')
          }
        }
        if (entry?.metaData) {
          configuredRetentionMs = parseDeltaIntervalMs(
            entry.metaData.configuration?.['delta.deletedFileRetentionDuration'],
          )
        }
        if (entry?.remove?.path) {
          live.delete(deltaFileKey(entry.remove))
          // Without a timestamp the removal may be recent, so the file stays protected.
          const ts = Number(entry.remove.deletionTimestamp ?? Number.NaN)
          const path = decodeURIComponent(entry.remove.path)
          removedAt.set(path, Math.max(Number.isFinite(ts) ? ts : Infinity, removedAt.get(path) ?? 0))
        }
        if (entry?.add?.path) live.add(deltaFileKey(entry.add))
      } catch {
        parseErrors++
      }
    }
  }
  if (Number.isNaN(configuredRetentionMs)) {
    problems.push('delta.deletedFileRetentionDuration is set to a value this script cannot read')
  }
  const retentionMs = Math.max(requestedRetentionMs, configuredRetentionMs || 0)
  const active = new Set([...live].map((k) => k.split('\0')[0]))
  const expired = []
  let retainedTombstoneCount = 0
  for (const [path, ts] of removedAt) {
    if (active.has(path)) continue
    if (ts > nowMs - retentionMs) {
      active.add(path)
      retainedTombstoneCount++
    } else expired.push(path)
  }
  return { activePaths: [...active], expiredPaths: expired, retainedTombstoneCount, retentionMs, parseErrors, problems }
}

export function parseHudiCommits(commitTexts) {
  const active = new Set()
  let parseErrors = 0
  for (const text of commitTexts) {
    try {
      const stats = JSON.parse(text)?.partitionToWriteStats
      if (!stats || typeof stats !== 'object') throw new Error('no partitionToWriteStats')
      for (const s of Object.values(stats).flat()) {
        if (typeof s?.path !== 'string' || !s.path.trim()) throw new Error('write without a path')
        active.add(s.path.trim())
      }
    } catch {
      parseErrors++
    }
  }
  return { activePaths: [...active], parseErrors }
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) {
      const st = statSync(full)
      out.push({ rel: relative(base, full).replaceAll('\\', '/'), full, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return out
}

/** Each reader returns the referenced paths, and pushes a warning for anything it could not read. */
function readDeltaReferences(files, warnings, nowMs, retentionMs) {
  const log = files.filter((f) => f.rel.startsWith('_delta_log/'))
  if (log.length === 0) {
    warnings.push('Missing _delta_log/ directory')
    return { activePaths: [] }
  }
  if (log.some((f) => /\/_(sidecars|staged_commits)\/|\.checkpoint\./.test(f.rel))) {
    warnings.push('Delta checkpoint, sidecar or staged commit found: this script reads only plain JSON commits, so the file list may be incomplete')
  }
  const commits = log
    .filter((f) => /^_delta_log\/\d{20}\.json$/.test(f.rel))
    .sort((a, b) => a.rel.localeCompare(b.rel))
  if (commits.length === 0 || commits.some((c, i) => Number(c.rel.slice(11, 31)) !== i)) {
    warnings.push('Delta commits do not start at version 0 or have gaps')
  }
  const parsed = parseDeltaCommits(commits.map((c) => readFileSync(c.full, 'utf8')), nowMs, retentionMs)
  if (parsed.parseErrors > 0) warnings.push(`Delta log has ${parsed.parseErrors} unreadable line(s)`)
  warnings.push(...parsed.problems)
  return parsed
}

function icebergVersion(rel) {
  const m = /^metadata\/(?:v(\d+)(?:\.gz)?|(\d{1,6})-[^/]+)\.metadata\.json(?:\.gz)?$/i.exec(rel)
  return m ? Number(m[1] ?? m[2]) : -1
}

function readIcebergReferences(files, warnings) {
  const byRel = new Map(files.map((f) => [f.rel, f]))
  const metaFiles = files.filter((f) => /^metadata\/[^/]+\.metadata\.json(\.gz)?$/i.test(f.rel))
  if (metaFiles.length === 0) {
    warnings.push('No metadata/*.metadata.json found')
    return { activePaths: [] }
  }
  const top = metaFiles.reduce((max, f) => Math.max(max, icebergVersion(f.rel)), -1)
  const newest = metaFiles.filter((f) => icebergVersion(f.rel) === top)
  if (newest.length > 1) warnings.push('Several metadata files could be the current one; only the catalog knows which')
  const hint = byRel.get('metadata/version-hint.text')
  if (hint && Number(readFileSync(hint.full, 'utf8').trim()) > top) {
    warnings.push('version-hint.text points to a newer metadata file that is not in this copy')
  }

  let raw = readFileSync(newest[0].full)
  if (raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw)
  const meta = JSON.parse(raw.toString('utf8'))
  const location = String(meta.location || '').replace(/\/+$/, '')
  const relPath = (p) => (location && p.startsWith(`${location}/`) ? p.slice(location.length + 1) : p)
  const openAvro = (path, what) => {
    const p = String(path || '')
    const rel = relPath(p)
    const file = byRel.get(rel) || byRel.get(rel.replace(/^.*\/(metadata\/)/, '$1'))
    if (!file) {
      warnings.push(`Missing ${what}: ${p || '(not recorded)'}`)
      return []
    }
    try {
      const { records, truncated } = decodeAvroOcf(readFileSync(file.full))
      if (truncated) warnings.push(`${what} is too large to read fully: ${rel}`)
      return records
    } catch (err) {
      warnings.push(`Unreadable ${what} ${rel}: ${err instanceof Error ? err.message : err}`)
      return []
    }
  }

  const active = new Set()
  const seenManifests = new Set()
  for (const snap of Array.isArray(meta.snapshots) ? meta.snapshots : []) {
    for (const m of openAvro(snap['manifest-list'], 'manifest list')) {
      if (seenManifests.has(m.manifest_path)) continue
      seenManifests.add(m.manifest_path)
      for (const e of openAvro(m.manifest_path, 'manifest')) {
        if (e.status === 2) continue // DELETED
        const path = e.data_file?.file_path
        if (path) active.add(relPath(String(path)))
        else warnings.push(`Manifest entry without a file path: ${m.manifest_path}`)
      }
    }
  }
  return { activePaths: [...active] }
}

function readHudiReferences(files, dataFiles, warnings) {
  if (files.some((f) => /\.log\./i.test(f.rel))) {
    warnings.push('Hudi Merge-On-Read (.log.*) files present')
  }
  if (files.some((f) => /^\.hoodie\/(archived|timeline\/(history|archived))\//.test(f.rel))) {
    warnings.push('Hudi moved older commits to its archived timeline, which this script does not read')
  }
  const instants = files.flatMap((f) => {
    const m = /^\.hoodie\/(?:timeline\/)?(\d+)[^/]*\.([a-z]+)$/i.exec(f.rel)
    return m ? [{ file: f, time: m[1], kind: m[2].toLowerCase() }] : []
  })
  const isPending = (i) => i.kind === 'requested' || i.kind === 'inflight'
  const done = instants.filter((i) => !isPending(i))
  const doneTimes = new Set(done.map((i) => i.time))
  if (instants.some((i) => isPending(i) && !doneTimes.has(i.time))) {
    warnings.push('A Hudi write is still pending')
  }
  const commits = done.filter((i) => /^(commit|deltacommit|replacecommit)$/.test(i.kind))
  if (commits.length === 0) warnings.push('No completed Hudi commits found')
  const parsed = parseHudiCommits(commits.map((c) => readFileSync(c.file.full, 'utf8')))
  if (parsed.parseErrors > 0) {
    warnings.push(`${parsed.parseErrors} Hudi commit(s) are not readable JSON (Hudi 1.x uses Avro)`)
  }
  // Hudi names data files <fileId>_<writeToken>_<instant>.<ext>.
  const oldest = done.map((i) => i.time).sort()[0]
  const instantOf = (f) => /_(\d{14,})\.[a-z]+$/i.exec(f.rel)?.[1]
  if (oldest && dataFiles.some((f) => instantOf(f) && instantOf(f) < oldest)) {
    warnings.push('Some data files are older than the oldest commit in this copy of the timeline')
  }
  return parsed
}

export function inspectLocalTable(format, dir, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const requested = Number(options.retentionMs)
  let retentionMs = Math.max(MIN_RETENTION_MS, Number.isFinite(requested) ? requested : 0)
  const files = walkFiles(dir)
  // Folders starting with "_" or "." belong to the table format (logs, change data, metadata).
  const dataFiles = files.filter(
    (f) => /\.(parquet|orc|avro)$/i.test(f.rel) && !/(^|\/)[_.]/.test(f.rel) && !f.rel.startsWith('metadata/'),
  )
  const warnings = []
  let refs = { activePaths: [] }
  try {
    if (format === 'delta') refs = readDeltaReferences(files, warnings, nowMs, retentionMs)
    else if (format === 'iceberg') refs = readIcebergReferences(files, warnings)
    else if (format === 'hudi') refs = readHudiReferences(files, dataFiles, warnings)
    else warnings.push(`Unsupported format: ${format}`)
  } catch (err) {
    warnings.push(`Table metadata could not be read: ${err instanceof Error ? err.message : err}`)
  }
  retentionMs = refs.retentionMs ?? retentionMs

  const lineageComplete = warnings.length === 0
  let orphans = null
  if (lineageComplete) {
    // References may be absolute URIs and the copy may sit in a subfolder, so any shared tail protects.
    const tails = (p) => p.split('/').map((_, i, parts) => parts.slice(i).join('/'))
    const active = new Set(refs.activePaths)
    const activeTails = new Set(refs.activePaths.flatMap(tails))
    const expired = new Set(refs.expiredPaths || [])
    orphans = dataFiles.filter(
      (f) =>
        !activeTails.has(f.rel) &&
        !tails(f.rel).some((t) => active.has(t)) &&
        (expired.has(f.rel) || f.mtimeMs < nowMs - retentionMs),
    )
  }

  return {
    format,
    lineageComplete,
    retentionDays: retentionMs / 864e5,
    totalDataFiles: dataFiles.length,
    smallFilesUnder16MiB: dataFiles.filter((f) => f.size < 16 * 1024 * 1024).length,
    referencedFiles: lineageComplete ? refs.activePaths.length : null,
    orphanCount: orphans ? orphans.length : null,
    orphanBytes: orphans ? orphans.reduce((s, f) => s + f.size, 0) : null,
    orphanSamples: orphans ? orphans.slice(0, 20).map((f) => f.rel) : null,
    warnings,
  }
}

if (
  process.argv[1]?.endsWith('inspect-table.mjs') &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const fmtIdx = process.argv.indexOf('--format')
  const dirIdx = process.argv.indexOf('--dir')
  const retIdx = process.argv.indexOf('--retention-days')
  const format = fmtIdx >= 0 ? process.argv[fmtIdx + 1] : ''
  const dir = dirIdx >= 0 ? process.argv[dirIdx + 1] : ''
  if (!format || !dir) {
    console.error('Usage: node inspect-table.mjs --format <delta|iceberg|hudi> --dir <local-table-dir> [--retention-days 7]')
    process.exit(1)
  }
  const retentionMs = retIdx >= 0 ? Number(process.argv[retIdx + 1]) * 864e5 : MIN_RETENTION_MS
  console.log(JSON.stringify(inspectLocalTable(format, dir, { retentionMs }), null, 2))
}
