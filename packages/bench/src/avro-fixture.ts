/** Test-only minimal Avro OCF encoder for deterministic Iceberg benchmark fixtures. */
import { randomBytes } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'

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
      const nullIdx = schema.indexOf('null')
      writeVarInt(chunks, Math.max(nullIdx, 0))
      return
    }
    const idx = Math.max(
      schema.findIndex((b) => b !== 'null'),
      0,
    )
    writeVarInt(chunks, idx)
    encodeValue(chunks, value, schema[idx]!)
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
