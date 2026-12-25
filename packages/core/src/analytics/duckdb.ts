/**
 * Embedded DuckDB analytical engine for zero-copy object storage analytics.
 *
 * Defense-in-Depth Security Model:
 * 1. Fresh ephemeral `:memory:` DuckDBInstance per query (zero cross-session / cross-account
 *    secret or temp-table leakage; secrets are scoped to allowed buckets/prefixes and destroyed
 *    immediately in `finally`).
 * 2. Native C++ DuckDB sandboxing on BOTH local and remote queries:
 *    - Local: `SET allowed_directories = [...]`, `SET enable_external_access = false`, `SET lock_configuration = true`.
 *    - Remote: `SET disabled_filesystems = 'LocalFileSystem'`, scoped `CREATE SECRET ... SCOPE ...`,
 *      and `SET lock_configuration = true`.
 * 3. Native C++ `conn.extractStatements()` single-statement enforcement + comment/dollar-quote aware
 *    validation + blocked admin/secret-introspection keywords (`duckdb_secrets`, `current_setting`, `SET`, `PRAGMA`, etc.).
 * 4. Bounded `runAndReadUntil(sql, maxRows + 1)` + memory/thread/timeout caps + cell-level redaction + SHA-256 audit log.
 */
import { resolve, sep } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { redactText, redactValue } from '../security/redact.js'
import { assertBucketInScope, assertPrefixInScope, SecurityPolicyError } from '../security/scope.js'
import type { CapabilityBroker, ListObjectsItem } from '../storage/broker.js'
import type { AccountRecord } from '../types.js'

const FORBIDDEN_SQL_RE =
  /\b(ATTACH|DETACH|COPY|INSTALL|LOAD|EXPORT|IMPORT|PRAGMA|SET|RESET|CALL|CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|TRUNCATE|USE|CHECKPOINT|VACUUM|duckdb_secrets|duckdb_settings|current_setting|which_secret)\b/i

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
  manifestTruncated?: boolean
  totalManifestFiles?: number
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart()
  while (true) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl >= 0 ? s.slice(nl + 1).trimStart() : ''
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      if (end < 0) break
      s = s.slice(end + 2).trimStart()
    } else {
      break
    }
  }
  return s
}

function stripSqlStringsAndComments(sql: string): string {
  let out = ''
  let i = 0
  let inSingle = false
  let inDouble = false
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2)
      out += ' '
      i = nl >= 0 ? nl + 1 : sql.length
      continue
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      out += ' '
      i = end >= 0 ? end + 2 : sql.length
      continue
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i += 2
        continue
      }
      inSingle = !inSingle
      out += ' '
      i += 1
      continue
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') {
        i += 2
        continue
      }
      inDouble = !inDouble
      out += ch
      i += 1
      continue
    }
    if (!inSingle) out += ch
    i += 1
  }
  return out
}

/** Validate a user/agent SQL query is strictly single-statement read-only. */
export function assertReadOnlySql(sql: string): void {
  const trimmed = stripLeadingSqlComments(sql).replace(/;+\s*$/, '')
  if (!trimmed) throw new SecurityPolicyError('EMPTY_SQL', 'SQL query is empty.')
  if (trimmed.includes('$$')) {
    throw new SecurityPolicyError(
      'DOLLAR_QUOTED_SQL_BLOCKED',
      'Dollar-quoted strings ($$) are disallowed in analytical SQL queries.',
    )
  }
  if (hasUnquotedSemicolon(trimmed)) {
    throw new SecurityPolicyError('MULTI_STATEMENT_SQL', 'Only a single SQL statement is allowed.')
  }
  if (!READ_SQL_START_RE.test(trimmed)) {
    throw new SecurityPolicyError(
      'NON_READ_SQL',
      'Only read-only SELECT / WITH / DESCRIBE / SUMMARIZE / SHOW / EXPLAIN queries are allowed.',
    )
  }
  if (FORBIDDEN_SQL_RE.test(stripSqlStringsAndComments(trimmed))) {
    throw new SecurityPolicyError(
      'FORBIDDEN_SQL_KEYWORD',
      'SQL statement contains a disallowed administrative, mutation, or secret-introspection keyword.',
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
      if (account.scope.prefixes?.length) assertPrefixInScope(account.scope, key)
      buckets.push(bucket)
    }
    re.lastIndex = 0
  }
  return buckets
}

