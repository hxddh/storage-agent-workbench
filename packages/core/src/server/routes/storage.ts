/**
 * Modular Storage, Browser, SQL & Diagnostics RPC Routes
 * (`/v1/accounts*`, `/v1/browse/*`, `/v1/sql*`, `/v1/diagnose`, `/v1/ci/review`, `/v1/fleet/audit`).
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import {
  type AccessRequestContext,
  type AccessStateSnapshot,
  diagnoseLiveAccess,
  evaluateAccess,
} from '../../diagnose/access-graph.js'
import {
  analyzeCloudTrailEvents,
  type RawCloudTrailEvent,
  runLiveChangeForensics,
} from '../../diagnose/change-forensics.js'
import {
  type LifecyclePrefixStat,
  type LifecycleSimulationInput,
  simulateLifecycle,
  synthesizeLifecyclePolicy,
} from '../../diagnose/cost-sim.js'
import { renderFleetPostureMarkdown, runFleetPostureAudit } from '../../diagnose/fleet-audit.js'
import {
  formatIacReviewMarkdown,
  formatIacReviewSarif,
  reviewIacContent,
} from '../../diagnose/iac-review.js'
import { analyzeAccessLogAttribution } from '../../diagnose/log-attribution.js'
import { diagnosePresignedUrl, runNetProbe } from '../../diagnose/net-probe.js'
import {
  assertBucketInScope,
  assertMutationPolicy,
  assertPrefixInScope,
} from '../../security/scope.js'
import type { AccountInput } from '../../types.js'
import type { RouteContext } from './agent.js'
import { buildSigV4PresignedGetUrl, readJson, sendJson } from './helpers.js'

export async function handleStorageRoutes(ctx: RouteContext): Promise<boolean> {
  const { core, req, res, url, path, method } = ctx

  // Shift-Left IaC / PR Security & Cost Review
  if (path === '/v1/ci/review' && method === 'POST') {
    const body = (await readJson(req)) as {
      content?: string
      filename?: string
      format?: 'json' | 'md' | 'sarif'
    }
    if (!body.content?.trim()) {
      sendJson(res, 400, { error: 'content is required for /v1/ci/review.' })
      return true
    }
    const report = reviewIacContent(body.content, body.filename || 'input.tf')
    if (body.format === 'md') {
      sendJson(res, 200, { report, markdown: formatIacReviewMarkdown(report) })
    } else if (body.format === 'sarif') {
      sendJson(res, 200, { report, sarif: formatIacReviewSarif(report) })
    } else {
      sendJson(res, 200, {
        report,
        markdown: formatIacReviewMarkdown(report),
        sarif: formatIacReviewSarif(report),
      })
    }
    return true
  }

  // Accounts & Capability Probing
  if (path === '/v1/accounts' && method === 'GET') {
    sendJson(res, 200, { accounts: core.accounts.list() })
    return true
  }
  if (path === '/v1/accounts' && method === 'POST') {
    const body = (await readJson(req)) as AccountInput
    sendJson(res, 201, { account: core.accounts.save(body) })
    return true
  }
  const probeAcctMatch = /^\/v1\/accounts\/([^/]+)\/probe$/.exec(path)
  if (probeAcctMatch && method === 'POST') {
    sendJson(res, 200, {
      capabilities: await core.broker.probeCapabilities(decodeURIComponent(probeAcctMatch[1]!)),
    })
    return true
  }
  const acctMatch = /^\/v1\/accounts\/([^/]+)$/.exec(path)
  if (acctMatch && method === 'DELETE') {
    core.accounts.remove(decodeURIComponent(acctMatch[1]!))
    sendJson(res, 200, { deleted: true })
    return true
  }

  // DuckDB Analytical SQL & Export
  if (path === '/v1/sql' && method === 'POST') {
    const body = (await readJson(req)) as {
      sql: string
      mode?: 'sql' | 'bucket_listing'
      accountId?: string
      bucket?: string
      prefix?: string
      maxRows?: number
      memoryLimitMb?: number
      timeoutMs?: number
    }
    const resSql =
      body.mode === 'bucket_listing' && body.bucket
        ? await core.duckdb.queryObjectsListing({
            objects: (
              await core.broker.listObjectsParallel({
                accountId: body.accountId,
                bucket: body.bucket,
                prefix: body.prefix,
                sessionId: 'web-sql',
              })
            ).objects,
            sql: body.sql,
            sessionId: 'web-sql',
            maxRows: body.maxRows,
          })
        : await core.duckdb.query({
            sql: body.sql,
            accountId: body.accountId,
            sessionId: 'web-sql',
            maxRows: body.maxRows,
            memoryLimitMb: body.memoryLimitMb,
            timeoutMs: body.timeoutMs,
          })
    sendJson(res, 200, resSql)
    return true
  }
  if (path === '/v1/sql/export' && method === 'POST') {
    const body = (await readJson(req)) as {
      sql: string
      format?: 'csv' | 'jsonl'
      accountId?: string
      maxRows?: number
    }
    if (!body.sql?.trim()) {
      sendJson(res, 400, { error: 'sql is required.' })
      return true
    }
    sendJson(
      res,
      200,
      await core.duckdb.exportQuery({
        sql: body.sql,
        format: body.format === 'jsonl' ? 'jsonl' : 'csv',
        accountId: body.accountId,
        sessionId: 'web-sql-export',
        maxRows: body.maxRows,
      }),
    )
    return true
  }

  // Direct Deterministic Truth Engines
  if (path === '/v1/diagnose' && method === 'POST') {
    const body = (await readJson(req)) as Record<string, unknown>
    const kind = String(body.kind ?? '')
    if (kind === 'access_graph') {
      sendJson(
        res,
        200,
        evaluateAccess(body.request as AccessRequestContext, body.state as AccessStateSnapshot),
      )
      return true
    }
    if (kind === 'cost_sim') {
      sendJson(res, 200, simulateLifecycle(body.simulation as LifecycleSimulationInput))
      return true
    }
    if (kind === 'synthesize_lifecycle') {
      sendJson(
        res,
        200,
        synthesizeLifecyclePolicy(
          body as unknown as {
            bucket: string
            prefixes: LifecyclePrefixStat[]
            targetClass?: 'STANDARD_IA' | 'GLACIER_IR' | 'INTELLIGENT_TIERING'
            transitionDays?: number
            abortMultipartDays?: number
            noncurrentExpireDays?: number
          },
        ),
      )
      return true
    }
    if (kind === 'presigned_url') {
      sendJson(res, 200, diagnosePresignedUrl(String(body.url ?? '')))
      return true
    }
    if (kind === 'log_attribution') {
      sendJson(
        res,
        200,
        await analyzeAccessLogAttribution({
          duckdb: core.duckdb,
          filePathOrGlob: String(body.logPath ?? ''),
          accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
          sessionId: 'rpc-logs',
        }),
      )
      return true
    }
    if (kind === 'access_live') {
      if (!body.bucket) {
        sendJson(res, 400, { error: 'bucket is required for access_live.' })
        return true
      }
      sendJson(
        res,
        200,
        await diagnoseLiveAccess(core.broker, {
          accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
          bucket: String(body.bucket),
          key: typeof body.key === 'string' ? body.key : undefined,
          request: (body.request as Partial<AccessRequestContext>) ?? {},
          sessionId: 'rpc-access-live',
          actor: 'user',
        }),
      )
      return true
    }
    if (kind === 'change_forensics') {
      const result = Array.isArray(body.events)
        ? analyzeCloudTrailEvents(body.events as RawCloudTrailEvent[], {
            bucket: typeof body.bucket === 'string' ? body.bucket : undefined,
            lookbackHours: typeof body.lookbackHours === 'number' ? body.lookbackHours : undefined,
          })
        : await runLiveChangeForensics(core.broker, {
            accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
            bucket: typeof body.bucket === 'string' ? body.bucket : undefined,
            lookbackHours: typeof body.lookbackHours === 'number' ? body.lookbackHours : 24,
            sessionId: 'rpc-forensics',
            actor: 'user',
          })
      sendJson(res, 200, result)
      return true
    }
    if (kind === 'net_probe') {
      sendJson(
        res,
        200,
        await runNetProbe({
          url: String(body.url ?? ''),
          method: (body.method as 'HEAD' | 'GET' | 'OPTIONS') ?? 'HEAD',
          headers: body.headers as Record<string, string> | undefined,
        }),
      )
      return true
    }
    sendJson(res, 400, { error: `Unknown diagnose kind: ${kind}` })
    return true
  }

  // Fleet Posture Audit
  if (path === '/v1/fleet/audit' && method === 'POST') {
    const body = (await readJson(req)) as {
      accountIds?: string[]
      staleMultipartDays?: number
      saveMarkdown?: boolean
    }
    const report = await runFleetPostureAudit({
      broker: core.broker,
      nativeAdmin: core.nativeAdmin,
      accountIds: body.accountIds,
      staleMultipartDays: body.staleMultipartDays,
      sessionId: 'rpc-fleet',
    })
    const markdown = renderFleetPostureMarkdown(report)
    let savedPath: string | null = null
    if (body.saveMarkdown) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      savedPath = core.artifacts.write(`reports/fleet-posture-${stamp}.md`, markdown).path
    }
    sendJson(res, 200, { report, markdown, savedPath })
    return true
  }

  // Object Browser: Buckets, Objects, Preview/Parquet, Presign, Download, Upload, Diff
  if (path === '/v1/browse/buckets' && method === 'GET') {
    const accountId = url.searchParams.get('accountId') || undefined
    const out = (await core.broker.read({
      accountId,
      service: 's3',
      operation: 'ListBuckets',
      input: {},
      sessionId: 'rpc-browse',
      actor: 'user',
    })) as { Buckets?: Array<{ Name?: string; CreationDate?: string }> }
    sendJson(res, 200, { buckets: out.Buckets ?? [] })
    return true
  }
  if (path === '/v1/browse/objects' && method === 'GET') {
    const accountId = url.searchParams.get('accountId') || undefined
    const bucket = url.searchParams.get('bucket') || ''
    const prefix = url.searchParams.get('prefix') || ''
    const continuationToken = url.searchParams.get('token') || undefined
    const maxKeys = Math.min(Number(url.searchParams.get('maxKeys') ?? 200) || 200, 1000)
    if (!bucket) {
      sendJson(res, 400, { error: 'bucket query parameter is required.' })
      return true
    }
    const out = (await core.broker.read({
      accountId,
      service: 's3',
      operation: 'ListObjectsV2',
      input: {
        Bucket: bucket,
        ...(prefix ? { Prefix: prefix } : {}),
        Delimiter: '/',
        MaxKeys: maxKeys,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      },
      sessionId: 'rpc-browse',
      actor: 'user',
    })) as {
      CommonPrefixes?: Array<{ Prefix?: string }>
      Contents?: Array<{
        Key?: string
        Size?: number
        LastModified?: string
        StorageClass?: string
        ETag?: string
      }>
      NextContinuationToken?: string
      IsTruncated?: boolean
    }
    sendJson(res, 200, {
      bucket,
      prefix,
      folders: (out.CommonPrefixes ?? []).map((p) => p.Prefix ?? '').filter(Boolean),
      objects: (out.Contents ?? [])
        .filter((o) => o.Key && o.Key !== prefix)
        .map((o) => ({
          key: o.Key!,
          size: Number(o.Size ?? 0),
          lastModified: o.LastModified ?? null,
          storageClass: o.StorageClass ?? 'STANDARD',
          etag: o.ETag ?? null,
        })),
      nextToken: out.NextContinuationToken ?? null,
      truncated: Boolean(out.IsTruncated),
    })
    return true
  }
  if (path === '/v1/browse/object' && method === 'GET') {
    const accountId = url.searchParams.get('accountId') || undefined
    const bucket = url.searchParams.get('bucket') || ''
    const key = url.searchParams.get('key') || ''
    const preview = url.searchParams.get('preview') !== '0'
    if (!bucket || !key) {
      sendJson(res, 400, { error: 'bucket and key query parameters are required.' })
      return true
    }
    const acct = core.accounts.resolve(accountId)
    assertBucketInScope(acct.scope, bucket)
    assertPrefixInScope(acct.scope, key)
    const [head, acl, versions] = await Promise.all([
      core.broker
        .read({
          accountId: acct.id,
          service: 's3',
          operation: 'HeadObject',
          input: { Bucket: bucket, Key: key },
          sessionId: 'rpc-browse',
          actor: 'user',
        })
        .catch(() => null),
      core.broker
        .read({
          accountId: acct.id,
          service: 's3',
          operation: 'GetObjectAcl',
          input: { Bucket: bucket, Key: key },
          sessionId: 'rpc-browse',
          actor: 'user',
        })
        .catch(() => null),
      core.broker
        .read({
          accountId: acct.id,
          service: 's3',
          operation: 'ListObjectVersions',
          input: { Bucket: bucket, Prefix: key, MaxKeys: 25 },
          sessionId: 'rpc-browse',
          actor: 'user',
        })
        .catch(() => null),
    ])

    let parquetPreview: {
      columns: string[]
      rows: Record<string, unknown>[]
      rowCount: number
    } | null = null
    let textPreview: string | null = null
    if (preview) {
      const lower = key.toLowerCase()
      const s3 = core.accounts.s3Client(acct)
      if (lower.endsWith('.parquet')) {
        try {
          const objRes = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
          const bytes = objRes.Body
            ? Buffer.from(await objRes.Body.transformToByteArray())
            : Buffer.alloc(0)
          if (bytes.length > 0 && bytes.length <= 16 * 1024 * 1024) {
            const tmpDir = mkdtempSync(join(core.artifacts.sessionsDir, 'browse-pq-'))
            try {
              const tmpFile = join(tmpDir, 'preview.parquet')
              writeFileSync(tmpFile, bytes)
              const q = await core.duckdb.query({
                sql: `SELECT * FROM read_parquet('${tmpFile.replace(/'/g, "''")}') LIMIT 25`,
                sessionId: 'rpc-browse',
              })
              parquetPreview = { columns: q.columns, rows: q.rows, rowCount: q.rowCount }
            } finally {
              rmSync(tmpDir, { recursive: true, force: true })
            }
          }
        } catch {
          // ignore preview errors
        }
      } else if (/\.(json|jsonl|ndjson|csv|tsv|txt|log|md|yaml|yml|xml|sql|tf|hcl)$/.test(lower)) {
        try {
          const objRes = await s3.send(
            new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-131071' }),
          )
          const bytes = objRes.Body
            ? Buffer.from(await objRes.Body.transformToByteArray())
            : Buffer.alloc(0)
          textPreview = bytes.toString('utf8')
        } catch {
          // ignore preview errors
        }
      }
    }
    sendJson(res, 200, { bucket, key, head, acl, versions, parquetPreview, textPreview })
    return true
  }
  if (path === '/v1/browse/presign' && method === 'POST') {
    const body = (await readJson(req)) as {
      accountId?: string
      bucket?: string
      key?: string
      expiresInSeconds?: number
    }
    if (!body.bucket || !body.key) {
      sendJson(res, 400, { error: 'bucket and key are required.' })
      return true
    }
    const acct = core.accounts.resolve(body.accountId)
    assertBucketInScope(acct.scope, body.bucket)
    assertPrefixInScope(acct.scope, body.key)
    const keys = await core.accounts.resolveEffectiveKeys(acct, false)
    if (!keys) {
      sendJson(res, 400, {
        error: `Account "${acct.name}" does not have S3 signing keys available for SigV4 presigning.`,
      })
      return true
    }
    const expiresIn = Math.max(30, Math.min(Number(body.expiresInSeconds ?? 300), 3600))
    const signedUrl = buildSigV4PresignedGetUrl({
      endpoint: acct.endpoint || undefined,
      region: acct.region || 'us-east-1',
      forcePathStyle: acct.forcePathStyle,
      bucket: body.bucket,
      key: body.key,
      accessKeyId: keys.accessKeyId,
      secretAccessKey: keys.secretAccessKey,
      sessionToken: keys.sessionToken,
      expiresIn,
    })
    core.audit.record({
      sessionId: 'rpc-browse',
      accountId: acct.id,
      risk: 'L1',
      actor: 'user',
      action: 's3:PresignGetObject',
      target: `s3://${body.bucket}/${body.key}`,
      outcome: 'ok',
      detail: `expiresIn=${expiresIn}s`,
    })
    sendJson(res, 200, {
      url: signedUrl,
      expiresInSeconds: expiresIn,
      diagnosis: diagnosePresignedUrl(signedUrl),
    })
    return true
  }
  if (path === '/v1/browse/download' && method === 'GET') {
    const accountId = url.searchParams.get('accountId') || undefined
    const bucket = url.searchParams.get('bucket') || ''
    const key = url.searchParams.get('key') || ''
    const versionId = url.searchParams.get('versionId') || undefined
    if (!bucket || !key) {
      sendJson(res, 400, { error: 'bucket and key are required.' })
      return true
    }
    const acct = core.accounts.resolve(accountId)
    assertBucketInScope(acct.scope, bucket)
    assertPrefixInScope(acct.scope, key)
    const s3 = core.accounts.s3Client(acct)
    const obj = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(versionId ? { VersionId: versionId } : {}),
      }),
    )
    const bytes = obj.Body ? Buffer.from(await obj.Body.transformToByteArray()) : Buffer.alloc(0)
    core.audit.record({
      sessionId: 'rpc-browse',
      accountId: acct.id,
      risk: 'L0',
      actor: 'user',
      action: 's3:DownloadObject',
      target: `s3://${bucket}/${key}`,
      outcome: 'ok',
      detail: `${bytes.length} bytes`,
    })
    const safeName = (key.split('/').pop() || 'object.bin').replace(/[^a-zA-Z0-9._-]/g, '_')
    res.writeHead(200, {
      'content-type': obj.ContentType || 'application/octet-stream',
      'content-length': String(bytes.length),
      'content-disposition': `attachment; filename="${safeName}"`,
      ...(obj.ETag ? { etag: obj.ETag } : {}),
    })
    res.end(bytes)
    return true
  }
  if (path === '/v1/browse/upload' && method === 'POST') {
    const body = (await readJson(req, 35_000_000)) as {
      accountId?: string
      bucket?: string
      key?: string
      contentBase64?: string
      contentText?: string
      contentType?: string
    }
    if (!body.bucket || !body.key) {
      sendJson(res, 400, { error: 'bucket and key are required.' })
      return true
    }
    const acct = core.accounts.resolve(body.accountId)
    assertBucketInScope(acct.scope, body.bucket)
    assertPrefixInScope(acct.scope, body.key)
    assertMutationPolicy(acct.env, acct.allowDataPlaneJobs, 'L3', acct.name)
    const buf =
      typeof body.contentBase64 === 'string'
        ? Buffer.from(body.contentBase64, 'base64')
        : Buffer.from(body.contentText ?? '', 'utf8')
    if (buf.length > 25 * 1024 * 1024) {
      sendJson(res, 413, { error: 'Upload exceeds 25 MiB RPC interactive limit.' })
      return true
    }
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const s3 = core.accounts.s3Client(acct, undefined, true)
    const putRes = await s3.send(
      new PutObjectCommand({
        Bucket: body.bucket,
        Key: body.key,
        Body: buf,
        ContentType: body.contentType || 'application/octet-stream',
      }),
    )
    core.audit.record({
      sessionId: 'rpc-browse',
      accountId: acct.id,
      risk: 'L3',
      actor: 'user',
      action: 's3:PutObject',
      target: `s3://${body.bucket}/${body.key}`,
      outcome: 'ok',
      detail: `${buf.length} bytes sha256=${sha256.slice(0, 16)}`,
    })
    sendJson(res, 201, {
      uploaded: true,
      bucket: body.bucket,
      key: body.key,
      size: buf.length,
      sha256,
      etag: putRes.ETag ?? null,
      versionId: putRes.VersionId ?? null,
    })
    return true
  }
  if (path === '/v1/browse/diff' && method === 'POST') {
    const body = (await readJson(req)) as {
      accountId?: string
      bucket?: string
      leftKey?: string
      leftVersionId?: string
      rightKey?: string
      rightVersionId?: string
    }
    if (!body.bucket || !body.leftKey || !body.rightKey) {
      sendJson(res, 400, { error: 'bucket, leftKey, and rightKey are required.' })
      return true
    }
    const acct = core.accounts.resolve(body.accountId)
    assertBucketInScope(acct.scope, body.bucket)
    assertPrefixInScope(acct.scope, body.leftKey)
    assertPrefixInScope(acct.scope, body.rightKey)
    const s3 = core.accounts.s3Client(acct)
    const fetchBytes = async (key: string, versionId?: string) => {
      const r = await s3.send(
        new GetObjectCommand({
          Bucket: body.bucket!,
          Key: key,
          ...(versionId ? { VersionId: versionId } : {}),
        }),
      )
      return r.Body ? Buffer.from(await r.Body.transformToByteArray()) : Buffer.alloc(0)
    }
    const [leftBuf, rightBuf] = await Promise.all([
      fetchBytes(body.leftKey, body.leftVersionId),
      fetchBytes(body.rightKey, body.rightVersionId),
    ])
    const leftSha = createHash('sha256').update(leftBuf).digest('hex')
    const rightSha = createHash('sha256').update(rightBuf).digest('hex')
    const isParquet =
      body.leftKey.toLowerCase().endsWith('.parquet') &&
      body.rightKey.toLowerCase().endsWith('.parquet')
    if (isParquet) {
      const tmpDir = mkdtempSync(join(core.artifacts.sessionsDir, 'pq-diff-'))
      try {
        const lf = join(tmpDir, 'left.parquet')
        const rf = join(tmpDir, 'right.parquet')
        writeFileSync(lf, leftBuf)
        writeFileSync(rf, rightBuf)
        const [lSchema, rSchema] = await Promise.all([
          core.duckdb.query({
            sql: `SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('${lf.replace(/'/g, "''")}'))`,
            sessionId: 'rpc-diff',
          }),
          core.duckdb.query({
            sql: `SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('${rf.replace(/'/g, "''")}'))`,
            sessionId: 'rpc-diff',
          }),
        ])
        const lMap = new Map(
          lSchema.rows.map((r) => [String(r.column_name), String(r.column_type)]),
        )
        const rMap = new Map(
          rSchema.rows.map((r) => [String(r.column_name), String(r.column_type)]),
        )
        sendJson(res, 200, {
          mode: 'parquet_schema',
          identical: leftSha === rightSha,
          leftSha,
          rightSha,
          added: [...rMap.entries()]
            .filter(([k]) => !lMap.has(k))
            .map(([name, type]) => ({ name, type })),
          removed: [...lMap.entries()]
            .filter(([k]) => !rMap.has(k))
            .map(([name, type]) => ({ name, type })),
          changed: [...lMap.entries()]
            .filter(([k, t]) => rMap.has(k) && rMap.get(k) !== t)
            .map(([name, beforeType]) => ({ name, beforeType, afterType: rMap.get(name)! })),
        })
        return true
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    }
    const leftLines = leftBuf.subarray(0, 128_000).toString('utf8').split(/\r?\n/)
    const rightLines = rightBuf.subarray(0, 128_000).toString('utf8').split(/\r?\n/)
    const diffLines: Array<{ type: 'same' | 'add' | 'del'; line: number; text: string }> = []
    const maxLen = Math.min(Math.max(leftLines.length, rightLines.length), 400)
    for (let i = 0; i < maxLen; i++) {
      const l = leftLines[i]
      const r = rightLines[i]
      if (l === r) diffLines.push({ type: 'same', line: i + 1, text: l ?? '' })
      else {
        if (l !== undefined) diffLines.push({ type: 'del', line: i + 1, text: l })
        if (r !== undefined) diffLines.push({ type: 'add', line: i + 1, text: r })
      }
    }
    sendJson(res, 200, {
      mode: 'text',
      identical: leftSha === rightSha,
      leftSha,
      rightSha,
      leftBytes: leftBuf.length,
      rightBytes: rightBuf.length,
      hunks: diffLines.filter((d) => d.type !== 'same').slice(0, 200),
      previewLines: diffLines.slice(0, 200),
    })
    return true
  }

  return false
}
