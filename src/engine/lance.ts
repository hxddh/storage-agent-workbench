/**
 * Zero-dependency Pure-TypeScript Lance Table Format Inspector.
 *
 * Parses real binary Lance `.manifest` files (Footer magic "LANC", Protobuf v3
 * `Manifest` / `lance.file.Field` / `DataFragment` / `DataFile` / `DeletionFile` /
 * `IndexSection` / `IndexMetadata`, and 32-bit Roaring Bitmaps) directly from
 * cloud object storage via minimal HTTP Range requests.
 *
 * Supports:
 * - V1 (`_versions/{version}.manifest`) and V2 (`_versions/{u64::MAX - version:020}.manifest`)
 * - `latest_version_hint.json` fast path with upward HEAD verification
 * - Arrow/Lance nested schema, fixed-size vector embeddings, and blob columns
 * - Fragment counts, physical/deleted/logical rows, deletion bloat ratio
 * - Vector & scalar index metadata + exact Roaring Bitmap fragment coverage
 * - Multi-base paths (`base_paths[]`) awareness for fail-closed orphan detection
 */
import type { StorageDriver } from '../drivers/types.js'

const U64_MAX = (1n << 64n) - 1n
const LANC_MAGIC = [0x4c, 0x41, 0x4e, 0x43] as const // "LANC"
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024 // 16 MiB fail-closed cap
const INITIAL_RANGE_BYTES = 64 * 1024 // 64 KiB covers >99% of Lance manifests in 1 GET

export interface LanceFieldProto {
  type: number
  name: string
  id: number
  parentId: number
  logicalType: string
  nullable: boolean
  metadata: Record<string, string>
}

export interface LanceDataFileProto {
  path: string
  fields: number[]
  fileMajorVersion: number
  fileMinorVersion: number
  fileSizeBytes: number
  baseId?: number
}

export interface LanceDeletionFileProto {
  fileType: number
  readVersion: number
  id: number
  numDeletedRows: number
  path?: string
}

export interface LanceFragmentProto {
  id: number
  files: LanceDataFileProto[]
  deletionFile?: LanceDeletionFileProto
  physicalRows: number
}

export interface LanceBasePathProto {
  id: number
  name?: string
  isDatasetRoot: boolean
  path: string
}

export interface LanceIndexMetaProto {
  name: string
  fields: number[]
  datasetVersion: number
  fragmentIds: Set<number> | null
  typeUrl?: string
  createdAtMs?: number
  totalSizeBytes: number
}

export interface ParsedLanceManifest {
  version: number
  majorVersion: number
  minorVersion: number
  timestampIso?: string
  tag?: string
  branch?: string
  writerLibrary?: string
  writerVersion?: string
  dataFormat?: string
  dataFormatVersion?: string
  readerFeatureFlags: bigint
  fields: LanceFieldProto[]
  fragments: LanceFragmentProto[]
  basePaths: LanceBasePathProto[]
  indexSectionOffset?: number
  indices: LanceIndexMetaProto[]
}

export interface LanceIndexSummary {
  name: string
  indexType: string
  columns: string[]
  indexedFragments: number
  unindexedFragments: number
  totalFragments: number
  sizeBytes: number
  datasetVersion: number
}

export interface LanceTableStats {
  version: number
  totalVersionsListed: number
  versionsTruncated: boolean
  namingScheme: 'v1' | 'v2'
  writerVersion?: string
  branch?: string
  fragmentCount: number
  physicalRows: number
  deletedRows: number
  logicalRows: number
  deletionRatioPct: number
  smallFragmentsUnder32MiB: number
  vectorColumns: string[]
  blobColumns: string[]
  indices: LanceIndexSummary[]
  unindexedFragments: number
  basePaths: string[]
  usesFragmentTree: boolean
}

export interface LanceInspectCounter {
  listCalls: number
  getCalls: number
}

// ── Minimal Protobuf Wire Reader & Writer ────────────────────────────────────────────────────

class ProtoReader {
  pos = 0
  private readonly view: DataView
  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  get remaining(): number {
    return this.buf.byteLength - this.pos
  }

  readVarintBig(): bigint {
    let result = 0n
    let shift = 0n
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.buf.byteLength) throw new Error('Unexpected EOF in protobuf varint')
      const b = this.buf[this.pos++]!
      result |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return result
      shift += 7n
    }
    throw new Error('Malformed protobuf varint (>10 bytes)')
  }

  readVarint(): number {
    const v = this.readVarintBig()
    return Number(v > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : v)
  }

  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarintBig()))
  }

  readBytes(): Uint8Array {
    const len = this.readVarint()
    if (len < 0 || this.pos + len > this.buf.byteLength) {
      throw new Error('Unexpected EOF in protobuf length-delimited field')
    }
    const out = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return out
  }

  readString(): string {
    return Buffer.from(this.readBytes()).toString('utf8')
  }

  readTag(): { field: number; wireType: number } | null {
    if (this.pos >= this.buf.byteLength) return null
    const tag = this.readVarint()
    const field = tag >>> 3
    const wireType = tag & 0x07
    if (field === 0) throw new Error('Invalid protobuf field number 0')
    return { field, wireType }
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBig()
        return
      case 1:
        if (this.pos + 8 > this.buf.byteLength) throw new Error('Unexpected EOF in 64-bit field')
        this.pos += 8
        return
      case 2:
        this.readBytes()
        return
      case 5:
        if (this.pos + 4 > this.buf.byteLength) throw new Error('Unexpected EOF in 32-bit field')
        this.pos += 4
        return
      default:
        throw new Error(`Unsupported protobuf wireType ${wireType}`)
    }
  }

  readFixed64(): bigint {
    if (this.pos + 8 > this.buf.byteLength) throw new Error('Unexpected EOF in fixed64')
    const v = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return v
  }
}

class ProtoWriter {
  private readonly chunks: Uint8Array[] = []

  private pushVarintBig(val: bigint): void {
    let v = val < 0n ? BigInt.asUintN(64, val) : val
    const bytes: number[] = []
    do {
      let b = Number(v & 0x7fn)
      v >>= 7n
      if (v > 0n) b |= 0x80
      bytes.push(b)
    } while (v > 0n)
    this.chunks.push(new Uint8Array(bytes))
  }

  writeVarint(field: number, val: number | bigint): void {
    this.pushVarintBig(BigInt((field << 3) | 0))
    this.pushVarintBig(typeof val === 'bigint' ? val : BigInt(val))
  }

