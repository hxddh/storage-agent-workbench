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
import { describe, expect, it } from 'vitest'
import { CosStorageDriver } from '../src/drivers/cos.js'
import { serializeOssLifecycleRules } from '../src/drivers/oss.js'
import {
  clearDriverCache,
  getDriver,
  getSandboxDriver,
  resetSandboxDriver,
} from '../src/drivers/registry.js'
import { serializeS3LifecycleRule } from '../src/drivers/s3.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { inspectCloudLakehouseTables } from '../src/engine/lakehouse.js'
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
import { readUserConfig, writeUserConfig } from '../src/state/files.js'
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
})
