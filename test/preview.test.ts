import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import { previewObject } from '../src/engine/preview.js'
import { bucketOf } from './helpers/bucket.js'

const PARQUET = 'events/dt=2026-12-25/part-00000.parquet'
const lake = (key: string, opts = {}) =>
  previewObject(new SandboxStorageDriver(), 'prod-datalake', key, opts)

describe('object preview', () => {
  it('shows Parquet rows and the schema', async () => {
    const res = await lake(PARQUET, { maxRows: 25 })
    expect(res).toMatchObject({ kind: 'parquet', rowCount: 120, truncated: true })
    if (res.kind !== 'parquet') return
    expect(res.rows).toHaveLength(25)
    expect(res.columns).toEqual(expect.arrayContaining(['event_id', 'http_status']))
    expect(res.rangeBytesFetched).toBeGreaterThan(0)
  })

  it('shows gzip JSONL and CSV as tables', async () => {
    const gz = await lake('logs/gateway-2026-12-25.jsonl.gz')
    expect(gz).toMatchObject({ kind: 'table', format: 'jsonl' })
    if (gz.kind === 'table') expect(gz.columns).toContain('latency_ms')
    const csv = await lake('reports/storage-cost-summary.csv')
    expect(csv).toMatchObject({ kind: 'table', format: 'csv' })
    if (csv.kind === 'table') expect(csv.columns).toContain('monthly_cost_usd')
  })

  it('shows an image as a data URL', async () => {
    const svg = await previewObject(
      new SandboxStorageDriver(),
      'media-cdn-assets',
      'brand/hero-banner.svg',
    )
    expect(svg.kind === 'image' && svg.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
  })

  it('reads only the start of a large compressed file', async () => {
    const lines = Array.from({ length: 40_000 }, (_, i) => `{"i":${i},"m":"${'x'.repeat(80)}"}`)
    const files = { 'big.jsonl.gz': gzipSync(lines.join('\n')) }
    const res = await previewObject(bucketOf(files), 'b', 'big.jsonl.gz', { maxRows: 20 })
    expect(res).toMatchObject({ kind: 'table', truncated: true })
    expect(res.kind === 'table' && res.rows).toHaveLength(20)
  })

  it('leaves the byte order mark out of the first column name', async () => {
    const res = await previewObject(bucketOf({ 'a.csv': '\uFEFFid,name\n1,x\n' }), 'b', 'a.csv')
    expect(res.kind === 'table' && res.columns).toEqual(['id', 'name'])
  })

  it('honours a limit of one row and falls back to 100 for a bad one', async () => {
    const count = async (maxRows: unknown, maxBytes?: unknown) => {
      const res = await lake(PARQUET, { maxRows, maxBytes })
      return res.kind === 'parquet' && res.rows.length
    }
    expect(await count(1)).toBe(1)
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 'bad', undefined]) {
      expect(await count(bad, bad), String(bad)).toBe(100)
    }
    for (const low of [0, -100, 0.4]) expect(await count(low), String(low)).toBeGreaterThan(0)
  })
})