  writeBytes(field: number, bytes: Uint8Array): void {
    this.pushVarintBig(BigInt((field << 3) | 2))
    this.pushVarintBig(BigInt(bytes.byteLength))
    this.chunks.push(bytes)
  }

  writeString(field: number, text: string): void {
    this.writeBytes(field, new Uint8Array(Buffer.from(text, 'utf8')))
  }

  writeMessage(field: number, fn: (w: ProtoWriter) => void): void {
    const sub = new ProtoWriter()
    fn(sub)
    this.writeBytes(field, sub.finish())
  }

  finish(): Uint8Array {
    let total = 0
    for (const c of this.chunks) total += c.byteLength
    const out = new Uint8Array(total)
    let off = 0
    for (const c of this.chunks) {
      out.set(c, off)
      off += c.byteLength
    }
    return out
  }
}

// ── 32-bit Roaring Bitmap Reader & Encoder ───────────────────────────────────────────────────

const ROARING_COOKIE_NO_RUN = 12346
const ROARING_COOKIE_RUN = 12347
const ROARING_MAX_ELEMENTS = 200_000

export function decodeRoaringBitmap32(buf: Uint8Array): Set<number> | null {
  if (buf.byteLength < 8) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let off = 0
  const firstWord = view.getUint32(off, true)
  off += 4

  let numContainers = 0
  let runBitset: Uint8Array | null = null
  let hasOffsets = true

  if ((firstWord & 0xffff) === ROARING_COOKIE_RUN) {
    numContainers = (firstWord >>> 16) + 1
    const bitsetBytes = Math.ceil(numContainers / 8)
    if (off + bitsetBytes > buf.byteLength) return null
    runBitset = buf.subarray(off, off + bitsetBytes)
    off += bitsetBytes
    hasOffsets = numContainers >= 4
  } else if (firstWord === ROARING_COOKIE_NO_RUN) {
    if (off + 4 > buf.byteLength) return null
    numContainers = view.getUint32(off, true)
    off += 4
    hasOffsets = true
  } else {
    return null
  }

  if (numContainers === 0) return new Set()
  if (off + numContainers * 4 > buf.byteLength) return null

  const headers: Array<{ key: number; card: number; isRun: boolean }> = []
  for (let i = 0; i < numContainers; i++) {
    const key = view.getUint16(off, true)
    const card = view.getUint16(off + 2, true) + 1
    off += 4
    const isRun = runBitset !== null && ((runBitset[i >> 3]! >> (i & 7)) & 1) === 1
    headers.push({ key, card, isRun })
  }

  const offsets: number[] | null = hasOffsets ? [] : null
  if (offsets) {
    if (off + numContainers * 4 > buf.byteLength) return null
    for (let i = 0; i < numContainers; i++) {
      offsets.push(view.getUint32(off, true))
      off += 4
    }
  }

  const result = new Set<number>()
  let ops = 0
  let prevKey = -1
  for (let i = 0; i < numContainers; i++) {
    const hdr = headers[i]!
    if (hdr.key <= prevKey) return null
    prevKey = hdr.key
    const high = hdr.key * 65536
    let pos = offsets ? offsets[i]! : off
    if (pos < 0 || pos > buf.byteLength) return null

    if (hdr.isRun) {
      if (pos + 2 > buf.byteLength) return null
      const nRuns = view.getUint16(pos, true)
      pos += 2
      if (pos + nRuns * 4 > buf.byteLength) return null
      for (let r = 0; r < nRuns; r++) {
        const start = view.getUint16(pos, true)
        const len = view.getUint16(pos + 2, true) + 1
        pos += 4
        if (start + len > 65536) return null
        for (let k = 0; k < len; k++) {
          result.add(high + start + k)
          if (++ops >= ROARING_MAX_ELEMENTS || result.size >= ROARING_MAX_ELEMENTS) return result
        }
      }
      off = pos
    } else if (hdr.card <= 4096) {
      if (pos + hdr.card * 2 > buf.byteLength) return null
      for (let j = 0; j < hdr.card; j++) {
        result.add(high + view.getUint16(pos, true))
        pos += 2
        if (++ops >= ROARING_MAX_ELEMENTS || result.size >= ROARING_MAX_ELEMENTS) return result
      }
      off = pos
    } else {
      if (pos + 8192 > buf.byteLength) return null
      for (let byteIdx = 0; byteIdx < 8192; byteIdx++) {
        let b = buf[pos + byteIdx]!
        while (b !== 0) {
          const tz = Math.clz32(b & -b) ^ 31
          result.add(high + byteIdx * 8 + tz)
          if (++ops >= ROARING_MAX_ELEMENTS || result.size >= ROARING_MAX_ELEMENTS) return result
          b &= b - 1
        }
      }
      off = pos + 8192
    }
  }

  return result
}

/** Encodes uint32 fragment ID sets as a valid standard Roaring Bitmap (cookie 12346). */
export function encodeRoaringBitmap32(values: number[]): Uint8Array {
  const buckets = new Map<number, number[]>()
  const sorted = [...new Set(values.filter((v) => Number.isInteger(v) && v >= 0))].sort(
    (a, b) => a - b,
  )
  for (const v of sorted) {
    const hi = v >>> 16
    const lo = v & 0xffff
    const arr = buckets.get(hi) || []
    arr.push(lo)
    buckets.set(hi, arr)
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b)
  const n = keys.length
  const headerSize = 8 + n * 4 + n * 4
  let payloadSize = 0
  for (const k of keys) {
    const len = buckets.get(k)!.length
    payloadSize += len <= 4096 ? len * 2 : 8192
  }
  const out = new Uint8Array(headerSize + payloadSize)
  const view = new DataView(out.buffer)
  view.setUint32(0, ROARING_COOKIE_NO_RUN, true)
  view.setUint32(4, n, true)
  let hOff = 8
  let oOff = 8 + n * 4
  let pOff = headerSize
  for (const k of keys) {
    const arr = buckets.get(k)!
    view.setUint16(hOff, k, true)
    view.setUint16(hOff + 2, arr.length - 1, true)
    hOff += 4
    view.setUint32(oOff, pOff, true)
    oOff += 4
    if (arr.length <= 4096) {
      for (const lo of arr) {
        view.setUint16(pOff, lo, true)
        pOff += 2
      }
    } else {
      for (const lo of arr) {
        out[pOff + (lo >>> 3)]! |= 1 << (lo & 7)
      }
      pOff += 8192
    }
  }
  return out
}

// ── Lance Manifest Filename & Protobuf Parsers ───────────────────────────────────────────────