const LOCAL_FILE_FN_RE =
  /\b(read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_ndjson|read_ndjson_auto|read_json_objects|read_text|read_blob|sniff_csv|glob|parquet_metadata|parquet_schema|parquet_file_metadata|parquet_kv_metadata|sqlite_scan)\s*\(\s*'([^']+)'/gi

const LOCAL_FILE_LIST_RE =
  /\b(read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_ndjson|read_ndjson_auto|read_text|read_blob|glob|parquet_metadata|parquet_schema|parquet_file_metadata)\s*\(\s*\[([^\]]+)\]/gi

const FROM_JOIN_FILE_RE = /\b(FROM|JOIN)\s+'([^']+)'/gi

function resolveLocalPathLiteral(
  raw: string,
  workspaceRoot?: string,
  evidenceRoot?: string,
): string {
  if (/^(?:s3a?|gs|az|https?):\/\//i.test(raw)) return raw
  if (raw.startsWith('workspace://')) {
    if (!workspaceRoot) return raw
    return resolve(workspaceRoot, raw.slice('workspace://'.length).replace(/^\/+/, ''))
  }
  if (raw.startsWith('evidence://')) {
    if (!evidenceRoot) return raw
    const seg = raw
      .slice('evidence://'.length)
      .replace(/^\/+/, '')
      .replace(/^#?ev-/, '')
    const filename = seg.endsWith('.txt') ? seg : `${seg}.txt`
    return resolve(evidenceRoot, filename)
  }
  // Resolve bare relative paths (e.g. 'report.csv', 'exports/data.parquet') against workspaceRoot instead of process.cwd()
  const isAbs = raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw)
  if (!isAbs && workspaceRoot) {
    return resolve(workspaceRoot, raw)
  }
  return raw
}

function rewriteSqlLocalPaths(sql: string, workspaceRoot?: string, evidenceRoot?: string): string {
  if (!workspaceRoot && !evidenceRoot) return sql
  let out = sql.replace(LOCAL_FILE_FN_RE, (full, fn: string, lit: string) => {
    const mapped = resolveLocalPathLiteral(lit, workspaceRoot, evidenceRoot)
    return mapped === lit ? full : `${fn}('${sqlEscape(mapped)}'`
  })
  out = out.replace(LOCAL_FILE_LIST_RE, (_full, fn: string, listBody: string) => {
    const rewritten = listBody.replace(/'([^']+)'/g, (m, lit: string) => {
      const mapped = resolveLocalPathLiteral(lit, workspaceRoot, evidenceRoot)
      return mapped === lit ? m : `'${sqlEscape(mapped)}'`
    })
    return `${fn}([${rewritten}]`
  })
  out = out.replace(FROM_JOIN_FILE_RE, (full, kw: string, lit: string) => {
    const mapped = resolveLocalPathLiteral(lit, workspaceRoot, evidenceRoot)
    return mapped === lit ? full : `${kw} '${sqlEscape(mapped)}'`
  })
  return out
}

