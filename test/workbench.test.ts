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
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { describe, expect, it } from 'vitest'
import {
  CosStorageDriver,
  parseCosEncryptionAlgorithm,
  parseCosLifecycleRules,
} from '../src/drivers/cos.js'
import {
  OssStorageDriver,
  parseOssLifecycleRules,
  parseOssObjectVersions,
  serializeOssLifecycleRules,
} from '../src/drivers/oss.js'
import {
  clearDriverCache,
  getDriver,
  getSandboxDriver,
  resetSandboxDriver,
} from '../src/drivers/registry.js'
import { S3StorageDriver, serializeS3LifecycleRule } from '../src/drivers/s3.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { analyzeBucketInventory, discoverBucketInventories } from '../src/engine/inventory.js'
import {
  inspectCloudLakehouseDetailed,
  inspectCloudLakehouseTables,
  parseIcebergMetaVersion,
} from '../src/engine/lakehouse.js'
import {
  decodeRoaringBitmap32,
  encodeRoaringBitmap32,
  encodeSampleLanceManifest,
  formatLanceV2ManifestName,
  inspectCloudLanceTable,
  parseLanceManifestVersion,
} from '../src/engine/lance.js'
import {
  applySafeFix,
  loadOpsSnapshot,
  previewSafeFix,
  probeCors,
  restoreDeletedObjects,
  rollbackSafeFix,
  runDriverAudit,
  scanDeletedObjects,
} from '../src/engine/ops.js'
import { previewObject } from '../src/engine/preview.js'
import { executeSqlOnRows } from '../src/engine/sql.js'
import { transferManager } from '../src/engine/transfers.js'
import { classifyBashCommand } from '../src/safety/policy.js'
import { redactSecrets } from '../src/safety/redact.js'
import { parseStrictPascalBpaSpec } from '../src/safety/url.js'
import { readUserConfig, writeUserConfig } from '../src/state/files.js'
import { hasRestrictiveCondition, normalizePolicyStatements } from '../src/storage/policy-eval.js'
import { isNewerSemver, resetUpdateCheckCache, startWebServer } from '../src/web/server.js'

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
    expect(tables.length).toBe(3)
    const delta = tables.find((t) => t.format === 'delta')
    const iceberg = tables.find((t) => t.format === 'iceberg')
    const lance = tables.find((t) => t.format === 'lance')
    expect(delta).toBeDefined()
    expect(delta!.schema.length).toBeGreaterThanOrEqual(5)
    expect(delta!.orphanCandidates.length).toBeGreaterThanOrEqual(1)
    expect(delta!.healthStatus).toBe('orphan-risk')
    expect(iceberg).toBeDefined()
    expect(iceberg!.snapshots.length).toBe(2)
    expect(lance).toBeDefined()
    expect(lance!.lanceStats?.fragmentCount).toBe(4)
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

      // Recursive bucket search (verifies q, objects, scanned, truncated contract)
      const searchRes = (await (
        await fetch(`${srv.url}/api/objects/search?conn=sandbox&bucket=prod-datalake&q=.parquet`, {
          headers,
        })
      ).json()) as { objects: Array<{ key: string }>; scanned: number; truncated: boolean }
      expect(searchRes.objects.length).toBeGreaterThanOrEqual(4)
      expect(searchRes.scanned).toBeGreaterThan(0)
      expect(typeof searchRes.truncated).toBe('boolean')
      expect(searchRes.objects.every((o) => o.key.endsWith('.parquet'))).toBe(true)

      // Create folder (/api/objects/folder): rejects invalid bucket, traversal, backslash, missing trailing slash (#14)
      for (const badPayload of [
        { conn: 'sandbox', bucket: 'INVALID_BUCKET', prefix: 'ok/' },
        { conn: 'sandbox', bucket: 'my..bucket', prefix: 'ok/' },
        { conn: 'sandbox', bucket: 'prod-datalake', prefix: 'a/../escape/' },
        { conn: 'sandbox', bucket: 'prod-datalake', prefix: 'dir\\sub/' },
        { conn: 'sandbox', bucket: 'prod-datalake', prefix: 'missing-slash' },
        { conn: 'sandbox', bucket: 'prod-datalake', prefix: '/leading-slash/' },
        { conn: 'sandbox', bucket: 'prod-datalake', prefix: 'a//b/' },
      ]) {
        const badRes = await fetch(`${srv.url}/api/objects/folder`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(badPayload),
        })
        expect(badRes.status).toBe(400)
      }

      const folderRes = await fetch(`${srv.url}/api/objects/folder`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          conn: 'sandbox',
          bucket: 'prod-datalake',
          prefix: 'v58-new-folder/',
        }),
      })
      expect(folderRes.status).toBe(201)
      const folderJson = (await folderRes.json()) as { ok: boolean; prefix: string }
      expect(folderJson.ok).toBe(true)
      expect(folderJson.prefix).toBe('v58-new-folder/')

      const delRes = (await (
        await fetch(`${srv.url}/api/objects/delete`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            conn: 'sandbox',
            bucket: 'prod-datalake',
            items: [{ key: 'v58-new-folder/' }],
          }),
        })
      ).json()) as { deleted: number; errors: unknown[] }
      expect(delRes.deleted).toBe(1)
      expect(delRes.errors.length).toBe(0)

      // Batch Storage Class (/api/transfers/storage-class)
      const scRes = await fetch(`${srv.url}/api/transfers/storage-class`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          conn: 'sandbox',
          bucket: 'prod-datalake',
          keys: ['reports/storage-cost-summary.csv'],
          storageClass: 'STANDARD_IA',
        }),
      })
      expect(scRes.status).toBe(200)
      const scJson = (await scRes.json()) as { ok: boolean; job: { id: string } }
      expect(scJson.ok).toBe(true)
      expect(scJson.job.id).toBeTruthy()

      // Presign URL (/api/objects/presign)
      const psRes = (await (
        await fetch(`${srv.url}/api/objects/presign`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            conn: 'sandbox',
            bucket: 'prod-datalake',
            key: 'reports/storage-cost-summary.csv',
            expiresInSec: 900,
          }),
        })
      ).json()) as { url: string; expiresInSec: number }
      expect(psRes.url).toContain('prod-datalake')
      expect(psRes.expiresInSec).toBe(900)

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

      // Streaming upload (multi-chunk 2 MiB binary + 0-byte edge case)
      const prevNoCheck = process.env.SAGENT_NO_UPDATE_CHECK
      process.env.SAGENT_NO_UPDATE_CHECK = '1'
      try {
        const twoMb = Buffer.alloc(2 * 1024 * 1024, 0x61)
        const streamUp = await fetch(`${srv.url}/api/objects/upload`, {
          method: 'POST',
          headers: {
            ...headers,
            'x-sagent-conn': 'sandbox',
            'x-sagent-bucket': encodeURIComponent('prod-datalake'),
            'x-sagent-key': encodeURIComponent('uploads/stream-2mb.bin'),
            'content-type': 'application/octet-stream',
            'content-length': String(twoMb.byteLength),
          },
          body: twoMb,
        })
        expect(streamUp.status).toBe(200)
        const streamJson = (await streamUp.json()) as {
          ok: boolean
          job: { status: string; bytesDone: number; bytesTotal: number }
        }
        expect(streamJson.ok).toBe(true)
        expect(streamJson.job.status).toBe('completed')
        expect(streamJson.job.bytesDone).toBe(twoMb.byteLength)

        const zeroUp = await fetch(`${srv.url}/api/objects/upload`, {
          method: 'POST',
          headers: {
            ...headers,
            'x-sagent-conn': 'sandbox',
            'x-sagent-bucket': encodeURIComponent('prod-datalake'),
            'x-sagent-key': encodeURIComponent('uploads/empty.txt'),
            'content-type': 'text/plain',
            'content-length': '0',
          },
          body: Buffer.alloc(0),
        })
        expect(zeroUp.status).toBe(200)

        // Early driver rejection before stream consumption + subsequent client abort must NOT throw uncaught error
        const danglingSrc = new Readable({ read() {} })
        const failedJob = await transferManager.enqueueUpload({
          connectionId: 'sandbox',
          bucket: 'nonexistent-bucket-xyz',
          key: 'uploads/abort-test.bin',
          data: danglingSrc,
          contentLength: 1024,
        })
        expect(failedJob.status).toBe('failed')
        danglingSrc.emit('aborted')
        danglingSrc.destroy()

        // Quiet update check endpoint + semver comparator
        const upd = (await (await fetch(`${srv.url}/api/update-check`, { headers })).json()) as {
          currentVersion: string
          latestVersion: string
          updateAvailable: boolean
        }
        expect(upd.currentVersion).toMatch(/^\d+\.\d+\.\d+$/)
        expect(upd.updateAvailable).toBe(false)
        expect(isNewerSemver('58.1.0', '58.0.1')).toBe(true)
        expect(isNewerSemver('v59.0.0', '58.9.9')).toBe(true)
        expect(isNewerSemver('58.0.1', '58.0.1')).toBe(false)
        expect(isNewerSemver('57.9.9', '58.0.1')).toBe(false)
      } finally {
        if (prevNoCheck === undefined) delete process.env.SAGENT_NO_UPDATE_CHECK
        else process.env.SAGENT_NO_UPDATE_CHECK = prevNoCheck
      }
    } finally {
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('Every /api/* endpoint referenced by web/src exists in src/web/server.ts (zero 404 drift)', () => {
    const serverSrc = readFileSync(join(process.cwd(), 'src/web/server.ts'), 'utf8')
    const walkTs = (dir: string): string[] => {
      const out: string[] = []
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name)
        if (ent.isDirectory()) out.push(...walkTs(full))
        else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full)
      }
      return out
    }
    const routeRe = /['"`](\/api\/[a-zA-Z0-9/_.-]+)(?:\$\{|\?|['"`])/g
    const missing: string[] = []
    for (const file of walkTs(join(process.cwd(), 'web/src'))) {
      const content = readFileSync(file, 'utf8')
      for (const m of content.matchAll(routeRe)) {
        const route = m[1]!.replace(/\/$/, '')
        const existsStatic = serverSrc.includes(`'${route}'`) || serverSrc.includes(`"${route}"`)
        const existsRegex =
          (route === '/api/connections' && serverSrc.includes('/api\\/(?:connections|storage)/')) ||
          (route === '/api/ops/snapshots' && serverSrc.includes('/api\\/ops\\/snapshots\\/')) ||
          (route === '/api/transfers' && serverSrc.includes('/api\\/transfers\\/')) ||
          (route === '/api/sessions' && serverSrc.includes('/api\\/sessions\\/'))
        if (!existsStatic && !existsRegex) {
          missing.push(`${route} (in ${file.replace(`${process.cwd()}/`, '')})`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('v58.2.0 Security & Engine regressions: shell policy, redaction, snapshot traversal, CORS SSRF, SQL NULL/WHERE/LIKE, boundedGunzip, and OpenRouter model config', async () => {
    // 1. Shell safety policy blocks awk/openssl, standalone &, process substitution, and file redirects
    expect(classifyBashCommand(`awk 'BEGIN{system("id")}'`).risk).not.toBe('read')
    expect(classifyBashCommand('openssl s_client -connect example.com:443').risk).not.toBe('read')
    expect(classifyBashCommand('ls & rm -rf /tmp/x').risk).not.toBe('read')
    expect(classifyBashCommand('cat <(rm -rf /tmp/x)').risk).not.toBe('read')
    expect(classifyBashCommand('echo secret > /tmp/out.txt').risk).not.toBe('read')
    expect(classifyBashCommand('ls 2> /tmp/err.txt').risk).not.toBe('read')
    expect(classifyBashCommand('ls 2>/dev/null').risk).toBe('read')
    expect(classifyBashCommand('echo "don\'t $(rm /tmp/example-file)"').risk).toBe('destructive')
    expect(classifyBashCommand("echo 'literal $(rm /tmp/example-file)'").risk).toBe('destructive')
    expect(classifyBashCommand("echo $'it\\'s'$(rm /tmp/example-file)").risk).toBe('destructive')
    expect(classifyBashCommand("echo $'it\\'s' && rm -rf /tmp/x").risk).toBe('destructive')
    expect(classifyBashCommand("echo $'slash \\\\' && rm -rf /tmp/x").risk).toBe('destructive')
    expect(classifyBashCommand("echo $(echo $'it\\'s )' && rm /tmp/x)").risk).toBe('destructive')
    expect(classifyBashCommand("echo 'foo\\'$(rm /tmp/x)").risk).toBe('destructive')
    expect(classifyBashCommand("cat <<ls\necho '$(rm /tmp/example-file)'\nls").risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand("cat <<-EOF\n\t'$(rm /tmp/example-file)'\n\tEOF").risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand("cat <<EOF\necho '\nEOF\nrm -rf /tmp/x").risk).toBe('destructive')
    expect(classifyBashCommand('cat <<EOF\nEO\\\nF\nrm /tmp/example-file\nEOF').risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand("cat <<'EOF'\nhello\nEOF").risk).not.toBe('read')
    expect(classifyBashCommand("cat <<'EOF'\nhello\nEOF\nrm -rf /tmp/x").risk).toBe('destructive')
    expect(
      classifyBashCommand('echo "$(cat <<EOF\n\'$(rm /tmp/example-file)\'\nEOF\n)"').risk,
    ).toBe('destructive')
    expect(classifyBashCommand('echo "$(echo \'"\')" ; rm -rf /tmp/x').risk).toBe('destructive')
    expect(classifyBashCommand('echo $((1 << 2))\nrm -rf /tmp/x').risk).toBe('destructive')
    expect(classifyBashCommand("echo hi # '\nrm -rf /tmp/x").risk).toBe('destructive')
    expect(classifyBashCommand('echo \\ #$(rm /tmp/example-file)').risk).toBe('destructive')
    expect(classifyBashCommand('echo foo\\\n#$(rm /tmp/example-file)').risk).toBe('destructive')
    expect(classifyBashCommand('echo $(echo a)#$(rm /tmp/example-file)').risk).toBe('destructive')
    expect(classifyBashCommand('echo $(echo hi # )\nrm -rf /tmp/x)').risk).toBe('destructive')
    expect(classifyBashCommand('echo foo # $(rm /tmp/example-file)').risk).toBe('destructive')
    expect(classifyBashCommand('echo "`echo " #"`$(rm /tmp/example-file)"').risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand('echo "`echo \\" #\\"`$(rm /tmp/example-file)"').risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand(`echo "\${x:-" #"}$(rm /tmp/example-file)"`).risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand(`echo "\${x:-'$(rm /tmp/example-file)'}"`).risk).toBe('destructive')
    expect(classifyBashCommand(`echo \${x:-" #"} && rm -rf /tmp/x`).risk).toBe('destructive')
    expect(classifyBashCommand('echo `echo " #"` && rm -rf /tmp/x').risk).toBe('destructive')
    expect(
      classifyBashCommand("cat <<$'E\\x4fF'\nhello\nEOF\nrm /tmp/example-file\nEx4fF").risk,
    ).toBe('destructive')
    expect(classifyBashCommand("cat <<$'EOF'\ndon't\nEOF\nrm /tmp/example-file").risk).toBe(
      'destructive',
    )
    expect(classifyBashCommand("cat <<$'EOF'\nhello\nEOF").risk).not.toBe('read')
    const deepReadCmd = `echo ${'$(echo '.repeat(30)}hi${')'.repeat(30)}`
    const tDeep = Date.now()
    expect(classifyBashCommand(deepReadCmd).risk).toBe('read')
    expect(Date.now() - tDeep).toBeLessThan(200)
    const deepRmCmd = `echo ${'$(echo '.repeat(30)}$(rm /tmp/example-file)${')'.repeat(30)}`
    expect(classifyBashCommand(deepRmCmd).risk).toBe('destructive')

    // 2. OSS / COS secret redaction
    const redacted = redactSecrets(
      'OSS_ACCESS_KEY_SECRET=my_oss_secret_123456 COS_SECRET_KEY=my_cos_secret_654321 accessKeySecret: abcdef1234567890',
    )
    expect(redacted).not.toContain('my_oss_secret_123456')
    expect(redacted).not.toContain('my_cos_secret_654321')
    expect(redacted).not.toContain('abcdef1234567890')

    // 3. Snapshot path traversal blocked & CORS probe blocks SSRF metadata / non-HTTP schemes
    expect(loadOpsSnapshot('../secrets')).toBeNull()
    expect(loadOpsSnapshot('ops_../../etc/passwd')).toBeNull()

    resetSandboxDriver()
    const drv = getSandboxDriver()
    await expect(
      probeCors(drv, 'prod-datalake', {
        origin: 'https://app.example.com',
        method: 'GET',
        url: 'http://169.254.169.254/latest/meta-data/',
      }),
    ).rejects.toThrow()
    await expect(
      probeCors(drv, 'prod-datalake', {
        origin: 'https://app.example.com',
        method: 'GET',
        url: 'file:///etc/passwd',
      }),
    ).rejects.toThrow()

    // 4. SQL engine: NULL/empty/boolean ignored by AVG/MIN, invalid WHERE throws, LIKE is linear-time
    const sqlRows = [
      { id: 1, ms: 10, name: 'aaaaaaaaaaaaaaaaaaaaaaaaac' },
      { id: 2, ms: null, name: 'beta' },
      { id: 3, ms: '', name: 'gamma' },
      { id: 4, ms: true, name: 'delta' },
      { id: 5, ms: 30, name: 'epsilon' },
    ]
    const agg = executeSqlOnRows(
      sqlRows,
      ['id', 'ms', 'name'],
      'SELECT COUNT(ms) AS cnt_ms, AVG(ms) AS avg_ms, MIN(ms) AS min_ms, SUM(ms) AS sum_ms FROM data',
    )
    expect(agg.rows[0]!.cnt_ms).toBe(4)
    expect(agg.rows[0]!.avg_ms).toBe(20)
    expect(agg.rows[0]!.min_ms).toBe(10)
    expect(agg.rows[0]!.sum_ms).toBe(40)

    expect(() =>
      executeSqlOnRows(sqlRows, ['id', 'ms', 'name'], 'SELECT * FROM data WHERE ??? INVALID ???'),
    ).toThrow()

    const t0 = Date.now()
    const likeRes = executeSqlOnRows(
      sqlRows,
      ['id', 'ms', 'name'],
      "SELECT id FROM data WHERE name LIKE '%a%a%a%a%a%a%a%a%a%a%a%a%b'",
    )
    expect(likeRes.rows.length).toBe(0)
    expect(Date.now() - t0).toBeLessThan(200)

    const longVal = 'x'.repeat(2000)
    const longRows = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      txt: i === 50 ? `${longVal}z` : longVal,
    }))
    const tLong = Date.now()
    const longLiteral = executeSqlOnRows(
      longRows,
      ['id', 'txt'],
      `SELECT id FROM data WHERE txt LIKE '${longVal}'`,
    )
    expect(longLiteral.rows.length).toBe(99)
    const longWild = executeSqlOnRows(
      longRows,
      ['id', 'txt'],
      `SELECT id FROM data WHERE txt LIKE '%${'x'.repeat(500)}_z'`,
    )
    expect(longWild.rows.length).toBe(1)
    expect(Date.now() - tLong).toBeLessThan(200)

    const winPathRes = executeSqlOnRows(
      [
        { path: 'C:\\', x: 1 },
        { path: 'D:\\', x: 1 },
      ],
      ['path', 'x'],
      "SELECT path FROM data WHERE path = 'C:\\' AND x = 1",
    )
    expect(winPathRes.rows).toEqual([{ path: 'C:\\' }])

    // 5. boundedGunzip safely previews compressed JSONL larger than 2 MiB uncompressed
    const bigLines: string[] = []
    for (let i = 0; i < 40_000; i++) {
      bigLines.push(JSON.stringify({ idx: i, msg: 'x'.repeat(80) }))
    }
    const gzPayload = gzipSync(Buffer.from(`${bigLines.join('\n')}\n`, 'utf8'))
    await drv.putObject('prod-datalake', 'logs/huge-bounded.jsonl.gz', gzPayload, {
      contentType: 'application/gzip',
    })
    const bigPrev = await previewObject(drv, 'prod-datalake', 'logs/huge-bounded.jsonl.gz', {
      maxRows: 20,
      maxBytes: 256 * 1024,
    })
    expect(bigPrev.kind).toBe('table')
    if (bigPrev.kind === 'table') {
      expect(bigPrev.rows.length).toBe(20)
      expect(bigPrev.truncated).toBe(true)
    }

    // 6. OpenRouter model ID with vendor slash preserved cleanly via /api/config
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v582-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    const srv = await startWebServer({
      cwd: process.cwd(),
      mode: 'plan',
      port: 0,
      token: 'v582-token',
    })
    try {
      const headers = {
        authorization: 'Bearer v582-token',
        'content-type': 'application/json',
      }
      const cfgRes = await fetch(`${srv.url}/api/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: 'compatible',
          model: 'anthropic/claude-sonnet-4',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-test-1234',
        }),
      })
      expect(cfgRes.status).toBe(200)
      const st = (await (
        await fetch(`${srv.url}/api/state`, { headers: { authorization: 'Bearer v582-token' } })
      ).json()) as { model: string }
      expect(st.model).toBe('compatible/anthropic/claude-sonnet-4')

      // Omitted optional numeric query params must keep defaults (not Number(null) === 0 -> 1)
      const listDefault = (await (
        await fetch(`${srv.url}/api/objects?conn=sandbox&bucket=prod-datalake`, {
          headers: { authorization: 'Bearer v582-token' },
        })
      ).json()) as { folders: unknown[]; objects: unknown[] }
      expect(listDefault.folders.length).toBeGreaterThanOrEqual(4)

      const prevDefault = (await (
        await fetch(
          `${srv.url}/api/objects/preview?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('events/dt=2026-12-25/part-00000.parquet')}`,
          { headers: { authorization: 'Bearer v582-token' } },
        )
      ).json()) as { kind: string; rows?: unknown[] }
      expect(prevDefault.kind).toBe('parquet')
      expect(prevDefault.rows?.length).toBe(100)

      // Download sets safe Content-Disposition for unicode filenames
      await drv.putObject('prod-datalake', 'reports/月度报告.txt', Buffer.from('ok', 'utf8'))
      const dl = await fetch(
        `${srv.url}/api/objects/download?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('reports/月度报告.txt')}`,
        { headers: { authorization: 'Bearer v582-token' } },
      )
      expect(dl.status).toBe(200)
      expect(dl.headers.get('content-disposition')).toContain("filename*=UTF-8''")

      // Saving/deleting another connection must neither evict unrelated cached drivers nor destroy in-use clients
      for (const name of ['conn-a', 'conn-b']) {
        const res = await fetch(`${srv.url}/api/connections`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name,
            provider: 'minio',
            region: 'us-east-1',
            endpoint: 'http://127.0.0.1:9000',
            accessKeyId: 'minioadmin',
            secretAccessKey: 'minioadmin',
          }),
        })
        expect(res.status).toBe(200)
      }
      const drvA = getDriver('conn-a') as unknown as { destroy: () => void }
      let destroyedCount = 0
      const origDestroy = drvA.destroy.bind(drvA)
      drvA.destroy = () => {
        destroyedCount++
        origDestroy()
      }
      clearDriverCache('conn-b')
      expect(getDriver('conn-a')).toBe(drvA)
      expect(destroyedCount).toBe(0)
      clearDriverCache()
      expect(destroyedCount).toBe(0)
      expect(getDriver('conn-a')).not.toBe(drvA)
      origDestroy()

      // COS regional service endpoints keep bucket qualification, while custom domains stay literal
      const cosRegional = new CosStorageDriver({
        name: 'cos-reg',
        provider: 'cos',
        region: 'ap-guangzhou',
        endpoint: 'https://cos.ap-guangzhou.myqcloud.com',
        accessKeyId: 'AKID_TEST',
        secretAccessKey: 'SECRET_TEST',
      })
      const regUrl = await cosRegional.getPresignedUrl('example-1250000000', 'file.csv', 60)
      expect(new URL(regUrl).host).toBe('example-1250000000.cos.ap-guangzhou.myqcloud.com')

      const cosAccel = new CosStorageDriver({
        name: 'cos-accel',
        provider: 'cos',
        region: 'ap-guangzhou',
        endpoint: 'https://cos.accelerate.myqcloud.com',
        accessKeyId: 'AKID_TEST',
        secretAccessKey: 'SECRET_TEST',
      })
      const accelUrl = await cosAccel.getPresignedUrl('example-1250000000', 'file.csv', 60)
      expect(new URL(accelUrl).host).toBe('example-1250000000.cos.accelerate.myqcloud.com')

      const cosCustom = new CosStorageDriver({
        name: 'cos-cdn',
        provider: 'cos',
        region: 'ap-guangzhou',
        endpoint: 'https://cdn.example.com',
        accessKeyId: 'AKID_TEST',
        secretAccessKey: 'SECRET_TEST',
      })
      const customUrl = await cosCustom.getPresignedUrl('example-1250000000', 'file.csv', 60)
      expect(new URL(customUrl).host).toBe('cdn.example.com')

      const cosTemplate = new CosStorageDriver({
        name: 'cos-tpl',
        provider: 'cos',
        region: 'ap-guangzhou',
        endpoint: 'http://{Bucket}.cos.internal.example.com',
        accessKeyId: 'AKID_TEST',
        secretAccessKey: 'SECRET_TEST',
      })
      const tplUrl = await cosTemplate.getPresignedUrl('example-1250000000', 'file.csv', 60)
      expect(new URL(tplUrl).origin).toBe('http://example-1250000000.cos.internal.example.com')

      // OSS & S3 128 KiB Safe Fix preserves tag restrictions and existing filter predicates
      const ossSerialized = serializeOssLifecycleRules([
        {
          id: 'ia-tagged',
          status: 'Enabled',
          prefix: 'logs/',
          minObjectSizeBytes: 131072,
          transitions: [{ days: 30, storageClass: 'IA' }],
          raw: {
            id: 'ia-tagged',
            status: 'Enabled',
            prefix: 'logs/',
            tag: [{ key: 'tier', value: 'cold' }],
            filter: { not: { prefix: 'logs/hot/' } },
            transition: { days: '30', storageClass: 'IA' },
          },
        },
      ])
      expect(ossSerialized).toHaveLength(1)
      expect(ossSerialized[0]!.tag).toEqual([{ key: 'tier', value: 'cold' }])
      expect(ossSerialized[0]!.filter).toEqual({
        not: { prefix: 'logs/hot/' },
        objectSizeGreaterThan: 131072,
      })

      const s3Serialized = serializeS3LifecycleRule({
        id: 's3-ia-tagged',
        status: 'Enabled',
        prefix: 'logs/',
        minObjectSizeBytes: 131072,
        transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
        raw: {
          ID: 's3-ia-tagged',
          Status: 'Enabled',
          Filter: { Tag: { Key: 'tier', Value: 'cold' } },
          Transitions: [{ Days: 30, StorageClass: 'STANDARD_IA' }],
        },
      })
      expect(s3Serialized.Filter).toEqual({
        And: {
          Tags: [{ Key: 'tier', Value: 'cold' }],
          ObjectSizeGreaterThan: 131072,
        },
      })
    } finally {
      clearDriverCache()
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('v58.3.0 regressions: upload quota 413 (Content-Length & streamed), HEAD download preflight, privacy-first opt-in update check, SQL prototype/MIN-MAX guard, CORS SSRF IPv4-mapped IPv6, BOM preview, and single-Statement policy audit', async () => {
    resetSandboxDriver()
    resetUpdateCheckCache()
    const prevHome = process.env.SAGENT_HOME
    const prevNoUpdate = process.env.SAGENT_NO_UPDATE_CHECK
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v583-test-'))
    process.env.SAGENT_HOME = tmpHome
    delete process.env.SAGENT_NO_UPDATE_CHECK

    // Configure tight 1024-byte upload quota for testing #6
    writeUserConfig({ ...readUserConfig(), maxUploadBytes: 1024 })
    const srv = await startWebServer({ cwd: process.cwd(), port: 0, token: 'tok-v583' })
    const authHeaders = { authorization: `Bearer ${srv.token}` }

    try {
      // 1. /api/state exposes privacy-first autoUpdateCheck=false and upload quotas
      const stateRes = await fetch(`${srv.url}/api/state`, { headers: authHeaders })
      expect(stateRes.status).toBe(200)
      const state = (await stateRes.json()) as {
        autoUpdateCheck: boolean
        updateCheckDisabledByEnv: boolean
        maxUploadBytes: number
        sandboxMaxUploadBytes: number
      }
      expect(state.autoUpdateCheck).toBe(false)
      expect(state.updateCheckDisabledByEnv).toBe(false)
      expect(state.maxUploadBytes).toBe(1024)
      expect(state.sandboxMaxUploadBytes).toBe(1024)

      // 2. Bug #6: Content-Length exceeding quota returns 413 UPLOAD_TOO_LARGE immediately
      const bigBuf = Buffer.alloc(2048, 0x61)
      const clRes = await fetch(`${srv.url}/api/objects/upload`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'x-sagent-conn': 'sandbox',
          'x-sagent-bucket': 'prod-datalake',
          'x-sagent-key': encodeURIComponent('quota/too-big-cl.bin'),
          'content-type': 'application/octet-stream',
        },
        body: bigBuf,
      })
      expect(clRes.status).toBe(413)
      const clBody = (await clRes.json()) as { code?: string; error?: string }
      expect(clBody.code).toBe('UPLOAD_TOO_LARGE')

      // 3. Bug #6: Chunked streaming upload (no Content-Length) exceeding quota aborts with 413 and does NOT persist object
      const parsedUrl = new URL(srv.url)
      const chunkedResult = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: parsedUrl.hostname,
              port: Number(parsedUrl.port),
              path: '/api/objects/upload',
              method: 'POST',
              headers: {
                ...authHeaders,
                'transfer-encoding': 'chunked',
                'x-sagent-conn': 'sandbox',
                'x-sagent-bucket': 'prod-datalake',
                'x-sagent-key': encodeURIComponent('quota/too-big-stream.bin'),
                'content-type': 'application/octet-stream',
              },
            },
            (res) => {
              let data = ''
              res.on('data', (chunk) => {
                data += chunk.toString()
              })
              res.on('end', () => resolve({ status: res.statusCode || 0, body: data }))
            },
          )
          req.on('error', (err) => {
            // Server may close socket immediately after 413 response
            if (
              (err as NodeJS.ErrnoException).code === 'EPIPE' ||
              (err as NodeJS.ErrnoException).code === 'ECONNRESET'
            ) {
              return
            }
            reject(err)
          })
          req.write(Buffer.alloc(600, 0x62))
          req.write(Buffer.alloc(600, 0x63))
          req.end()
        },
      )
      expect(chunkedResult.status).toBe(413)
      expect(JSON.parse(chunkedResult.body).code).toBe('UPLOAD_TOO_LARGE')

      // Verify oversized object was NOT stored
      const headOversized = await fetch(
        `${srv.url}/api/objects/download?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('quota/too-big-stream.bin')}`,
        { method: 'HEAD', headers: authHeaders },
      )
      expect(headOversized.status).toBe(404)

      // Valid upload within quota succeeds (200) and HEAD download preflight returns 200
      const okUp = await fetch(`${srv.url}/api/objects/upload`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'x-sagent-conn': 'sandbox',
          'x-sagent-bucket': 'prod-datalake',
          'x-sagent-key': encodeURIComponent('quota/small-ok.txt'),
          'content-type': 'text/plain',
        },
        body: 'hello within quota',
      })
      expect(okUp.status).toBe(200)
      const headOk = await fetch(
        `${srv.url}/api/objects/download?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('quota/small-ok.txt')}`,
        { method: 'HEAD', headers: authHeaders },
      )
      expect(headOk.status).toBe(200)
      expect(headOk.headers.get('content-disposition')).toContain('small-ok.txt')
      expect(await headOk.text()).toBe('')

      // 4. Bug #7: Privacy-first update check performs ZERO outbound fetch by default, but allows manual & opt-in checks
      const origFetch = globalThis.fetch
      let githubFetchCalls = 0
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (urlStr.includes('github.com')) {
          githubFetchCalls++
          return new Response(
            JSON.stringify({
              tag_name: 'v99.1.0',
              html_url: 'https://github.com/hxddh/storage-agent-workbench/releases/tag/v99.1.0',
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          )
        }
        return origFetch(input, init)
      }) as typeof fetch

      try {
        resetUpdateCheckCache()
        const autoOff = await origFetch(`${srv.url}/api/update-check`, { headers: authHeaders })
        const autoOffJson = (await autoOff.json()) as {
          updateAvailable: boolean
          enabled: boolean
          checked: boolean
        }
        expect(autoOffJson.updateAvailable).toBe(false)
        expect(autoOffJson.enabled).toBe(false)
        expect(autoOffJson.checked).toBe(false)
        expect(githubFetchCalls).toBe(0)

        // Manual check works even while autoUpdateCheck is false
        const manualRes = await origFetch(`${srv.url}/api/update-check?manual=1&force=1`, {
          headers: authHeaders,
        })
        const manualJson = (await manualRes.json()) as {
          updateAvailable: boolean
          latestVersion: string
          checked: boolean
        }
        expect(githubFetchCalls).toBe(1)
        expect(manualJson.updateAvailable).toBe(true)
        expect(manualJson.latestVersion).toBe('99.1.0')
        expect(manualJson.checked).toBe(true)

        // Opt-in via POST /api/config persists autoUpdateCheck=true
        const cfgRes = await origFetch(`${srv.url}/api/config`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ autoUpdateCheck: true }),
        })
        expect(cfgRes.status).toBe(200)
        const cfgJson = (await cfgRes.json()) as { autoUpdateCheck: boolean }
        expect(cfgJson.autoUpdateCheck).toBe(true)
        expect(readUserConfig().autoUpdateCheck).toBe(true)
      } finally {
        globalThis.fetch = origFetch
      }

      // 5. SQL prototype pollution guard & large-array MIN/MAX without stack overflow
      expect(() => executeSqlOnRows([{ id: 1 }], ['id'], 'SELECT __proto__ FROM data')).toThrow(
        /Disallowed SQL column/i,
      )
      expect(() =>
        executeSqlOnRows([{ id: 1 }], ['id'], 'SELECT id AS constructor FROM data'),
      ).toThrow(/Disallowed SQL column/i)
      const largeRows = Array.from({ length: 130_000 }, (_, i) => ({ v: i }))
      const minMaxRes = executeSqlOnRows(
        largeRows,
        ['v'],
        'SELECT MIN(v) AS lo, MAX(v) AS hi FROM data',
      )
      expect(minMaxRes.rows[0]).toEqual({ lo: 0, hi: 129_999 })

      // 6. CORS SSRF guard blocks IPv4-mapped IPv6 & Alibaba Cloud metadata IP
      const drv = getSandboxDriver()
      await expect(
        probeCors(drv, 'prod-datalake', {
          origin: 'https://app.example.com',
          method: 'GET',
          url: 'http://[::ffff:169.254.169.254]/latest/meta-data/',
        }),
      ).rejects.toThrow(/Blocked/i)
      await expect(
        probeCors(drv, 'prod-datalake', {
          origin: 'https://app.example.com',
          method: 'GET',
          url: 'http://100.100.100.200/latest/meta-data/',
        }),
      ).rejects.toThrow(/Blocked/i)

      // 7. UTF-8 BOM stripped in CSV preview
      await drv.putObject(
        'prod-datalake',
        'reports/bom.csv',
        Buffer.from('\uFEFFid,name\n1,alpha\n', 'utf8'),
        'text/csv',
      )
      const bomPrev = await previewObject(drv, 'prod-datalake', 'reports/bom.csv')
      expect(bomPrev.kind).toBe('table')
      expect(bomPrev.columns?.[0]).toBe('id')

      // 8. Single-object Statement in bucket policy is normalized during audit & safe fix
      await drv.putBucketPolicy('prod-datalake', {
        Version: '2012-10-17',
        Statement: {
          Sid: 'PublicObj',
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::prod-datalake/*',
        },
      })
      const singleStmtAudit = await runDriverAudit(drv, 'prod-datalake')
      expect(
        singleStmtAudit.actionableFindings.some(
          (f) =>
            f.code === 'PUBLIC_BUCKET_POLICY' && f.fixActionId === 'remove_public_policy_wildcard',
        ),
      ).toBe(true)

      // 9. Codex P1/P2: 403-denied governance sections must never offer or apply destructive Safe Fixes,
      //    AND must surface AUDIT_COVERAGE_INCOMPLETE without presenting an unqualified 100/A score
      const restrictedDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        async getBucketGovernance(bucket: string) {
          const base = await drv.getBucketGovernance(bucket)
          return {
            ...base,
            publicAccessBlock: undefined,
            policy: null,
            lifecycleRules: [],
            corsRules: [],
            encryption: 'Unknown',
            versioning: 'Unknown' as const,
            incompleteMultiparts: [],
            unreadableSections: [
              'publicAccessBlock',
              'policy',
              'lifecycle',
              'cors',
              'encryption',
              'versioning',
            ] as const,
          }
        },
      })
      const restrictedAudit = await runDriverAudit(restrictedDriver, 'prod-datalake')
      expect(restrictedAudit.incompleteAudit).toBe(true)
      expect(restrictedAudit.unreadableSectionsByBucket?.['prod-datalake']).toHaveLength(6)
      expect(restrictedAudit.healthScore.grade).toBe('?')
      expect(restrictedAudit.healthScore.incomplete).toBe(true)
      expect(restrictedAudit.healthScore.score).toBeLessThan(80)
      const coverageWarning = restrictedAudit.actionableFindings.find(
        (f) => f.code === 'AUDIT_COVERAGE_INCOMPLETE',
      )
      expect(coverageWarning).toBeDefined()
      expect(coverageWarning?.fixActionId).toBeUndefined()
      expect(
        restrictedAudit.actionableFindings.some(
          (f) =>
            f.fixActionId === 'add_abort_mpu_7d' ||
            f.fixActionId === 'fix_128kib_lifecycle' ||
            f.fixActionId === 'add_noncurrent_expire_90d' ||
            f.fixActionId === 'enable_encryption_aes256' ||
            f.fixActionId === 'enable_bpa' ||
            f.fixActionId === 'remove_public_policy_wildcard',
        ),
      ).toBe(false)
      await expect(
        previewSafeFix(restrictedDriver, 'prod-datalake', 'add_abort_mpu_7d'),
      ).rejects.toThrow(/read permission \(403 AccessDenied\) is missing/i)
      await expect(
        previewSafeFix(restrictedDriver, 'prod-datalake', 'apply_cors_rule', {
          corsRule: { allowedOrigins: ['https://app.example.com'], allowedMethods: ['GET'] },
        }),
      ).rejects.toThrow(/read permission \(403 AccessDenied\) is missing/i)

      // 10. Codex P2: SAGENT_MAX_UPLOAD_BYTES global override must still respect Sandbox ceiling
      const prevMax = process.env.SAGENT_MAX_UPLOAD_BYTES
      const prevSbMax = process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES
      try {
        process.env.SAGENT_MAX_UPLOAD_BYTES = String(512 * 1024 * 1024)
        process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES = String(1024 * 1024)
        const { getMaxUploadBytes } = await import('../src/engine/transfers.js')
        expect(getMaxUploadBytes('prod-s3')).toBe(512 * 1024 * 1024)
        expect(getMaxUploadBytes('sandbox')).toBe(1024 * 1024)
      } finally {
        if (prevMax === undefined) delete process.env.SAGENT_MAX_UPLOAD_BYTES
        else process.env.SAGENT_MAX_UPLOAD_BYTES = prevMax
        if (prevSbMax === undefined) delete process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES
        else process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES = prevSbMax
      }
    } finally {
      clearDriverCache()
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      if (prevNoUpdate === undefined) delete process.env.SAGENT_NO_UPDATE_CHECK
      else process.env.SAGENT_NO_UPDATE_CHECK = prevNoUpdate
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('v58.4.0 regressions: curl/wget policy, SSRF drivers, CORS 400, strict BPA, IAM Conditions, encryption rollback, snapshot guards, 3-cloud contracts, Lakehouse, preview NaN, mirror copy, SQL lexer, bucket 400, and chat context', async () => {
    // #1. Strict read-only curl / wget classification
    expect(classifyBashCommand('curl -o /tmp/a https://example.com').risk).toBe('write')
    expect(classifyBashCommand('curl --output=/tmp/a https://example.com').risk).toBe('write')
    expect(classifyBashCommand('curl -O https://example.com/a.csv').risk).toBe('write')
    expect(classifyBashCommand('curl -sLo /tmp/a https://example.com').risk).toBe('write')
    expect(classifyBashCommand('curl --request=DELETE https://example.com/x').risk).toBe('write')
    expect(classifyBashCommand('curl -XDELETE https://example.com/x').risk).toBe('write')
    expect(classifyBashCommand(`curl --json '{"a":1}' https://example.com`).risk).toBe('write')
    expect(classifyBashCommand('curl --data-raw x=1 https://example.com').risk).toBe('write')
    expect(classifyBashCommand('wget https://example.com/file.csv').risk).toBe('write')
    expect(classifyBashCommand('wget -O /tmp/a https://example.com').risk).toBe('write')
    expect(classifyBashCommand('wget --spider --method=DELETE https://example.com').risk).toBe(
      'write',
    )
    expect(classifyBashCommand('curl -sI https://example.com').risk).toBe('read')
    expect(classifyBashCommand('curl -X GET https://example.com').risk).toBe('read')
    expect(classifyBashCommand('wget -qO- https://example.com').risk).toBe('read')
    expect(classifyBashCommand('wget --spider https://example.com').risk).toBe('read')

    // #2. S3/OSS/COS constructors block cloud metadata & link-local SSRF endpoints
    const badProfile = (provider: 'aws' | 'oss' | 'cos', endpoint: string) => ({
      name: `bad-${provider}`,
      provider,
      region: 'us-east-1',
      endpoint,
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
    })
    expect(() => new S3StorageDriver(badProfile('aws', 'http://169.254.169.254'))).toThrow(
      /Blocked/i,
    )
    expect(
      () => new S3StorageDriver(badProfile('aws', 'http://metadata.google.internal.')),
    ).toThrow(/Blocked/i)
    expect(() => new OssStorageDriver(badProfile('oss', 'http://100.100.100.200'))).toThrow(
      /Blocked/i,
    )
    expect(() => new CosStorageDriver(badProfile('cos', 'http://[fe90::1]'))).toThrow(/Blocked/i)

    // #4. Strict boolean BPA validation rejects string "false"
    expect(() =>
      parseStrictPascalBpaSpec({
        BlockPublicAcls: 'false',
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      }),
    ).toThrow(/expected strict boolean/i)

    // #6 & #7. Single-object Statement + semantic IAM Condition evaluator
    expect(
      normalizePolicyStatements({
        Version: '2012-10-17',
        Statement: { Effect: 'Allow', Principal: '*', Action: 's3:GetObject' },
      }),
    ).toHaveLength(1)
    expect(
      hasRestrictiveCondition({ StringNotEquals: { 'aws:SourceAccount': '111122223333' } }),
    ).toBe(false)
    expect(hasRestrictiveCondition({ NotIpAddress: { 'aws:SourceIp': '192.0.2.0/24' } })).toBe(
      false,
    )
    expect(
      hasRestrictiveCondition({ StringEqualsIfExists: { 'aws:SourceVpc': 'vpc-12345' } }),
    ).toBe(false)
    expect(
      hasRestrictiveCondition({ 'ForAllValues:StringEquals': { 'aws:PrincipalOrgID': 'o-abc' } }),
    ).toBe(false)
    expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '0.0.0.0/0' } })).toBe(false)
    expect(hasRestrictiveCondition({ StringLike: { 'aws:SourceArn': '*' } })).toBe(false)
    expect(
      hasRestrictiveCondition({ StringEquals: { 'aws:PrincipalOrgID': 'o-1234567890' } }),
    ).toBe(true)
    expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '203.0.113.0/24' } })).toBe(true)

    // #10, #11, #12, #13. 3-cloud pure parse/serialize contract tests
    const cosRules = parseCosLifecycleRules([
      {
        ID: 'cos-ia',
        Status: 'Enabled',
        Filter: { And: { Prefix: 'logs/', ObjectSizeGreaterThan: '131072' } },
        Transitions: [{ Days: '30', StorageClass: 'STANDARD_IA' }],
        Expiration: { Days: '365' },
        NoncurrentVersionExpiration: { NoncurrentDays: '90' },
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: '7' },
      },
    ])
    expect(cosRules[0]?.prefix).toBe('logs/')
    expect(cosRules[0]?.minObjectSizeBytes).toBe(131072)
    expect(cosRules[0]?.transitions).toEqual([{ days: 30, storageClass: 'STANDARD_IA' }])
    expect(cosRules[0]?.expirationDays).toBe(365)
    expect(cosRules[0]?.noncurrentExpirationDays).toBe(90)
    expect(cosRules[0]?.abortIncompleteMultipartDays).toBe(7)
    expect(
      parseCosEncryptionAlgorithm({
        ServerSideEncryptionConfiguration: {
          Rule: { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        },
      }),
    ).toBe('AES256')

    const ossRules = parseOssLifecycleRules([
      {
        id: 'oss-rule-1',
        status: 'Enabled',
        prefix: 'raw/',
        filter: { objectSizeGreaterThan: '65536' },
        expiration: { days: '60' },
        abortMultipartUpload: { days: '7' },
      },
    ])
    expect(ossRules[0]?.expirationDays).toBe(60)
    expect(ossRules[0]?.abortIncompleteMultipartDays).toBe(7)
    expect(ossRules[0]?.minObjectSizeBytes).toBe(65536)
    // Unchanged OSS rule must preserve original string objectSizeGreaterThan verbatim
    const ossSer = serializeOssLifecycleRules(ossRules)
    expect((ossSer[0]?.filter as Record<string, unknown>)?.objectSizeGreaterThan).toBe('65536')

    // OSS listObjectVersions delete-marker isLatest inference + same-second sort tie-break
    const ossVersions = parseOssObjectVersions({
      objects: [
        {
          name: 'doc.csv',
          versionId: 'v1',
          isLatest: false,
          size: '120',
          lastModified: '2026-12-27T10:00:00Z',
        },
      ],
      deleteMarkers: [
        {
          name: 'doc.csv',
          versionId: 'dm1',
          lastModified: '2026-12-27T10:00:00Z',
        },
      ],
    })
    expect(ossVersions[0]?.versionId).toBe('dm1')
    expect(ossVersions[0]?.isDeleteMarker).toBe(true)
    expect(ossVersions[0]?.isLatest).toBe(true)

    // S3 lifecycle serialization preserves extra Filter fields & revives ISO Date strings
    expect(typeof S3StorageDriver.prototype.deleteBucketEncryption).toBe('function')
    const s3Ser = serializeS3LifecycleRule({
      id: 's3-preserve',
      status: 'Enabled',
      prefix: 'delta/',
      minObjectSizeBytes: 131072,
      raw: {
        ID: 's3-preserve',
        Status: 'Enabled',
        Filter: { Prefix: 'delta/', Delta: 'keep-me' },
        Expiration: { Date: '2027-01-01T00:00:00.000Z' },
        Transitions: [{ Date: '2026-06-01T00:00:00.000Z', StorageClass: 'STANDARD_IA' }],
      },
    })
    expect((s3Ser.Filter as Record<string, unknown>)?.Delta).toBe('keep-me')
    expect((s3Ser.Expiration as { Date?: unknown })?.Date).toBeInstanceOf(Date)
    expect((s3Ser.Transitions as Array<{ Date?: unknown }>)?.[0]?.Date).toBeInstanceOf(Date)

    // #18. SQL '' unescaping, quote-adjacent AND, clause keywords inside strings, empty operand rejection
    const sqlRows = [
      { name: "O'Brien AND x", a: 'x', b: 'y', msg: 'ORDER BY id LIMIT 1' },
      { name: 'Other', a: 'x', b: 'z', msg: 'normal' },
    ]
    const escRes = executeSqlOnRows(
      sqlRows,
      ['name', 'a', 'b', 'msg'],
      "SELECT name FROM data WHERE name = 'O''Brien AND x'",
    )
    expect(escRes.rows).toEqual([{ name: "O'Brien AND x" }])
    const adjRes = executeSqlOnRows(
      sqlRows,
      ['name', 'a', 'b', 'msg'],
      "SELECT name FROM data WHERE a='x'AND b='y'",
    )
    expect(adjRes.rows).toHaveLength(1)
    const kwInStr = executeSqlOnRows(
      sqlRows,
      ['name', 'a', 'b', 'msg'],
      "SELECT name FROM data WHERE msg = 'ORDER BY id LIMIT 1'",
    )
    expect(kwInStr.rows).toHaveLength(1)
    expect(() => executeSqlOnRows(sqlRows, ['a'], 'SELECT a FROM data WHERE a = 1 AND')).toThrow(
      /missing operand/i,
    )

    // Integration tests against Sandbox + HTTP Server
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v584-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    resetSandboxDriver()
    const srv = await startWebServer({ cwd: process.cwd(), port: 0 })
    const headers = { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json' }
    try {
      const drv = getSandboxDriver()

      // #2 HTTP /api/connections/test returns 400 (never 200) for metadata SSRF hosts
      const metaTestRes = await fetch(`${srv.url}/api/connections/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: 'aws',
          name: 'evil-meta',
          endpoint: 'http://169.254.169.254',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'SECRETEXAMPLE',
        }),
      })
      expect(metaTestRes.status).toBe(400)

      // #3 CORS probe blocks trailing-dot & fe90::1 uniformly, HTTP route returns 400 with structured allowed:false
      await expect(
        probeCors(drv, 'prod-datalake', {
          url: 'http://metadata.google.internal./computeMetadata/v1/',
          origin: 'https://app.example.com',
          method: 'GET',
        }),
      ).rejects.toThrow(/Blocked/i)
      const corsHttpRes = await fetch(`${srv.url}/api/ops/cors-probe`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          bucket: 'prod-datalake',
          url: 'http://169.254.169.254/latest/meta-data/',
          origin: 'https://app.example.com',
          method: 'GET',
        }),
      })
      expect(corsHttpRes.status).toBe(400)
      const corsHttpJson = (await corsHttpRes.json()) as {
        allowed: boolean
        diagnosis: string
        error: string
      }
      expect(corsHttpJson.allowed).toBe(false)
      expect(corsHttpJson.diagnosis).toMatch(/Blocked/i)

      // #4 HTTP /api/governance/save rejects string boolean BPA with 400
      const badBpaRes = await fetch(`${srv.url}/api/governance/save`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          bucket: 'prod-datalake',
          kind: 'bpa',
          publicAccessBlock: {
            blockPublicAcls: 'false',
            ignorePublicAcls: true,
            blockPublicPolicy: true,
            restrictPublicBuckets: true,
          },
        }),
      })
      expect(badBpaRes.status).toBe(400)

      // #7 runDriverAudit catches StringNotEquals & 0.0.0.0/0 as non-restrictive
      await drv.putBucketPolicy('prod-datalake', {
        Version: '2012-10-17',
        Statement: {
          Sid: 'NegCond',
          Effect: 'Allow',
          Principal: '*',
          Action: 's3:GetObject',
          Condition: { StringNotEquals: { 'aws:SourceAccount': '123456789012' } },
        },
      })
      const negAudit = await runDriverAudit(drv, 'prod-datalake')
      expect(negAudit.actionableFindings.some((f) => f.code === 'PUBLIC_BUCKET_POLICY')).toBe(true)

      // #8 & #9 Encryption rollback to None + duplicate apply/rollback + ownership guards
      await drv.deleteBucketEncryption('prod-datalake')
      expect((await drv.getBucketGovernance('prod-datalake')).encryption).toBe('None')
      const encSnap = await previewSafeFix(drv, 'prod-datalake', 'enable_encryption_aes256')
      await applySafeFix(drv, encSnap.id)
      expect((await drv.getBucketGovernance('prod-datalake')).encryption).toBe('AES256')
      await expect(applySafeFix(drv, encSnap.id)).rejects.toThrow(/already been applied/i)
      const fakeOtherDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        id: 'other-conn',
      })
      await expect(rollbackSafeFix(fakeOtherDriver, encSnap.id)).rejects.toThrow(
        /belongs to connection/i,
      )
      await rollbackSafeFix(drv, encSnap.id)
      expect((await drv.getBucketGovernance('prod-datalake')).encryption).toBe('None')
      await expect(rollbackSafeFix(drv, encSnap.id)).rejects.toThrow(/already rolled back/i)
      await expect(applySafeFix(drv, encSnap.id)).rejects.toThrow(/already rolled back/i)

      // #14 & #15 Lakehouse: Fail-Closed truncation without nextCursor, Delta >30 commits, Delta Checkpoint, Iceberg UUID/version-hint/last-updated-ms
      const truncDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        async listObjects(bucket: string, opts?: Record<string, unknown>) {
          const base = await drv.listObjects(bucket, opts)
          return { ...base, truncated: true, nextCursor: undefined }
        },
      })
      const truncTables = await inspectCloudLakehouseTables(truncDriver, 'prod-datalake')
      const truncDelta = truncTables.find((t) => t.format === 'delta')
      expect(truncDelta?.orphanCandidates).toEqual([])

      // Delta >30 commits (35 commits from v0) locates orphan parquet accurately
      await drv.createBucket('lake-test-bucket')
      for (let i = 0; i < 35; i++) {
        const verStr = String(i).padStart(20, '0')
        const line = JSON.stringify({
          add: { path: `part-${i}.parquet`, size: 1024, modificationTime: 1_700_000_000_000 + i },
        })
        await drv.putObject(
          'lake-test-bucket',
          `delta35/_delta_log/${verStr}.json`,
          Buffer.from(line, 'utf8'),
        )
        await drv.putObject('lake-test-bucket', `delta35/part-${i}.parquet`, Buffer.from('PAR1'))
      }
      await drv.putObject('lake-test-bucket', 'delta35/orphan-extra.parquet', Buffer.from('PAR1'))

      // Delta Checkpoint table (v10 checkpoint parquet + v11 commit + orphan)
      const cpBuf = Buffer.from(
        parquetWriteBuffer({
          columnData: [
            {
              name: 'add',
              data: [
                { path: 'kept-from-cp.parquet', size: 2048, modificationTime: 1_700_000_000_000 },
              ],
            },
          ],
        }),
      )
      await drv.putObject(
        'lake-test-bucket',
        'deltacp/_delta_log/00000000000000000010.checkpoint.parquet',
        cpBuf,
      )
      await drv.putObject(
        'lake-test-bucket',
        'deltacp/_delta_log/00000000000000000011.json',
        Buffer.from(
          JSON.stringify({
            add: { path: 'added-v11.parquet', size: 512, modificationTime: 1_700_000_100_000 },
          }),
        ),
      )
      await drv.putObject('lake-test-bucket', 'deltacp/kept-from-cp.parquet', Buffer.from('PAR1'))
      await drv.putObject('lake-test-bucket', 'deltacp/added-v11.parquet', Buffer.from('PAR1'))
      await drv.putObject('lake-test-bucket', 'deltacp/orphan-cp.parquet', Buffer.from('PAR1'))

      // Iceberg UUID metadata with numeric prefix NOT misparsed as version + picks highest last-updated-ms
      expect(
        parseIcebergMetaVersion('tbl/metadata/12345678-aaaa-bbbb-cccc-1234567890ab.metadata.json'),
      ).toBe(-1)
      expect(parseIcebergMetaVersion('tbl/metadata/00012-uuid.metadata.json')).toBe(12)
      await drv.putObject(
        'lake-test-bucket',
        'ice/metadata/12345678-aaaa-bbbb-cccc-1234567890ab.metadata.json',
        Buffer.from(
          JSON.stringify({
            'format-version': 2,
            'last-updated-ms': 1_700_000_000_000,
            'current-schema-id': 0,
            schemas: [{ 'schema-id': 0, fields: [{ name: 'old_col', type: 'string' }] }],
            snapshots: [{ 'snapshot-id': 1, 'timestamp-ms': 1_700_000_000_000 }],
          }),
        ),
      )
      await drv.putObject(
        'lake-test-bucket',
        'ice/metadata/00000000-ffff-eeee-dddd-1234567890ab.metadata.json',
        Buffer.from(
          JSON.stringify({
            'format-version': 2,
            'last-updated-ms': 1_800_000_000_000,
            'current-schema-id': 0,
            schemas: [{ 'schema-id': 0, fields: [{ name: 'latest_col', type: 'long' }] }],
            snapshots: [{ 'snapshot-id': 2, 'timestamp-ms': 1_800_000_000_000 }],
          }),
        ),
      )

      const lakeReports = await inspectCloudLakehouseTables(drv, 'lake-test-bucket')
      const d35 = lakeReports.find((r) => r.tablePath === 'delta35/')
      expect(d35?.orphanCandidates.map((o) => o.key)).toEqual(['delta35/orphan-extra.parquet'])
      const dcp = lakeReports.find((r) => r.tablePath === 'deltacp/')
      expect(dcp?.orphanCandidates.map((o) => o.key)).toEqual(['deltacp/orphan-cp.parquet'])
      const iceRep = lakeReports.find((r) => r.tablePath === 'ice/')
      expect(iceRep?.schema[0]?.name).toBe('latest_col')

      // #16 Parquet preview with maxRows=NaN falls back to default (not 0 rows)
      const nanPrev = await previewObject(
        drv,
        'prod-datalake',
        'events/dt=2026-12-25/part-00000.parquet',
        { maxRows: Number.NaN, maxBytes: Number.NaN },
      )
      expect(nanPrev.kind).toBe('parquet')
      if (nanPrev.kind === 'parquet') expect(nanPrev.rows.length).toBeGreaterThan(0)

      // #17 Cross-cloud copy preserves full source key mirror path under destPrefix
      await drv.putObject('prod-datalake', 'team/a/one.txt', Buffer.from('one'))
      await drv.putObject('prod-datalake', 'team/a/two.txt', Buffer.from('two'))
      const copyJob = transferManager.startCrossCloudCopy({
        sourceConnectionId: 'sandbox',
        sourceBucket: 'prod-datalake',
        sourceKeys: ['team/a/one.txt', 'team/a/two.txt'],
        destConnectionId: 'sandbox',
        destBucket: 'lake-test-bucket',
        destPrefix: 'backups/',
      })
      for (let t = 0; t < 40; t++) {
        if (copyJob.status === 'completed' || copyJob.status === 'failed') break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(copyJob.status).toBe('completed')
      await expect(
        drv.statObject('lake-test-bucket', 'backups/team/a/one.txt'),
      ).resolves.toBeTruthy()
      await expect(
        drv.statObject('lake-test-bucket', 'backups/team/a/two.txt'),
      ).resolves.toBeTruthy()

      // Codex P2: ali-oss returns singular `deleteMarker` field
      const ossSingularDm = parseOssObjectVersions({
        objects: [
          {
            name: 'doc.csv',
            versionId: 'v1',
            isLatest: false,
            size: '120',
            lastModified: '2026-12-27T10:00:00Z',
          },
        ],
        deleteMarker: [
          {
            name: 'doc.csv',
            versionId: 'dm-singular',
            lastModified: '2026-12-27T10:00:00Z',
          },
        ],
      })
      expect(ossSingularDm[0]?.versionId).toBe('dm-singular')
      expect(ossSingularDm[0]?.isDeleteMarker).toBe(true)
      expect(ossSingularDm[0]?.isLatest).toBe(true)

      // Codex P2: multi-page Lakehouse listing that finishes within 5 pages clears listingTruncated
      const paginatedDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        async listObjects(bucket: string, opts?: { prefix?: string; cursor?: string }) {
          const full = await drv.listObjects(bucket, {
            prefix: opts?.prefix,
            delimiter: '',
            maxKeys: 1000,
          })
          const mid = Math.ceil(full.objects.length / 2)
          if (!opts?.cursor) {
            return {
              ...full,
              objects: full.objects.slice(0, mid),
              truncated: true,
              nextCursor: 'page2',
            }
          }
          return {
            ...full,
            objects: full.objects.slice(mid),
            truncated: false,
            nextCursor: undefined,
          }
        },
      })
      const pagedReports = await inspectCloudLakehouseTables(
        paginatedDriver,
        'lake-test-bucket',
        'delta35/',
      )
      expect(pagedReports[0]?.orphanCandidates.map((o) => o.key)).toEqual([
        'delta35/orphan-extra.parquet',
      ])

      // Codex P2: >50,000-row Delta checkpoint is rejected fail-closed so active files are never flagged as orphans
      const hugeCpRows = new Array(50_001)
        .fill(null)
        .map((_, idx) =>
          idx === 50_000
            ? { path: 'active-after-50k.parquet', size: 1024, modificationTime: 1_700_000_000_000 }
            : null,
        )
      const hugeCpBuf = Buffer.from(
        parquetWriteBuffer({
          columnData: [{ name: 'add', data: hugeCpRows, type: 'JSON' }],
        }),
      )
      await drv.putObject(
        'lake-test-bucket',
        'deltahuge/_delta_log/00000000000000000010.checkpoint.parquet',
        hugeCpBuf,
      )
      await drv.putObject(
        'lake-test-bucket',
        'deltahuge/active-after-50k.parquet',
        Buffer.from('PAR1'),
      )
      const hugeReports = await inspectCloudLakehouseTables(drv, 'lake-test-bucket', 'deltahuge/')
      expect(hugeReports[0]?.orphanCandidates).toEqual([])

      // Codex P2: leading slashes in source keys are preserved on empty destPrefix (zero collision)
      await drv.putObject('prod-datalake', '/slash-report.csv', Buffer.from('leading-slash'))
      await drv.putObject('prod-datalake', 'slash-report.csv', Buffer.from('no-slash'))
      const slashJob = transferManager.startCrossCloudCopy({
        sourceConnectionId: 'sandbox',
        sourceBucket: 'prod-datalake',
        sourceKeys: ['/slash-report.csv', 'slash-report.csv'],
        destConnectionId: 'sandbox',
        destBucket: 'lake-test-bucket',
        destPrefix: '',
      })
      for (let t = 0; t < 40; t++) {
        if (slashJob.status === 'completed' || slashJob.status === 'failed') break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(slashJob.status).toBe('completed')
      const slashBytes = await drv.getObjectRange('lake-test-bucket', '/slash-report.csv', 0, 100)
      const plainBytes = await drv.getObjectRange('lake-test-bucket', 'slash-report.csv', 0, 100)
      expect(Buffer.from(slashBytes).toString('utf8')).toBe('leading-slash')
      expect(Buffer.from(plainBytes).toString('utf8')).toBe('no-slash')

      // Adversarial Audit regressions:
      // 1. COS template SSRF bypasses blocked; legitimate fixed-domain COS template allowed
      expect(
        () =>
          new CosStorageDriver({
            ...badProfile('cos', 'http://{Region}'),
            region: '169.254.169.254',
          }),
      ).toThrow(/Blocked/i)
      expect(
        () => new CosStorageDriver(badProfile('cos', 'http://{x}metadata.google.internal')),
      ).toThrow(/Blocked/i)
      expect(
        () =>
          new CosStorageDriver({
            ...badProfile('cos', 'http://{Bucket}'),
            defaultBucket: '169.254.169.254',
          }),
      ).toThrow(/Blocked/i)
      expect(
        () => new CosStorageDriver(badProfile('cos', 'https://{Bucket}.cos.custom.internal')),
      ).not.toThrow()
      const badCosTestRes = await fetch(`${srv.url}/api/connections/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'cos-ssrf',
          provider: 'cos',
          endpoint: 'http://{Region}',
          region: '169.254.169.254',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
        }),
      })
      expect(badCosTestRes.status).toBe(400)

      // 2. curl/wget smuggling & disk-writing flags blocked
      expect(classifyBashCommand('wget -U -O- https://example.com/payload.sh').risk).toBe('write')
      expect(
        classifyBashCommand('wget --header --spider https://example.com/payload.sh').risk,
      ).toBe('write')
      expect(classifyBashCommand('wget -O - -e method=DELETE https://api.example.com').risk).toBe(
        'write',
      )
      expect(classifyBashCommand('curl -Q "DELE secret.txt" ftp://host/').risk).toBe('write')
      expect(classifyBashCommand('curl --stderr /tmp/pwn https://example.com').risk).toBe('write')
      expect(classifyBashCommand('curl --etag-save /tmp/pwn https://example.com').risk).toBe(
        'write',
      )

      // 3. Non-zero-IP /0 CIDRs rejected as non-restrictive
      expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '1.2.3.4/0' } })).toBe(false)
      expect(hasRestrictiveCondition({ IpAddress: { 'aws:SourceIp': '::1/0' } })).toBe(false)

      // 4. Empty Iceberg version-hint.text does not parse as version 0
      await drv.putObject(
        'lake-test-bucket',
        'ice-empty/metadata/version-hint.text',
        Buffer.from('   '),
      )
      await drv.putObject(
        'lake-test-bucket',
        'ice-empty/metadata/v0.metadata.json',
        Buffer.from(
          JSON.stringify({
            'format-version': 2,
            'last-updated-ms': 1_600_000_000_000,
            'current-schema-id': 0,
            schemas: [{ 'schema-id': 0, fields: [{ name: 'stale_v0', type: 'string' }] }],
          }),
        ),
      )
      await drv.putObject(
        'lake-test-bucket',
        'ice-empty/metadata/v5.metadata.json',
        Buffer.from(
          JSON.stringify({
            'format-version': 2,
            'last-updated-ms': 1_900_000_000_000,
            'current-schema-id': 0,
            schemas: [{ 'schema-id': 0, fields: [{ name: 'fresh_v5', type: 'long' }] }],
          }),
        ),
      )
      const iceEmptyRep = (
        await inspectCloudLakehouseTables(drv, 'lake-test-bucket', 'ice-empty/')
      )[0]
      expect(iceEmptyRep?.schema[0]?.name).toBe('fresh_v5')

      // 5. HTTP 409 on snapshot double-apply and rollback-before-apply
      const httpSnap = await previewSafeFix(drv, 'prod-datalake', 'enable_bpa')
      const rbBeforeApply = await fetch(`${srv.url}/api/ops/snapshots/${httpSnap.id}/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conn: 'sandbox' }),
      })
      expect(rbBeforeApply.status).toBe(409)
      const firstApply = await fetch(`${srv.url}/api/ops/fix/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conn: 'sandbox', snapshotId: httpSnap.id }),
      })
      expect(firstApply.status).toBe(200)
      const secondApply = await fetch(`${srv.url}/api/ops/fix/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conn: 'sandbox', snapshotId: httpSnap.id }),
      })
      expect(secondApply.status).toBe(409)

      // #19 Invalid bucket names return 400 (never 201), duplicate returns 409
      for (const badName of ['INVALID_BUCKET!', 'ab', '192.168.1.1', { bad: true }]) {
        const res = await fetch(`${srv.url}/api/buckets`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: badName }),
        })
        expect(res.status).toBe(400)
      }
      const dupBucketRes = await fetch(`${srv.url}/api/buckets`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'lake-test-bucket' }),
      })
      expect(dupBucketRes.status).toBe(409)

      // #20 Non-string inspectedKey & malformed selectedKeys do not inject [object Object] or crash /api/chat
      const chatRes = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: 'hello',
          workbenchContext: {
            conn: { bad: 1 },
            bucket: 'prod-datalake',
            inspectedKey: { key: 'a.csv' },
            selectedKeys: { length: 1 },
          },
        }),
      })
      expect(chatRes.status).toBe(200)
      const sseBody = await chatRes.text()
      expect(sseBody).not.toContain('[object Object]')
      const sessionsRes = (await (await fetch(`${srv.url}/api/sessions`, { headers })).json()) as {
        sessions: Array<{ id: string }>
      }
      const latestSessionId = sessionsRes.sessions[0]?.id
      if (latestSessionId) {
        const sData = (await (
          await fetch(`${srv.url}/api/sessions/${latestSessionId}`, { headers })
        ).json()) as { messages: Array<{ content: string }> }
        expect(JSON.stringify(sData.messages)).not.toContain('[object Object]')
      }
    } finally {
      clearDriverCache()
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  it('v58.5.0: Lance binary manifest insights, large-bucket BFS/O(1) Lakehouse, stratified Space Lens, OSS native bucket stat, offline 0-LIST Inventory (CSV.GZ & Parquet), and TTL caching', async () => {
    resetSandboxDriver()
    const drv = getSandboxDriver()

    // 1. Lance manifest naming V1/V2 & Roaring Bitmap round-trip
    expect(parseLanceManifestVersion('_versions/42.manifest')).toEqual({
      version: 42,
      scheme: 'v1',
    })
    const v2Name = formatLanceV2ManifestName(17)
    expect(v2Name).toHaveLength(20 + '.manifest'.length)
    expect(parseLanceManifestVersion(`_versions/${v2Name}`)).toEqual({ version: 17, scheme: 'v2' })
    const bm = encodeRoaringBitmap32([0, 2, 5, 70_000, 70_005])
    const decodedBm = decodeRoaringBitmap32(bm)
    expect([...(decodedBm || [])].sort((a, b) => a - b)).toEqual([0, 2, 5, 70_000, 70_005])

    // 2. Sandbox built-in Lance dataset (`warehouse/embeddings.lance/`) discovered via BFS alongside Delta & Iceberg
    const detailed = await inspectCloudLakehouseDetailed(drv, 'prod-datalake')
    const formats = new Set(detailed.tables.map((t) => t.format))
    expect(formats.has('delta')).toBe(true)
    expect(formats.has('iceberg')).toBe(true)
    expect(formats.has('lance')).toBe(true)
    expect(detailed.apiCost.listCalls).toBeLessThanOrEqual(25)

    const lanceTbl = detailed.tables.find((t) => t.format === 'lance')!
    expect(lanceTbl.tableName).toBe('embeddings.lance')
    expect(lanceTbl.formatVersion).toBe('Lance v2.1')
    expect(lanceTbl.metricsSource).toBe('metadata-exact')
    expect(lanceTbl.lanceStats?.fragmentCount).toBe(4)
    expect(lanceTbl.lanceStats?.physicalRows).toBe(577_000)
    expect(lanceTbl.lanceStats?.deletedRows).toBe(86_500)
    expect(lanceTbl.lanceStats?.logicalRows).toBe(490_500)
    expect(lanceTbl.lanceStats?.deletionRatioPct).toBe(15)
    expect(lanceTbl.lanceStats?.vectorColumns).toContain('embedding (vector<float>[1536])')
    expect(lanceTbl.lanceStats?.blobColumns).toContain('thumbnail')
    expect(lanceTbl.lanceStats?.unindexedFragments).toBe(1)
    expect(
      lanceTbl.lanceStats?.indices.find((i) => i.name === 'embedding_ivf_pq_idx')?.indexedFragments,
    ).toBe(3)
    expect(lanceTbl.orphanCandidates.map((o) => o.key)).toContain(
      'warehouse/embeddings.lance/data/orphan-aborted-write.lance',
    )
    expect(lanceTbl.safeSqlCommands.some((c) => c.includes('compact_files'))).toBe(true)
    expect(lanceTbl.safeSqlCommands.some((c) => c.includes('optimize_indices'))).toBe(true)

    // 3. Large-bucket simulation: 10,000 tiny objects in `a_massive_logs/` MUST NOT blind Space Lens or Lakehouse!
    const massiveBucket = 'massive-scale-bucket'
    await drv.createBucket(massiveBucket)
    // Seed 2,500 tiny logs in `a_massive_logs/` (more than 2 pages / quick per-folder budget 500)
    // and place Delta (_last_checkpoint), Iceberg (O(1) snapshot summary 120K files / 9.8TB), Lance, and huge files in `z_warehouse/`
    const logBuf = Buffer.from('{"lvl":"info"}')
    for (let i = 0; i < 1200; i++) {
      await drv.putObject(
        massiveBucket,
        `a_massive_logs/2026/01/log-${String(i).padStart(5, '0')}.json`,
        logBuf,
      )
    }
    await drv.putObject(massiveBucket, 'z_training/model-weights.bin', Buffer.alloc(64 * 1024))
    // Iceberg table with O(1) current-snapshot summary (0 files in data/ needed!)
    await drv.putObject(
      massiveBucket,
      'z_warehouse/huge_iceberg/metadata/v10.metadata.json',
      Buffer.from(
        JSON.stringify({
          'format-version': 2,
          'current-snapshot-id': 999,
          schemas: [
            { 'schema-id': 0, fields: [{ id: 1, name: 'id', type: 'long', required: true }] },
          ],
          snapshots: [
            {
              'snapshot-id': 999,
              'timestamp-ms': Date.parse('2026-12-25T10:00:00Z'),
              summary: {
                operation: 'append',
                'total-data-files': '120000',
                'total-files-size': '9800000000000',
                'total-records': '50000000000',
              },
            },
          ],
        }),
      ),
    )
    // Lance table tucked behind `a_massive_logs/`
    const zLanceManifest = encodeSampleLanceManifest({
      version: 5,
      writerLibrary: 'lance',
      writerVersion: '0.26.0',
      dataFormatVersion: '2.1',
      fields: [
        { id: 0, parentId: -1, name: 'id', logicalType: 'int64', nullable: false },
        {
          id: 1,
          parentId: -1,
          name: 'vec',
          logicalType: 'fixed_size_list:float:768',
          nullable: false,
        },
      ],
      fragments: [
        {
          id: 0,
          physicalRows: 1_000_000,
          files: [{ path: 'f0.lance', fields: [0, 1], sizeBytes: 256_000_000 }],
        },
      ],
    })
    await drv.putObject(
      massiveBucket,
      `z_warehouse/vecs.lance/_versions/${formatLanceV2ManifestName(5)}`,
      zLanceManifest,
    )

    // 3a. Stratified Space Lens sees BOTH `a_massive_logs/` AND `z_training/` AND `z_warehouse/`!
    const stratSpace = await analyzeBucketSpace(drv, massiveBucket, { mode: 'quick' })
    expect(stratSpace.coverage).toBe('stratified-sample')
    expect(stratSpace.truncated).toBe(true)
    expect(stratSpace.totalTopLevelFolders).toBe(3)
    expect(stratSpace.sampledFolders).toBe(3)
    const treemapNames = stratSpace.treemap.map((n) => n.name)
    expect(treemapNames).toContain('a_massive_logs')
    expect(treemapNames).toContain('z_training')
    expect(treemapNames).toContain('z_warehouse')
    expect(stratSpace.apiCost.listCalls).toBeLessThanOrEqual(15)

    // 3b. Bounded BFS Lakehouse discovers `z_warehouse/huge_iceberg` (O(1) 120K files / 9.8TB!) & `z_warehouse/vecs.lance`
    // without wasting LIST calls inside `a_massive_logs/`!
    const massiveLake = await inspectCloudLakehouseDetailed(drv, massiveBucket)
    expect(massiveLake.apiCost.listCalls).toBeLessThanOrEqual(20)
    const hugeIce = massiveLake.tables.find((t) => t.tableName === 'huge_iceberg')
    expect(hugeIce).toBeDefined()
    expect(hugeIce?.metricsSource).toBe('metadata-exact')
    expect(hugeIce?.activeDataFiles).toBe(120_000)
    expect(hugeIce?.activeBytes).toBe(9_800_000_000_000)
    const zLance = massiveLake.tables.find((t) => t.tableName === 'vecs.lance')
    expect(zLance?.format).toBe('lance')
    expect(zLance?.lanceStats?.logicalRows).toBe(1_000_000)

    // 4. Native Cloud Provider O(1) Bucket Stat overlay (simulating Aliyun OSS getBucketStat)
    const ossStatDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
      provider: 'oss' as const,
      async getBucketStat() {
        return {
          source: 'oss-bucket-stat',
          totalBytes: 50_000_000_000_000,
          totalBillableBytes: 50_500_000_000_000,
          objectCount: 100_000_000,
          multipartUploadCount: 7,
          storageClasses: [
            {
              storageClass: 'STANDARD',
              count: 80_000_000,
              bytes: 40_000_000_000_000,
              billableBytes: 40_000_000_000_000,
            },
            {
              storageClass: 'IA',
              count: 20_000_000,
              bytes: 10_000_000_000_000,
              billableBytes: 10_500_000_000_000,
            },
          ],
        }
      },
    })
    const ossStatReport = await analyzeBucketSpace(ossStatDriver, massiveBucket, { mode: 'quick' })
    expect(ossStatReport.coverage).toBe('provider-stat')
    expect(ossStatReport.scannedObjects).toBe(100_000_000)
    expect(ossStatReport.totalBytes).toBe(50_000_000_000_000)
    expect(ossStatReport.smallFileIaPenaltyBytes).toBe(500_000_000_000)
    expect(ossStatReport.hiddenWaste.incompleteMultipartCount).toBe(7)

    // 5. Offline 0-LIST Bucket Inventory (CSV.GZ manifest + Parquet file)
    const discovered = await discoverBucketInventories(drv, 'prod-datalake')
    expect(discovered.some((d) => d.manifestKey === '_inventory/prod-datalake/manifest.json')).toBe(
      true,
    )
    const invReport = await analyzeBucketInventory(
      drv,
      'prod-datalake',
      '_inventory/prod-datalake/manifest.json',
    )
    expect(invReport.coverage).toBe('inventory')
    expect(invReport.apiCost.listCalls).toBe(0)
    expect(invReport.apiCost.getCalls).toBe(2) // manifest.json + part-000.csv.gz
    expect(invReport.scannedObjects).toBe(8) // 10 rows minus 1 noncurrent + 1 delete marker
    expect(invReport.hiddenWaste.noncurrentVersionCount).toBe(1)
    expect(invReport.hiddenWaste.deleteMarkerCount).toBe(1)
    expect(invReport.treemap.some((n) => n.name === 'archive-cold')).toBe(true)

    // Direct Parquet Inventory file analysis (0 LIST!)
    const { parquetWriteBuffer } = await import('hyparquet-writer')
    const invParquetAb = parquetWriteBuffer({
      columnData: [
        {
          name: 'key',
          data: ['datasets/train-0.bin', 'datasets/train-1.bin', 'logs/tiny.txt'],
          type: 'STRING',
        },
        { name: 'size', data: [500_000_000n, 300_000_000n, 4096n], type: 'INT64' },
        { name: 'storage_class', data: ['STANDARD', 'STANDARD', 'STANDARD_IA'], type: 'STRING' },
        { name: 'is_latest', data: [true, true, true], type: 'BOOLEAN' },
        { name: 'is_delete_marker', data: [false, false, false], type: 'BOOLEAN' },
      ],
    })
    await drv.putObject(
      'prod-datalake',
      '_inventory/parquet-part-000.parquet',
      new Uint8Array(invParquetAb),
    )
    const pqInvReport = await analyzeBucketInventory(
      drv,
      'prod-datalake',
      '_inventory/parquet-part-000.parquet',
    )
    expect(pqInvReport.coverage).toBe('inventory')
    expect(pqInvReport.apiCost.listCalls).toBe(0)
    expect(pqInvReport.scannedObjects).toBe(3)
    expect(pqInvReport.totalBytes).toBe(800_004_096)

    // 6. HTTP API: TTL cache hit + force=1 bypass + /api/analytics/inventories + /api/analytics/inventory
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v585-'))
    const prevHome = process.env.SAGENT_HOME
    process.env.SAGENT_HOME = tmpHome
    const srv = await startWebServer({ cwd: tmpHome, port: 0, mode: 'safe', openBrowser: false })
    try {
      const headers = {
        authorization: `Bearer ${srv.token}`,
        'content-type': 'application/json',
      }
      const sp1 = (await (
        await fetch(`${srv.url}/api/analytics/space?conn=sandbox&bucket=prod-datalake&mode=quick`, {
          headers,
        })
      ).json()) as { cached?: boolean; discoveredInventories?: Array<{ manifestKey: string }> }
      expect(sp1.cached).toBe(false)
      expect(
        sp1.discoveredInventories?.some(
          (i) => i.manifestKey === '_inventory/prod-datalake/manifest.json',
        ),
      ).toBe(true)

      const sp2 = (await (
        await fetch(`${srv.url}/api/analytics/space?conn=sandbox&bucket=prod-datalake&mode=quick`, {
          headers,
        })
      ).json()) as { cached?: boolean }
      expect(sp2.cached).toBe(true)

      const spForce = (await (
        await fetch(
          `${srv.url}/api/analytics/space?conn=sandbox&bucket=prod-datalake&mode=quick&force=1`,
          { headers },
        )
      ).json()) as { cached?: boolean }
      expect(spForce.cached).toBe(false)

      const invListRes = (await (
        await fetch(`${srv.url}/api/analytics/inventories?conn=sandbox&bucket=prod-datalake`, {
          headers,
        })
      ).json()) as { inventories: Array<{ manifestKey: string }> }
      expect(invListRes.inventories.length).toBeGreaterThanOrEqual(1)

      const invApiRes = (await (
        await fetch(
          `${srv.url}/api/analytics/inventory?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('_inventory/prod-datalake/manifest.json')}`,
          { headers },
        )
      ).json()) as { coverage: string; apiCost: { listCalls: number }; scannedObjects: number }
      expect(invApiRes.coverage).toBe('inventory')
      expect(invApiRes.apiCost.listCalls).toBe(0)
      expect(invApiRes.scannedObjects).toBe(8)

      const lhRes = (await (
        await fetch(`${srv.url}/api/lakehouse/inspect?conn=sandbox&bucket=prod-datalake`, {
          headers,
        })
      ).json()) as { tables: Array<{ format: string }>; apiCost: { listCalls: number } }
      expect(lhRes.tables.some((t) => t.format === 'lance')).toBe(true)
      expect(lhRes.apiCost.listCalls).toBeGreaterThan(0)

      // 7. Adversarial audit P0/P1 regressions:
      // 7a. Invalid inventory manifest JSON returns HTTP 400 (and never triggers ERR_UNHANDLED_REJECTION)
      await drv.putObject('prod-datalake', '_inventory/bad-null.json', Buffer.from('null'))
      const badInvRes = await fetch(
        `${srv.url}/api/analytics/inventory?conn=sandbox&bucket=prod-datalake&key=${encodeURIComponent('_inventory/bad-null.json')}`,
        { headers },
      )
      expect(badInvRes.status).toBe(400)

      // 7b. Root-level `+` URL-encoded key & explicit header row matching fileSchema are handled cleanly
      await drv.putObject(
        'prod-datalake',
        '_inventory/plus-test.csv',
        Buffer.from(
          'Bucket,Key,Size,StorageClass\nprod-datalake,my+report.csv,2048,STANDARD\nprod-datalake,sub%2Ffile+2.bin,4096,IA\n',
        ),
      )
      await drv.putObject(
        'prod-datalake',
        '_inventory/plus-manifest.json',
        Buffer.from(
          JSON.stringify({
            fileFormat: 'CSV',
            fileSchema: 'Bucket, Key, Size, StorageClass',
            files: [{ key: '_inventory/plus-test.csv' }],
          }),
        ),
      )
      const plusInv = await analyzeBucketInventory(
        drv,
        'prod-datalake',
        '_inventory/plus-manifest.json',
      )
      expect(plusInv.scannedObjects).toBe(2)
      expect(plusInv.topLargestObjects.some((o) => o.key === 'my report.csv')).toBe(true)
      expect(plusInv.topLargestObjects.some((o) => o.key === 'sub/file 2.bin')).toBe(true)

      // 7c. Roaring Bitmap >4096 bitmap container round-trip & duplicate-key DoS rejection
      const bigSet = Array.from({ length: 4200 }, (_, i) => i * 2)
      const bigEncoded = encodeRoaringBitmap32(bigSet)
      const bigDecoded = decodeRoaringBitmap32(bigEncoded)
      expect(bigDecoded?.size).toBe(4200)
      expect(bigDecoded?.has(8398)).toBe(true)
      const dupKeyBuf = new Uint8Array(24)
      const dupView = new DataView(dupKeyBuf.buffer)
      dupView.setUint32(0, 12346, true) // ROARING_COOKIE_NO_RUN
      dupView.setUint32(4, 2, true) // 2 containers with same key 0 -> must reject!
      dupView.setUint16(8, 0, true)
      dupView.setUint16(10, 0, true)
      dupView.setUint16(12, 0, true)
      dupView.setUint16(14, 0, true)
      expect(decodeRoaringBitmap32(dupKeyBuf)).toBeNull()

      // 7d. Corrupt Lance manifest is isolated so healthy tables in the same bucket still return 200
      await drv.putObject(
        'prod-datalake',
        'warehouse/corrupt.lance/_versions/1.manifest',
        Buffer.from('not-a-valid-lance-manifest'),
      )
      const lhResAfterCorrupt = await fetch(
        `${srv.url}/api/lakehouse/inspect?conn=sandbox&bucket=prod-datalake&force=1`,
        { headers },
      )
      expect(lhResAfterCorrupt.status).toBe(200)
      const lhCorruptBody = (await lhResAfterCorrupt.json()) as {
        tables: Array<{ tableName: string; safeSqlCommands: string[] }>
      }
      const embTable = lhCorruptBody.tables.find((t) => t.tableName === 'embeddings.lance')
      expect(embTable).toBeDefined()
      expect(embTable!.safeSqlCommands[0]).toContain("python3 -c 'import lance")

      // 7e. Codex P1: Delta _last_checkpoint with >16 parts (not in checkpointGroups) never throws
      await drv.putObject(
        'prod-datalake',
        'warehouse/delta_many_parts/_delta_log/00000000000000000000.json',
        Buffer.from(
          `${JSON.stringify({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } })}\n${JSON.stringify({ add: { path: 'p0.parquet', size: 1024, modificationTime: 1700000000000 } })}\n`,
        ),
      )
      await drv.putObject(
        'prod-datalake',
        'warehouse/delta_many_parts/_delta_log/_last_checkpoint',
        Buffer.from(JSON.stringify({ version: 99, parts: 32 })),
      )
      const lhManyParts = await inspectCloudLakehouseDetailed(
        drv,
        'prod-datalake',
        'warehouse/delta_many_parts/',
      )
      expect(lhManyParts.tables.length).toBe(1)
      expect(lhManyParts.tables[0]?.activeDataFiles).toBe(1)

      // 7f. Codex P2: Space Lens samples folders discovered on page 2+ after root-only page 1
      const lateFolderDriver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        async listObjects(
          _bucket: string,
          opts?: { prefix?: string; delimiter?: string; cursor?: string },
        ) {
          if (opts?.prefix === 'late-folder/') {
            return {
              bucket: 'late-test',
              prefix: 'late-folder/',
              folders: [],
              objects: [
                {
                  key: 'late-folder/nested.parquet',
                  name: 'nested.parquet',
                  size: 4096,
                  isFolder: false,
                },
              ],
              truncated: false,
            }
          }
          if (!opts?.cursor) {
            return {
              bucket: 'late-test',
              prefix: '',
              folders: [],
              objects: [{ key: 'a-root.txt', name: 'a-root.txt', size: 100, isFolder: false }],
              truncated: true,
              nextCursor: 'p2',
            }
          }
          return {
            bucket: 'late-test',
            prefix: '',
            folders: [{ key: 'late-folder/', name: 'late-folder', size: 0, isFolder: true }],
            objects: [],
            truncated: false,
          }
        },
        async listObjectVersions() {
          return []
        },
        async listMultipartUploads() {
          return []
        },
      })
      const lateReport = await analyzeBucketSpace(lateFolderDriver, 'late-test', { mode: 'quick' })
      expect(lateReport.scannedObjects).toBe(2)
      expect(lateReport.totalBytes).toBe(4196)
      expect(lateReport.coverage).toBe('exact')
      expect(lateReport.treemap.some((n) => n.name === 'late-folder')).toBe(true)

      // 7g. Codex P2: direct headerless CSV with key literally named "size" is not mistaken for a header
      await drv.putObject(
        'prod-datalake',
        '_inventory/headerless-size-key.csv',
        Buffer.from(
          'prod-datalake,size,100,2026-01-01,STANDARD\nprod-datalake,another.bin,200,2026-01-01,STANDARD\n',
        ),
      )
      const headerlessSizeInv = await analyzeBucketInventory(
        drv,
        'prod-datalake',
        '_inventory/headerless-size-key.csv',
      )
      expect(headerlessSizeInv.scannedObjects).toBe(2)
      expect(headerlessSizeInv.totalBytes).toBe(300)

      // 7h. Codex P2: truncated V1 Lance table without latest_version_hint.json disables orphan flagging
      const v1Manifest = encodeSampleLanceManifest({
        version: 1,
        fields: [{ id: 0, parentId: -1, name: 'id', logicalType: 'int64', nullable: false }],
        fragments: [
          {
            id: 0,
            physicalRows: 10,
            files: [{ path: 'v1.lance', fields: [0], sizeBytes: 1024 }],
          },
        ],
      })
      const truncV1Driver = Object.assign(Object.create(Object.getPrototypeOf(drv)), drv, {
        async listObjects(_bucket: string, opts?: { prefix?: string }) {
          if (opts?.prefix === 'v1trunc/_versions/') {
            return {
              bucket: 'v1-test',
              prefix: 'v1trunc/_versions/',
              folders: [],
              objects: [
                {
                  key: 'v1trunc/_versions/1.manifest',
                  name: '1.manifest',
                  size: v1Manifest.byteLength,
                  isFolder: false,
                },
              ],
              truncated: true,
              nextCursor: 'more',
            }
          }
          if (opts?.prefix === 'v1trunc/data/') {
            return {
              bucket: 'v1-test',
              prefix: 'v1trunc/data/',
              folders: [],
              objects: [
                { key: 'v1trunc/data/v1.lance', name: 'v1.lance', size: 1024, isFolder: false },
                { key: 'v1trunc/data/v200.lance', name: 'v200.lance', size: 2048, isFolder: false },
              ],
              truncated: false,
            }
          }
          return {
            bucket: 'v1-test',
            prefix: opts?.prefix || '',
            folders: [],
            objects: [],
            truncated: false,
          }
        },
        async getObjectRange(_bucket: string, key: string, start: number, end: number) {
          if (key === 'v1trunc/_versions/1.manifest') {
            return v1Manifest.subarray(start, Math.min(v1Manifest.byteLength, end + 1))
          }
          throw new Error('NoSuchKey')
        },
      })
      const truncV1Res = await inspectCloudLanceTable(truncV1Driver, 'v1-test', 'v1trunc/')
      expect(truncV1Res).not.toBeNull()
      expect(truncV1Res!.orphanCandidates).toEqual([])
    } finally {
      clearDriverCache()
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