export function parseLanceManifestVersion(
  filenameOrKey: string,
): { version: number; scheme: 'v1' | 'v2' } | null {
  const base = filenameOrKey.split('/').pop() || ''
  const m = /^(\d+)\.manifest$/.exec(base)
  if (!m) return null
  const digits = m[1]!
  try {
    const raw = BigInt(digits)
    if (digits.length === 20 && raw >= 1n << 63n) {
      const ver = U64_MAX - raw
      if (ver < 0n || ver > BigInt(Number.MAX_SAFE_INTEGER)) return null
      return { version: Number(ver), scheme: 'v2' }
    }
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return { version: Number(raw), scheme: 'v1' }
  } catch {
    return null
  }
}

export function formatLanceV2ManifestName(version: number | bigint): string {
  const v = typeof version === 'bigint' ? version : BigInt(version)
  return `${(U64_MAX - v).toString().padStart(20, '0')}.manifest`
}

function decodeMapStringBytes(buf: Uint8Array): { key: string; value: string } {
  const r = new ProtoReader(buf)
  let key = ''
  let value = ''
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 2) key = r.readString()
    else if (tag.field === 2 && tag.wireType === 2) value = r.readString()
    else r.skip(tag.wireType)
  }
  return { key, value }
}

function decodeField(buf: Uint8Array): LanceFieldProto {
  const r = new ProtoReader(buf)
  const f: LanceFieldProto = {
    type: 0,
    name: '',
    id: 0,
    parentId: -1,
    logicalType: '',
    nullable: false,
    metadata: {},
  }
  let sawParentId = false
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 0) f.type = r.readVarint()
    else if (tag.field === 2 && tag.wireType === 2) f.name = r.readString()
    else if (tag.field === 3 && tag.wireType === 0) f.id = r.readInt32()
    else if (tag.field === 4 && tag.wireType === 0) {
      f.parentId = r.readInt32()
      sawParentId = true
    } else if (tag.field === 5 && tag.wireType === 2) f.logicalType = r.readString()
    else if (tag.field === 6 && tag.wireType === 0) f.nullable = r.readVarint() !== 0
    else if (tag.field === 10 && tag.wireType === 2) {
      const kv = decodeMapStringBytes(r.readBytes())
      if (kv.key) f.metadata[kv.key] = kv.value
    } else r.skip(tag.wireType)
  }
  // Proto3 omits default 0 for parent_id when parent is field id 0!
  if (!sawParentId) f.parentId = 0
  return f
}

function decodeDataFile(buf: Uint8Array): LanceDataFileProto {
  const r = new ProtoReader(buf)
  const df: LanceDataFileProto = {
    path: '',
    fields: [],
    fileMajorVersion: 0,
    fileMinorVersion: 0,
    fileSizeBytes: 0,
  }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 2) df.path = r.readString()
    else if (tag.field === 2 && tag.wireType === 0) df.fields.push(r.readInt32())
    else if (tag.field === 2 && tag.wireType === 2) {
      const packed = new ProtoReader(r.readBytes())
      while (packed.remaining > 0) df.fields.push(packed.readInt32())
    } else if (tag.field === 4 && tag.wireType === 0) df.fileMajorVersion = r.readVarint()
    else if (tag.field === 5 && tag.wireType === 0) df.fileMinorVersion = r.readVarint()
    else if (tag.field === 6 && tag.wireType === 0) df.fileSizeBytes = r.readVarint()
    else if (tag.field === 7 && tag.wireType === 0) df.baseId = r.readVarint()
    else r.skip(tag.wireType)
  }
  return df
}

function decodeDeletionFile(buf: Uint8Array): LanceDeletionFileProto {
  const r = new ProtoReader(buf)
  const del: LanceDeletionFileProto = {
    fileType: 0,
    readVersion: 0,
    id: 0,
    numDeletedRows: 0,
  }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 0) del.fileType = r.readVarint()
    else if (tag.field === 2 && tag.wireType === 0) del.readVersion = r.readVarint()
    else if (tag.field === 3 && tag.wireType === 0) del.id = r.readVarint()
    else if (tag.field === 4 && tag.wireType === 0) del.numDeletedRows = r.readVarint()
    else if (tag.field === 5 && tag.wireType === 2) del.path = r.readString()
    else r.skip(tag.wireType)
  }
  return del
}

function decodeDataFragment(buf: Uint8Array): LanceFragmentProto {
  const r = new ProtoReader(buf)
  const frag: LanceFragmentProto = { id: 0, files: [], physicalRows: 0 }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 0) frag.id = r.readVarint()
    else if (tag.field === 2 && tag.wireType === 2) frag.files.push(decodeDataFile(r.readBytes()))
    else if (tag.field === 3 && tag.wireType === 2)
      frag.deletionFile = decodeDeletionFile(r.readBytes())
    else if (tag.field === 4 && tag.wireType === 0) frag.physicalRows = r.readVarint()
    else r.skip(tag.wireType)
  }
  return frag
}

function decodeBasePath(buf: Uint8Array): LanceBasePathProto {
  const r = new ProtoReader(buf)
  const bp: LanceBasePathProto = { id: 0, isDatasetRoot: true, path: '' }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 0) bp.id = r.readVarint()
    else if (tag.field === 2 && tag.wireType === 2) bp.name = r.readString()
    else if (tag.field === 3 && tag.wireType === 0) bp.isDatasetRoot = r.readVarint() !== 0
    else if (tag.field === 4 && tag.wireType === 2) bp.path = r.readString()
    else r.skip(tag.wireType)
  }
  return bp
}

function decodeIndexMetadata(buf: Uint8Array): LanceIndexMetaProto {
  const r = new ProtoReader(buf)
  const idx: LanceIndexMetaProto = {
    name: '',
    fields: [],
    datasetVersion: 0,
    fragmentIds: null,
    totalSizeBytes: 0,
  }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 2 && tag.wireType === 0) idx.fields.push(r.readInt32())
    else if (tag.field === 2 && tag.wireType === 2) {
      const packed = new ProtoReader(r.readBytes())
      while (packed.remaining > 0) idx.fields.push(packed.readInt32())
    } else if (tag.field === 3 && tag.wireType === 2) idx.name = r.readString()
    else if (tag.field === 4 && tag.wireType === 0) idx.datasetVersion = r.readVarint()
    else if (tag.field === 5 && tag.wireType === 2) {
      idx.fragmentIds = decodeRoaringBitmap32(r.readBytes())
    } else if (tag.field === 6 && tag.wireType === 2) {
      // google.protobuf.Any { string type_url = 1; bytes value = 2; }
      const anyR = new ProtoReader(r.readBytes())
      while (anyR.remaining > 0) {
        const at = anyR.readTag()
        if (!at) break
        if (at.field === 1 && at.wireType === 2) idx.typeUrl = anyR.readString()
        else anyR.skip(at.wireType)
      }
    } else if (tag.field === 8 && tag.wireType === 0) idx.createdAtMs = r.readVarint()
    else if (tag.field === 10 && tag.wireType === 2) {
      // IndexFile { string path = 1; uint64 size_bytes = 2; }
      const fR = new ProtoReader(r.readBytes())
      while (fR.remaining > 0) {
        const ft = fR.readTag()
        if (!ft) break
        if (ft.field === 2 && ft.wireType === 0) idx.totalSizeBytes += fR.readVarint()
        else fR.skip(ft.wireType)
      }
    } else r.skip(tag.wireType)
  }
  return idx
}

