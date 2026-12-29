/**
 * Structured Action Cards & UI Bridge Effects shared by Agent tools, SSE stream,
 * session replay, and the Workbench UI.
 */
import type { SafeFixActionId } from '../engine/ops.js'

export interface SafeFixActionCard {
  kind: 'safe_fix'
  id: string
  connectionId: string
  bucket: string
  actionId?: SafeFixActionId
  snapshotId?: string
  title: string
  severity?: 'critical' | 'high' | 'medium' | 'info'
  summary: string
  applied?: boolean
  rollback?: boolean
  diff?: string
  terraformHcl?: string
}

export interface SqlResultActionCard {
  kind: 'sql_result'
  id: string
  connectionId: string
  bucket: string
  key: string
  sql: string
  columns: string[]
  rows: Record<string, unknown>[]
  totalMatched: number
  scannedRows: number
  sourceTruncated?: boolean
}

export interface InsightSummaryActionCard {
  kind: 'insight_summary'
  id: string
  connectionId: string
  bucket: string
  prefix: string
  subtype: 'space' | 'lakehouse' | 'inventory'
  title: string
  metrics: Array<{ label: string; value: string; tone?: 'default' | 'warn' | 'good' }>
  hasInventoryOption?: boolean
  inventoryManifestKey?: string
  inventoryBucket?: string
}

export interface TransferJobActionCard {
  kind: 'transfer_job'
  id: string
  jobId: string
  jobKind: string
  title: string
  source?: string
  destination: string
  status: string
  itemsTotal: number
}

export type AgentActionCard =
  SafeFixActionCard | SqlResultActionCard | InsightSummaryActionCard | TransferJobActionCard

export interface AgentUiEffect {
  kind: 'refresh_views'
  connectionId?: string
  bucket?: string
  reason: string
}

function fmtBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Derive structured, actionable UI cards from a completed Agent tool execution.
 * Used both live during streaming and deterministically when replaying saved sessions.
 */
