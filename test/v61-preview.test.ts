import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import type { StorageDriver } from '../src/drivers/types.js'
import { previewObject } from '../src/engine/preview.js'
import { simulateStorageTransition, TIER_PRICING } from '../src/storage/cost.js'
import { explainPresignedUrl, isLikelyPresignedUrl } from '../src/storage/presigned.js'

function fakeDriver(body: string | Uint8Array, etag = '"v1"') {
  const bytes = Buffer.from(body)
  const reads: number[] = []
  const driver = {
    async statObject(_bucket: string, key: string) {
      return { key, size: bytes.length, etag, metadata: {}, tags: {} }
    },
    async getObjectRange(_b: string, _k: string, start: number, end: number) {
      reads.push(end - start + 1)
      return new Uint8Array(bytes.subarray(start, end + 1))
    },
  } as unknown as StorageDriver
  return { driver, reads }
}
const preview = (
  key: string,
  body: string | Uint8Array,
  opts?: { maxRows?: number; maxBytes?: number },
) => previewObject(fakeDriver(body).driver, 'b', key, opts)

describe('CSV preview', () => {
  it('keeps quoted line breaks, delimiters and quotes inside one record', async () => {
    const res = await preview('a.csv', 'id,note\r\n1,"line 1\r\nline, 2"\r\n2,"say ""hi"""\r\n')
    if (res.kind !== 'table') throw new Error(res.kind)
    expect(res.rows).toEqual([
      { id: '1', note: 'line 1\r\nline, 2' },
      { id: '2', note: 'say "hi"' },
    ])
    expect(res.truncated).toBe(false)
  })

  it('drops the record cut by the byte limit', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i},1000000`)
    const res = await preview('a.csv', `id,amt\n${rows.join('\n')}`, {
      maxBytes: 16 * 1024,
      maxRows: 9999,
    })
    if (res.kind !== 'table') throw new Error(res.kind)
    expect(res.truncated).toBe(true)
    expect(res.rows.length).toBeGreaterThan(100)
    expect(res.rows.every((r) => r.amt === '1000000')).toBe(true)
  })

  it('marks a row limit as truncated and an exact fit as complete', async () => {
    const res = await preview('a.csv', 'id\n1\n2\n3', { maxRows: 2 })
    expect(res).toMatchObject({ truncated: true, rows: [{ id: '1' }, { id: '2' }] })
    expect(await preview('a.csv', 'id\n1\n2\n3', { maxRows: 3 })).toMatchObject({
      truncated: false,
    })
  })

  it('keeps both values of duplicate columns and counts rows of the wrong width', async () => {
    const res = await preview('a.csv', 'id,ID,\n1,2,3\n4,5\n')
    expect(res).toMatchObject({
      columns: ['id', 'ID_2', 'col_3'],
      rows: [
        { id: '1', ID_2: '2', col_3: '3' },
        { id: '4', ID_2: '5', col_3: '' },
      ],
      badRows: 1,
    })
    expect(res.warnings.join()).toContain('1 row(s)')
  })
})

describe('JSONL and gzip preview', () => {
  it('counts bad lines and keeps big integers', async () => {
    const res = await preview('a.jsonl', '{"id":9007199254740993}\nbroken\n[1]\n{"id":2}\n')
    expect(res).toMatchObject({
      kind: 'table',
      badRows: 2,
      rows: [{ id: '9007199254740993' }, { id: 2 }],
    })
    expect(res.warnings.join()).toContain('2 line(s)')
  })

  it('reports damaged and cut-off gzip data instead of passing it as complete', async () => {
    const lines = Array.from({ length: 60_000 }, (_, i) => `{"i":${i},"r":"${Math.sin(i)}"}`)
    const gz = gzipSync(lines.join('\n'))
    const broken = Buffer.from(gz)
    broken.fill(0xff, gz.length / 2, gz.length / 2 + 64)
    for (const body of [broken, gz.subarray(0, gz.length / 2)]) {
      const res = await preview('a.jsonl.gz', body, { maxRows: 10_000, maxBytes: 4 * 1024 * 1024 })
      if (res.kind === 'table') expect(res.rows.length).toBeGreaterThan(0)
      else expect(res.kind).toBe('text')
    }
    const small = gzipSync('hello world, this is a log line\n'.repeat(20))
    const cut = await preview('a.log.gz', small.subarray(0, small.length - 4))
    expect(cut).toMatchObject({ truncated: true, editable: false, readOnlyReason: 'gzip' })
    expect(cut.warnings.join()).toContain('damaged')
  })
})

describe('text and JSON preview', () => {
  it('returns JSON source untouched next to a lossless pretty form', async () => {
    const source =
      '{"id": 12345678901234567890, "price": 1.10, "a":1,"a":2,"e":{}, "s":"x, [y]: {z}"}'
    const res = await preview('a.json', source)
    if (res.kind !== 'json') throw new Error(res.kind)
    expect(res).toMatchObject({ text: source, editable: true, etag: '"v1"', eol: 'none' })
    expect(res.pretty).toBe(
      [
        '{',
        '  "id": 12345678901234567890,',
        '  "price": 1.10,',
        '  "a": 1,',
        '  "a": 2,',
        '  "e": {},',
        '  "s": "x, [y]: {z}"',
        '}',
      ].join('\n'),
    )
  })

  it('describes BOM and line breaks so a save can restore every byte', async () => {
    const original = Buffer.from('\uFEFFa: 1\r\nb: 2\r\n')
    const res = await preview('a.yaml', original)
    if (res.kind !== 'text') throw new Error(res.kind)
    expect(res).toMatchObject({ hasBom: true, eol: 'crlf', editable: true })
    const edited = res.text.replace(/\r\n/g, '\n')
    const saved = `${res.hasBom ? '\uFEFF' : ''}${edited.replace(/\n/g, '\r\n')}`
    expect(Buffer.from(saved).equals(original)).toBe(true)
  })

  it.each([
    ['not_utf8', 'a.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a, 0x41])],
    ['mixed_eol', 'a.txt', Buffer.from('a\r\nb\n')],
    ['truncated', 'a.txt', Buffer.from('中'.repeat(10_000))],
    ['too_large', 'a.txt', Buffer.alloc(4 * 1024 * 1024 + 1, 'x')],
    ['gzip', 'a.txt.gz', gzipSync('hello')],
  ])('is read-only: %s', async (readOnlyReason, key, body) => {
    const res = await preview(key, body, { maxBytes: 16 * 1024 })
    expect(res).toMatchObject({ kind: 'text', editable: false, readOnlyReason })
  })
})

describe('Parquet preview', () => {
  it('keeps decimals exact', async () => {
    const buf = parquetWriteBuffer({
      columnData: [{ name: 'id', data: [9007199254740993n, 2n], type: 'INT64' }],
    })
    const res = await preview('a.parquet', new Uint8Array(buf))
    expect(res).toMatchObject({ rows: [{ id: '9007199254740993' }, { id: 2 }], schemaOnly: false })
  })

  it('returns the schema when the rows are over budget', async () => {
    const noise = Array.from({ length: 24 }, (_, i) =>
      Buffer.from(
        Uint32Array.from({ length: 256 * 1024 }, (_, j) => Math.imul(j + 1, 2654435761 + i * 2))
          .buffer,
      ).toString('latin1'),
    )
    const buf = parquetWriteBuffer({
      columnData: [
        { name: 'k', data: noise.map((_, i) => i), type: 'INT32' },
        { name: 'blob', data: noise, type: 'STRING' },
      ],
      codec: 'UNCOMPRESSED',
    })
    const { driver, reads } = fakeDriver(new Uint8Array(buf))
    const res = await previewObject(driver, 'b', 'a.parquet')
    expect(res).toMatchObject({
      schemaOnly: true,
      truncated: true,
      rows: [],
      columns: ['k', 'blob'],
      rowCount: 24,
    })
    expect(res.warnings.join()).toContain('schema')
    expect(reads.reduce((a, b) => a + b, 0)).toBeLessThan(1024 * 1024)
  })
})

describe('COS presigned URLs', () => {
  const url = (sign: string, key = sign) =>
    `https://b-125.cos.ap-guangzhou.myqcloud.com/a.txt?q-sign-algorithm=sha1&q-ak=AKIDexampleexample&q-sign-time=${encodeURIComponent(sign)}&q-key-time=${encodeURIComponent(key)}&q-header-list=host&q-url-param-list=&q-signature=abc`
  const now = new Date(1_700_000_000_000)

  it.each([
    ['expired', false, '1500000000;1500000900'],
    ['active', true, '1699999000;1700000900'],
    ['not-yet-valid', false, '1700000500;1700000900'],
    ['unknown', false, 'garbage'],
  ])('%s', (status, valid, window) => {
    expect(explainPresignedUrl(url(window), now)).toMatchObject({
      scheme: 'cos',
      status,
      valid,
      region: 'ap-guangzhou',
    })
  })

  it('uses the earlier end of the sign and key windows', () => {
    const res = explainPresignedUrl(url('1699999000;1700009999', '1699999000;1699999999'), now)
    expect(res).toMatchObject({ status: 'expired', expiresAt: '2023-11-14T22:13:19.000Z' })
  })
})

