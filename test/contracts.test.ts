import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { extractActionCardsFromToolResult } from '../src/agent/cards.js'
import {
  AgentActionCardSchema,
  LakehouseInspectionResultSchema,
  ObjectSearchResponseSchema,
  SessionDetailResponseSchema,
  SpaceAnalyticsReportSchema,
  SqlAssistResponseSchema,
  SqlQueryResponseSchema,
} from '../src/contracts/api.js'
import { previewRollbackSafeFix } from '../src/engine/ops.js'
import { startWebServer } from '../src/web/server.js'

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walkFiles(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

describe('Layer 1: Cross-Boundary API & Action Card Contracts', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'sagent-contracts-'))
  const prevHome = process.env.SAGENT_HOME
  let srv: Awaited<ReturnType<typeof startWebServer>>

  beforeAll(async () => {
    process.env.SAGENT_HOME = tmpHome
    srv = await startWebServer({
      cwd: process.cwd(),
      mode: 2,
      port: 0,
      token: 'contract-test-token',
    })
  })

  afterAll(async () => {
    await srv.close()
    if (prevHome === undefined) delete process.env.SAGENT_HOME
    else process.env.SAGENT_HOME = prevHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const apiFetch = (path: string, init?: RequestInit) =>
    fetch(`${srv.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${srv.token}`,
        ...(init?.headers ?? {}),
      },
    })

  it('validates Space Lens, Lakehouse, Recursive Search, SQL Query, and SQL Assist responses against canonical Zod schemas', async () => {
    // 1. Space Analytics (quick & deep)
    const spaceRes = await apiFetch(
      '/api/analytics/space?conn=sandbox&bucket=prod-datalake&mode=quick',
    )
    expect(spaceRes.status).toBe(200)
    const spaceJson = await spaceRes.json()
    const parsedSpace = SpaceAnalyticsReportSchema.parse(spaceJson)
    expect(parsedSpace.scannedObjects).toBeGreaterThan(0)
    expect(parsedSpace.totalBytes).toBeGreaterThan(0)

    // 2. Lakehouse (Delta + Iceberg + Lance)
    const lhRes = await apiFetch('/api/lakehouse/inspect?conn=sandbox&bucket=prod-datalake')
    expect(lhRes.status).toBe(200)
    const lhJson = await lhRes.json()
    const parsedLh = LakehouseInspectionResultSchema.parse(lhJson)
    expect(parsedLh.tables.length).toBeGreaterThanOrEqual(3)
    expect(parsedLh.tables.map((t) => t.format)).toEqual(
      expect.arrayContaining(['delta', 'iceberg', 'lance']),
    )

    // 3. Recursive Search (uses `q`, returns `objects` + `scannedObjects` + `truncated`)
    const searchRes = await apiFetch(
      '/api/objects/search?conn=sandbox&bucket=prod-datalake&q=parquet',
    )
    expect(searchRes.status).toBe(200)
    const searchJson = await searchRes.json()
    const parsedSearch = ObjectSearchResponseSchema.parse(searchJson)
    expect(parsedSearch.objects.length).toBeGreaterThan(0)

    // 4. SQL Query on Parquet object
    const sqlRes = await apiFetch('/api/objects/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conn: 'sandbox',
        bucket: 'prod-datalake',
        key: 'events/dt=2026-12-25/part-00000.parquet',
        sql: 'SELECT * FROM data LIMIT 5',
      }),
    })
    expect(sqlRes.status).toBe(200)
    const parsedSql = SqlQueryResponseSchema.parse(await sqlRes.json())
    expect(parsedSql.columns.length).toBeGreaterThan(0)
    expect(parsedSql.rows.length).toBeGreaterThan(0)

    // 5. SQL Assist (heuristic fallback when no LLM configured)
    const assistRes = await apiFetch('/api/objects/sql-assist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conn: 'sandbox',
        bucket: 'prod-datalake',
        key: 'events/dt=2026-12-25/part-00000.parquet',
        instruction: 'top 10 rows',
        columns: parsedSql.columns,
        currentSql: 'SELECT * FROM data LIMIT 5',
      }),
    })
    expect(assistRes.status).toBe(200)
    const parsedAssist = SqlAssistResponseSchema.parse(await assistRes.json())
    expect(parsedAssist.sql.toUpperCase()).toContain('SELECT')
  })

  it('extractActionCardsFromToolResult validates against AgentActionCardSchema and honors connectionId + scannedObjects (Codex P2 #2 & #3)', () => {
    // Space Analytics with omitted profile -> MUST use out.connectionId and out.scannedObjects
    const spaceCards = extractActionCardsFromToolResult(
      'call_space_1',
      'inspect_storage',
      { operation: 'space_analytics', target: 's3://prod-datalake/events/' },
      {
        connectionId: 'prod-aws',
        bucket: 'prod-datalake',
        prefix: 'events/',
        totalBytes: 5 * 1024 * 1024 * 1024,
        scannedObjects: 42_500,
        truncated: true,
        smallObjectCount: 1200,
        estimatedMonthlyUsd: 14.25,
      },
    )
    expect(spaceCards).toHaveLength(1)
    const parsedSpaceCard = AgentActionCardSchema.parse(spaceCards[0])
    expect(parsedSpaceCard.kind).toBe('insight_summary')
    if (parsedSpaceCard.kind === 'insight_summary') {
      expect(parsedSpaceCard.connectionId).toBe('prod-aws')
      const objMetric = parsedSpaceCard.metrics.find(
        (m) => m.label === 'Sampled' || m.label === 'Objects',
      )
      expect(objMetric?.label).toBe('Sampled')
      expect(objMetric?.value).toBe((42_500).toLocaleString())
    }

    // Non-truncated Space Analytics uses label 'Objects'
    const exactSpaceCards = extractActionCardsFromToolResult(
      'call_space_2',
      'inspect_storage',
      { operation: 'space_analytics', target: 's3://prod-datalake/' },
      {
        connectionId: 'prod-oss',
        bucket: 'prod-datalake',
        prefix: '',
        totalBytes: 1024 * 1024,
        scannedObjects: 88,
        truncated: false,
        smallObjectCount: 0,
        estimatedMonthlyUsd: 0.002,
      },
    )
    const parsedExact = AgentActionCardSchema.parse(exactSpaceCards[0])
    if (parsedExact.kind === 'insight_summary') {
      expect(parsedExact.connectionId).toBe('prod-oss')
      expect(parsedExact.metrics.find((m) => m.label === 'Objects')?.value).toBe('88')
    }

    // Inventory analysis with params.key supplying manifest and whole-bucket out.prefix='' MUST preserve prefix: ''
    const invCards = extractActionCardsFromToolResult(
      'call_inv_1',
      'inspect_storage',
      {
        operation: 'inventory_analyze',
        target: 's3://prod-datalake',
        params: { key: 'inventory/manifest.json', inventoryBucket: 'central-inv-bucket' },
      },
      {
        connectionId: 'prod-aws',
        bucket: 'prod-datalake',
        prefix: '',
        inventorySource: {
          manifestKey: 'inventory/manifest.json',
          format: 'CSV',
          filesProcessed: 1,
          totalFiles: 1,
          rowsProcessed: 12,
          truncated: false,
        },
        totalBytes: 4096,
        scannedObjects: 12,
        truncated: false,
        smallObjectCount: 2,
        estimatedMonthlyUsd: 0.01,
      },
    )
    const parsedInv = AgentActionCardSchema.parse(invCards[0])
    expect(parsedInv.kind).toBe('insight_summary')
    if (parsedInv.kind === 'insight_summary') {
      expect(parsedInv.prefix).toBe('')
      expect(parsedInv.title).toBe('prod-datalake')
      expect(parsedInv.hasInventoryOption).toBe(true)
      expect(parsedInv.inventoryManifestKey).toBe('inventory/manifest.json')
      expect(parsedInv.inventoryBucket).toBe('central-inv-bucket')
    }

    // SQL query card uses resolved out.connectionId when profile omitted
    const sqlCards = extractActionCardsFromToolResult(
      'call_sql_1',
      'inspect_storage',
      {
        operation: 'sql_query',
        target: 's3://prod-datalake/a.parquet',
        params: { sql: 'SELECT id FROM data LIMIT 5' },
      },
      {
        connectionId: 'prod-r2',
        columns: ['id'],
        rows: [{ id: 1 }],
        totalMatched: 1,
        scannedRows: 10,
        truncatedSource: true,
      },
    )
    const parsedSqlCard = AgentActionCardSchema.parse(sqlCards[0])
    expect(parsedSqlCard.kind).toBe('sql_result')
    if (parsedSqlCard.kind === 'sql_result') {
      expect(parsedSqlCard.connectionId).toBe('prod-r2')
      expect(parsedSqlCard.sourceTruncated).toBe(true)
    }

    // Lakehouse card uses resolved out.connectionId
    const lhCards = extractActionCardsFromToolResult(
      'call_lh_1',
      'inspect_storage',
      { operation: 'lakehouse', target: 's3://prod-datalake/ml/' },
      {
        connectionId: 'prod-cos',
        tables: [
          {
            format: 'lance',
            smallFilesUnder32MiB: 4,
            orphanCandidates: [{ key: 'a', size: 10 }],
          },
        ],
      },
    )
    const parsedLhCard = AgentActionCardSchema.parse(lhCards[0])
    expect(parsedLhCard.kind).toBe('insight_summary')
    if (parsedLhCard.kind === 'insight_summary') {
      expect(parsedLhCard.connectionId).toBe('prod-cos')
    }

    // Rollback preview card preserves rollback flag + reverse diff + restoration HCL
    const rbCards = extractActionCardsFromToolResult(
      'call_rb_1',
      'propose_bucket_change',
      { rollback_snapshot_id: 'ops_snap_123', export_terraform_only: true },
      {
        snapshotId: 'ops_snap_123',
        connectionId: 'prod-aws',
        bucket: 'prod-datalake',
        status: 'rollback-preview',
        applied: false,
        title: 'Rollback: Enable BPA',
        diff: '- true\n+ false',
        terraformHcl: 'block_public_policy = false',
      },
    )
    const parsedRbCard = AgentActionCardSchema.parse(rbCards[0])
    expect(parsedRbCard.kind).toBe('safe_fix')
    if (parsedRbCard.kind === 'safe_fix') {
      expect(parsedRbCard.rollback).toBe(true)
      expect(parsedRbCard.applied).toBe(false)
      expect(parsedRbCard.diff).toBe('- true\n+ false')
      expect(parsedRbCard.terraformHcl).toBe('block_public_policy = false')
    }

    // previewRollbackSafeFix preserves full lifecycle filters & actions in restoration HCL
    const lcPreview = previewRollbackSafeFix({
      id: 'ops_lc_1',
      createdAt: '2026-12-28T00:00:00Z',
      connectionId: 'prod-aws',
      bucket: 'prod-datalake',
      actionId: 'fix_128kib_lifecycle',
      title: 'Add 128 KiB filter',
      previousState: [
        {
          id: 'tier-logs',
          status: 'Enabled',
          prefix: 'logs/',
          minObjectSizeBytes: 65536,
          transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
          expirationDays: 365,
          noncurrentExpirationDays: 90,
          abortIncompleteMultipartDays: 7,
        },
      ],
      proposedState: [],
      diff: '',
      terraformHcl: '',
      applied: true,
    })
    expect(lcPreview.terraformHcl).toContain('object_size_greater_than = 65536')
    expect(lcPreview.terraformHcl).toContain('storage_class = "STANDARD_IA"')
    expect(lcPreview.terraformHcl).toContain('days          = 30')
    expect(lcPreview.terraformHcl).toContain('expiration { days = 365 }')
    expect(lcPreview.terraformHcl).toContain('noncurrent_days = 90')
    expect(lcPreview.terraformHcl).toContain('days_after_initiation = 7')

    const corsPreview = previewRollbackSafeFix({
      id: 'ops_cors_1',
      createdAt: '2026-12-28T00:00:00Z',
      connectionId: 'prod-aws',
      bucket: 'prod-datalake',
      actionId: 'apply_cors_rule',
      title: 'Apply CORS rule',
      previousState: [
        {
          allowedOrigins: ['https://app.example.com'],
          allowedMethods: ['GET', 'PUT'],
          allowedHeaders: ['*'],
          exposeHeaders: ['ETag', 'x-amz-request-id'],
          maxAgeSeconds: 3600,
        },
      ],
      proposedState: [],
      diff: '',
      terraformHcl: '',
      applied: true,
    })
    expect(corsPreview.terraformHcl).toContain('expose_headers  = ["ETag","x-amz-request-id"]')

    const minimalCors = previewRollbackSafeFix({
      id: 'ops_cors_2',
      createdAt: '2026-12-28T00:00:00Z',
      connectionId: 'prod-aws',
      bucket: 'prod-datalake',
      actionId: 'apply_cors_rule',
      title: 'Apply CORS rule',
      previousState: [
        {
          allowedOrigins: ['https://app.example.com'],
          allowedMethods: ['GET'],
        },
      ],
      proposedState: [],
      diff: '',
      terraformHcl: '',
      applied: true,
    })
    expect(minimalCors.terraformHcl).not.toContain('allowed_headers')
    expect(minimalCors.terraformHcl).not.toContain('max_age_seconds')
  })

  it('enforces zero duplicate routes in server.ts and zero frontend/backend API path or payload key drift', () => {
    const serverSrc = readFileSync(join(process.cwd(), 'src/web/server.ts'), 'utf8')

    // 1. Detect duplicate exact (method + path) route handlers in src/web/server.ts
    const routePattern =
      /if\s*\(\s*req\.method\s*===\s*'([A-Z]+)'\s*&&\s*path\s*===\s*'(\/api\/[^']+)'\s*\)/g
    const seenRoutes = new Map<string, number>()
    for (const m of serverSrc.matchAll(routePattern)) {
      const key = `${m[1]} ${m[2]}`
      seenRoutes.set(key, (seenRoutes.get(key) ?? 0) + 1)
    }
    const duplicates = [...seenRoutes.entries()].filter(([, count]) => count > 1)
    expect(duplicates).toEqual([])

    // 2. Collect every registered API path in server.ts (exact, startsWith, regex match)
    const serverRoutes = new Set<string>()
    for (const m of serverSrc.matchAll(/path\s*===\s*'(\/api\/[^']+)'/g)) {
      serverRoutes.add(m[1]!)
    }
    for (const m of serverSrc.matchAll(/path\.startsWith\('(\/api\/[^']+)'\)/g)) {
      serverRoutes.add(`${m[1]}*`)
    }
    for (const m of serverSrc.matchAll(/path\.match\(\/\^(\\\/api\\\/[a-z0-9\\/_-]+)/gi)) {
      serverRoutes.add(`${m[1]!.replace(/\\\//g, '/')}*`)
    }
    for (const m of serverSrc.matchAll(/\/\^\\\/api\\\/([^\n]+)\/\.exec\(path\)/g)) {
      const body = m[1]!
      const altMatch = /^\(\?:([a-z0-9|_-]+)\)\\\//i.exec(body)
      if (altMatch) {
        for (const alt of altMatch[1]!.split('|')) {
          serverRoutes.add(`/api/${alt}/*`)
        }
      } else {
        const prefix = /^([a-z0-9\\/_-]+)/i.exec(body)?.[1]?.replace(/\\\//g, '/')
        if (prefix) serverRoutes.add(`/api/${prefix}*`)
      }
    }
    expect(serverRoutes.size).toBeGreaterThanOrEqual(30)

    const webFiles = walkFiles(join(process.cwd(), 'web/src'))
    const forbiddenLegacyPaths = [
      '/api/sql/query',
      '/api/ops/restore',
      '/api/objects/storage-class',
      '/api/ops/preview-fix',
    ]

    for (const file of webFiles) {
      const src = readFileSync(file, 'utf8')
      for (const bad of forbiddenLegacyPaths) {
        expect(src, `${file} must not call removed route ${bad}`).not.toContain(bad)
      }
      // Every literal /api/... call via fetch, apiJson, or xhr.open must resolve to a server route
      for (const m of src.matchAll(
        /(?:fetch|apiJson(?:<[^>]+>)?|xhr\.open\s*\(\s*'[A-Z]+'\s*,)\s*\(?\s*['"`](\/api\/[a-z0-9/_-]+)/gi,
      )) {
        const apiPath = m[1]!
        const matched =
          serverRoutes.has(apiPath) ||
          [...serverRoutes].some((r) => r.endsWith('*') && apiPath.startsWith(r.slice(0, -1)))
        expect(matched, `Frontend ${file} calls unregistered endpoint ${apiPath}`).toBe(true)
      }
    }

    // 3. Verify SessionDetailResponseSchema shape
    const sessionSchemaCheck = SessionDetailResponseSchema.safeParse({
      meta: {
        id: 's1',
        title: 'Test',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        cwd: '/tmp',
        model: 'test',
        mode: '2',
      },
      messages: [],
      cardsByCallId: {},
    })
    expect(sessionSchemaCheck.success).toBe(true)
  })
})
