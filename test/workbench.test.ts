/**
 * End-to-End Workbench Engine & API Test Suite (`test/workbench.test.ts`).
 *
 * Verifies every new flagship capability:
 * - Zero-download Range Parquet preview (`hyparquet` + `hyparquet-writer`)
 * - Gzipped JSONL, CSV, and SVG previews
 * - Space & Cost Lens (Prefix Treemap, Size Histogram, IA 128 KiB penalty, hidden waste)
 * - Direct Cloud Lakehouse Inspector (Delta Lake + Apache Iceberg + orphan detection)
 * - 1-Click Safe Fix -> Snapshot -> Apply -> Health Score Jump -> 1-Click Rollback
 * - Time-Travel Undelete (Delete Marker scan + restore)
 * - CORS Preflight Probe + Full Workbench REST API & static Vite bundle serving
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getSandboxDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { inspectCloudLakehouseTables } from '../src/engine/lakehouse.js'
import {
  applySafeFix,
  previewSafeFix,
  probeCors,
  restoreDeletedObjects,
  rollbackSafeFix,
  runDriverAudit,
  scanDeletedObjects,
} from '../src/engine/ops.js'
import { previewObject } from '../src/engine/preview.js'
import { startWebServer } from '../src/web/server.js'

describe('Storage Agent Workbench v55 Engines & API', () => {
  it('Range Parquet Preview, Gzipped JSONL, CSV, and SVG previews work end-to-end', async () => {
    resetSandboxDriver()
    const drv = getSandboxDriver()

    const pq = await previewObject(
      drv,
      'prod-datalake',
      'events/dt=2026-12-25/part-00000.parquet',
      {
        maxRows: 25,
      },
    )
    expect(pq.kind).toBe('parquet')
    if (pq.kind === 'parquet') {
      expect(pq.rowCount).toBe(120)
      expect(pq.rows.length).toBe(25)
      expect(pq.columns).toContain('event_id')
      expect(pq.columns).toContain('http_status')
      expect(pq.rangeBytesFetched).toBeGreaterThan(0)
    }

    const gz = await previewObject(drv, 'prod-datalake', 'logs/gateway-2026-12-25.jsonl.gz')
    expect(gz.kind).toBe('table')
    if (gz.kind === 'table') {
      expect(gz.format).toBe('jsonl')
      expect(gz.rows.length).toBeGreaterThan(10)
      expect(gz.columns).toContain('latency_ms')
    }

    const csv = await previewObject(drv, 'prod-datalake', 'reports/storage-cost-summary.csv')
    expect(csv.kind).toBe('table')
    if (csv.kind === 'table') {
      expect(csv.format).toBe('csv')
      expect(csv.columns).toContain('monthly_cost_usd')
    }

    const svg = await previewObject(drv, 'media-cdn-assets', 'brand/hero-banner.svg')
    expect(svg.kind).toBe('image')
    if (svg.kind === 'image') {
      expect(svg.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    }
  })

  it('Space & Cost Lens builds Prefix Treemap, Size Histogram, IA 128 KiB penalty & Hidden Waste', async () => {
    resetSandboxDriver()
    const drv = getSandboxDriver()
    const report = await analyzeBucketSpace(drv, 'prod-datalake')
    expect(report.scannedObjects).toBeGreaterThan(40)
    expect(report.smallObjectCount).toBeGreaterThanOrEqual(36)
    expect(report.smallFileIaPenaltyBytes).toBeGreaterThan(0)
    expect(report.treemap.some((t) => t.name === 'raw-iot-tiny')).toBe(true)
    expect(report.hiddenWaste.noncurrentVersionCount).toBeGreaterThanOrEqual(2)
    expect(report.hiddenWaste.deleteMarkerCount).toBeGreaterThanOrEqual(2)
    expect(report.hiddenWaste.incompleteMultipartCount).toBe(2)
  })

  it('Direct Cloud Lakehouse Inspector discovers Delta Lake + Iceberg tables and orphan Parquet files', async () => {
    resetSandboxDriver()
    const drv = getSandboxDriver()
    const tables = await inspectCloudLakehouseTables(drv, 'prod-datalake')
    expect(tables.length).toBe(2)
    const delta = tables.find((t) => t.format === 'delta')
    const iceberg = tables.find((t) => t.format === 'iceberg')
    expect(delta).toBeDefined()
    expect(delta!.schema.length).toBeGreaterThanOrEqual(5)
    expect(delta!.orphanCandidates.length).toBeGreaterThanOrEqual(1)
    expect(delta!.healthStatus).toBe('orphan-risk')
    expect(iceberg).toBeDefined()
    expect(iceberg!.snapshots.length).toBe(2)
  })

  it('1-Click Safe Fix, Health Score jump, Rollback, Time-Travel Undelete, and CORS Probe work end-to-end', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-ops-v55-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    try {
      resetSandboxDriver()
      const drv = getSandboxDriver()

      // 1. Audit -> Preview Safe Fix -> Apply -> Verify Health Score rises -> Rollback
      const before = await runDriverAudit(drv, 'prod-datalake')
      expect(before.summary.critical).toBe(2)
      const beforeScore = before.healthScore.score

      const snap = await previewSafeFix(drv, 'prod-datalake', 'enable_bpa')
      expect(snap.diff).toContain('+   "blockPublicPolicy": true')
      expect(snap.terraformHcl).toContain('aws_s3_bucket_public_access_block')

      await applySafeFix(drv, snap.id)
      const after = await runDriverAudit(drv, 'prod-datalake')
      expect(after.summary.critical).toBe(1)
      expect(after.healthScore.score).toBeGreaterThan(beforeScore)

      await rollbackSafeFix(drv, snap.id)
      const reverted = await runDriverAudit(drv, 'prod-datalake')
      expect(reverted.summary.critical).toBe(2)

      // 2. Time-Travel Undelete
      const deleted = await scanDeletedObjects(drv, 'prod-datalake')
      expect(deleted.length).toBe(2)
      const res = await restoreDeletedObjects(drv, 'prod-datalake', [
        { key: deleted[0]!.key, deleteMarkerVersionId: deleted[0]!.deleteMarkerVersionId },
      ])
      expect(res.restored).toBe(1)
      const afterRestore = await scanDeletedObjects(drv, 'prod-datalake')
      expect(afterRestore.length).toBe(1)

      // 3. CORS Probe
      const blocked = await probeCors(drv, 'prod-datalake', {
        origin: 'https://unknown-app.example.com',
        method: 'PUT',
      })
      expect(blocked.allowed).toBe(false)
      expect(blocked.suggestedRule.allowedOrigins).toContain('https://unknown-app.example.com')

      const allowed = await probeCors(drv, 'prod-datalake', {
        origin: 'https://analytics.internal.example',
        method: 'GET',
      })
      expect(allowed.allowed).toBe(true)
    } finally {
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Workbench HTTP API serves state, Parquet preview, Space Lens, Lakehouse, and Vite SPA cleanly', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-web-v55-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    resetSandboxDriver()
    const srv = await startWebServer({
      cwd: process.cwd(),
      mode: 'plan',
      port: 0,
      token: 'v55-test-token',
    })
    try {
      const headers = { authorization: 'Bearer v55-test-token' }
      const html = await (await fetch(`${srv.url}/`)).text()
      expect(html).toContain('Storage Agent')

      const st = (await (await fetch(`${srv.url}/api/state`, { headers })).json()) as {
        connections: Array<{ id: string }>
        modelPresets: Array<{ id: string }>
      }
      expect(st.connections.some((c) => c.id === 'sandbox')).toBe(true)
      expect(st.modelPresets.some((m) => m.id === 'deepseek')).toBe(true)

      const pq = (await (
        await fetch(
          `${srv.url}/api/objects/preview?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('events/dt=2026-12-25/part-00000.parquet')}`,
          { headers },
        )
      ).json()) as { kind: string; rowCount: number }
      expect(pq.kind).toBe('parquet')
      expect(pq.rowCount).toBe(120)

      const sp = (await (
        await fetch(`${srv.url}/api/analytics/space?conn=sandbox&bucket=prod-datalake`, { headers })
      ).json()) as { treemap: unknown[] }
      expect(sp.treemap.length).toBeGreaterThan(0)

      // SQL analytical query over real Parquet file
      const sqlRes = (await (
        await fetch(`${srv.url}/api/objects/query`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            conn: 'sandbox',
            bucket: 'prod-datalake',
            key: 'events/dt=2026-12-25/part-00000.parquet',
            sql: 'SELECT bucket, COUNT(*) AS reqs, AVG(latency_ms) AS avg_ms FROM data WHERE http_status >= 400 GROUP BY bucket ORDER BY reqs DESC',
          }),
        })
      ).json()) as { columns: string[]; rows: Array<Record<string, unknown>>; scannedRows: number }
      expect(sqlRes.scannedRows).toBe(120)
      expect(sqlRes.columns).toEqual(['bucket', 'reqs', 'avg_ms'])
      expect(sqlRes.rows.length).toBeGreaterThan(0)
      expect(Number(sqlRes.rows[0]!.reqs)).toBeGreaterThan(0)

      // Recursive bucket search
      const searchRes = (await (
        await fetch(`${srv.url}/api/objects/search?conn=sandbox&bucket=prod-datalake&q=.parquet`, {
          headers,
        })
      ).json()) as { objects: Array<{ key: string }> }
      expect(searchRes.objects.length).toBeGreaterThanOrEqual(4)
      expect(searchRes.objects.every((o) => o.key.endsWith('.parquet'))).toBe(true)

      // Create Bucket
      const createRes = await fetch(`${srv.url}/api/buckets`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ conn: 'sandbox', name: 'staging-analytics' }),
      })
      expect(createRes.status).toBe(201)

      // Live Governance Config Editor read + save
      const govRes = (await (
        await fetch(`${srv.url}/api/governance?conn=sandbox&bucket=prod-datalake`, { headers })
      ).json()) as { publicAccessBlock: { blockPublicPolicy: boolean } }
      expect(govRes.publicAccessBlock.blockPublicPolicy).toBe(false)

      const saveGov = await fetch(`${srv.url}/api/governance/save`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          conn: 'sandbox',
          bucket: 'prod-datalake',
          kind: 'bpa',
          publicAccessBlock: {
            blockPublicAcls: true,
            ignorePublicAcls: true,
            blockPublicPolicy: true,
            restrictPublicBuckets: true,
          },
        }),
      })
      expect(saveGov.status).toBe(200)
      const saveJson = (await saveGov.json()) as {
        governance: { publicAccessBlock: { blockPublicPolicy: boolean } }
      }
      expect(saveJson.governance.publicAccessBlock.blockPublicPolicy).toBe(true)
    } finally {
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
