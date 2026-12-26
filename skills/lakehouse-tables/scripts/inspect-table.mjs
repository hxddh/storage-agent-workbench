#!/usr/bin/env node
/**
 * Deterministic Lakehouse Metadata & Orphan Inspector (Iceberg Avro OCF, Delta Lake, Apache Hudi).
 * Standalone zero-dependency CLI tool bundled with the `lakehouse-tables` Skill.
 *
 * Usage:
 *   node inspect-table.mjs --format delta --dir /tmp/my-delta-table [--retention-days 7]
 *   node inspect-table.mjs --format iceberg --dir /tmp/my-iceberg-table
 *   node inspect-table.mjs --format hudi --dir /tmp/my-hudi-table
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const DEFAULT_DELTA_RETENTION_MS = 7 * 24 * 3600 * 1000

// ---- Minimal Avro OCF (null + deflate) decoder for Iceberg manifests ----
function readVarInt(buf, st) {
  let n = 0n
  let shift = 0n
  while (st.pos < buf.length) {
    const b = BigInt(buf[st.pos++] || 0)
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
      default: return null
    }
  }
  if (Array.isArray(schema)) {
    const idx = readVarInt(buf, st)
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
  return null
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
    const raw = buf.subarray(st.pos, st.pos + blockLen)
    st.pos += blockLen
    const marker = buf.subarray(st.pos, st.pos + 16)
    st.pos += 16
    if (!marker.equals(sync)) throw new Error('Avro sync marker mismatch')
    let decoded = raw
    if (codec === 'deflate') decoded = inflateRawSync(raw)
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

function parseDeltaIntervalMs(val) {
  const m = /^\s*interval\s+(\d+)\s+(second|minute|hour|day|week)s?\s*$/i.exec(String(val || ''))
  if (!m) return null
  const unit = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5 }[m[2].toLowerCase()]
  return Number(m[1]) * unit
}

export function parseDeltaCommits(commitTexts, nowMs = Date.now(), defaultRetentionMs = DEFAULT_DELTA_RETENTION_MS) {
  let retentionMs = defaultRetentionMs
  const active = new Set()
  const retainedTombstones = new Set()
  let parseErrors = 0
  for (const text of commitTexts) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const entry = JSON.parse(trimmed)
        const cfg = parseDeltaIntervalMs(entry?.metaData?.configuration?.['delta.deletedFileRetentionDuration'])
        if (cfg !== null) retentionMs = cfg
        if (entry?.add?.path) {
          const p = decodeURIComponent(entry.add.path)
          active.add(p)
          retainedTombstones.delete(p)
        }
        if (entry?.remove?.path) {
          const p = decodeURIComponent(entry.remove.path)
          active.delete(p)
          if (typeof entry.remove.deletionTimestamp === 'number' && entry.remove.deletionTimestamp > nowMs - retentionMs) {
            retainedTombstones.add(p)
          }
        }
      } catch {
        parseErrors++
      }
    }
  }
  for (const p of retainedTombstones) active.add(p)
  return { activePaths: [...active], retainedTombstoneCount: retainedTombstones.size, parseErrors }
}

export function parseHudiCommits(commitTexts) {
  const active = new Set()
  let parseErrors = 0
  for (const text of commitTexts) {
    try {
      const doc = JSON.parse(text)
      const ptm = doc?.partitionToWriteStats || {}
      for (const stats of Object.values(ptm)) {
        for (const s of Array.isArray(stats) ? stats : []) {
          if (typeof s?.path === 'string' && s.path.trim()) active.add(s.path.trim())
        }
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
    else if (entry.isFile()) out.push({ rel: relative(base, full).replaceAll('\\', '/'), full, size: statSync(full).size })
  }
  return out
}

export function inspectLocalTable(format, dir, options = {}) {
  const files = walkFiles(dir)
  const dataFiles = files.filter((f) => /\.(parquet|orc|avro)$/i.test(f.rel) && !f.rel.startsWith('_delta_log/') && !f.rel.startsWith('metadata/') && !f.rel.startsWith('.hoodie/'))
  const smallFiles = dataFiles.filter((f) => f.size < 16 * 1024 * 1024)
  const warnings = []
  let activeSet = new Set()
  let lineageComplete = true

  if (format === 'delta') {
    const logDir = join(dir, '_delta_log')
    if (!existsSync(logDir)) return { format, lineageComplete: false, warnings: ['Missing _delta_log/ directory'], dataFiles: dataFiles.length }
    const logEntries = files.filter((f) => f.rel.startsWith('_delta_log/'))
    if (logEntries.some((f) => f.rel.includes('_sidecars/') || f.rel.includes('.checkpoint.'))) {
      lineageComplete = false
      warnings.push('Delta checkpoint/V2 sidecar detected; use DuckDB read_parquet on checkpoint + commits before deleting orphans (fail-closed).')
    }
    const commits = logEntries.filter((f) => /\/\d{20}\.json$/.test(f.rel)).sort((a, b) => a.rel.localeCompare(b.rel))
    const parsed = parseDeltaCommits(commits.map((c) => readFileSync(c.full, 'utf8')), options.nowMs, options.retentionMs)
    if (parsed.parseErrors > 0) {
      lineageComplete = false
      warnings.push(`Delta log had ${parsed.parseErrors} corrupt JSON line(s) — failing closed.`)
    }
    activeSet = new Set(parsed.activePaths)
  } else if (format === 'iceberg') {
    const metaFiles = files.filter((f) => /^metadata\/.*\.metadata\.json$/i.test(f.rel)).sort((a, b) => a.rel.localeCompare(b.rel))
    if (metaFiles.length === 0) return { format, lineageComplete: false, warnings: ['No metadata/*.metadata.json found'], dataFiles: dataFiles.length }
    const latest = JSON.parse(readFileSync(metaFiles[metaFiles.length - 1].full, 'utf8'))
    const snaps = Array.isArray(latest.snapshots) ? latest.snapshots : []
    for (const snap of snaps) {
      const mlRel = String(snap['manifest-list'] || '').replace(/^.*?(metadata\/)/, '$1')
      const mlPath = join(dir, mlRel)
      if (!existsSync(mlPath)) { lineageComplete = false; warnings.push(`Missing manifest-list: ${mlRel}`); continue }
      const { records: manifests, truncated: t1 } = decodeAvroOcf(readFileSync(mlPath))
      if (t1) { lineageComplete = false; warnings.push('Truncated manifest-list Avro') }
      for (const m of manifests) {
        const mRel = String(m.manifest_path || '').replace(/^.*?(metadata\/)/, '$1')
        const mPath = join(dir, mRel)
        if (!existsSync(mPath)) { lineageComplete = false; warnings.push(`Missing manifest: ${mRel}`); continue }
        const { records: entries, truncated: t2 } = decodeAvroOcf(readFileSync(mPath))
        if (t2) { lineageComplete = false; warnings.push('Truncated manifest Avro') }
        for (const e of entries) {
          if (e.status === 2) continue // DELETED
          const fp = String(e.data_file?.file_path || '')
          const norm = fp.replace(/^s3a?:\/\/[^/]+\//, '').replace(/^gs:\/\/[^/]+\//, '')
          if (norm) activeSet.add(norm)
        }
      }
    }
  } else if (format === 'hudi') {
    const commits = files.filter((f) => /^\.hoodie\/.*\.(commit|deltacommit|replacecommit)$/i.test(f.rel))
    if (files.some((f) => /\.log\./i.test(f.rel))) {
      lineageComplete = false
      warnings.push('Hudi Merge-On-Read (.log.*) files present — failing closed on orphan detection.')
    }
    const parsed = parseHudiCommits(commits.map((c) => readFileSync(c.full, 'utf8')))
    if (parsed.parseErrors > 0) {
      lineageComplete = false
      warnings.push(`Hudi had ${parsed.parseErrors} non-JSON/Avro commit(s) — failing closed.`)
    }
    activeSet = new Set(parsed.activePaths)
  }

  const orphans = lineageComplete
    ? dataFiles.filter((f) => !activeSet.has(f.rel) && ![...activeSet].some((a) => a.endsWith(`/${f.rel}`) || f.rel.endsWith(`/${a}`)))
    : []

  return {
    format,
    lineageComplete,
    totalDataFiles: dataFiles.length,
    smallFilesUnder16MiB: smallFiles.length,
    referencedFiles: activeSet.size,
    orphanCount: orphans.length,
    orphanBytes: orphans.reduce((s, f) => s + f.size, 0),
    orphanSamples: orphans.slice(0, 20).map((f) => f.rel),
    warnings,
  }
}

if (process.argv[1]?.endsWith('inspect-table.mjs') && import.meta.url === `file://${process.argv[1]}`) {
  const fmtIdx = process.argv.indexOf('--format')
  const dirIdx = process.argv.indexOf('--dir')
  const retIdx = process.argv.indexOf('--retention-days')
  const format = fmtIdx >= 0 ? process.argv[fmtIdx + 1] : ''
  const dir = dirIdx >= 0 ? process.argv[dirIdx + 1] : ''
  if (!format || !dir) {
    console.error('Usage: node inspect-table.mjs --format <delta|iceberg|hudi> --dir <local-table-dir> [--retention-days 7]')
    process.exit(1)
  }
  const retentionMs = retIdx >= 0 ? Number(process.argv[retIdx + 1]) * 864e5 : DEFAULT_DELTA_RETENTION_MS
  console.log(JSON.stringify(inspectLocalTable(format, dir, { retentionMs }), null, 2))
}
