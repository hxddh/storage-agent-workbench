/**
 * Embedded DuckDB analytical engine for zero-copy object storage analytics.
 *
 * Capabilities:
 * - Directly queries local or remote S3/S3-compatible Parquet, CSV, TSV, JSONL,
 *   Gzip files, S3 Inventory manifests, CloudTrail JSON, and S3 Server Access Logs.
 * - Enforces strict read-only SQL (blocks ATTACH, COPY TO, INSTALL, LOAD, multi-statement,
 *   and file paths outside allowed workspace/data directories).
 * - Enforces account bucket & prefix scope on every `s3://` URI inside the SQL query
 *   BEFORE configuring DuckDB's transient in-memory S3 secret.
 * - Redacts every returned string cell before returning rows to the agent.
 */
import { resolve, sep } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { redactValue } from '../security/redact.js'
import { assertBucketInScope, assertPrefixInScope, SecurityPolicyError } from '../security/scope.js'
import type { CapabilityBroker, ListObjectsItem } from '../storage/broker.js'
import type { AccountRecord } from '../types.js'

const FORBIDDEN_SQL_RE =
  /\b(ATTACH|DETACH|COPY|INSTALL|LOAD|EXPORT|IMPORT|PRAGMA\s+database_list|SET\s+allow_|CREATE\s+SECRET|DROP\s+SECRET|CALL\s+pragma_)/i

const READ_SQL_START_RE = /^\s*(?:SELECT|WITH|DESCRIBE|SUMMARIZE|SHOW|EXPLAIN)\b/i

