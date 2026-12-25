/**
 * Deterministic Truth Engine #5:
 * S3 Server Access Log Cost Spike & 403/503 Root-Cause Attribution Engine.
 *
 * Uses embedded DuckDB over raw S3 Server Access Logs to answer:
 * - Who drove the request spike or egress bill (Top IAM ARNs / IPs)?
 * - Which object prefixes are triggering HTTP 503 SlowDown or 403 AccessDenied?
 * - What is the estimated request + egress USD breakdown?
 */
import type { DuckDbEngine } from '../analytics/duckdb.js'

export interface LogAttributionReport {
  source: string
  elapsedMs: number
  totals: {
    requests: number
    bytesSent: number
    error403Count: number
    error503Count: number
    estimatedRequestCostUsd: number
    estimatedEgressCostUsd: number
  }
  topRequesters: Array<{
    requester: string
    requests: number
    bytesSent: number
    errors4xx5xx: number
  }>
  topHotPrefixes: Array<{
    prefix: string
    requests: number
    slowDown503: number
    denied403: number
  }>
  errorBreakdown: Array<{
    httpStatus: number
    errorCode: string
    count: number
  }>
  findings: string[]
}

export async function analyzeAccessLogAttribution(params: {
  duckdb: DuckDbEngine
  filePathOrGlob: string
  accountId?: string
  sessionId?: string
}): Promise<LogAttributionReport> {
  const started = Date.now()
  const sessionId = params.sessionId ?? 'log-attribution'

  const [totalsRes, reqRes, prefixRes, errRes] = await Promise.all([
    params.duckdb.queryAccessLogs({
      filePathOrGlob: params.filePathOrGlob,
      sessionId,
      sql: `
        SELECT
          COUNT(*) AS total_reqs,
          COALESCE(SUM(bytes_sent), 0) AS total_bytes,
          SUM(CASE WHEN http_status = 403 THEN 1 ELSE 0 END) AS err_403,
          SUM(CASE WHEN http_status = 503 THEN 1 ELSE 0 END) AS err_503,
          SUM(CASE WHEN operation LIKE 'REST.PUT.%' OR operation LIKE 'REST.POST.%' OR operation LIKE 'REST.GET.BUCKET%' THEN 1 ELSE 0 END) AS write_list_reqs,
          SUM(CASE WHEN operation LIKE 'REST.GET.OBJECT%' OR operation LIKE 'REST.HEAD.%' THEN 1 ELSE 0 END) AS read_reqs
        FROM access_logs
      `,
    }),
    params.duckdb.queryAccessLogs({
      filePathOrGlob: params.filePathOrGlob,
      sessionId,
      sql: `
        SELECT
          CASE WHEN requester = '-' OR requester = '' THEN remote_ip ELSE requester END AS caller,
          COUNT(*) AS reqs,
          COALESCE(SUM(bytes_sent), 0) AS bytes_sent,
          SUM(CASE WHEN http_status >= 400 THEN 1 ELSE 0 END) AS err_cnt
        FROM access_logs
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT 10
      `,
    }),
    params.duckdb.queryAccessLogs({
      filePathOrGlob: params.filePathOrGlob,
      sessionId,
      sql: `
        SELECT
          CASE
            WHEN key = '-' OR key = '' THEN '(bucket-root)'
            WHEN strpos(key, '/') > 0 THEN split_part(key, '/', 1) || '/'
            ELSE '(root-file)'
          END AS prefix,
          COUNT(*) AS reqs,
          SUM(CASE WHEN http_status = 503 THEN 1 ELSE 0 END) AS slow_503,
          SUM(CASE WHEN http_status = 403 THEN 1 ELSE 0 END) AS deny_403
        FROM access_logs
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT 10
      `,
    }),
    params.duckdb.queryAccessLogs({
      filePathOrGlob: params.filePathOrGlob,
      sessionId,
      sql: `
        SELECT
          http_status,
          error_code,
          COUNT(*) AS cnt
        FROM access_logs
        WHERE http_status >= 400
        GROUP BY 1, 2
        ORDER BY 3 DESC
        LIMIT 10
      `,
    }),
  ])

  const t = totalsRes.rows[0] ?? {}
  const requests = Number(t.total_reqs ?? 0)
  const bytesSent = Number(t.total_bytes ?? 0)
  const error403Count = Number(t.err_403 ?? 0)
  const error503Count = Number(t.err_503 ?? 0)
  const writeListReqs = Number(t.write_list_reqs ?? 0)
  const readReqs = Number(t.read_reqs ?? 0)

  // AWS S3 Standard request pricing: $0.005 / 1k PUT/POST/LIST, $0.0004 / 1k GET/HEAD; egress ~$0.09/GiB
  const estimatedRequestCostUsd =
    Math.round(((writeListReqs / 1000) * 0.005 + (readReqs / 1000) * 0.0004) * 10_000) / 10_000
  const estimatedEgressCostUsd =
    Math.round((bytesSent / (1024 * 1024 * 1024)) * 0.09 * 10_000) / 10_000

  const topRequesters = reqRes.rows.map((r) => ({
    requester: String(r.caller ?? 'unknown'),
    requests: Number(r.reqs ?? 0),
    bytesSent: Number(r.bytes_sent ?? 0),
    errors4xx5xx: Number(r.err_cnt ?? 0),
  }))

  const topHotPrefixes = prefixRes.rows.map((r) => ({
    prefix: String(r.prefix ?? '(root)'),
    requests: Number(r.reqs ?? 0),
    slowDown503: Number(r.slow_503 ?? 0),
    denied403: Number(r.deny_403 ?? 0),
  }))

  const errorBreakdown = errRes.rows.map((r) => ({
    httpStatus: Number(r.http_status ?? 0),
    errorCode: String(r.error_code ?? '-'),
    count: Number(r.cnt ?? 0),
  }))

  const findings: string[] = []
  if (error503Count > 0) {
    const hottest = topHotPrefixes.find((p) => p.slowDown503 > 0)
    findings.push(
      `Detected ${error503Count} HTTP 503 SlowDown event(s)${hottest ? ` concentrated on prefix "${hottest.prefix}" (${hottest.slowDown503} errors)` : ''}. Distribute keys across multiple partitioned prefixes and enable exponential backoff.`,
    )
  }
  if (error403Count > 0) {
    const topDenied = topRequesters.find((r) => r.errors4xx5xx > 0)
    findings.push(
      `Detected ${error403Count} HTTP 403 AccessDenied event(s)${topDenied ? ` led by caller "${topDenied.requester}"` : ''}. Run diagnose(kind="access_graph") to pinpoint the blocking IAM/KMS/Bucket Policy/VPCe layer.`,
    )
  }
  if (topRequesters[0] && requests > 0) {
    const sharePct = Math.round((topRequesters[0].requests / requests) * 100)
    if (sharePct >= 50) {
      findings.push(
        `Top caller "${topRequesters[0].requester}" accounts for ${sharePct}% of total requests (${topRequesters[0].requests}/${requests}).`,
      )
    }
  }

  return {
    source: params.filePathOrGlob,
    elapsedMs: Date.now() - started,
    totals: {
      requests,
      bytesSent,
      error403Count,
      error503Count,
      estimatedRequestCostUsd,
      estimatedEgressCostUsd,
    },
    topRequesters,
    topHotPrefixes,
    errorBreakdown,
    findings,
  }
}
