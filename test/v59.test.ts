import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { extractActionCardsFromToolResult } from '../src/agent/cards.js'
import { buildSystemPrompt } from '../src/agent/prompt.js'
import { clearDriverCache, getSandboxDriver, resetSandboxDriver } from '../src/drivers/registry.js'
import type { ListPage, StorageDriver } from '../src/drivers/types.js'
import { analyzeBucketSpace } from '../src/engine/analytics.js'
import { analyzeBucketInventory, InventoryValidationError } from '../src/engine/inventory.js'
import { inspectCloudLakehouseTables } from '../src/engine/lakehouse.js'
import { encodeSampleLanceManifest, inspectCloudLanceTable } from '../src/engine/lance.js'
import { createMcpServer } from '../src/mcp-server.js'
import { PermissionGate } from '../src/safety/policy.js'
import { probeEnvironment } from '../src/state/files.js'
import { buildCoreTools } from '../src/tools/index.js'
import { startWebServer } from '../src/web/server.js'

function createMockDriver(overrides: Partial<StorageDriver>): StorageDriver {
  const base = getSandboxDriver()
  return {
    id: 'mock-v59',
    name: 'mock-v59',
    provider: 'aws',
    region: 'us-east-1',
    listBuckets: () => base.listBuckets(),
    createBucket: (b) => base.createBucket(b),
    listObjects: (b, o) => base.listObjects(b, o),
    statObject: (b, k) => base.statObject(b, k),
    getObjectRange: (b, k, s, e) => base.getObjectRange(b, k, s, e),
    getObjectStream: (b, k) => base.getObjectStream(b, k),
    putObject: (b, k, body, o) => base.putObject(b, k, body, o),
    deleteObjects: (b, items) => base.deleteObjects(b, items),
    copyObject: (sb, sk, db, dk, o) => base.copyObject(sb, sk, db, dk, o),
    getPresignedUrl: (b, k, e, m) => base.getPresignedUrl(b, k, e, m),
    listObjectVersions: (b, o) => base.listObjectVersions(b, o),
    listMultipartUploads: (b, m) => base.listMultipartUploads(b, m),
    setObjectTags: (b, k, t) => base.setObjectTags(b, k, t),
    getBucketGovernance: (b) => base.getBucketGovernance(b),
    putBucketPolicy: (b, p) => base.putBucketPolicy(b, p),
    putBucketPublicAccessBlock: (b, c) => base.putBucketPublicAccessBlock(b, c),
    putBucketCors: (b, r) => base.putBucketCors(b, r),
    putBucketLifecycle: (b, r) => base.putBucketLifecycle(b, r),
    putBucketEncryption: (b, c) => base.putBucketEncryption(b, c),
    deleteBucketEncryption: (b) => base.deleteBucketEncryption(b),
    putBucketVersioning: (b, e) => base.putBucketVersioning(b, e),
    putBucketReferer: (b, c) => base.putBucketReferer(b, c),
    abortMultipartUpload: (b, k, u) => base.abortMultipartUpload(b, k, u),
    testConnection: () => base.testConnection(),
    ...overrides,
  }
}

