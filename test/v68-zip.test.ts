/** Several files and whole folders in one download. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { writeZip, type ZipEntry, zipName } from '../src/storage/zip.js'

const skippedFile = { name: 'left-out.txt', intro: 'Left out:' }
async function zip(entries: ZipEntry[]) {
  const out = new PassThrough()
  const parts: Buffer[] = []
  out.on('data', (d) => parts.push(d))
  const { skipped } = await writeZip(out, entries, skippedFile, new AbortController().signal)
  return { data: Buffer.concat(parts), skipped }
}
const file = (name: string, text: string | Buffer, more: Partial<ZipEntry> = {}): ZipEntry => ({
  name,
  size: Buffer.byteLength(text),
  open: async () => ({ stream: Readable.from([Buffer.from(text)]) }),
  ...more,
})
/** What another program finds in it. */
function read(data: Buffer): Record<string, string> {
  const path = join(mkdtempSync(join(tmpdir(), 'zip-')), 'a.zip')
  writeFileSync(path, data)
  const script = `import sys,json,zipfile
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps({i.filename:z.read(i).decode('latin1') for i in z.infolist()}))`
  return JSON.parse(
    execFileSync('python3', ['-I', '-c', script, path], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  )
}

describe('zip', () => {
  it('keeps names, contents and empty folders', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 'x')
    const { data } = await zip([
      file('a/报告.txt', 'hello'),
      file('a/empty.txt', ''),
      file('b/', ''),
      file('a/big.bin', big),
    ])
    const got = read(data)
    expect(Object.keys(got)).toEqual(['a/报告.txt', 'a/empty.txt', 'b/', 'a/big.bin'])
    expect(got['a/报告.txt']).toBe('hello')
    expect(got['a/big.bin']).toHaveLength(big.length)
  })

  it('never lets a name leave its folder, and keeps two that become the same', async () => {
    expect(zipName('../../etc/passwd')).toBe('_/_/etc/passwd')
    expect(zipName('/a//b:c?.txt')).toBe('a/b_c_.txt')
    const { data } = await zip([file('a:b.txt', '1'), file('a?b.txt', '2'), file('A_B.txt', '3')])
    expect(read(data)).toEqual({ 'a_b.txt': '1', 'a_b (2).txt': '2', 'A_B (3).txt': '3' })
  })

  it('names what it could not read, and unpacks what is stored compressed', async () => {
    const { data, skipped } = await zip([
      file('ok.js', gzipSync('code'), {
        open: async () => ({ stream: Readable.from([gzipSync('code')]), contentEncoding: 'gzip' }),
      }),
      file('cold.bin', 'x', { open: () => Promise.reject(new Error('It is archived.')) }),
    ])
    expect(skipped).toEqual(['cold.bin: It is archived.'])
    const got = read(data)
    expect(got['ok.js']).toBe('code')
    expect(got['left-out.txt']).toContain('cold.bin: It is archived.')
  })

  it('keeps what an object store allows and a folder does not', async () => {
    const wrong = Buffer.alloc(2 * 1024 * 1024, 'no gzip at all ')
    const { data, skipped } = await zip([
      file('data/', 'important'),
      file('logs', 'a file'),
      file('logs/x', 'in a folder'),
      file('wrong.js', wrong, {
        open: async () => ({ stream: Readable.from([wrong]), contentEncoding: 'gzip' }),
      }),
    ])
    expect(skipped).toEqual([])
    const got = read(data)
    expect(got.data).toBe('important')
    expect(got['logs/x']).toBe('in a folder')
    expect(got['logs (2)']).toBe('a file')
    expect(got['wrong.js']).toHaveLength(wrong.length)
  })

  it('fails instead of ending a file early when a large object breaks off', async () => {
    const broken = async () => ({
      stream: Readable.from(
        (function* () {
          yield Buffer.alloc(100)
          throw new Error('cut off')
        })(),
      ),
    })
    await expect(zip([file('big', '', { size: 9e6, open: broken })])).rejects.toThrow('cut off')
  })

  it('writes the long form for a very large object', async () => {
    const { data } = await zip([file('huge', 'small in truth', { size: 5e9 }), file('b', 'b')])
    expect(read(data)).toEqual({ huge: 'small in truth', b: 'b' })
  })

  it('holds more entries than the short form can count', async () => {
    const { data } = await zip(Array.from({ length: 66_000 }, (_, i) => file(`f${i}`, '')))
    expect(Object.keys(read(data))).toHaveLength(66_000)
  }, 60_000)
})