export function extractActionCardsFromToolResult(
  callId: string,
  toolName: string,
  input: unknown,
  output: unknown,
): AgentActionCard[] {
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out = parseJsonObject(output)
  if (!out) return []

  const conn =
    typeof out.connectionId === 'string' && out.connectionId.trim()
      ? out.connectionId.trim()
      : typeof out.profile === 'string' && out.profile.trim()
        ? out.profile.trim()
        : typeof inp.profile === 'string' && inp.profile.trim()
          ? inp.profile.trim()
          : 'sandbox'

  if (toolName === 'inspect_storage') {
    const op = String(inp.operation || '')
    const p = (inp.params && typeof inp.params === 'object' ? inp.params : {}) as Record<
      string,
      unknown
    >
    const rawTarget =
      typeof inp.target === 'string' ? inp.target.replace(/^(s3|oss|cos):\/\//i, '') : ''
    const slash = rawTarget.indexOf('/')
    const bucket = String(p.bucket || (slash >= 0 ? rawTarget.slice(0, slash) : rawTarget) || '')
    const keyOrPrefix = String(p.key ?? p.prefix ?? (slash >= 0 ? rawTarget.slice(slash + 1) : ''))

    if (op === 'sql_query' && Array.isArray(out.columns) && Array.isArray(out.rows)) {
      const columns = out.columns.filter((c): c is string => typeof c === 'string').slice(0, 12)
      const rows = (out.rows as Record<string, unknown>[]).slice(0, 5)
      if (bucket && keyOrPrefix && columns.length > 0) {
        return [
          {
            kind: 'sql_result',
            id: `card_${callId}_sql`,
            connectionId: conn,
            bucket,
            key: keyOrPrefix,
            sql: String(p.sql || 'SELECT * FROM data LIMIT 50'),
            columns,
            rows,
            totalMatched: Number(out.totalMatched ?? rows.length) || 0,
            scannedRows: Number(out.scannedRows ?? rows.length) || 0,
            sourceTruncated: Boolean(out.truncatedSource ?? out.sourceTruncated),
          },
        ]
      }
    }

    if (op === 'audit' && Array.isArray(out.actionableFindings)) {
      const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, info: 3 }
      const fixable = (out.actionableFindings as Array<Record<string, unknown>>)
        .filter((f) => typeof f.fixActionId === 'string' && typeof f.bucket === 'string')
        .sort((a, b) => (rank[String(a.severity)] ?? 9) - (rank[String(b.severity)] ?? 9))
        .slice(0, 3)
      return fixable.map((f, idx) => ({
        kind: 'safe_fix',
        id: `card_${callId}_fix_${idx}`,
        connectionId: typeof out.profile === 'string' && out.profile ? out.profile : conn,
        bucket: String(f.bucket),
        actionId: f.fixActionId as SafeFixActionId,
        title: String(f.fixLabel || f.title || f.fixActionId),
        severity: (['critical', 'high', 'medium', 'info'].includes(String(f.severity))
          ? String(f.severity)
          : 'medium') as SafeFixActionCard['severity'],
        summary: String(f.title || f.detail || '').slice(0, 160),
      }))
    }

    if (
      (op === 'space_analytics' || op === 'inventory_analyze') &&
      typeof out.totalBytes === 'number'
    ) {
      const bkt = String(out.bucket || bucket)
      const pfx = typeof out.prefix === 'string' ? out.prefix : keyOrPrefix
      const scannedObj = Number(out.scannedObjects ?? out.totalObjects ?? 0)
      const smallCnt = Number(out.smallObjectCount ?? 0)
      const monthlyUsd = Number(out.estimatedMonthlyUsd ?? 0)
      const invs = Array.isArray(out.discoveredInventories)
        ? (out.discoveredInventories as Array<Record<string, unknown>>)
        : []
      const firstInv = invs[0]
      const invSrc =
        out.inventorySource && typeof out.inventorySource === 'object'
          ? (out.inventorySource as Record<string, unknown>)
          : undefined
      const analyzedManifestKey =
        (typeof invSrc?.manifestKey === 'string' && invSrc.manifestKey) ||
        (op === 'inventory_analyze' && typeof p.manifestKey === 'string' && p.manifestKey) ||
        (op === 'inventory_analyze' && typeof p.key === 'string' && p.key) ||
        undefined
      const analyzedInvBucket =
        (typeof p.inventoryBucket === 'string' && p.inventoryBucket.trim()) ||
        (analyzedManifestKey ? bkt : undefined)
      const manifestKey =
        analyzedManifestKey ||
        (firstInv && typeof firstInv.manifestKey === 'string' ? firstInv.manifestKey : undefined)
      const invBucket = analyzedInvBucket || (firstInv ? String(firstInv.bucket || bkt) : undefined)
      return [
        {
          kind: 'insight_summary',
          id: `card_${callId}_space`,
          connectionId: conn,
          bucket: bkt,
          prefix: pfx,
          subtype: op === 'inventory_analyze' ? 'inventory' : 'space',
          title: `${bkt}${pfx ? `/${pfx}` : ''}`,
          metrics: [
            { label: 'Size', value: fmtBytesCompact(out.totalBytes) },
            { label: out.truncated ? 'Sampled' : 'Objects', value: scannedObj.toLocaleString() },
            {
              label: 'Est. Cost',
              value:
                monthlyUsd > 0 && monthlyUsd < 0.01 ? '<$0.01/mo' : `$${monthlyUsd.toFixed(2)}/mo`,
            },
            ...(smallCnt > 0
              ? [{ label: 'Small <128K', value: smallCnt.toLocaleString(), tone: 'warn' as const }]
              : []),
          ],
          hasInventoryOption: Boolean(manifestKey),
          inventoryManifestKey: manifestKey,
          inventoryBucket: invBucket,
        },
      ]
    }

    if (op === 'lakehouse' && Array.isArray(out.tables)) {
      const tables = out.tables as Array<Record<string, unknown>>
      const formats = Array.from(
        new Set(tables.map((t) => String(t.format || '').toUpperCase()).filter(Boolean)),
      )
      const orphans = tables.reduce(
        (s, t) => s + (Array.isArray(t.orphanCandidates) ? t.orphanCandidates.length : 0),
        0,
      )
      const smallFiles = tables.reduce((s, t) => s + (Number(t.smallFilesUnder32MiB) || 0), 0)
      return [
        {
          kind: 'insight_summary',
          id: `card_${callId}_lh`,
          connectionId: conn,
          bucket,
          prefix: keyOrPrefix,
          subtype: 'lakehouse',
          title: `${bucket}${keyOrPrefix ? `/${keyOrPrefix}` : ''} · Lakehouse`,
          metrics: [
            {
              label: 'Tables',
              value: `${tables.length}${formats.length ? ` (${formats.join('/')})` : ''}`,
              tone: tables.length > 0 ? 'good' : 'default',
            },
            {
              label: 'Small Files',
              value: smallFiles.toLocaleString(),
              tone: smallFiles > 0 ? 'warn' : 'default',
            },
            {
              label: 'Orphans',
              value: orphans.toLocaleString(),
              tone: orphans > 0 ? 'warn' : 'good',
            },
          ],
        },
      ]
    }
  }

  if (toolName === 'propose_bucket_change') {
    const snapId = typeof out.snapshotId === 'string' ? out.snapshotId : undefined
    const bkt = typeof out.bucket === 'string' ? out.bucket : String(inp.bucket || '')
    const actionId =
      typeof inp.safe_fix_action === 'string' ? (inp.safe_fix_action as SafeFixActionId) : undefined
    const isOpsSnap = Boolean(snapId?.startsWith('ops_'))
    const isRollback = Boolean(
      out.status === 'rollback-preview' ||
        out.status === 'rolled-back' ||
        (typeof inp.rollback_snapshot_id === 'string' && inp.rollback_snapshot_id.trim()),
    )
    const isApplied = Boolean(
      out.applied === true ||
        out.status === 'applied' ||
        out.status === 'rolled-back' ||
        (out.ok === true && out.verified !== undefined),
    )
    if (snapId && bkt && (isOpsSnap || actionId || isApplied)) {
      return [
        {
          kind: 'safe_fix',
          id: `card_${callId}_proposal`,
          connectionId:
            typeof out.connectionId === 'string' && out.connectionId ? out.connectionId : conn,
          bucket: bkt,
          actionId,
          snapshotId: isOpsSnap ? snapId : undefined,
          title: String(out.title || out.summary || `Safe Change on ${bkt}`),
          summary: String(out.summary || out.title || '').slice(0, 160),
          applied: isApplied,
          ...(isRollback ? { rollback: true } : {}),
          ...(isRollback && typeof out.diff === 'string' ? { diff: out.diff } : {}),
          ...(isRollback && typeof out.terraformHcl === 'string'
            ? { terraformHcl: out.terraformHcl }
            : {}),
        },
      ]
    }
  }

  if (toolName === 'execute_storage_action') {
    const job =
      out.job && typeof out.job === 'object' ? (out.job as Record<string, unknown>) : undefined
    if (job && typeof job.id === 'string') {
      return [
        {
          kind: 'transfer_job',
          id: `card_${callId}_job`,
          jobId: job.id,
          jobKind: String(job.kind || inp.action || 'transfer'),
          title: String(job.title || 'Storage Transfer'),
          source: typeof job.source === 'string' ? job.source : undefined,
          destination: String(job.destination || ''),
          status: String(job.status || 'running'),
          itemsTotal: Number(job.itemsTotal ?? 0) || 0,
        },
      ]
    }
  }

  return []
}
