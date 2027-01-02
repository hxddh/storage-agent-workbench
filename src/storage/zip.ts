/** Several objects as one .zip that is made while it is sent: nothing is stored on this computer. */
import { once } from 'node:events'
import { Readable, type Writable } from 'node:stream'
import { constants, crc32, createDeflateRaw, createGunzip } from 'node:zlib'

export interface ZipEntry {
  /** Where it goes inside the archive. A name that ends in "/" is an empty folder. */
  name: string
  size: number
  modified?: string
  open: () => Promise<{ stream: Readable; contentEncoding?: string }>
}

/** Smaller objects are fetched ahead of their turn: one request after the other would take ages. */
const SMALL = 1024 * 1024
const AHEAD = 8
const ZIP64_FROM = 0xffff_ffff
/** An object whose exact size is only known at the end gets the long form well before it needs it. */
const LONG_FROM = 0xf000_0000

/** A name that stays inside the folder it is unpacked to, on every system. */
export function zipName(key: string): string {
  const folder = key.endsWith('/')
  const parts = key
    .split('/')
    .filter(Boolean)
    .map((p) =>
      p === '.' || p === '..'
        ? '_'
        : // biome-ignore lint/suspicious/noControlCharactersInRegex: Windows refuses these.
          p.replace(/[\u0000-\u001f<>:"\\|?*]/g, '_'),
    )
  return (parts.join('/') || '_') + (folder ? '/' : '')
}

function dosTime(iso?: string): { time: number; date: number } {
  const d = new Date(iso ?? Date.now())
  const at = Number.isFinite(d.getTime()) && d.getFullYear() >= 1980 ? d : new Date(1980, 0, 1)
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1),
    date: ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  }
}

function prependBytes(prefix: Buffer, rest: Readable): Readable {
  if (prefix.length === 0) return rest
  let earlyError: unknown
  let hasEarlyError = false
  const onEarlyError = (err: unknown) => {
    if (!hasEarlyError) {
      hasEarlyError = true
      earlyError = err
    }
  }
  rest.on('error', onEarlyError)
  rest.pause()
  async function* combined() {
    yield prefix
    if (hasEarlyError) throw earlyError
    if (!rest.readableEnded && !rest.destroyed) {
      rest.off('error', onEarlyError)
      for await (const chunk of rest) yield chunk
    }
  }
  const out = Readable.from(combined())
  out.on('close', () => rest.destroy())
  return out
}

/** Looks at the start of a stream without losing bytes even on 1-byte streams that reach EOF. */
async function firstBytes(
  stream: Readable,
  count: number,
): Promise<{ first: Buffer; stream: Readable }> {
  const parts: Buffer[] = []
  let size = 0
  while (size < count) {
    const part = stream.read() as Buffer | null
    if (part) {
      parts.push(part)
      size += part.length
      continue
    }
    if (stream.readableEnded || stream.destroyed) break
    await new Promise<void>((done, fail) => {
      const stop = () => {
        stream.off('readable', next).off('end', next).off('close', next).off('error', failed)
      }
      const next = () => {
        stop()
        done()
      }
      const failed = (err: unknown) => {
        stop()
        fail(err)
      }
      stream.on('readable', next).on('end', next).on('close', next).on('error', failed)
    })
  }
  const first = Buffer.concat(parts)
  return { first, stream: prependBytes(first, stream) }
}

const plain = async (
  stream: Readable,
  name: string,
  encoding?: string,
): Promise<{ stream: Readable; gunzipped: boolean }> => {
  const packed = encoding?.trim().toLowerCase() === 'gzip' && !/\.(gz|gzip|tgz)$/i.test(name)
  if (!packed) return { stream, gunzipped: false }
  // Some objects only say that they are.
  const peeked = await firstBytes(stream, 2)
  if (!(peeked.first[0] === 0x1f && peeked.first[1] === 0x8b)) {
    return { stream: peeked.stream, gunzipped: false }
  }
  const out = createGunzip()
  peeked.stream.on('error', (err) => out.destroy(err))
  out.on('close', () => peeked.stream.destroy())
  return { stream: peeked.stream.pipe(out), gunzipped: true }
}

