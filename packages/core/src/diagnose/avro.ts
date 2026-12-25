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
import { inflateRawSync } from 'node:zlib'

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
  truncated: boolean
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
  let truncated = false
  while (st.pos < st.buf.length) {
    if (records.length >= maxRecords) {
      truncated = true
      break
    }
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
    for (let i = 0; i < objCount; i++) {
      if (records.length >= maxRecords) {
        truncated = true
        break
      }
      const rec = decodeValue(blockState, schema, named)
      if (rec && typeof rec === 'object') {
        records.push(rec as Record<string, unknown>)
      }
    }
  }

  return { schema, codec, records, truncated }
}