export function decodeLanceIndexSection(buf: Uint8Array): LanceIndexMetaProto[] {
  const r = new ProtoReader(buf)
  const out: LanceIndexMetaProto[] = []
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 2) out.push(decodeIndexMetadata(r.readBytes()))
    else r.skip(tag.wireType)
  }
  return out
}

function decodeManifestMessage(
  buf: Uint8Array,
): Omit<ParsedLanceManifest, 'majorVersion' | 'minorVersion' | 'indices'> {
  const r = new ProtoReader(buf)
  const m: Omit<ParsedLanceManifest, 'majorVersion' | 'minorVersion' | 'indices'> = {
    version: 0,
    readerFeatureFlags: 0n,
    fields: [],
    fragments: [],
    basePaths: [],
  }
  while (r.remaining > 0) {
    const tag = r.readTag()
    if (!tag) break
    if (tag.field === 1 && tag.wireType === 2) m.fields.push(decodeField(r.readBytes()))
    else if (tag.field === 2 && tag.wireType === 2)
      m.fragments.push(decodeDataFragment(r.readBytes()))
    else if (tag.field === 3 && tag.wireType === 0) m.version = r.readVarint()
    else if (tag.field === 6 && tag.wireType === 0) m.indexSectionOffset = r.readVarint()
    else if (tag.field === 7 && tag.wireType === 2) {
      const tsR = new ProtoReader(r.readBytes())
      let secs = 0
      let nanos = 0
      while (tsR.remaining > 0) {
        const tt = tsR.readTag()
        if (!tt) break
        if (tt.field === 1 && tt.wireType === 0)
          secs = Number(BigInt.asIntN(64, tsR.readVarintBig()))
        else if (tt.field === 2 && tt.wireType === 0) nanos = tsR.readInt32()
        else tsR.skip(tt.wireType)
      }
      if (secs > 0) {
        const ms = secs * 1000 + Math.floor(nanos / 1e6)
        if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
          m.timestampIso = new Date(ms).toISOString()
        }
      }
    } else if (tag.field === 8 && tag.wireType === 2) m.tag = r.readString()
    else if (tag.field === 9 && tag.wireType === 0) m.readerFeatureFlags = r.readVarintBig()
    else if (tag.field === 13 && tag.wireType === 2) {
      const wR = new ProtoReader(r.readBytes())
      let lib = ''
      let ver = ''
      let pre = ''
      while (wR.remaining > 0) {
        const wt = wR.readTag()
        if (!wt) break
        if (wt.field === 1 && wt.wireType === 2) lib = wR.readString()
        else if (wt.field === 2 && wt.wireType === 2) ver = wR.readString()
        else if (wt.field === 3 && wt.wireType === 2) pre = wR.readString()
        else wR.skip(wt.wireType)
      }
      if (lib) m.writerLibrary = lib
      if (ver) m.writerVersion = pre ? `${ver}-${pre}` : ver
    } else if (tag.field === 15 && tag.wireType === 2) {
      const dfR = new ProtoReader(r.readBytes())
      while (dfR.remaining > 0) {
        const dt = dfR.readTag()
        if (!dt) break
        if (dt.field === 1 && dt.wireType === 2) m.dataFormat = dfR.readString()
        else if (dt.field === 2 && dt.wireType === 2) m.dataFormatVersion = dfR.readString()
        else dfR.skip(dt.wireType)
      }
    } else if (tag.field === 18 && tag.wireType === 2)
      m.basePaths.push(decodeBasePath(r.readBytes()))
    else if (tag.field === 20 && tag.wireType === 2) m.branch = r.readString()
    else r.skip(tag.wireType)
  }
  return m
}

export interface ManifestFooterInfo {
  manifestPos: number
  majorVersion: number
  minorVersion: number
}

