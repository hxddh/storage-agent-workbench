/**
 * Zero-dependency Apache Avro Object Container File (OCF) reader & encoder.
 *
 * Built specifically for Apache Iceberg v1/v2 `manifest-list` (`snap-*.avro`) and
 * `manifest` (`*-m*.avro`) files so Storage Agent can deterministically compute
 * exact live data-file lineage without Spark, Trino, or native C++ Avro bindings.
 *
 * Supports:
 * - Avro OCF magic (`Obj\x01`), schema metadata header, 16-byte sync markers
 * - `null` and `deflate` codecs (using Node built-in `node:zlib`)
 * - Full Avro type system: null, boolean, int, long, float, double, bytes, string,
 *   fixed, enum, array, map, union, named & nested records
 */
import { randomBytes } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

type AvroSchema =
  | string
  | AvroSchema[]
  | {
      type: string
      name?: string
      namespace?: string
      fields?: Array<{ name: string; type: AvroSchema; default?: unknown }>
      items?: AvroSchema
      values?: AvroSchema
      symbols?: string[]
      size?: number
    }

interface DecodeState {
  buf: Uint8Array
  pos: number
}

function readVarInt(st: DecodeState): number {
  let n = 0n
  let shift = 0n
  while (st.pos < st.buf.length) {
    const b = BigInt(st.buf[st.pos++]!)
    n |= (b & 0x7fn) << shift
    if ((b & 0x80n) === 0n) {
      // ZigZag decode
      const signed = (n >> 1n) ^ -(n & 1n)
      return Number(signed)
    }
    shift += 7n
    if (shift > 64n) throw new Error('Avro varint overflow')
  }
  throw new Error('Unexpected EOF reading Avro varint')
}

function readBytes(st: DecodeState, len: number): Uint8Array {
  if (len < 0 || st.pos + len > st.buf.length) {
    throw new Error(`Unexpected EOF reading ${len} Avro bytes`)
  }
  const slice = st.buf.subarray(st.pos, st.pos + len)
  st.pos += len
  return slice
}

function readString(st: DecodeState): string {
  const len = readVarInt(st)
  return Buffer.from(readBytes(st, len)).toString('utf8')
}

function registerNamedSchemas(
  schema: AvroSchema,
  named: Map<string, AvroSchema>,
  ns?: string,
): void {
  if (typeof schema === 'string') return
  if (Array.isArray(schema)) {
    for (const branch of schema) registerNamedSchemas(branch, named, ns)
    return
  }
  const curNs = schema.namespace ?? ns
  if (schema.name) {
    const fullName = schema.name.includes('.') || !curNs ? schema.name : `${curNs}.${schema.name}`
    named.set(schema.name, schema)
    named.set(fullName, schema)
  }
  if (schema.type === 'record' && Array.isArray(schema.fields)) {
    for (const f of schema.fields) registerNamedSchemas(f.type, named, curNs)
  } else if (schema.type === 'array' && schema.items) {
    registerNamedSchemas(schema.items, named, curNs)
  } else if (schema.type === 'map' && schema.values) {
    registerNamedSchemas(schema.values, named, curNs)
  }
}

