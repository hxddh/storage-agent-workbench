/** Small, structured results the UI shows under a tool call, live and when a session is reopened. */
import type { FixId } from '../change/types.js'

export interface ChangeCard {
  kind: 'change'
  changeId: string
}

/** A finding the workbench can prepare a change for. */
export interface FixCard {
  kind: 'fix'
  connectionId: string
  bucket: string
  fix: FixId
  /** The audit finding it clears, for the `solves` of a plan step. */
  code: string
  title: string
  severity: string
}

export interface SqlCard {
  kind: 'sql'
  connectionId: string
  bucket: string
  key: string
  sql: string
  columns: string[]
  rows: Record<string, unknown>[]
  partial: boolean
}

/** Opens the matching insights view, which shows the numbers with their limits. */
export interface InsightCard {
  kind: 'insight'
  view: 'space' | 'lakehouse' | 'inventory'
  connectionId: string
  bucket: string
  prefix: string
  manifestKey?: string
  inventoryBucket?: string
}

/** An answer about the storage that the person can sort, open and choose from. */
export interface TableCard {
  kind: 'table'
  title: string
  sql: string
  columns: string[]
  rows: unknown[][]
  total?: number
  /** There are more rows than these. Without `total`, nobody counted them. */
  more?: true
}

export type AgentActionCard = ChangeCard | FixCard | SqlCard | InsightCard | TableCard

const SEVERITIES = ['critical', 'high', 'medium', 'info']
const severityRank = (s: string) => {
  const i = SEVERITIES.indexOf(s)
  return i < 0 ? 99 : i
}

export function cardsFromToolResult(
  tool: string,
  input: unknown,
  output: string,
): AgentActionCard[] {
  if (tool !== 'inspect_storage' && tool !== 'propose_change' && tool !== 'propose_goal') return []
  let out: Record<string, unknown>
  try {
    out = JSON.parse(output) as Record<string, unknown>
  } catch {
    return []
  }
  if (tool === 'propose_change' || tool === 'propose_goal') {
    return typeof out.id === 'string' ? [{ kind: 'change', changeId: out.id }] : []
  }
  const inp = (input ?? {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const at = { connectionId: str(out.connectionId), bucket: str(inp.bucket) }
  if (inp.operation === 'query') {
    if (!str(inp.show) || !Array.isArray(out.columns) || !Array.isArray(out.rows)) return []
    const { columns, rows, total, more } = out as unknown as TableCard
    return [{ kind: 'table', title: str(inp.show), sql: str(inp.sql), columns, rows, total, more }]
  }
  if (inp.operation === 'sql' && Array.isArray(out.columns) && Array.isArray(out.rows)) {
    return [
      {
        kind: 'sql',
        ...at,
        key: str(inp.key),
        sql: str(inp.sql),
        columns: (out.columns as string[]).slice(0, 12),
        rows: (out.rows as Record<string, unknown>[]).slice(0, 5),
        partial:
          Boolean(out.truncatedSource) || Boolean(out.resultTruncated) || out.rows.length > 5,
      },
    ]
  }
  if (inp.operation === 'space' || inp.operation === 'lakehouse') {
    return [{ kind: 'insight', view: inp.operation, ...at, prefix: str(inp.prefix) }]
  }
  if (inp.operation === 'inventory_analyze') {
    return [
      {
        kind: 'insight',
        view: 'inventory',
        ...at,
        prefix: str(inp.prefix),
        manifestKey: str(inp.manifestKey),
        inventoryBucket: str(inp.inventoryBucket) || undefined,
      },
    ]
  }
  if (inp.operation === 'audit') {
    const rawFindings: Array<{
      bucket: string
      fix: FixId
      code: string
      title: string
      severity: string
    }> = []
    if (Array.isArray(out.buckets)) {
      for (const b of out.buckets as Array<{ findings?: Array<Record<string, unknown>> }>) {
        for (const f of b.findings ?? []) {
          if (typeof f.fix === 'string' && typeof f.bucket === 'string') {
            rawFindings.push({
              bucket: f.bucket,
              fix: f.fix as FixId,
              code: str(f.code),
              title: str(f.title),
              severity: str(f.severity),
            })
          }
        }
      }
    } else if (Array.isArray(out.findings)) {
      for (const f of out.findings as Array<Record<string, unknown>>) {
        if (typeof f.fix !== 'string') continue
        const buckets = Array.isArray(f.buckets)
          ? (f.buckets as unknown[]).filter((x): x is string => typeof x === 'string')
          : typeof f.bucket === 'string'
            ? [f.bucket]
            : []
        if (buckets[0]) {
          rawFindings.push({
            bucket: buckets[0],
            fix: f.fix as FixId,
            code: str(f.code),
            title: str(f.title),
            severity: str(f.severity),
          })
        }
      }
    }
    return rawFindings
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
      .slice(0, 3)
      .map((f) => ({
        kind: 'fix',
        connectionId: at.connectionId,
        ...f,
      }))
  }
  return []
}