export function parseLanceManifestFooter(tail: Uint8Array): ManifestFooterInfo | null {
  if (tail.byteLength < 16) return null
  const end = tail.byteLength
  if (
    tail[end - 4] !== LANC_MAGIC[0] ||
    tail[end - 3] !== LANC_MAGIC[1] ||
    tail[end - 2] !== LANC_MAGIC[2] ||
    tail[end - 1] !== LANC_MAGIC[3]
  ) {
    return null
  }
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  const manifestPosBig = view.getBigInt64(end - 16, true)
  if (manifestPosBig < 0n || manifestPosBig > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const majorVersion = view.getUint16(end - 8, true)
  const minorVersion = view.getUint16(end - 6, true)
  return { manifestPos: Number(manifestPosBig), majorVersion, minorVersion }
}

/**
 * Decodes a Lance manifest from a full or tail byte slice starting at `windowStartOffset`.
 * Returns `{ needsRangeFrom }` if the manifest or index section begins earlier than the slice.
 */
export function parseLanceManifestSlice(
  buf: Uint8Array,
  windowStartOffset = 0,
):
  | { ok: true; manifest: ParsedLanceManifest }
  | { ok: false; needsRangeFrom?: number; error?: string } {
  const footer = parseLanceManifestFooter(buf)
  if (!footer) return { ok: false, error: 'Invalid Lance manifest footer (missing LANC magic)' }
  if (footer.manifestPos < windowStartOffset) {
    return { ok: false, needsRangeFrom: footer.manifestPos }
  }
  const localPos = footer.manifestPos - windowStartOffset
  if (localPos + 4 > buf.byteLength - 16) {
    return { ok: false, error: 'Truncated Lance manifest length prefix' }
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const msgLen = view.getUint32(localPos, true)
  if (localPos + 4 + msgLen > buf.byteLength - 16) {
    return { ok: false, error: 'Truncated Lance manifest protobuf payload' }
  }
  let core: Omit<ParsedLanceManifest, 'majorVersion' | 'minorVersion' | 'indices'>
  try {
    core = decodeManifestMessage(buf.subarray(localPos + 4, localPos + 4 + msgLen))
  } catch (err) {
    return {
      ok: false,
      error: `Malformed Lance manifest protobuf: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  let indices: LanceIndexMetaProto[] = []
  if (core.indexSectionOffset !== undefined) {
    if (core.indexSectionOffset < windowStartOffset) {
      return { ok: false, needsRangeFrom: core.indexSectionOffset }
    }
    const idxPos = core.indexSectionOffset - windowStartOffset
    if (idxPos + 4 <= buf.byteLength - 16) {
      const idxLen = view.getUint32(idxPos, true)
      if (idxPos + 4 + idxLen <= buf.byteLength - 16) {
        try {
          indices = decodeLanceIndexSection(buf.subarray(idxPos + 4, idxPos + 4 + idxLen))
        } catch {
          indices = []
        }
      }
    }
  }
  return {
    ok: true,
    manifest: {
      ...core,
      majorVersion: footer.majorVersion,
      minorVersion: footer.minorVersion,
      indices,
    },
  }
}

/**
 * Encodes a real spec-compliant binary Lance `.manifest` file (used by Sandbox & tests).
 */
export function encodeSampleLanceManifest(spec: {
  version: number
  timestampSec?: number
  writerLibrary?: string
  writerVersion?: string
  dataFormatVersion?: string
  branch?: string
  tag?: string
  fields: Array<{
    id: number
    parentId: number
    name: string
    logicalType: string
    nullable?: boolean
    type?: number
    metadata?: Record<string, string>
  }>
  fragments: Array<{
    id: number
    physicalRows: number
    files: Array<{
      path: string
      fields: number[]
      sizeBytes: number
      major?: number
      minor?: number
    }>
    deletedRows?: number
  }>
  indices?: Array<{
    name: string
    fields: number[]
    datasetVersion: number
    fragmentIds: number[]
    typeUrl: string
    sizeBytes?: number
  }>
  basePaths?: Array<{ id: number; path: string; isDatasetRoot?: boolean }>
}): Uint8Array {
  const parts: Uint8Array[] = []
  let cursor = 0
  let indexSectionOffset: number | undefined

  if (spec.indices && spec.indices.length > 0) {
    indexSectionOffset = cursor
    const idxSec = new ProtoWriter()
    for (const idx of spec.indices) {
      idxSec.writeMessage(1, (iw) => {
        for (const f of idx.fields) iw.writeVarint(2, f)
        iw.writeString(3, idx.name)
        iw.writeVarint(4, idx.datasetVersion)
        iw.writeBytes(5, encodeRoaringBitmap32(idx.fragmentIds))
        iw.writeMessage(6, (aw) => {
          aw.writeString(1, idx.typeUrl)
        })
        if (idx.sizeBytes) {
          iw.writeMessage(10, (fw) => {
            fw.writeString(1, 'index.idx')
            fw.writeVarint(2, idx.sizeBytes!)
          })
        }
      })
    }
    const secBytes = idxSec.finish()
    const lenBuf = new Uint8Array(4)
    new DataView(lenBuf.buffer).setUint32(0, secBytes.byteLength, true)
    parts.push(lenBuf, secBytes)
    cursor += 4 + secBytes.byteLength
  }

  const manifestPos = cursor
  const mw = new ProtoWriter()
  for (const f of spec.fields) {
    mw.writeMessage(1, (fw) => {
      fw.writeVarint(1, f.type ?? 2)
      fw.writeString(2, f.name)
      fw.writeVarint(3, f.id)
      fw.writeVarint(4, f.parentId)
      fw.writeString(5, f.logicalType)
      if (f.nullable) fw.writeVarint(6, 1)
      if (f.metadata) {
        for (const [k, v] of Object.entries(f.metadata)) {
          fw.writeMessage(10, (kv) => {
            kv.writeString(1, k)
            kv.writeString(2, v)
          })
        }
      }
    })
  }
  for (const frag of spec.fragments) {
    mw.writeMessage(2, (fg) => {
      fg.writeVarint(1, frag.id)
      for (const df of frag.files) {
        fg.writeMessage(2, (dfw) => {
          dfw.writeString(1, df.path)
          for (const fid of df.fields) dfw.writeVarint(2, fid)
          dfw.writeVarint(4, df.major ?? 2)
          dfw.writeVarint(5, df.minor ?? 1)
          dfw.writeVarint(6, df.sizeBytes)
        })
      }
      if (frag.deletedRows && frag.deletedRows > 0) {
        fg.writeMessage(3, (dw) => {
          dw.writeVarint(1, 1) // BITMAP
          dw.writeVarint(2, spec.version)
          dw.writeVarint(3, 1)
          dw.writeVarint(4, frag.deletedRows!)
        })
      }
      fg.writeVarint(4, frag.physicalRows)
    })
  }
  mw.writeVarint(3, spec.version)
  if (indexSectionOffset !== undefined) mw.writeVarint(6, indexSectionOffset)
  if (spec.timestampSec) {
    mw.writeMessage(7, (tw) => {
      tw.writeVarint(1, spec.timestampSec!)
    })
  }
  if (spec.tag) mw.writeString(8, spec.tag)
  if (spec.writerLibrary || spec.writerVersion) {
    mw.writeMessage(13, (ww) => {
      if (spec.writerLibrary) ww.writeString(1, spec.writerLibrary)
      if (spec.writerVersion) ww.writeString(2, spec.writerVersion)
    })
  }
  if (spec.dataFormatVersion) {
    mw.writeMessage(15, (dw) => {
      dw.writeString(1, 'lance')
      dw.writeString(2, spec.dataFormatVersion!)
    })
  }
  for (const bp of spec.basePaths || []) {
    mw.writeMessage(18, (bw) => {
      bw.writeVarint(1, bp.id)
      if (bp.isDatasetRoot !== false) bw.writeVarint(3, 1)
      bw.writeString(4, bp.path)
    })
  }
  if (spec.branch) mw.writeString(20, spec.branch)

  const mBytes = mw.finish()
  const mLenBuf = new Uint8Array(4)
  new DataView(mLenBuf.buffer).setUint32(0, mBytes.byteLength, true)
  const footer = new Uint8Array(16)
  const fView = new DataView(footer.buffer)
  fView.setBigInt64(0, BigInt(manifestPos), true)
  fView.setUint16(8, 2, true)
  fView.setUint16(10, 1, true)
  footer.set(LANC_MAGIC, 12)

  parts.push(mLenBuf, mBytes, footer)
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

// ── Schema & Index Formatting Helpers ────────────────────────────────────────────────────────

function reconstructLanceSchema(fields: LanceFieldProto[]): {
  columns: Array<{ name: string; type: string; nullable: boolean }>
  vectorColumns: string[]
  blobColumns: string[]
  fieldNameById: Map<number, string>
} {
  const byParent = new Map<number, LanceFieldProto[]>()
  const fieldNameById = new Map<number, string>()
  for (const f of fields) {
    fieldNameById.set(f.id, f.name)
    const arr = byParent.get(f.parentId) || []
    arr.push(f)
    byParent.set(f.parentId, arr)
  }

  const isBlobField = (f: LanceFieldProto): boolean => {
    const ext = (f.metadata['ARROW:extension:name'] || '').trim().toLowerCase()
    const lt = (f.logicalType || '').trim().toLowerCase()
    return (
      f.metadata['lance-encoding:blob'] === 'true' ||
      lt === 'blob' ||
      ext === 'lance.blob' ||
      ext.startsWith('lance.blob.')
    )
  }

  const formatType = (f: LanceFieldProto, depth = 0, visited = new Set<number>()): string => {
    const lt = (f.logicalType || '').trim()
    if (isBlobField(f)) return 'blob'
    if (depth > 16 || visited.has(f.id)) return lt || 'unknown'
    const nextVisited = new Set(visited)
    nextVisited.add(f.id)
    const kids = byParent.get(f.id) || []
    if (/^fixed_size_list:/i.test(lt)) {
      const parts = lt.split(':')
      if (parts.length >= 3) return `vector<${parts[1]}>[${parts[2]}]`
    }
    if (/^fixed_size_list/i.test(lt) && kids.length > 0) {
      const dim = /(\d+)/.exec(lt)?.[1]
      const elemType = formatType(kids[0]!, depth + 1, nextVisited)
      return dim ? `vector<${elemType}>[${dim}]` : `fixed_size_list<${elemType}>`
    }
    if ((lt === 'list' || lt === 'large_list') && kids.length > 0) {
      return `list<${formatType(kids[0]!, depth + 1, nextVisited)}>`
    }
    if (lt === 'struct' && kids.length > 0) {
      const inner = kids
        .slice(0, 4)
        .map((c) => `${c.name}:${formatType(c, depth + 1, nextVisited)}`)
        .join(', ')
      return `struct<${inner}${kids.length > 4 ? ', ...' : ''}>`
    }
    return lt || 'unknown'
  }

  const topFields = fields.filter((f) => f.parentId === -1)
  const columns: Array<{ name: string; type: string; nullable: boolean }> = []
  const vectorColumns: string[] = []
  const blobColumns: string[] = []

  for (const f of topFields) {
    const type = formatType(f)
    columns.push({ name: f.name, type, nullable: f.nullable })
    if (type.startsWith('vector<') || /fixed_size_list/i.test(f.logicalType)) {
      vectorColumns.push(`${f.name} (${type})`)
    }
    if (type === 'blob' || isBlobField(f)) {
      blobColumns.push(f.name)
    }
  }

  return { columns, vectorColumns, blobColumns, fieldNameById }
}

function classifyIndexType(typeUrl?: string): string {
  if (!typeUrl) return 'Index'
  const short = typeUrl.split('/').pop() || typeUrl
  const cleaned = short.replace(/^lance\.table\./i, '').replace(/IndexDetails$/i, '')
  if (/vector|ivf|hnsw|pq/i.test(cleaned)) return `Vector (${cleaned || 'ANN'})`
  if (/fts|inverted/i.test(cleaned)) return 'Full-Text (FTS)'
  if (/btree/i.test(cleaned)) return 'Scalar (BTree)'
  if (/bitmap/i.test(cleaned)) return 'Scalar (Bitmap)'
  if (/zonemap/i.test(cleaned)) return 'ZoneMap'
  if (/bloom/i.test(cleaned)) return 'BloomFilter'
  if (/fragmentreuse/i.test(cleaned)) return 'System (FragmentReuse)'
  if (/memwal/i.test(cleaned)) return 'System (MemWAL)'
  return cleaned || 'Index'
}

// ── High-Level Cloud Lance Table Inspector ───────────────────────────────────────────────────

export interface LanceTableInspectionResult {
  tableName: string
  formatVersion: string
  schema: Array<{ name: string; type: string; nullable: boolean }>
  snapshots: Array<{ id: string; timestamp: string; operation: string; summary: string }>
  activeDataFiles: number
  activeBytes: number
  smallFilesUnder32MiB: number
  orphanCandidates: Array<{ key: string; size: number }>
  healthStatus: 'healthy' | 'needs-compaction' | 'orphan-risk'
  recommendations: string[]
  safeSqlCommands: string[]
  lanceStats: LanceTableStats
}

export async function inspectCloudLanceTable(
  driver: StorageDriver,
  bucket: string,
  root: string,
  opts?: {
    counter?: LanceInspectCounter
    signal?: AbortSignal
    prefetchedVersions?: Array<{ key: string; size: number; lastModified?: string }>
  },
): Promise<LanceTableInspectionResult | null> {
  const counter = opts?.counter ?? { listCalls: 0, getCalls: 0 }
  const checkAbort = () => {
    if (opts?.signal?.aborted) throw new Error('Scan aborted')
  }
  const versionsPrefix = `${root}_versions/`

  // 1. Discover latest manifest & recent version list via O(1) hint or single bounded LIST
  const versionEntries: Array<{
    key: string
    size: number
    lastModified?: string
    version: number
    scheme: 'v1' | 'v2'
  }> = []
  let versionsTruncated = false
  let latestVersionVerified = true

  if (opts?.prefetchedVersions && opts.prefetchedVersions.length > 0) {
    for (const o of opts.prefetchedVersions) {
      const parsed = parseLanceManifestVersion(o.key)
      if (parsed) versionEntries.push({ ...o, ...parsed })
    }
  }

  if (versionEntries.length === 0) {
    checkAbort()
    // List _versions/ with maxKeys=50 (for V2 reversed naming, page 1 entry 0 is ALWAYS latest!)
    counter.listCalls++
    const page = await driver.listObjects(bucket, {
      prefix: versionsPrefix,
      delimiter: '',
      maxKeys: 50,
    })
    versionsTruncated = page.truncated
    for (const o of page.objects) {
      if (o.isFolder || o.key.endsWith('/latest_version_hint.json')) continue
      const parsed = parseLanceManifestVersion(o.key)
      if (parsed) {
        versionEntries.push({
          key: o.key,
          size: o.size,
          lastModified: o.lastModified,
          ...parsed,
        })
      }
    }

    // If V1 naming + truncated (>50 versions), directly probe `latest_version_hint.json`
    // (`'1'..'9'` sort before `'l'`, so page 1 of >50 V1 manifests never includes the hint key)
    const looksV1 = versionEntries.length > 0 && versionEntries.every((e) => e.scheme === 'v1')
    if (looksV1 && versionsTruncated) {
      latestVersionVerified = false
      try {
        checkAbort()
        counter.getCalls++
        const hintBytes = await driver.getObjectRange(
          bucket,
          `${versionsPrefix}latest_version_hint.json`,
          0,
          1023,
        )
        const hint = JSON.parse(Buffer.from(hintBytes).toString('utf8')) as { version?: number }
        if (
          typeof hint.version === 'number' &&
          Number.isInteger(hint.version) &&
          hint.version > 0
        ) {
          let curVer = hint.version
          let latestStat: { key: string; size: number; lastModified?: string } | null = null
          let hitEnd = false
          for (let step = 0; step < 6; step++) {
            checkAbort()
            const candKey = `${versionsPrefix}${curVer}.manifest`
            try {
              counter.getCalls++
              const st = await driver.statObject(bucket, candKey)
              latestStat = { key: candKey, size: st.size, lastModified: st.lastModified }
              curVer++
            } catch {
              hitEnd = true
              break
            }
          }
          if (latestStat) {
            versionEntries.push({
              ...latestStat,
              version: curVer - 1,
              scheme: 'v1',
            })
            if (hitEnd) latestVersionVerified = true
          }
        }
      } catch {
        // fallback to listed versions with latestVersionVerified = false (disables orphan flagging)
      }
    }
  }

  if (versionEntries.length === 0) return null
  versionEntries.sort((a, b) => b.version - a.version)
  const latest = versionEntries[0]!
  if (latest.size <= 0 || latest.size > MAX_MANIFEST_BYTES) return null

  // 2. Fetch latest binary manifest via tail Range GET (up to 2 progressive retries if Manifest + IndexSection exceed 64 KiB)
  checkAbort()
  let curStart = Math.max(0, latest.size - INITIAL_RANGE_BYTES)
  counter.getCalls++
  let buf = await driver.getObjectRange(bucket, latest.key, curStart, latest.size - 1)
  let parsedRes = parseLanceManifestSlice(buf, curStart)

  for (let attempt = 0; attempt < 2; attempt++) {
    if (parsedRes.ok || parsedRes.needsRangeFrom === undefined) break
    const startFrom = Math.max(0, parsedRes.needsRangeFrom)
    if (startFrom >= curStart || latest.size - startFrom > MAX_MANIFEST_BYTES) break
    checkAbort()
    counter.getCalls++
    curStart = startFrom
    buf = await driver.getObjectRange(bucket, latest.key, curStart, latest.size - 1)
    parsedRes = parseLanceManifestSlice(buf, curStart)
  }

  if (!parsedRes.ok) return null
  const manifest = parsedRes.manifest

  // 3. Reconstruct schema, fragment stats, soft-deletion bloat, and index coverage
  const { columns, vectorColumns, blobColumns, fieldNameById } = reconstructLanceSchema(
    manifest.fields,
  )
  const usesFragmentTree = (manifest.readerFeatureFlags & (1n << 12n)) !== 0n

  let physicalRows = 0
  let deletedRows = 0
  let activeDataFiles = 0
  let activeBytes = 0
  let smallFilesUnder32MiB = 0
  let smallFragmentsUnder32MiB = 0
  const activeFragmentIds = new Set<number>()
  const referencedDataPaths = new Set<string>()
  let hasExternalBaseFiles = manifest.basePaths.length > 0

  for (const frag of manifest.fragments) {
    activeFragmentIds.add(frag.id)
    physicalRows += frag.physicalRows
    deletedRows += frag.deletionFile?.numDeletedRows ?? 0
    let fragBytes = 0
    for (const df of frag.files) {
      activeDataFiles++
      activeBytes += df.fileSizeBytes
      fragBytes += df.fileSizeBytes
      if (df.fileSizeBytes > 0 && df.fileSizeBytes < 32 * 1024 * 1024) smallFilesUnder32MiB++
      if (df.baseId !== undefined) hasExternalBaseFiles = true
      else if (df.path) referencedDataPaths.add(df.path.replace(/^\/+/, ''))
    }
    if (
      (fragBytes > 0 && fragBytes < 32 * 1024 * 1024) ||
      (frag.physicalRows > 0 && frag.physicalRows < 100_000)
    ) {
      smallFragmentsUnder32MiB++
    }
  }

  const logicalRows = Math.max(0, physicalRows - deletedRows)
  const deletionRatioPct =
    physicalRows > 0 ? Math.round((deletedRows / physicalRows) * 1000) / 10 : 0

  // Aggregate multi-segment indices by logical index name
  const indexGroups = new Map<
    string,
    {
      name: string
      indexType: string
      fields: Set<number>
      coveredFragIds: Set<number>
      hasBitmap: boolean
      sizeBytes: number
      datasetVersion: number
    }
  >()
  for (const idx of manifest.indices) {
    const key = idx.name || `idx_${idx.fields.join('_')}`
    const grp = indexGroups.get(key) || {
      name: key,
      indexType: classifyIndexType(idx.typeUrl),
      fields: new Set<number>(),
      coveredFragIds: new Set<number>(),
      hasBitmap: false,
      sizeBytes: 0,
      datasetVersion: idx.datasetVersion,
    }
    for (const fid of idx.fields) {
      if (fid >= 0) grp.fields.add(fid)
    }
    if (idx.fragmentIds) {
      grp.hasBitmap = true
      for (const fragId of idx.fragmentIds) {
        if (activeFragmentIds.has(fragId)) grp.coveredFragIds.add(fragId)
      }
    }
    grp.sizeBytes += idx.totalSizeBytes
    grp.datasetVersion = Math.max(grp.datasetVersion, idx.datasetVersion)
    indexGroups.set(key, grp)
  }

  const totalFrags = activeFragmentIds.size
  let maxUnindexedFragments = 0
  const indices: LanceIndexSummary[] = [...indexGroups.values()].map((g) => {
    const indexed = g.hasBitmap ? g.coveredFragIds.size : totalFrags
    const unindexed = Math.max(0, totalFrags - indexed)
    if (!g.indexType.startsWith('System (')) {
      maxUnindexedFragments = Math.max(maxUnindexedFragments, unindexed)
    }
    return {
      name: g.name,
      indexType: g.indexType,
      columns: [...g.fields].map((fid) => fieldNameById.get(fid) || `field#${fid}`),
      indexedFragments: indexed,
      unindexedFragments: unindexed,
      totalFragments: totalFrags,
      sizeBytes: g.sizeBytes,
      datasetVersion: g.datasetVersion,
    }
  })

  // Optional bounded fail-closed orphan check (only when latest version is verified, <=1000 data files, no external base_paths)
  const orphanCandidates: Array<{ key: string; size: number }> = []
  if (
    latestVersionVerified &&
    !hasExternalBaseFiles &&
    !usesFragmentTree &&
    activeDataFiles <= 500
  ) {
    try {
      checkAbort()
      counter.listCalls++
      const dataPage = await driver.listObjects(bucket, {
        prefix: `${root}data/`,
        delimiter: '',
        maxKeys: 1000,
      })
      if (!dataPage.truncated) {
        for (const o of dataPage.objects) {
          if (o.isFolder || !o.key.endsWith('.lance')) continue
          const rel = o.key.slice(`${root}data/`.length)
          if (!referencedDataPaths.has(rel) && !referencedDataPaths.has(`data/${rel}`)) {
            orphanCandidates.push({ key: o.key, size: o.size })
          }
        }
      }
    } catch {
      // ignore orphan probe errors
    }
  }

  // Version timeline from listed manifests
  const snapshots = versionEntries.slice(0, 20).map((e, idx) => ({
    id: `v${e.version}`,
    timestamp:
      idx === 0 && manifest.timestampIso
        ? manifest.timestampIso
        : e.lastModified || new Date().toISOString(),
    operation: idx === 0 && manifest.tag ? `TAG:${manifest.tag}` : 'COMMIT',
    summary:
      idx === 0
        ? `${totalFrags} fragment(s) · ${logicalRows.toLocaleString()} live rows${deletedRows > 0 ? ` (${deletedRows.toLocaleString()} deleted)` : ''}`
        : `Manifest (${e.size} B)`,
  }))

  const tableName = root.replace(/\/$/, '').split('/').pop() || bucket
  const uriScheme = driver.provider === 'oss' ? 'oss' : driver.provider === 'cos' ? 'cos' : 's3'
  const tableUri = `${uriScheme}://${bucket}/${root.replace(/\/$/, '')}`

  const recs: string[] = []
  if (usesFragmentTree) {
    recs.push(
      'Dataset uses Lance Fragment Tree storage (bit 12); fragment-level row/file metrics are stored in external tree nodes.',
    )
  }
  if (deletionRatioPct >= 10) {
    recs.push(
      `Soft-deletion bloat is ${deletionRatioPct}% (${deletedRows.toLocaleString()} / ${physicalRows.toLocaleString()} rows) — run compact_files(materialize_deletions=True) to reclaim space and speed up vector/column scans.`,
    )
  }
  if (maxUnindexedFragments > 0) {
    recs.push(
      `${maxUnindexedFragments} fragment(s) are not yet covered by existing indices — run optimize_indices() to avoid fallback flat scans.`,
    )
  }
  if (totalFrags >= 4 && smallFragmentsUnder32MiB / totalFrags >= 0.5) {
    recs.push(
      `${smallFragmentsUnder32MiB}/${totalFrags} fragments are small (< 32 MiB or < 100K rows) — run compact_files() to reduce Range GET overhead.`,
    )
  }
  if (versionEntries.length >= 20 || versionsTruncated) {
    recs.push(
      `${versionsTruncated ? '50+' : versionEntries.length} retained Lance versions detected — schedule cleanup_old_versions() to remove stale manifests & unreferenced files.`,
    )
  }
  if (orphanCandidates.length > 0) {
    recs.push(
      `Detected ${orphanCandidates.length} unreferenced .lance file(s) in data/ — run cleanup_old_versions() instead of raw object deletion.`,
    )
  }
  if (recs.length === 0) {
    recs.push('Lance dataset manifest, fragment layout, and index coverage look healthy.')
  }

  const healthStatus: 'healthy' | 'needs-compaction' | 'orphan-risk' =
    orphanCandidates.length > 0
      ? 'orphan-risk'
      : deletionRatioPct >= 10 ||
          maxUnindexedFragments > 0 ||
          (totalFrags >= 4 && smallFragmentsUnder32MiB / totalFrags >= 0.5)
        ? 'needs-compaction'
        : 'healthy'

  const fmtVer = manifest.dataFormatVersion
    ? `Lance v${manifest.dataFormatVersion}`
    : `Lance v${manifest.majorVersion}.${manifest.minorVersion}`

  const pyUriLit = JSON.stringify(tableUri).replace(/'/g, "'\\''")
  const safeSqlCommands = [
    `python3 -c 'import lance; ds = lance.dataset(${pyUriLit}); print(ds.optimize.compact_files(target_rows_per_fragment=1_048_576, materialize_deletions=True))'`,
    ...(indices.length > 0
      ? [
          `python3 -c 'import lance; ds = lance.dataset(${pyUriLit}); ds.optimize.optimize_indices()'`,
        ]
      : []),
    `python3 -c 'import lance, datetime; ds = lance.dataset(${pyUriLit}); print(ds.cleanup_old_versions(older_than=datetime.timedelta(days=7)))'`,
  ]

  return {
    tableName,
    formatVersion: fmtVer,
    schema: columns,
    snapshots,
    activeDataFiles,
    activeBytes,
    smallFilesUnder32MiB,
    orphanCandidates,
    healthStatus,
    recommendations: recs,
    safeSqlCommands,
    lanceStats: {
      version: manifest.version || latest.version,
      totalVersionsListed: versionEntries.length,
      versionsTruncated,
      namingScheme: latest.scheme,
      writerVersion:
        manifest.writerLibrary && manifest.writerVersion
          ? `${manifest.writerLibrary} ${manifest.writerVersion}`
          : manifest.writerVersion,
      branch: manifest.branch,
      fragmentCount: totalFrags,
      physicalRows,
      deletedRows,
      logicalRows,
      deletionRatioPct,
      smallFragmentsUnder32MiB,
      vectorColumns,
      blobColumns,
      indices,
      unindexedFragments: maxUnindexedFragments,
      basePaths: manifest.basePaths.map((b) => b.path).filter(Boolean),
      usesFragmentTree,
    },
  }
}