function decodeValue(st: DecodeState, schema: AvroSchema, named: Map<string, AvroSchema>): unknown {
  if (typeof schema === 'string') {
    switch (schema) {
      case 'null':
        return null
      case 'boolean':
        return st.buf[st.pos++] !== 0
      case 'int':
      case 'long':
        return readVarInt(st)
      case 'float': {
        const b = readBytes(st, 4)
        return new DataView(b.buffer, b.byteOffset, 4).getFloat32(0, true)
      }
      case 'double': {
        const b = readBytes(st, 8)
        return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true)
      }
      case 'bytes': {
        const len = readVarInt(st)
        return readBytes(st, len)
      }
      case 'string':
        return readString(st)
      default: {
        const resolved = named.get(schema)
        if (!resolved) throw new Error(`Unknown Avro named schema "${schema}"`)
        return decodeValue(st, resolved, named)
      }
    }
  }

  if (Array.isArray(schema)) {
    const idx = readVarInt(st)
    const branch = schema[idx]
    if (branch === undefined) throw new Error(`Invalid Avro union branch index ${idx}`)
    return decodeValue(st, branch, named)
  }

  switch (schema.type) {
    case 'null':
    case 'boolean':
    case 'int':
    case 'long':
    case 'float':
    case 'double':
    case 'bytes':
    case 'string':
      return decodeValue(st, schema.type, named)
    case 'fixed':
      return readBytes(st, schema.size ?? 0)
    case 'enum': {
      const idx = readVarInt(st)
      return schema.symbols?.[idx] ?? idx
    }
    case 'record': {
      const obj: Record<string, unknown> = {}
      for (const field of schema.fields ?? []) {
        obj[field.name] = decodeValue(st, field.type, named)
      }
      return obj
    }
    case 'array': {
      const out: unknown[] = []
      while (true) {
        let count = readVarInt(st)
        if (count === 0) break
        if (count < 0) {
          count = -count
          readVarInt(st) // byte size of block
        }
        for (let i = 0; i < count; i++) {
          out.push(decodeValue(st, schema.items!, named))
        }
      }
      return out
    }
    case 'map': {
      const out: Record<string, unknown> = {}
      while (true) {
        let count = readVarInt(st)
        if (count === 0) break
        if (count < 0) {
          count = -count
          readVarInt(st)
        }
        for (let i = 0; i < count; i++) {
          const k = readString(st)
          out[k] = decodeValue(st, schema.values!, named)
        }
      }
      return out
    }
    default: {
      const resolved = named.get(schema.type)
      if (resolved) return decodeValue(st, resolved, named)
      throw new Error(`Unsupported Avro schema type "${schema.type}"`)
    }
  }
}

export interface DecodedAvroContainer {
  schema: unknown
  codec: string
  records: Record<string, unknown>[]
}

/** Decode an Apache Avro Object Container File (`Obj\x01`) into plain JS records. */
export function decodeAvroContainer(data: Uint8Array, maxRecords = 200_000): DecodedAvroContainer {
  if (
    data.length < 4 ||
    data[0] !== 0x4f ||
    data[1] !== 0x62 ||
    data[2] !== 0x6a ||
    data[3] !== 0x01
  ) {
    throw new Error('Invalid Avro Object Container File magic (expected Obj\\x01).')
  }

  const st: DecodeState = { buf: data, pos: 4 }
  const meta: Record<string, Uint8Array> = {}
  while (true) {
    let count = readVarInt(st)
    if (count === 0) break
    if (count < 0) {
      count = -count
      readVarInt(st)
    }
    for (let i = 0; i < count; i++) {
      const key = readString(st)
      const valLen = readVarInt(st)
      meta[key] = readBytes(st, valLen)
    }
  }

  const sync = readBytes(st, 16)
  const schemaBytes = meta['avro.schema']
  if (!schemaBytes) throw new Error('Avro container missing avro.schema metadata.')
  const schema = JSON.parse(Buffer.from(schemaBytes).toString('utf8')) as AvroSchema
  const codec = meta['avro.codec'] ? Buffer.from(meta['avro.codec']).toString('utf8') : 'null'

  const named = new Map<string, AvroSchema>()
  registerNamedSchemas(schema, named)

  const records: Record<string, unknown>[] = []
  while (st.pos < st.buf.length && records.length < maxRecords) {
    const objCount = readVarInt(st)
    const byteCount = readVarInt(st)
    const rawBlock = readBytes(st, byteCount)
    const blockSync = readBytes(st, 16)
    for (let i = 0; i < 16; i++) {
      if (blockSync[i] !== sync[i]) {
        throw new Error('Avro sync marker mismatch.')
      }
    }

    let payload: Uint8Array
    if (codec === 'null' || codec === '') {
      payload = rawBlock
    } else if (codec === 'deflate') {
      payload = inflateRawSync(rawBlock)
    } else {
      throw new Error(`Unsupported Avro codec "${codec}" (supported: null, deflate).`)
    }

    const blockState: DecodeState = { buf: payload, pos: 0 }
    for (let i = 0; i < objCount && records.length < maxRecords; i++) {
      const rec = decodeValue(blockState, schema, named)
      if (rec && typeof rec === 'object') {
        records.push(rec as Record<string, unknown>)
      }
    }
  }

  return { schema, codec, records }
}