describe('OSS V4 presigned URLs', () => {
  const url = (extra: Record<string, string> = {}, host = 'oss-cn-hangzhou') =>
    `https://b1.${host}.aliyuncs.com/dir/a%20b.txt?${new URLSearchParams({
      'x-oss-signature-version': 'OSS4-HMAC-SHA256',
      'x-oss-credential': 'LTAIexampleexample/20261229/cn-hangzhou/oss/aliyun_v4_request',
      'x-oss-date': '20261229T080000Z',
      'x-oss-expires': '3600',
      'x-oss-additional-headers': 'host',
      'x-oss-signature': 'abc',
      ...extra,
    })}`
  const at = (iso: string) => new Date(iso)

  it('reads the scope, the object and the validity', () => {
    expect(isLikelyPresignedUrl(url())).toBe(true)
    expect(explainPresignedUrl(url(), at('2026-12-29T08:30:00Z'))).toMatchObject({
      scheme: 'oss-v4',
      valid: true,
      status: 'active',
      bucket: 'b1',
      key: 'dir/a b.txt',
      region: 'cn-hangzhou',
      requiredClientHeaders: [],
    })
  })

  it('finds an expired link, a wrong region and a missing token', () => {
    const now = at('2026-12-29T09:30:00Z')
    const codes = (u: string) => explainPresignedUrl(u, now).issues.map((i) => i.code)
    expect(codes(url())).toEqual(['URL_EXPIRED'])
    expect(codes(url({}, 'oss-cn-beijing-internal'))).toContain('REGION_MISMATCH')
    const sts = 'STS.exampleexample/20261229/cn-hangzhou/oss/aliyun_v4_request'
    expect(codes(url({ 'x-oss-credential': sts }))).toContain('MISSING_STS_SECURITY_TOKEN')
  })
})

describe('storage cost', () => {
  it('adds archive overhead to every object instead of treating it as a minimum', () => {
    const one = simulateStorageTransition({
      objectCount: 1_000_000,
      avgObjectBytes: 40 * 1024,
      toTier: 'DEEP_ARCHIVE',
    })
    expect(one.monthlyCostToUsd).toBe(0.24)
    const many = simulateStorageTransition({
      objectCount: 100_000_000,
      avgObjectBytes: 8 * 1024,
      toTier: 'DEEP_ARCHIVE',
    })
    expect(many.monthlyCostToUsd).toBe(21.32)
    expect(many.verdict).toBe('TRAP_MORE_EXPENSIVE')
  })

  it('labels every price, and says so when one is an estimate', () => {
    for (const spec of Object.values(TIER_PRICING)) expect(spec.asOf).toMatch(/^\d{4}-\d\d-\d\d$/)
    const res = simulateStorageTransition({
      objectCount: 1,
      avgObjectBytes: 1e6,
      fromTier: 'OSS_STANDARD',
      toTier: 'OSS_IA',
    })
    expect(res.pricing.basis).toBe('estimate')
    expect(res.warnings.join()).toContain('estimates')
  })
})