const S3_URI_RE = /s3a?:\/\/([^/'",\s]+)\/([^'",\s]*)/gi
const GCS_URI_RE = /gs:\/\/([^/'",\s]+)\/([^'",\s]*)/gi
const AZ_URI_RE = /az:\/\/([^/'",\s]+)\/([^'",\s]*)/gi

export interface SqlQueryResult {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
  elapsedMs: number
}

/** Validate a user/agent SQL query is strictly single-statement read-only. */
export function assertReadOnlySql(sql: string): void {
  const trimmed = sql.trim().replace(/;+\s*$/, '')
  if (!trimmed) throw new SecurityPolicyError('EMPTY_SQL', 'SQL query is empty.')
  // Reject multiple statements (naive quote-aware semicolon check)
  if (hasUnquotedSemicolon(trimmed)) {
    throw new SecurityPolicyError('MULTI_STATEMENT_SQL', 'Only a single SQL statement is allowed.')
  }
  if (!READ_SQL_START_RE.test(trimmed)) {
    throw new SecurityPolicyError(
      'NON_READ_SQL',
      'Only read-only SELECT / WITH / DESCRIBE / SUMMARIZE / SHOW / EXPLAIN queries are allowed.',
    )
  }
  if (FORBIDDEN_SQL_RE.test(trimmed)) {
    throw new SecurityPolicyError(
      'FORBIDDEN_SQL_KEYWORD',
      'SQL statement contains a disallowed administrative or external-access keyword.',
    )
  }
}

/** Extract and scope-check all `s3://`, `gs://`, and `az://` URIs referenced in a SQL string. */
export function assertSqlS3Scope(sql: string, account: AccountRecord): string[] {
  const buckets: string[] = []
  for (const re of [S3_URI_RE, GCS_URI_RE, AZ_URI_RE]) {
    re.lastIndex = 0
    for (const match of sql.matchAll(re)) {
      const bucket = match[1] ?? ''
      const key = match[2] ?? ''
      assertBucketInScope(account.scope, bucket)
      if (key) assertPrefixInScope(account.scope, key)
      buckets.push(bucket)
    }
    re.lastIndex = 0
  }
  return buckets
}

/** Validate any local file path literals inside SQL stay within allowed root directories. */
export function assertSqlLocalPaths(sql: string, allowedRoots: string[]): void {
  const checkPath = (raw: string) => {
    if (/^(?:s3a?|gs|az):\/\//i.test(raw)) return
    if (/^https?:\/\//i.test(raw)) {
      throw new SecurityPolicyError(
        'DIRECT_HTTP_IN_SQL_BLOCKED',
        'Direct http(s) URLs in SQL are blocked; use s3://, gs://, az:// URIs or local workspace files.',
      )
    }
    const resolved = resolve(raw)
    const ok = allowedRoots.some((root) => {
      const r = resolve(root)
      return resolved === r || resolved.startsWith(r + sep)
    })
    if (!ok) {
      throw new SecurityPolicyError(
        'SQL_PATH_OUTSIDE_WORKSPACE',
        `Local path "${raw}" in SQL is outside the allowed workspace/data directories.`,
      )
    }
  }

  const singleRe =
    /\b(?:read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_ndjson|read_text|parquet_metadata|parquet_schema|parquet_file_metadata)\s*\(\s*'([^']+)'/gi
  for (const match of sql.matchAll(singleRe)) {
    checkPath(match[1] ?? '')
  }

  const arrayRe =
    /\b(?:read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_ndjson|read_text|parquet_metadata|parquet_schema|parquet_file_metadata)\s*\(\s*\[([^\]]+)\]/gi
  for (const match of sql.matchAll(arrayRe)) {
    const inner = match[1] ?? ''
    for (const lit of inner.matchAll(/'([^']+)'/g)) {
      checkPath(lit[1] ?? '')
    }
  }
}

export class DuckDbEngine {
  private instance: DuckDBInstance | null = null

  constructor(
    private readonly broker: CapabilityBroker,
    private readonly allowedLocalRoots: string[],
  ) {}

  private async getInstance(): Promise<DuckDBInstance> {
    if (!this.instance) {
      this.instance = await DuckDBInstance.create(':memory:')
    }
    return this.instance
  }

  /**
   * Run a read-only analytical SQL query over local workspace files, registered tables,
   * or remote multi-cloud URIs (`s3://`, `gs://`, `az://`) with memory, thread & timeout guards.
   */
  async query(params: {
    sql: string
    accountId?: string
    sessionId: string
    maxRows?: number
    memoryLimitMb?: number
    threads?: number
    timeoutMs?: number
    inMemoryTables?: Record<string, Record<string, unknown>[]>
  }): Promise<SqlQueryResult> {
    const started = Date.now()
    const cleanSql = params.sql.trim().replace(/;+\s*$/, '')
    assertReadOnlySql(cleanSql)
    assertSqlLocalPaths(cleanSql, this.allowedLocalRoots)

    const touchesS3 = S3_URI_RE.test(cleanSql)
    S3_URI_RE.lastIndex = 0
    const touchesGcs = GCS_URI_RE.test(cleanSql)
    GCS_URI_RE.lastIndex = 0
    const touchesAz = AZ_URI_RE.test(cleanSql)
    AZ_URI_RE.lastIndex = 0
    const touchesRemote = touchesS3 || touchesGcs || touchesAz

    let account: AccountRecord | undefined
    if (touchesRemote) {
      account = this.broker.registry.resolve(params.accountId)
      assertSqlS3Scope(cleanSql, account)
    }

    const db = await this.getInstance()
    const conn = await db.connect()

    const memMb = Math.max(64, Math.min(params.memoryLimitMb ?? 512, 4096))
    const threads = Math.max(1, Math.min(params.threads ?? 4, 16))
    const timeoutMs = Math.max(500, Math.min(params.timeoutMs ?? 30_000, 180_000))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        ;(conn as unknown as { interrupt?: () => void }).interrupt?.()
      } catch {
        // best-effort interrupt
      }
    }, timeoutMs)

    try {
      // Resource guardrails: prevent runaway SQL queries from OOMing the daemon
      await conn.run(`SET memory_limit = '${memMb}MB';`)
      await conn.run(`SET threads = ${threads};`)

      // Load any transient in-memory tables (e.g. parallel object listing results)
      if (params.inMemoryTables) {
        for (const [tableName, items] of Object.entries(params.inMemoryTables)) {
          await loadJsonRowsTable(conn, tableName, items)
        }
      }

      // Configure transient cloud credentials in memory for this connection ONLY
      if (touchesS3 && account) {
        const creds = await this.broker.registry.resolveEffectiveKeys(account, false)
        await conn.run('INSTALL httpfs; LOAD httpfs;')
        if (creds) {
          const endpointHost = account.endpoint
            ? account.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')
            : undefined
          const useSsl = account.endpoint ? account.endpoint.startsWith('https://') : true
          const parts = [
            `TYPE S3`,
            `KEY_ID '${sqlEscape(creds.accessKeyId)}'`,
            `SECRET '${sqlEscape(creds.secretAccessKey)}'`,
            `REGION '${sqlEscape(account.region || 'us-east-1')}'`,
            `URL_STYLE '${account.forcePathStyle ? 'path' : 'vhost'}'`,
            `USE_SSL ${useSsl ? 'true' : 'false'}`,
          ]
          if (creds.sessionToken) parts.push(`SESSION_TOKEN '${sqlEscape(creds.sessionToken)}'`)
          if (endpointHost) parts.push(`ENDPOINT '${sqlEscape(endpointHost)}'`)
          await conn.run(`CREATE TEMP SECRET _sa_s3 (${parts.join(', ')});`)
        }
      }
      if (touchesGcs && account) {
        await conn.run('INSTALL httpfs; LOAD httpfs;')
        const creds = await this.broker.registry.resolveEffectiveKeys(account, false)
        if (creds) {
          await conn.run(
            `CREATE TEMP SECRET _sa_gcs (TYPE GCS, KEY_ID '${sqlEscape(creds.accessKeyId)}', SECRET '${sqlEscape(creds.secretAccessKey)}');`,
          )
        }
      }
      if (touchesAz && account) {
        await conn.run('INSTALL azure; LOAD azure;')
        const sas = this.broker.registry.resolveAzureSas(account)
        const endpointHost = account.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')
        const acctName = endpointHost.split('.')[0] || 'storage'
        if (sas) {
          await conn.run(
            `CREATE TEMP SECRET _sa_az (TYPE AZURE, CONNECTION_STRING 'BlobEndpoint=https://${sqlEscape(endpointHost)};SharedAccessSignature=${sqlEscape(sas)}');`,
          )
        } else {
          await conn.run(
            `CREATE TEMP SECRET _sa_az (TYPE AZURE, PROVIDER CREDENTIAL_CHAIN, ACCOUNT_NAME '${sqlEscape(acctName)}');`,
          )
        }
      }

      const maxRows = Math.max(1, Math.min(params.maxRows ?? 5_000, 50_000))
      const reader = await conn.runAndReadAll(cleanSql)
      if (timedOut) {
        throw new Error(`DuckDB query timed out after ${timeoutMs}ms.`)
      }
      const rawRows = reader.getRowObjects() as Record<string, unknown>[]
      const truncated = rawRows.length > maxRows
      const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows
      const rows = sliced.map((row) => normalizeDuckRow(row))
      const columns = rows.length > 0 ? Object.keys(rows[0]!) : []

      this.broker.audit.record({
        sessionId: params.sessionId,
        accountId: account?.id ?? null,
        risk: 'L0',
        actor: 'agent',
        action: 'duckdb:query',
        target: cleanSql.slice(0, 200),
        outcome: 'ok',
        detail: `${rows.length} rows in ${Date.now() - started}ms (mem<=${memMb}MB)`,
      })

      return {
        columns,
        rows,
        rowCount: rows.length,
        truncated,
        elapsedMs: Date.now() - started,
      }
    } catch (error) {
      clearTimeout(timer)
      const msg = timedOut
        ? `DuckDB query timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message.slice(0, 240)
          : String(error)
      this.broker.audit.record({
        sessionId: params.sessionId,
        accountId: account?.id ?? null,
        risk: 'L0',
        actor: 'agent',
        action: 'duckdb:query',
        target: cleanSql.slice(0, 200),
        outcome: error instanceof SecurityPolicyError ? 'refused' : 'error',
        detail: msg,
      })
      if (timedOut) throw new Error(msg)
      throw error
    } finally {
      clearTimeout(timer)
      conn.closeSync()
    }
  }

  /** Export a read-only SQL query result as CSV or JSONL text (redacted & bounded). */
  async exportQuery(params: {
    sql: string
    format: 'csv' | 'jsonl'
    accountId?: string
    sessionId: string
    maxRows?: number
    inMemoryTables?: Record<string, Record<string, unknown>[]>
  }): Promise<{ contentType: string; filename: string; body: string; rowCount: number }> {
    const res = await this.query({
      sql: params.sql,
      accountId: params.accountId,
      sessionId: params.sessionId,
      maxRows: params.maxRows ?? 10_000,
      inMemoryTables: params.inMemoryTables,
    })
    if (params.format === 'jsonl') {
      const body = res.rows.map((r) => JSON.stringify(r)).join('\n')
      return {
        contentType: 'application/x-ndjson; charset=utf-8',
        filename: `sagent-query-${Date.now()}.jsonl`,
        body,
        rowCount: res.rowCount,
      }
    }
    const cols = res.columns
    const esc = (v: unknown) => {
      const s =
        v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const lines = [cols.map(esc).join(',')]
    for (const row of res.rows) {
      lines.push(cols.map((c) => esc(row[c])).join(','))
    }
    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `sagent-query-${Date.now()}.csv`,
      body: lines.join('\n'),
      rowCount: res.rowCount,
    }
  }

  /**
   * Parse S3 Server Access Log files directly in DuckDB using native regex extraction
   * and run an analytical SQL query against the `access_logs` view.
   */
  async queryAccessLogs(params: {
    filePathOrGlob: string
    sql: string
    sessionId: string
    maxRows?: number
  }): Promise<SqlQueryResult> {
    assertReadOnlySql(params.sql)
    assertSqlLocalPaths(
      `SELECT * FROM read_text('${params.filePathOrGlob}')`,
      this.allowedLocalRoots,
    )
    const started = Date.now()
    const db = await this.getInstance()
    const conn = await db.connect()
    try {
      const escaped = sqlEscape(params.filePathOrGlob)
      const pattern =
        '^(\\S+)\\s+(\\S+)\\s+\\[([^\\]]+)\\]\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+"([^"]*)"\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+"([^"]*)"\\s+"([^"]*)"'
      await conn.run(`
        CREATE TEMP VIEW access_logs AS
        WITH lines AS (
          SELECT unnest(string_split(content, chr(10))) AS raw
          FROM read_text('${escaped}')
        ),
        extracted AS (
          SELECT
            raw,
            regexp_extract(raw, '${pattern}', [
              'bucket_owner', 'bucket', 'time_raw', 'remote_ip', 'requester',
              'request_id', 'operation', 'key', 'request_uri', 'http_status',
              'error_code', 'bytes_sent', 'object_size', 'total_time_ms',
              'turn_around_ms', 'referer', 'user_agent'
            ]) AS f
          FROM lines
          WHERE length(trim(raw)) > 0
        )
        SELECT
          raw,
          f.bucket_owner,
          f.bucket,
          f.time_raw,
          f.remote_ip,
          f.requester,
          f.request_id,
          f.operation,
          f.key,
          f.request_uri,
          TRY_CAST(NULLIF(f.http_status, '-') AS INTEGER) AS http_status,
          NULLIF(f.error_code, '-') AS error_code,
          TRY_CAST(NULLIF(f.bytes_sent, '-') AS BIGINT) AS bytes_sent,
          TRY_CAST(NULLIF(f.object_size, '-') AS BIGINT) AS object_size,
          TRY_CAST(NULLIF(f.total_time_ms, '-') AS BIGINT) AS total_time_ms,
          TRY_CAST(NULLIF(f.turn_around_ms, '-') AS BIGINT) AS turn_around_ms,
          NULLIF(f.referer, '-') AS referer,
          NULLIF(f.user_agent, '-') AS user_agent
        FROM extracted
        WHERE f.bucket != '';
      `)
      const maxRows = Math.max(1, Math.min(params.maxRows ?? 5_000, 50_000))
      const reader = await conn.runAndReadAll(params.sql.trim().replace(/;+\s*$/, ''))
      const rawRows = reader.getRowObjects() as Record<string, unknown>[]
      const truncated = rawRows.length > maxRows
      const rows = (truncated ? rawRows.slice(0, maxRows) : rawRows).map(normalizeDuckRow)
      return {
        columns: rows.length > 0 ? Object.keys(rows[0]!) : [],
        rows,
        rowCount: rows.length,
        truncated,
        elapsedMs: Date.now() - started,
      }
    } finally {
      conn.closeSync()
    }
  }

  /** Analyze a bucket's object listing directly with DuckDB SQL (prefix rollups, age, size tiers). */
  async queryObjectsListing(params: {
    objects: ListObjectsItem[]
    sql: string
    sessionId: string
    maxRows?: number
  }): Promise<SqlQueryResult> {
    return this.query({
      sql: params.sql,
      sessionId: params.sessionId,
      maxRows: params.maxRows,
      inMemoryTables: {
        objects: params.objects.map((o) => ({
          key: o.key,
          size: o.size,
          last_modified: o.lastModified ?? null,
          etag: o.etag ?? null,
          storage_class: o.storageClass ?? 'STANDARD',
          prefix1: o.key.includes('/') ? `${o.key.split('/')[0]}/` : '(root)',
          prefix2:
            o.key.split('/').length > 2
              ? `${o.key.split('/').slice(0, 2).join('/')}/`
              : o.key.includes('/')
                ? `${o.key.split('/')[0]}/`
                : '(root)',
        })),
      },
    })
  }

  /**
   * Query an AWS S3 Inventory `manifest.json` (Parquet or CSV data files) directly in DuckDB
   * for zero-LIST analytics across 100M+ object buckets.
   */
  async queryS3Inventory(params: {
    manifest: {
      destinationBucket?: string
      fileFormat?: 'Parquet' | 'CSV' | 'ORC' | string
      fileSchema?: string
      files: Array<{ key: string }>
    }
    /** Optional local directory containing the inventory files (for downloaded/offline manifests). */
    localBaseDir?: string
    accountId?: string
    sql: string
    sessionId: string
    maxRows?: number
  }): Promise<SqlQueryResult> {
    assertReadOnlySql(params.sql)
    const files = params.manifest.files ?? []
    if (files.length === 0) {
      throw new Error('S3 Inventory manifest contains no data files.')
    }
    const format = (params.manifest.fileFormat ?? 'Parquet').toLowerCase()
    const destBucket = (params.manifest.destinationBucket ?? '')
      .replace(/^arn:aws[^:]*:s3:::/i, '')
      .replace(/\/+$/, '')

    const uris = files.slice(0, 500).map((f) => {
      if (params.localBaseDir) {
        return resolve(params.localBaseDir, f.key)
      }
      if (/^s3a?:\/\//i.test(f.key)) return f.key
      if (!destBucket) {
        throw new Error('S3 Inventory manifest missing destinationBucket for remote s3:// files.')
      }
      return `s3://${destBucket}/${f.key.replace(/^\/+/, '')}`
    })

    const fileListSql = `[${uris.map((u) => `'${sqlEscape(u)}'`).join(', ')}]`
    let sourceExpr: string
    if (format === 'parquet') {
      sourceExpr = `read_parquet(${fileListSql}, union_by_name=true)`
    } else if (format === 'csv') {
      const schemaCols = (
        params.manifest.fileSchema ?? 'Bucket,Key,Size,LastModifiedDate,StorageClass'
      )
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
      const colNamesSql = `[${schemaCols.map((c) => `'${sqlEscape(c)}'`).join(', ')}]`
      sourceExpr = `read_csv(${fileListSql}, header=false, names=${colNamesSql}, auto_detect=true)`
    } else {
      throw new Error(
        `Unsupported S3 Inventory format "${params.manifest.fileFormat}". Use Parquet or CSV.`,
      )
    }

    const wrappedSql = `WITH inventory AS (SELECT * FROM ${sourceExpr}) ${params.sql.trim().replace(/;+\s*$/, '')}`
    return this.query({
      sql: wrappedSql,
      accountId: params.accountId,
      sessionId: params.sessionId,
      maxRows: params.maxRows,
    })
  }

  close(): void {
    this.instance?.closeSync()
    this.instance = null
  }
}

async function loadJsonRowsTable(
  conn: Awaited<ReturnType<DuckDBInstance['connect']>>,
  tableName: string,
  items: Record<string, unknown>[],
): Promise<void> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
    throw new Error(`Invalid temp table name: ${tableName}`)
  }
  if (items.length === 0) {
    await conn.run(
      `CREATE TEMP TABLE ${tableName} (key VARCHAR, size BIGINT, last_modified VARCHAR, etag VARCHAR, storage_class VARCHAR, prefix1 VARCHAR, prefix2 VARCHAR);`,
    )
    return
  }
  const cols = Object.keys(items[0]!)
  const colDefs = cols.map((c) => {
    const sample = items.find((r) => r[c] !== null && r[c] !== undefined)?.[c]
    const type =
      typeof sample === 'number' ? 'DOUBLE' : typeof sample === 'boolean' ? 'BOOLEAN' : 'VARCHAR'
    return `"${c.replaceAll('"', '""')}" ${type}`
  })
  await conn.run(`CREATE TEMP TABLE ${tableName} (${colDefs.join(', ')});`)
  const appender = await conn.createAppender(tableName)
  try {
    for (const item of items) {
      for (const c of cols) {
        const v = item[c]
        if (v === null || v === undefined) appender.appendNull()
        else if (typeof v === 'number') appender.appendDouble(v)
        else if (typeof v === 'boolean') appender.appendBoolean(v)
        else appender.appendVarchar(String(v))
      }
      appender.endRow()
    }
  } finally {
    appender.closeSync()
  }
}

function normalizeDuckRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'bigint') {
      out[k] =
        v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(v)
          : v.toString()
    } else if (v && typeof v === 'object' && 'micros' in v) {
      out[k] = String(v)
    } else {
      out[k] = redactValue(v, k)
    }
  }
  return out
}

function sqlEscape(value: string): string {
  return value.replaceAll("'", "''")
}

function hasUnquotedSemicolon(sql: string): boolean {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    if (ch === "'" && !inDouble) {
      if (inSingle && sql[i + 1] === "'") {
        i++
        continue
      }
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
    } else if (ch === ';' && !inSingle && !inDouble) {
      return true
    }
  }
  return false
}