// ---------- Minimal Avro OCF Encoder (for deterministic Iceberg testing & fixtures) ----------

function writeVarInt(chunks: number[], value: number): void {
  const n = BigInt(Math.trunc(value))
  let zz = (n << 1n) ^ (n >> 63n)
  while (true) {
    const byte = Number(zz & 0x7fn)
    zz >>= 7n
    if (zz === 0n) {
      chunks.push(byte)
      return
    }
    chunks.push(byte | 0x80)
  }
}

function writeBytes(chunks: number[], bytes: Uint8Array): void {
  writeVarInt(chunks, bytes.length)
  for (const b of bytes) chunks.push(b)
}

function writeString(chunks: number[], str: string): void {
  writeBytes(chunks, Buffer.from(str, 'utf8'))
}

function encodeValue(chunks: number[], value: unknown, schema: AvroSchema): void {
  if (typeof schema === 'string') {
    switch (schema) {
      case 'null':
        return
      case 'boolean':
        chunks.push(value ? 1 : 0)
        return
      case 'int':
      case 'long':
        writeVarInt(chunks, Number(value ?? 0))
        return
      case 'string':
        writeString(chunks, String(value ?? ''))
        return
      case 'bytes':
        writeBytes(chunks, value instanceof Uint8Array ? value : Buffer.from(String(value ?? '')))
        return
      default:
        throw new Error(`Unsupported Avro encode primitive "${schema}"`)
    }
  }
  if (Array.isArray(schema)) {
    if (value === null || value === undefined) {
      const nullIdx = schema.findIndex((b) => b === 'null')
      writeVarInt(chunks, nullIdx >= 0 ? nullIdx : 0)
      return
    }
    const idx = schema.findIndex((b) => b !== 'null')
    writeVarInt(chunks, idx >= 0 ? idx : 0)
    encodeValue(chunks, value, schema[idx >= 0 ? idx : 0]!)
    return
  }
  if (schema.type === 'record') {
    const rec = (value ?? {}) as Record<string, unknown>
    for (const f of schema.fields ?? []) {
      encodeValue(chunks, rec[f.name], f.type)
    }
    return
  }
  if (schema.type === 'array') {
    const arr = Array.isArray(value) ? value : []
    if (arr.length > 0) {
      writeVarInt(chunks, arr.length)
      for (const item of arr) encodeValue(chunks, item, schema.items!)
    }
    writeVarInt(chunks, 0)
    return
  }
  encodeValue(chunks, value, schema.type)
}

/** Encode plain JS records into a spec-compliant Avro Object Container File (`Obj\x01`). */
export function encodeAvroContainer(
  schema: AvroSchema,
  records: Record<string, unknown>[],
  codec: 'null' | 'deflate' = 'deflate',
): Uint8Array {
  const out: number[] = [0x4f, 0x62, 0x6a, 0x01]
  const schemaStr = JSON.stringify(schema)
  // Header metadata map: 2 entries
  writeVarInt(out, 2)
  writeString(out, 'avro.schema')
  writeString(out, schemaStr)
  writeString(out, 'avro.codec')
  writeString(out, codec)
  writeVarInt(out, 0)

  const sync = randomBytes(16)
  for (const b of sync) out.push(b)

  if (records.length > 0) {
    const rawBlock: number[] = []
    for (const rec of records) encodeValue(rawBlock, rec, schema)
    const rawBuf = Buffer.from(rawBlock)
    const payload = codec === 'deflate' ? deflateRawSync(rawBuf) : rawBuf
    writeVarInt(out, records.length)
    writeVarInt(out, payload.length)
    for (const b of payload) out.push(b)
    for (const b of sync) out.push(b)
  }

  return Uint8Array.from(out)
}