/** Pre-flight path & direct HTTP guard (paired with native DuckDB C++ filesystem locks). */
export function assertSqlLocalPaths(sql: string, allowedRoots: string[]): void {
  if (/['"]https?:\/\//i.test(sql) || /\bhttps?:\/\//i.test(sql)) {
    throw new SecurityPolicyError(
      'DIRECT_HTTP_IN_SQL_BLOCKED',
      'Direct http(s) URLs in SQL are blocked; use s3://, gs://, az:// URIs or local workspace files.',
    )
  }
  const checkPath = (raw: string) => {
    if (/^(?:s3a?|gs|az):\/\//i.test(raw)) return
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

  for (const m of sql.matchAll(LOCAL_FILE_FN_RE)) {
    checkPath(m[2] ?? '')
  }
  for (const m of sql.matchAll(LOCAL_FILE_LIST_RE)) {
    for (const lit of (m[2] ?? '').matchAll(/'([^']+)'/g)) {
      checkPath(lit[1] ?? '')
    }
  }
  for (const m of sql.matchAll(FROM_JOIN_FILE_RE)) {
    checkPath(m[2] ?? '')
  }
}

function buildSecretScopes(scheme: 's3' | 'gs' | 'az', account: AccountRecord): string[] {
  const buckets = account.scope.buckets
  const prefixes = account.scope.prefixes ?? []
  if (buckets.length === 0) return []
  const schemes = scheme === 's3' ? ['s3', 's3a'] : [scheme]
  const scopes: string[] = []
  for (const sch of schemes) {
    for (const b of buckets) {
      if (prefixes.length > 0) {
        for (const p of prefixes) {
          scopes.push(`${sch}://${b}/${p.replace(/^\/+/, '')}`)
        }
      } else {
        scopes.push(`${sch}://${b}/`)
      }
    }
  }
  return scopes
}

export class DuckDbEngine {
  constructor(
    private readonly broker: CapabilityBroker,
    private readonly allowedLocalRoots: string[],
  ) {}

  /**
   * Run a read-only analytical SQL query inside a fresh ephemeral `:memory:` DuckDB instance
   * with native C++ filesystem sandboxing, scoped secrets, memory/thread/timeout caps,
   * bounded row reading, redaction, and SHA-256 audit logging.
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
    setupSql?: string
    setupRemoteUris?: string[]
    /** Optional session-scoped evidence directory so Session A can never query Session B's evidence. */
    sessionEvidenceDir?: string
  }): Promise<SqlQueryResult> {
    const started = Date.now()
    const workspaceRoot = this.allowedLocalRoots[0]
    const effectiveRoots = params.sessionEvidenceDir
      ? [...this.allowedLocalRoots, params.sessionEvidenceDir]
      : this.allowedLocalRoots
    const rawCleanSql = stripLeadingSqlComments(params.sql).replace(/;+\s*$/, '')
    assertReadOnlySql(rawCleanSql)
    const cleanSql = rewriteSqlLocalPaths(rawCleanSql, workspaceRoot, params.sessionEvidenceDir)
    assertSqlLocalPaths(cleanSql, effectiveRoots)

    const remoteInspect = `${cleanSql}\n${(params.setupRemoteUris ?? []).join('\n')}`
    const touchesS3 = S3_URI_RE.test(remoteInspect)
    S3_URI_RE.lastIndex = 0
    const touchesGcs = GCS_URI_RE.test(remoteInspect)
    GCS_URI_RE.lastIndex = 0
    const touchesAz = AZ_URI_RE.test(remoteInspect)
    AZ_URI_RE.lastIndex = 0
    const touchesRemote = touchesS3 || touchesGcs || touchesAz

    let account: AccountRecord | undefined
    if (touchesRemote) {
      account = this.broker.registry.resolve(params.accountId)
      assertSqlS3Scope(remoteInspect, account)
      // Block dynamic URI construction (`||`, `concat`, `chr`) when httpfs is active
      if (
        /\b(?:read_parquet|read_csv|read_json|read_ndjson|read_text|read_blob|glob|parquet_metadata|parquet_schema|sniff_csv)\s*\([^)]*(?:\|\||\bconcat\b|\bchr\b|\bprintf\b)/i.test(
          cleanSql,
        )
      ) {
        throw new SecurityPolicyError(
          'DYNAMIC_URI_IN_REMOTE_SQL_BLOCKED',
          'Dynamic string concatenation inside file/URI reader functions is disallowed when remote cloud access is active.',
        )
      }
    }

    // Fresh ephemeral `:memory:` instance per query guarantees zero secret/state leakage across queries
    const db = await DuckDBInstance.create(':memory:')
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
      // Native C++ parser check: strictly 1 SQL statement (defeats comment/quote obfuscation)
      const extracted = await conn.extractStatements(cleanSql)
      if (extracted.count !== 1) {
        throw new SecurityPolicyError(
          'MULTI_STATEMENT_SQL',
          `Expected exactly 1 SQL statement, found ${extracted.count}.`,
        )
      }

      await conn.run(`SET memory_limit = '${memMb}MB';`)
      await conn.run(`SET threads = ${threads};`)

      if (params.inMemoryTables) {
        for (const [tableName, items] of Object.entries(params.inMemoryTables)) {
          await loadJsonRowsTable(conn, tableName, items)
        }
      }

      let httpfsLoaded = false
      if (touchesS3 && account) {
        await conn.run('INSTALL httpfs; LOAD httpfs;')
        httpfsLoaded = true
        const creds = await this.broker.registry.resolveEffectiveKeys(account, false)
        if (creds) {
          const endpointHost = account.endpoint
            ? account.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')
            : undefined
          const useSsl = account.endpoint ? account.endpoint.startsWith('https://') : true
          const parts = [
            'TYPE S3',
            `KEY_ID '${sqlEscape(creds.accessKeyId)}'`,
            `SECRET '${sqlEscape(creds.secretAccessKey)}'`,
            `REGION '${sqlEscape(account.region || 'us-east-1')}'`,
            `URL_STYLE '${account.forcePathStyle ? 'path' : 'vhost'}'`,
            `USE_SSL ${useSsl ? 'true' : 'false'}`,
          ]
          if (creds.sessionToken) parts.push(`SESSION_TOKEN '${sqlEscape(creds.sessionToken)}'`)
          if (endpointHost) parts.push(`ENDPOINT '${sqlEscape(endpointHost)}'`)
          const scopes = buildSecretScopes('s3', account)
          if (scopes.length > 0) {
            parts.push(`SCOPE [${scopes.map((s) => `'${sqlEscape(s)}'`).join(', ')}]`)
          }
          await conn.run(`CREATE SECRET _sa_s3 (${parts.join(', ')});`)
        }
      }
      if (touchesGcs && account) {
        if (!httpfsLoaded) {
          await conn.run('INSTALL httpfs; LOAD httpfs;')
          httpfsLoaded = true
        }
        const creds = await this.broker.registry.resolveEffectiveKeys(account, false)
        if (creds) {
          const parts = [
            'TYPE GCS',
            `KEY_ID '${sqlEscape(creds.accessKeyId)}'`,
            `SECRET '${sqlEscape(creds.secretAccessKey)}'`,
          ]
          const scopes = buildSecretScopes('gs', account)
          if (scopes.length > 0) {
            parts.push(`SCOPE [${scopes.map((s) => `'${sqlEscape(s)}'`).join(', ')}]`)
          }
          await conn.run(`CREATE SECRET _sa_gcs (${parts.join(', ')});`)
        }
      }
      if (touchesAz && account) {
        await conn.run('INSTALL azure; LOAD azure;')
        const sas = this.broker.registry.resolveAzureSas(account)
        const scheme = account.endpoint.startsWith('http://') ? 'http' : 'https'
        const endpointHost = account.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')
        const acctName = endpointHost.split('.')[0] || 'storage'
        const scopes = buildSecretScopes('az', account)
        const scopeClause =
          scopes.length > 0 ? `, SCOPE [${scopes.map((s) => `'${sqlEscape(s)}'`).join(', ')}]` : ''
        if (sas) {
          await conn.run(
            `CREATE SECRET _sa_az (TYPE AZURE, CONNECTION_STRING 'BlobEndpoint=${scheme}://${sqlEscape(endpointHost)};SharedAccessSignature=${sqlEscape(sas)}'${scopeClause});`,
          )
        } else {
          await conn.run(
            `CREATE SECRET _sa_az (TYPE AZURE, PROVIDER CREDENTIAL_CHAIN, ACCOUNT_NAME '${sqlEscape(acctName)}'${scopeClause});`,
          )
        }
      }

      // Apply native C++ filesystem & configuration locks BEFORE executing setupSql / user SQL
      if (!touchesRemote) {
        const dirs = effectiveRoots.map((r) => `'${sqlEscape(resolve(r))}'`).join(', ')
        await conn.run(`SET allowed_directories = [${dirs}];`)
        await conn.run('SET enable_external_access = false;')
        await conn.run('SET lock_configuration = true;')
      } else {
        await conn.run("SET disabled_filesystems = 'LocalFileSystem';")
        await conn.run('SET lock_configuration = true;')
      }

      if (params.setupSql) {
        await conn.run(params.setupSql)
      }

      const maxRows = Math.max(1, Math.min(params.maxRows ?? 5_000, 50_000))
      const reader = await conn.runAndReadUntil(cleanSql, maxRows + 1)
      if (timedOut) {
        throw new Error(`DuckDB query timed out after ${timeoutMs}ms.`)
      }
      const rawRows = reader.getRowObjects() as Record<string, unknown>[]
      const truncated = rawRows.length > maxRows
      const rows = (truncated ? rawRows.slice(0, maxRows) : rawRows).map((row) =>
        normalizeDuckRow(row),
      )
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

      return { columns, rows, rowCount: rows.length, truncated, elapsedMs: Date.now() - started }
    } catch (error) {
      clearTimeout(timer)
      const msg = timedOut
        ? `DuckDB query timed out after ${timeoutMs}ms`
        : redactText(error instanceof Error ? error.message.slice(0, 240) : String(error))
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
      db.closeSync()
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
      return {
        contentType: 'application/x-ndjson; charset=utf-8',
        filename: `sagent-query-${Date.now()}.jsonl`,
        body: res.rows.map((r) => JSON.stringify(r)).join('\n'),
        rowCount: res.rowCount,
      }
    }
    const cols = res.columns
    const esc = (v: unknown) => {
      const s =
        v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `sagent-query-${Date.now()}.csv`,
      body: [
        cols.map(esc).join(','),
        ...res.rows.map((r) => cols.map((c) => esc(r[c])).join(',')),
      ].join('\n'),
      rowCount: res.rowCount,
    }
  }

  /** Parse S3 Server Access Logs (fields 1-26, including unquoted `-` and modern TLS/SigV4/AccessPoint fields) inside hardened `query()`. */
  async queryAccessLogs(params: {
    filePathOrGlob: string
    sql: string
    accountId?: string
    sessionId: string
    maxRows?: number
  }): Promise<SqlQueryResult> {
    const mappedPath = resolveLocalPathLiteral(params.filePathOrGlob, this.allowedLocalRoots[0])
    assertSqlLocalPaths(`SELECT * FROM read_text('${mappedPath}')`, this.allowedLocalRoots)
    const isRemote = /^(?:s3a?|gs|az):\/\//i.test(mappedPath)
    const escaped = sqlEscape(mappedPath)
    // Support both quoted ("...") and unquoted (-) for request_uri, referer, user_agent, plus optional fields 18-26
    const pattern =
      '^(\\S+)\\s+(\\S+)\\s+\\[([^\\]]+)\\]\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(?:"([^"]*)"|(-))\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(?:"([^"]*)"|(-))\\s+(?:"([^"]*)"|(-))(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?(?:\\s+(\\S+))?'
    const setupSql = `
      CREATE TEMP VIEW access_logs AS
      WITH lines AS (SELECT unnest(string_split(content, chr(10))) AS raw FROM read_text('${escaped}')),
      extracted AS (
        SELECT raw, regexp_extract(raw, '${pattern}', [
          'bucket_owner','bucket','time_raw','remote_ip','requester','request_id','operation',
          'key','request_uri_q','request_uri_d','http_status','error_code','bytes_sent','object_size',
          'total_time_ms','turn_around_ms','referer_q','referer_d','user_agent_q','user_agent_d',
          'version_id','host_id','sig_version','cipher_suite','auth_type','host_header',
          'tls_version','access_point_arn','acl_required'
        ]) AS f FROM lines WHERE length(trim(raw)) > 0
      )
      SELECT raw, f.bucket_owner, f.bucket, f.time_raw, f.remote_ip, f.requester, f.request_id,
        f.operation, f.key,
        NULLIF(COALESCE(NULLIF(f.request_uri_q, ''), f.request_uri_d), '-') AS request_uri,
        TRY_CAST(NULLIF(f.http_status, '-') AS INTEGER) AS http_status,
        NULLIF(f.error_code, '-') AS error_code,
        TRY_CAST(NULLIF(f.bytes_sent, '-') AS BIGINT) AS bytes_sent,
        TRY_CAST(NULLIF(f.object_size, '-') AS BIGINT) AS object_size,
        TRY_CAST(NULLIF(f.total_time_ms, '-') AS BIGINT) AS total_time_ms,
        TRY_CAST(NULLIF(f.turn_around_ms, '-') AS BIGINT) AS turn_around_ms,
        NULLIF(COALESCE(NULLIF(f.referer_q, ''), f.referer_d), '-') AS referer,
        NULLIF(COALESCE(NULLIF(f.user_agent_q, ''), f.user_agent_d), '-') AS user_agent,
        NULLIF(NULLIF(f.version_id, ''), '-') AS version_id,
        NULLIF(NULLIF(f.host_id, ''), '-') AS host_id,
        NULLIF(NULLIF(f.sig_version, ''), '-') AS sig_version,
        NULLIF(NULLIF(f.cipher_suite, ''), '-') AS cipher_suite,
        NULLIF(NULLIF(f.auth_type, ''), '-') AS auth_type,
        NULLIF(NULLIF(f.host_header, ''), '-') AS host_header,
        NULLIF(NULLIF(f.tls_version, ''), '-') AS tls_version,
        NULLIF(NULLIF(f.access_point_arn, ''), '-') AS access_point_arn,
        NULLIF(NULLIF(f.acl_required, ''), '-') AS acl_required
      FROM extracted WHERE f.bucket != '';`
    return this.query({
      sql: params.sql,
      accountId: params.accountId,
      sessionId: params.sessionId,
      maxRows: params.maxRows,
      setupSql,
      setupRemoteUris: isRemote ? [mappedPath] : undefined,
    })
  }

  /** Analyze a bucket's object listing directly with DuckDB SQL. */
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

  /** Query an AWS S3 Inventory manifest.json (Parquet or CSV) via the hardened `query()` pipeline. */
  async queryS3Inventory(params: {
    manifest: {
      destinationBucket?: string
      fileFormat?: 'Parquet' | 'CSV' | 'ORC' | string
      fileSchema?: string
      files: Array<{ key: string }>
    }
    localBaseDir?: string
    accountId?: string
    sql: string
    sessionId: string
    maxRows?: number
  }): Promise<SqlQueryResult> {
    assertReadOnlySql(params.sql)
    const files = params.manifest.files ?? []
    if (files.length === 0) throw new Error('S3 Inventory manifest contains no data files.')
    const format = (params.manifest.fileFormat ?? 'Parquet').toLowerCase()
    const destBucket = (params.manifest.destinationBucket ?? '')
      .replace(/^arn:aws[^:]*:s3:::/i, '')
      .replace(/\/+$/, '')

    const manifestTruncated = files.length > 500
    const uris = files.slice(0, 500).map((f) => {
      if (params.localBaseDir) return resolve(params.localBaseDir, f.key)
      if (/^s3a?:\/\//i.test(f.key)) return f.key
      if (!destBucket) throw new Error('S3 Inventory manifest missing destinationBucket.')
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
      throw new Error(`Unsupported S3 Inventory format "${params.manifest.fileFormat}".`)
    }

    // Use CREATE TEMP VIEW so user queries starting with `WITH ...` or `DESCRIBE` work cleanly
    const remoteUris = uris.filter((u) => /^(?:s3a?|gs|az):\/\//i.test(u))
    const res = await this.query({
      sql: params.sql,
      accountId: params.accountId,
      sessionId: params.sessionId,
      maxRows: params.maxRows,
      setupSql: `CREATE TEMP VIEW inventory AS SELECT * FROM ${sourceExpr};`,
      setupRemoteUris: remoteUris.length > 0 ? remoteUris : undefined,
    })
    return {
      ...res,
      manifestTruncated,
      totalManifestFiles: files.length,
    }
  }

  close(): void {
    // Ephemeral per-query instances are closed immediately in query()'s finally block.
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
  const colKinds = cols.map((c) => {
    const vals = items.map((r) => r[c]).filter((v) => v !== null && v !== undefined)
    if (vals.length === 0) return 'VARCHAR'
    if (vals.every((v) => typeof v === 'boolean')) return 'BOOLEAN'
    if (vals.every((v) => typeof v === 'number' && Number.isSafeInteger(v))) return 'BIGINT'
    if (vals.every((v) => typeof v === 'number')) return 'DOUBLE'
    return 'VARCHAR'
  })
  const colDefs = cols.map((c, i) => `"${c.replaceAll('"', '""')}" ${colKinds[i]}`)
  await conn.run(`CREATE TEMP TABLE ${tableName} (${colDefs.join(', ')});`)
  const appender = await conn.createAppender(tableName)
  try {
    for (const item of items) {
      for (let i = 0; i < cols.length; i++) {
        const v = item[cols[i]!]
        if (v === null || v === undefined) appender.appendNull()
        else if (colKinds[i] === 'BIGINT') appender.appendBigInt(BigInt(Math.trunc(Number(v))))
        else if (colKinds[i] === 'DOUBLE') appender.appendDouble(Number(v))
        else if (colKinds[i] === 'BOOLEAN') appender.appendBoolean(Boolean(v))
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
    const next = sql[i + 1]
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        const nl = sql.indexOf('\n', i + 2)
        if (nl < 0) return false
        i = nl
        continue
      }
      if (ch === '/' && next === '*') {
        const end = sql.indexOf('*/', i + 2)
        if (end < 0) return false
        i = end + 1
        continue
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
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