describe('v59.0.0 bug fixes & Agent-Native platform', () => {
  it('Bug #1 & #2: Space Lens sanitizes NaN params and paginates truncated root folder listings', async () => {
    const pages: Record<string, ListPage> = {
      root_p1: {
        bucket: 'big-bkt',
        prefix: '',
        folders: [{ key: 'dir_a/', name: 'dir_a', isFolder: true, size: 0 }],
        objects: [{ key: 'root.txt', name: 'root.txt', isFolder: false, size: 512 }],
        truncated: true,
        nextCursor: 'p2',
      },
      root_p2: {
        bucket: 'big-bkt',
        prefix: '',
        folders: [{ key: 'dir_b/', name: 'dir_b', isFolder: true, size: 0 }],
        objects: [],
        truncated: false,
      },
    }
    const drv = createMockDriver({
      async listObjects(bucket, opts) {
        if (opts?.delimiter === '/' && !opts.prefix) {
          return opts.cursor === 'p2' ? pages.root_p2! : pages.root_p1!
        }
        if (opts?.prefix === 'dir_a/') {
          return {
            bucket,
            prefix: 'dir_a/',
            folders: [],
            objects: [{ key: 'dir_a/1.bin', name: '1.bin', isFolder: false, size: 4096 }],
            truncated: false,
          }
        }
        if (opts?.prefix === 'dir_b/') {
          return {
            bucket,
            prefix: 'dir_b/',
            folders: [],
            objects: [{ key: 'dir_b/2.bin', name: '2.bin', isFolder: false, size: 8192 }],
            truncated: false,
          }
        }
        return { bucket, prefix: opts?.prefix || '', folders: [], objects: [], truncated: false }
      },
      async listObjectVersions() {
        return []
      },
      async listMultipartUploads() {
        return []
      },
      async getBucketGovernance(bucket) {
        return {
          bucket,
          versioning: 'Disabled',
          incompleteMultiparts: [],
          corsRules: [],
          lifecycleRules: [],
        }
      },
    })

    const rep = await analyzeBucketSpace(drv, 'big-bkt', {
      maxObjects: Number.NaN,
      versionsTimeoutMs: Number.NaN,
    })
    expect(rep.scannedObjects).toBe(3)
    expect(rep.totalBytes).toBe(512 + 4096 + 8192)
    const names = rep.treemap.map((t) => t.name)
    expect(names).toContain('dir_a')
    expect(names).toContain('dir_b')
  })

  it('Bug #3: Lance v2.2 ARROW:extension:name=lance.blob.v2 struct column is detected as blob', async () => {
    const manifest = Buffer.from(
      encodeSampleLanceManifest({
        version: 1,
        fields: [
          {
            id: 1,
            parentId: -1,
            name: 'image_blob',
            logicalType: 'struct',
            nullable: true,
            metadata: { 'ARROW:extension:name': 'lance.blob.v2' },
          },
          { id: 2, parentId: 1, name: 'position', logicalType: 'uint64', nullable: false },
          { id: 3, parentId: 1, name: 'size', logicalType: 'uint64', nullable: false },
        ],
        fragments: [
          {
            id: 0,
            physicalRows: 10,
            files: [
              { path: 'frag-0.lance', fields: [1, 2, 3], sizeBytes: 4096, major: 2, minor: 2 },
            ],
          },
        ],
      }),
    )
    const drv = createMockDriver({
      async listObjects(bucket, opts) {
        if (opts?.prefix === 'mm.lance/_versions/') {
          return {
            bucket,
            prefix: 'mm.lance/_versions/',
            folders: [],
            objects: [
              {
                key: 'mm.lance/_versions/1.manifest',
                name: '1.manifest',
                isFolder: false,
                size: manifest.length,
              },
            ],
            truncated: false,
          }
        }
        return { bucket, prefix: opts?.prefix || '', folders: [], objects: [], truncated: false }
      },
      async getObjectRange(_b, key, start, end) {
        if (key === 'mm.lance/_versions/1.manifest') {
          return manifest.subarray(start, Math.min(manifest.length, end + 1))
        }
        throw new Error('NoSuchKey')
      },
    })

    const tbl = await inspectCloudLanceTable(drv, 'ai-bkt', 'mm.lance/')
    expect(tbl).not.toBeNull()
    expect(tbl!.lanceStats?.blobColumns).toContain('image_blob')
    expect(tbl!.schema.find((f) => f.name === 'image_blob')?.type).toBe('blob')
  })

  it('Bug #4 & #12: Delta checkpoint preserves snapshots and escapes SQL backticks/quotes', async () => {
    // Minimal parquet-free test using JSON commit + checkpoint fallback AND special table name escaping
    const deltaCommit = `${JSON.stringify({
      commitInfo: { timestamp: 1735000000000, operation: 'WRITE' },
    })}\n${JSON.stringify({
      metaData: {
        schemaString: JSON.stringify({
          type: 'struct',
          fields: [{ name: 'id', type: 'long', nullable: false }],
        }),
        partitionColumns: [],
      },
    })}\n${JSON.stringify({
      add: { path: 'part-000.parquet', size: 1024, modificationTime: 1735000000000 },
    })}\n`

    const icebergMeta = JSON.stringify({
      'format-version': 2,
      'current-snapshot-id': 1,
      schemas: [{ 'schema-id': 0, fields: [{ id: 1, name: 'id', type: 'long', required: true }] }],
      snapshots: [
        {
          'snapshot-id': 1,
          'timestamp-ms': 1735000000000,
          summary: {
            operation: 'append',
            'total-data-files': '2',
            'total-files-size': '4096',
          },
        },
      ],
    })

    const drv = createMockDriver({
      async listObjects(bucket, opts) {
        const pfx = opts?.prefix || ''
        if (opts?.delimiter === '/' && !pfx) {
          return {
            bucket,
            prefix: '',
            folders: [
              { key: 'weird`tbl/', name: 'weird`tbl', isFolder: true, size: 0 },
              { key: "o'brien_ice/", name: "o'brien_ice", isFolder: true, size: 0 },
            ],
            objects: [],
            truncated: false,
          }
        }
        if (opts?.delimiter === '/' && pfx === 'weird`tbl/') {
          return {
            bucket,
            prefix: pfx,
            folders: [
              { key: 'weird`tbl/_delta_log/', name: '_delta_log', isFolder: true, size: 0 },
            ],
            objects: [],
            truncated: false,
          }
        }
        if (opts?.delimiter === '/' && pfx === "o'brien_ice/") {
          return {
            bucket,
            prefix: pfx,
            folders: [{ key: "o'brien_ice/metadata/", name: 'metadata', isFolder: true, size: 0 }],
            objects: [],
            truncated: false,
          }
        }
        if (pfx === 'weird`tbl/_delta_log/') {
          return {
            bucket,
            prefix: pfx,
            folders: [],
            objects: [
              {
                key: 'weird`tbl/_delta_log/00000000000000000000.json',
                name: '00000000000000000000.json',
                isFolder: false,
                size: deltaCommit.length,
              },
            ],
            truncated: false,
          }
        }
        if (pfx === "o'brien_ice/metadata/") {
          return {
            bucket,
            prefix: pfx,
            folders: [],
            objects: [
              {
                key: "o'brien_ice/metadata/v1.metadata.json",
                name: 'v1.metadata.json',
                isFolder: false,
                size: icebergMeta.length,
              },
            ],
            truncated: false,
          }
        }
        return { bucket, prefix: pfx, folders: [], objects: [], truncated: false }
      },
      async getObjectStream(_b, key) {
        if (key.endsWith('.json') && key.includes('_delta_log')) {
          const buf = Buffer.from(deltaCommit)
          return { stream: Readable.from([buf]), size: buf.length }
        }
        if (key.endsWith('v1.metadata.json')) {
          const buf = Buffer.from(icebergMeta)
          return { stream: Readable.from([buf]), size: buf.length }
        }
        throw new Error('NoSuchKey')
      },
      async getObjectRange(_b, key, start, end) {
        const src =
          key.endsWith('.json') && key.includes('_delta_log')
            ? Buffer.from(deltaCommit)
            : key.endsWith('v1.metadata.json')
              ? Buffer.from(icebergMeta)
              : null
        if (!src) throw new Error('NoSuchKey')
        return src.subarray(start, Math.min(src.length, end + 1))
      },
    })

    const tables = await inspectCloudLakehouseTables(drv, 'lh-bkt', '')
    const delta = tables.find((t) => t.format === 'delta')
    const ice = tables.find((t) => t.format === 'iceberg')
    expect(delta).toBeDefined()
    expect(delta!.safeSqlCommands[0]).toContain('weird``tbl')
    expect(ice).toBeDefined()
    expect(ice!.safeSqlCommands[0]).toContain("o''brien_ice")
  })

  it('Bugs #5, #6, #7, #8: Inventory sanitizes NaN, decodes subdir + keys, rejects .orc, and handles exact maxRows', async () => {
    const csv2 = [
      'Bucket,Key,Size,StorageClass',
      'my-bkt,sub/hello+world.parquet,2048,STANDARD',
      'my-bkt,sub/second+file.parquet,4096,STANDARD',
    ].join('\n')
    const makeCsvRows = (count: number) =>
      [
        'Bucket,Key,Size,StorageClass',
        ...Array.from({ length: count }, (_, i) => `my-bkt,p/f_${i}.bin,1024,STANDARD`),
      ].join('\n')
    const csv1000 = makeCsvRows(1000)
    const csv1001 = makeCsvRows(1001)
    const orcManifest = JSON.stringify({
      fileFormat: 'CSV',
      fileSchema: 'Bucket, Key, Size, StorageClass',
      files: [{ key: 'inv/part-0.orc' }],
    })

    const drv = createMockDriver({
      async getObjectRange(_b, key, start, end) {
        if (key === 'inv/orc-manifest.json') {
          const buf = Buffer.from(orcManifest, 'utf8')
          return buf.subarray(start, Math.min(buf.length, end + 1))
        }
        throw new Error('NoSuchKey')
      },
      async getObjectStream(_b, key) {
        const payload =
          key === 'inv/data.csv'
            ? csv2
            : key === 'inv/exact1000.csv'
              ? csv1000
              : key === 'inv/over1001.csv'
                ? csv1001
                : key === 'inv/orc-manifest.json'
                  ? orcManifest
                  : null
        if (!payload) throw new Error('NoSuchKey')
        const buf = Buffer.from(payload, 'utf8')
        return { stream: Readable.from([buf]), size: buf.length }
      },
    })

    // #5 NaN sanitization & #6 subdir '+' decoding
    const repNan = await analyzeBucketInventory(drv, 'my-bkt', 'inv/data.csv', {
      maxRows: Number.NaN,
      maxFiles: Number.NaN,
    })
    expect(repNan.scannedObjects).toBe(2)
    expect(repNan.topLargestObjects.map((o) => o.key)).toContain('sub/hello world.parquet')
    expect(repNan.topLargestObjects.map((o) => o.key)).toContain('sub/second file.parquet')

    // #8 exact maxRows=1000 with 1000 rows must NOT report truncated=true
    const repExact = await analyzeBucketInventory(drv, 'my-bkt', 'inv/exact1000.csv', {
      maxRows: 1000,
    })
    expect(repExact.scannedObjects).toBe(1000)
    expect(repExact.truncated).toBe(false)
    expect(repExact.inventorySource?.truncated).toBe(false)

    // #8 maxRows=1000 with 1001 rows MUST report truncated=true
    const repTrunc = await analyzeBucketInventory(drv, 'my-bkt', 'inv/over1001.csv', {
      maxRows: 1000,
    })
    expect(repTrunc.scannedObjects).toBe(1000)
    expect(repTrunc.truncated).toBe(true)

    // #7 direct .orc rejected & manifest-referenced .orc rejected
    await expect(analyzeBucketInventory(drv, 'my-bkt', 'inv/part-0.orc')).rejects.toBeInstanceOf(
      InventoryValidationError,
    )
    await expect(
      analyzeBucketInventory(drv, 'my-bkt', 'inv/orc-manifest.json'),
    ).rejects.toBeInstanceOf(InventoryValidationError)
  })

  it('Pillar 1 & 2: Unified Agent tools, Safe Fix + Rollback, Action Cards, MCP, SQL Assist, and Ephemeral Context', async () => {
    const prevHome = process.env.SAGENT_HOME
    const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-v59-'))
    process.env.SAGENT_HOME = tmpHome
    clearDriverCache()
    resetSandboxDriver()

    const srv = await startWebServer({ cwd: tmpHome, port: 0 })
    const authHeaders = {
      authorization: `Bearer ${srv.token}`,
      'content-type': 'application/json',
    }
    try {
      const mutations: Array<{ connectionId?: string; bucket?: string; kind: string }> = []
      const yoloTools = buildCoreTools({
        cwd: tmpHome,
        gate: new PermissionGate('yolo', tmpHome),
        onMutationApplied: (info) => mutations.push(info),
      })
      const planTools = buildCoreTools({
        cwd: tmpHome,
        gate: new PermissionGate('plan', tmpHome),
      })

      // 1. Unified inspect_storage: search + inventory_discover + lakehouse (with Lance) + presign
      const searchOut = JSON.parse(
        String(
          await yoloTools.inspect_storage!.execute!(
            {
              operation: 'search',
              target: 'prod-datalake',
              profile: 'sandbox',
              params: { query: 'parquet' },
            },
            { toolCallId: 'c1', messages: [] },
          ),
        ),
      )
      expect(searchOut.matchesCount).toBeGreaterThan(0)

      const invDisc = JSON.parse(
        String(
          await yoloTools.inspect_storage!.execute!(
            { operation: 'inventory_discover', target: 'prod-datalake', profile: 'sandbox' },
            { toolCallId: 'c2', messages: [] },
          ),
        ),
      )
      expect(invDisc.inventories.length).toBeGreaterThan(0)

      const lhOut = JSON.parse(
        String(
          await yoloTools.inspect_storage!.execute!(
            { operation: 'lakehouse', target: 'prod-datalake', profile: 'sandbox' },
            { toolCallId: 'c3', messages: [] },
          ),
        ),
      )
      expect(lhOut.tables.some((t: { format: string }) => t.format === 'lance')).toBe(true)
      const lhCards = extractActionCardsFromToolResult(
        'c3',
        'inspect_storage',
        { operation: 'lakehouse', target: 'prod-datalake', profile: 'sandbox' },
        lhOut,
      )
      expect(lhCards[0]?.kind).toBe('insight_summary')

      // 2. Unified propose_bucket_change with safe_fix_action on Sandbox:
      //    - preview-only works in plan mode
      //    - live apply is blocked in plan mode
      //    - live apply + rollback succeed in yolo mode & fire onMutationApplied
      const previewRes = JSON.parse(
        String(
          await planTools.propose_bucket_change!.execute!(
            {
              bucket: 'prod-datalake',
              profile: 'sandbox',
              safe_fix_action: 'enable_bpa',
              export_terraform_only: true,
            },
            { toolCallId: 'c4', messages: [] },
          ),
        ),
      )
      expect(previewRes.snapshotId).toBeTruthy()
      expect(previewRes.applied).toBe(false)

      // Verify GET /api/ops/snapshots/:id returns this snapshot
      const snapResp = await fetch(`${srv.url}/api/ops/snapshots/${previewRes.snapshotId}`, {
        headers: authHeaders,
      })
      expect(snapResp.status).toBe(200)
      const snapJson = (await snapResp.json()) as { snapshot: { id: string } }
      expect(snapJson.snapshot.id).toBe(previewRes.snapshotId)

      // Live apply blocked in plan mode
      await expect(
        planTools.propose_bucket_change!.execute!(
          { bucket: 'prod-datalake', profile: 'sandbox', safe_fix_action: 'enable_bpa' },
          { toolCallId: 'c5', messages: [] },
        ),
      ).rejects.toThrow()

      // Live apply + rollback in yolo mode
      const appliedRes = JSON.parse(
        String(
          await yoloTools.propose_bucket_change!.execute!(
            { bucket: 'prod-datalake', profile: 'sandbox', safe_fix_action: 'enable_bpa' },
            { toolCallId: 'c6', messages: [] },
          ),
        ),
      )
      expect(appliedRes.applied).toBe(true)
      expect(mutations.some((m) => m.kind === 'enable_bpa')).toBe(true)

      const rbRes = JSON.parse(
        String(
          await yoloTools.propose_bucket_change!.execute!(
            { profile: 'sandbox', rollback_snapshot_id: appliedRes.snapshotId },
            { toolCallId: 'c7', messages: [] },
          ),
        ),
      )
      expect(rbRes.status).toBe('rolled-back')
      expect(mutations.some((m) => m.kind === 'safe-fix-rollback')).toBe(true)

      // 3. execute_storage_action blocked in plan mode, works in yolo mode
      await expect(
        planTools.execute_storage_action!.execute!(
          {
            action: 'storage_class',
            profile: 'sandbox',
            bucket: 'prod-datalake',
            keys: ['reports/monthly_summary.csv'],
            storage_class: 'STANDARD_IA',
          },
          { toolCallId: 'c8', messages: [] },
        ),
      ).rejects.toThrow()

      const actRes = JSON.parse(
        String(
          await yoloTools.execute_storage_action!.execute!(
            {
              action: 'storage_class',
              profile: 'sandbox',
              bucket: 'prod-datalake',
              keys: ['reports/monthly_summary.csv'],
              storage_class: 'STANDARD_IA',
            },
            { toolCallId: 'c9', messages: [] },
          ),
        ),
      )
      expect(actRes.job?.id).toBeTruthy()
      const jobCards = extractActionCardsFromToolResult(
        'c9',
        'execute_storage_action',
        { action: 'storage_class' },
        actRes,
      )
      expect(jobCards[0]?.kind).toBe('transfer_job')

      // 4. Action Card extraction for SQL (including truncatedSource -> sourceTruncated), Mode-3 snap_ guard
      const sqlCards = extractActionCardsFromToolResult(
        'c_sql',
        'inspect_storage',
        {
          operation: 'sql_query',
          target: 'prod-datalake/reports/monthly_summary.csv',
          profile: 'sandbox',
          params: { sql: 'SELECT * FROM data LIMIT 5' },
        },
        {
          columns: ['month', 'usd'],
          rows: [{ month: '2026-01', usd: 120 }],
          totalMatched: 1,
          scannedRows: 12,
          truncatedSource: true,
        },
      )
      expect(sqlCards[0]?.kind).toBe('sql_result')
      if (sqlCards[0]?.kind === 'sql_result') {
        expect(sqlCards[0].sourceTruncated).toBe(true)
      }

      // Mode-3 raw snap_* IDs are now first-class unified snapshots on Action Cards
      const legacyCard = extractActionCardsFromToolResult(
        'c_m3',
        'propose_bucket_change',
        { bucket: 'prod-datalake', kind: 'policy' },
        { snapshotId: 'snap_prod-datalake_123', bucket: 'prod-datalake', ok: true, verified: true },
      )
      expect(legacyCard[0]?.kind).toBe('safe_fix')
      if (legacyCard[0]?.kind === 'safe_fix') {
        expect(legacyCard[0].snapshotId).toBe('snap_prod-datalake_123')
        expect(legacyCard[0].applied).toBe(true)
      }

      // 5. P0 #1: inspect_storage(presign) blocks PUT in read-only mode & returns uncorrupted GET URL
      await expect(
        planTools.inspect_storage!.execute!(
          {
            operation: 'presign',
            target: 'prod-datalake/events/dt=2026-12-25/part-00000.parquet',
            profile: 'sandbox',
            params: { method: 'PUT', expiresInSeconds: 604800 },
          },
          { toolCallId: 'c_p_put', messages: [] },
        ),
      ).rejects.toThrow(/GET only/i)

      const presignGet = JSON.parse(
        String(
          await planTools.inspect_storage!.execute!(
            {
              operation: 'presign',
              target: 'prod-datalake/events/dt=2026-12-25/part-00000.parquet',
              profile: 'sandbox',
              params: { expiresInSeconds: 999999 },
            },
            { toolCallId: 'c_p_get', messages: [] },
          ),
        ),
      )
      expect(presignGet.expiresInSeconds).toBe(86400)
      expect(presignGet.url).not.toContain('[REDACTED')

      // 6. P0 #2: execute_storage_action(undelete) refuses non-DeleteMarker versionIds
      await expect(
        yoloTools.execute_storage_action!.execute!(
          {
            action: 'undelete',
            profile: 'sandbox',
            bucket: 'prod-datalake',
            items: [
              {
                key: 'events/dt=2026-12-25/part-00000.parquet',
                deleteMarkerVersionId: 'not-a-real-delete-marker',
              },
            ],
          },
          { toolCallId: 'c_undel_bad', messages: [] },
        ),
      ).rejects.toThrow(/not a verified Delete Marker/i)

      // 7. P1 #3: POST /api/chat with steerOnly=true returns 409 when no active turn exists
      const steer409 = await fetch(`${srv.url}/api/chat`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          prompt: 'steer late',
          sessionId: 'nonexistent-turn',
          steerOnly: true,
        }),
      })
      expect(steer409.status).toBe(409)

      // 8. Ephemeral workbenchContext rendered cleanly in system prompt
      const sysPrompt = buildSystemPrompt({
        env: probeEnvironment(tmpHome),
        skills: [],
        globalMemory: '',
        projectContext: '',
        workbenchContext: '- active_connection: sandbox\n- active_bucket: prod-datalake',
        mode: 'default',
      })
      expect(sysPrompt).toContain('Active Workbench Focus')
      expect(sysPrompt).toContain('active_bucket: prod-datalake')

      // 9. P2 #7: POST /api/objects/sql-assist filters unsafe column names & parses CJK `前 10`
      const assistResp = await fetch(`${srv.url}/api/objects/sql-assist`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          conn: 'sandbox',
          bucket: 'prod-datalake',
          key: 'reports/monthly_summary.csv',
          instruction: '按 region 分组统计前 10',
          columns: ['__proto__', 'bad col; DROP TABLE x', 'region', 'cost_usd'],
        }),
      })
      expect(assistResp.status).toBe(200)
      const assistJson = (await assistResp.json()) as { sql: string; mode: string }
      expect(assistJson.sql).toMatch(/^SELECT\b/i)
      expect(assistJson.sql).toContain('GROUP BY region')
      expect(assistJson.sql).toContain('LIMIT 10')
      expect(assistJson.sql).not.toContain('__proto__')
      expect(assistJson.sql).not.toContain('DROP TABLE')

      // 10. MCP server initializes cleanly with upgraded multi-cloud engines
      const mcp = createMcpServer(tmpHome)
      expect(mcp).toBeDefined()
    } finally {
      clearDriverCache()
      await srv.close()
      if (prevHome === undefined) delete process.env.SAGENT_HOME
      else process.env.SAGENT_HOME = prevHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