async function readBounded(stream: Readable, maxBytes: number): Promise<Readable> {
  const parts: Buffer[] = []
  let total = 0
  while (true) {
    let raw = stream.read() as Buffer | string | null
    while (raw !== null) {
      const part = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      parts.push(part)
      total += part.length
      if (total > maxBytes) {
        return prependBytes(Buffer.concat(parts), stream)
      }
      raw = stream.read() as Buffer | string | null
    }
    if (stream.readableEnded || stream.destroyed) break
    await new Promise<void>((done, fail) => {
      const stop = () => {
        stream.off('readable', next).off('end', next).off('close', next).off('error', failed)
      }
      const next = () => {
        stop()
        done()
      }
      const failed = (err: unknown) => {
        stop()
        fail(err)
      }
      stream.on('readable', next).on('end', next).on('close', next).on('error', failed)
    })
  }
  const data = Buffer.concat(parts)
  return Readable.from(data.length > 0 ? [data] : [])
}

/**
 * Writes the archive to `out` and ends it. An object that cannot be opened is left out and named in
 * a text file inside the archive. One that breaks off in the middle throws: the archive is not whole.
 */
export async function writeZip(
  out: Writable,
  entries: ZipEntry[],
  skippedFile: { name: string; intro: string },
  signal: AbortSignal,
): Promise<{ skipped: string[] }> {
  let at = 0
  const write = async (data: Buffer) => {
    signal.throwIfAborted()
    at += data.length
    if (!out.write(data)) await once(out, 'drain', { signal })
  }
  const central: Buffer[] = []
  const skipped: string[] = []
  const used = new Set<string>()
  // With content, an object is a file, also when its name ends like that of a folder.
  const nameOf = (e: ZipEntry) => {
    const name = zipName(e.name)
    return e.size > 0 ? name.replace(/\/$/, '') : name
  }
  // A file cannot have the name of a folder, which an object store does not mind.
  const folders = new Set(
    entries.flatMap((e) => {
      const parts = nameOf(e).toLowerCase().split('/')
      return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'))
    }),
  )
  const unique = (name: string) => {
    let next = name
    const taken = (n: string) => used.has(n) || folders.has(n)
    for (let n = 2; taken(next.toLowerCase()); n++) {
      next = name.replace(/(\.[^./]*)?(\/?)$/, (_, ext = '', end = '') => ` (${n})${ext}${end}`)
    }
    used.add(next.toLowerCase())
    return next
  }

  type Armed = {
    source: Readable
    failed: () => { has: boolean; error: unknown }
    disarm: () => void
  }
  const armStream = (source: Readable): Armed => {
    let has = false
    let error: unknown
    const onError = (err: unknown) => {
      if (!has) {
        has = true
        error = err
      }
    }
    source.on('error', onError)
    return {
      source,
      failed: () => ({ has, error }),
      disarm: () => source.off('error', onError),
    }
  }

  const add = async (entry: ZipEntry, armed: Armed) => {
    const { source } = armed
    const name = Buffer.from(unique(nameOf(entry)))
    const { time, date } = dosTime(entry.modified)
    const long = entry.size >= LONG_FROM
    const offset = at
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(long ? 45 : 20, 4)
    // The checksum and the sizes follow the data. Names are UTF-8.
    head.writeUInt16LE(0x0808, 6)
    head.writeUInt16LE(8, 8)
    head.writeUInt16LE(time, 10)
    head.writeUInt16LE(date, 12)
    head.writeUInt16LE(name.length, 26)
    const extra = Buffer.alloc(long ? 20 : 0)
    if (long) {
      head.writeUInt32LE(ZIP64_FROM, 18)
      head.writeUInt32LE(ZIP64_FROM, 22)
      head.writeUInt16LE(extra.length, 28)
      extra.writeUInt16LE(1, 0)
      extra.writeUInt16LE(16, 2)
    }
    await write(Buffer.concat([head, name, extra]))

    let crc = 0
    let size = 0
    const start = at
    const deflate = createDeflateRaw({ level: constants.Z_BEST_SPEED })
    source.on('error', (err) => deflate.destroy(err))
    armed.disarm()
    source.on('data', (part: Buffer) => {
      crc = crc32(part, crc)
      size += part.length
    })
    source.pipe(deflate)
    try {
      for await (const part of deflate) await write(part as Buffer)
    } finally {
      source.destroy()
    }
    const packed = at - start
    if (!long && Math.max(size, packed) >= ZIP64_FROM) {
      throw new Error(`"${entry.name}" grew while it was downloaded.`)
    }
    const tail = Buffer.alloc(long ? 24 : 16)
    tail.writeUInt32LE(0x08074b50, 0)
    tail.writeUInt32LE(crc, 4)
    if (long) {
      tail.writeBigUInt64LE(BigInt(packed), 8)
      tail.writeBigUInt64LE(BigInt(size), 16)
    } else {
      tail.writeUInt32LE(packed, 8)
      tail.writeUInt32LE(size, 12)
    }
    await write(tail)

    const big = long || offset >= ZIP64_FROM
    const more = Buffer.alloc(big ? 28 : 0)
    if (big) {
      more.writeUInt16LE(1, 0)
      more.writeUInt16LE(24, 2)
      more.writeBigUInt64LE(BigInt(size), 4)
      more.writeBigUInt64LE(BigInt(packed), 12)
      more.writeBigUInt64LE(BigInt(offset), 20)
    }
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(big ? 45 : 20, 4)
    record.writeUInt16LE(big ? 45 : 20, 6)
    record.writeUInt16LE(0x0808, 8)
    record.writeUInt16LE(8, 10)
    record.writeUInt16LE(time, 12)
    record.writeUInt16LE(date, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(big ? ZIP64_FROM : packed, 20)
    record.writeUInt32LE(big ? ZIP64_FROM : size, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt16LE(more.length, 30)
    record.writeUInt32LE(big ? ZIP64_FROM : offset, 42)
    central.push(Buffer.concat([record, name, more]))
  }

  type Opened = { armed?: Armed; error?: unknown }
  const open = async (e: ZipEntry): Promise<Opened> => {
    try {
      if (e.name.endsWith('/') && e.size === 0) return { armed: armStream(Readable.from([])) }
      const got = await e.open()
      const { stream } = await plain(got.stream, e.name, got.contentEncoding)
      // Bound RAM for small entries (including gzip-encoded streams) while catching corrupt payloads immediately.
      const source = e.size > SMALL ? stream : await readBounded(stream, SMALL * 2)
      return { armed: armStream(source) }
    } catch (error) {
      return { error }
    }
  }
  const ahead: Array<Promise<Opened>> = []
  let next = 0
  try {
    for (const entry of entries) {
      // A large one is opened only when it is its turn, or its connection would stand idle.
      while (
        next < entries.length &&
        ahead.length < AHEAD &&
        (ahead.length === 0 || entries[next]!.size <= SMALL)
      ) {
        ahead.push(open(entries[next++]!))
      }
      const { armed, error } = await ahead.shift()!
      if (signal.aborted) {
        armed?.source.destroy()
        signal.throwIfAborted()
      }
      if (armed) {
        const early = armed.failed()
        if (early.has) {
          armed.source.destroy()
          skipped.push(
            `${entry.name}: ${early.error instanceof Error ? early.error.message : String(early.error)}`,
          )
        } else {
          await add(entry, armed)
        }
      } else {
        skipped.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } finally {
    for (const pending of ahead) {
      void pending.then((item) => item.armed?.source.destroy()).catch(() => {})
    }
  }
  if (skipped.length > 0) {
    const text = Buffer.from([skippedFile.intro, '', ...skipped, ''].join('\r\n'))
    await add(
      { name: skippedFile.name, size: text.length, open: () => Promise.reject() },
      armStream(Readable.from([text])),
    )
  }

  const offset = at
  for (const record of central) await write(record)
  const size = at - offset
  const count = central.length
  if (count >= 0xffff || offset >= ZIP64_FROM || size >= ZIP64_FROM) {
    const end64 = Buffer.alloc(56 + 20)
    end64.writeUInt32LE(0x06064b50, 0)
    end64.writeBigUInt64LE(44n, 4)
    end64.writeUInt16LE(45, 12)
    end64.writeUInt16LE(45, 14)
    end64.writeBigUInt64LE(BigInt(count), 24)
    end64.writeBigUInt64LE(BigInt(count), 32)
    end64.writeBigUInt64LE(BigInt(size), 40)
    end64.writeBigUInt64LE(BigInt(offset), 48)
    end64.writeUInt32LE(0x07064b50, 56)
    end64.writeBigUInt64LE(BigInt(offset + size), 64)
    end64.writeUInt32LE(1, 72)
    await write(end64)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Math.min(count, 0xffff), 8)
  end.writeUInt16LE(Math.min(count, 0xffff), 10)
  end.writeUInt32LE(Math.min(size, ZIP64_FROM), 12)
  end.writeUInt32LE(Math.min(offset, ZIP64_FROM), 16)
  await write(end)
  out.end()
  return { skipped }
}
