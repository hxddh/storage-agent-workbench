/**
 * Real-time LLM Cost Ledger & OpenTelemetry-Compatible Trajectory Recorder.
 *
 * Tracks per-turn / per-step latency, TTFT, prompt-cache hit ratio, estimated $USD
 * spend across Anthropic / OpenAI / Gemini / local models, and persists structured
 * trace spans in SQLite with OTLP JSON export for enterprise observability.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TokenUsage } from '../types.js'

export interface ModelPricing {
  /** USD per 1M uncached input tokens. */
  inputPerMillion: number
  /** USD per 1M cached input tokens. */
  cacheReadPerMillion: number
  /** USD per 1M output tokens. */
  outputPerMillion: number
}

const PRICING_RULES: Array<{ match: RegExp; pricing: ModelPricing }> = [
  // Local / free models
  {
    match: /(ollama|llama|qwen|mistral|deepseek-r1-distill|phi|mock|local)/i,
    pricing: { inputPerMillion: 0, cacheReadPerMillion: 0, outputPerMillion: 0 },
  },
  // Anthropic Claude family
  {
    match: /claude[-._]?(?:opus|4[-._]?opus|3[-._]?opus)/i,
    pricing: { inputPerMillion: 15, cacheReadPerMillion: 1.5, outputPerMillion: 75 },
  },
  {
    match: /claude[-._]?(?:haiku|3\.5[-._]?haiku|4[-._]?haiku)/i,
    pricing: { inputPerMillion: 0.8, cacheReadPerMillion: 0.08, outputPerMillion: 4 },
  },
  {
    match: /claude/i,
    pricing: { inputPerMillion: 3, cacheReadPerMillion: 0.3, outputPerMillion: 15 },
  },
  // OpenAI family
  {
    match: /(?:gpt-4\.1-nano|gpt-4o-mini|o4-mini|o3-mini|gpt-5-mini)/i,
    pricing: { inputPerMillion: 0.4, cacheReadPerMillion: 0.1, outputPerMillion: 1.6 },
  },
  {
    match: /(?:gpt-4\.1-mini)/i,
    pricing: { inputPerMillion: 0.4, cacheReadPerMillion: 0.1, outputPerMillion: 1.6 },
  },
  {
    match: /(?:gpt-5|gpt-4\.1|gpt-4o|o3|o1)/i,
    pricing: { inputPerMillion: 2.5, cacheReadPerMillion: 0.625, outputPerMillion: 10 },
  },
  // Google Gemini family
  {
    match: /gemini.*flash/i,
    pricing: { inputPerMillion: 0.15, cacheReadPerMillion: 0.0375, outputPerMillion: 0.6 },
  },
  {
    match: /gemini/i,
    pricing: { inputPerMillion: 1.25, cacheReadPerMillion: 0.31, outputPerMillion: 10 },
  },
  // DeepSeek hosted
  {
    match: /deepseek/i,
    pricing: { inputPerMillion: 0.55, cacheReadPerMillion: 0.14, outputPerMillion: 2.19 },
  },
]

export interface CostBreakdown {
  modelId: string
  inputCostUsd: number
  cacheReadCostUsd: number
  outputCostUsd: number
  totalCostUsd: number
  cacheHitRatioPct: number
}

export function lookupModelPricing(modelId: string): ModelPricing {
  for (const rule of PRICING_RULES) {
    if (rule.match.test(modelId)) return rule.pricing
  }
  return { inputPerMillion: 2.0, cacheReadPerMillion: 0.5, outputPerMillion: 8.0 }
}

export function estimateTokenCostUsd(
  modelId: string,
  usage?: Partial<TokenUsage> | null,
): CostBreakdown {
  const pricing = lookupModelPricing(modelId || 'unknown')
  const cached = Math.max(0, usage?.cacheReadTokens || 0)
  const totalIn = Math.max(0, usage?.inputTokens || 0)
  const uncachedIn = Math.max(0, totalIn - cached)
  const out = Math.max(0, usage?.outputTokens || 0)

  const inputCostUsd = (uncachedIn / 1_000_000) * pricing.inputPerMillion
  const cacheReadCostUsd = (cached / 1_000_000) * pricing.cacheReadPerMillion
  const outputCostUsd = (out / 1_000_000) * pricing.outputPerMillion
  const totalCostUsd = inputCostUsd + cacheReadCostUsd + outputCostUsd
  const denom = totalIn + cached > 0 ? Math.max(totalIn, cached) : 0
  const cacheHitRatioPct = denom > 0 ? Math.round((cached / denom) * 1000) / 10 : 0

  return {
    modelId: modelId || 'unknown',
    inputCostUsd: roundUsd(inputCostUsd),
    cacheReadCostUsd: roundUsd(cacheReadCostUsd),
    outputCostUsd: roundUsd(outputCostUsd),
    totalCostUsd: roundUsd(totalCostUsd),
    cacheHitRatioPct,
  }
}

function roundUsd(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000
}

export type TraceSpanKind = 'turn' | 'llm' | 'tool' | 'subagent' | 'verify'

export interface TraceSpan {
  spanId: string
  traceId: string
  parentSpanId?: string | null
  sessionId: string
  kind: TraceSpanKind
  name: string
  status: 'ok' | 'error' | 'cancelled'
  startedAt: string
  durationMs: number
  attributes: Record<string, string | number | boolean | null>
}

export class TrajectoryRecorder {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_spans (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        attributes_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_spans_session ON trace_spans(session_id, started_at);
    `)
  }

  record(input: Omit<TraceSpan, 'spanId'> & { spanId?: string }): TraceSpan {
    const span: TraceSpan = {
      spanId: input.spanId ?? randomUUID().replaceAll('-', '').slice(0, 16),
      traceId: input.traceId,
      parentSpanId: input.parentSpanId ?? null,
      sessionId: input.sessionId,
      kind: input.kind,
      name: input.name,
      status: input.status,
      startedAt: input.startedAt,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      attributes: input.attributes,
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO trace_spans
         (span_id, trace_id, parent_span_id, session_id, kind, name, status, started_at, duration_ms, attributes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        span.spanId,
        span.traceId,
        span.parentSpanId ?? null,
        span.sessionId,
        span.kind,
        span.name,
        span.status,
        span.startedAt,
        span.durationMs,
        JSON.stringify(span.attributes),
      )
    return span
  }

  deleteBySession(sessionId: string): void {
    this.db.prepare('DELETE FROM trace_spans WHERE session_id = ?').run(sessionId)
  }

  listBySession(sessionId: string, limit = 500): TraceSpan[] {
    const rows = this.db
      .prepare(`SELECT * FROM trace_spans WHERE session_id = ? ORDER BY started_at ASC LIMIT ?`)
      .all(sessionId, limit) as Array<{
      span_id: string
      trace_id: string
      parent_span_id: string | null
      session_id: string
      kind: string
      name: string
      status: string
      started_at: string
      duration_ms: number
      attributes_json: string
    }>
    return rows.map((r) => ({
      spanId: r.span_id,
      traceId: r.trace_id,
      parentSpanId: r.parent_span_id,
      sessionId: r.session_id,
      kind: r.kind as TraceSpanKind,
      name: r.name,
      status: r.status as TraceSpan['status'],
      startedAt: r.started_at,
      durationMs: r.duration_ms,
      attributes: JSON.parse(r.attributes_json) as TraceSpan['attributes'],
    }))
  }

  /** Export session spans in OpenTelemetry OTLP ResourceSpans JSON format. */
  exportOtelJson(sessionId: string): Record<string, unknown> {
    const spans = this.listBySession(sessionId)
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'storage-agent' } },
              { key: 'service.version', value: { stringValue: '52.0.0' } },
              { key: 'session.id', value: { stringValue: sessionId } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: '@storage-agent/core', version: '52.0.0' },
              spans: spans.map((s) => {
                const startNs = BigInt(Date.parse(s.startedAt) || Date.now()) * 1_000_000n
                const endNs = startNs + BigInt(s.durationMs) * 1_000_000n
                return {
                  traceId: s.traceId,
                  spanId: s.spanId,
                  ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                  name: `${s.kind}:${s.name}`,
                  startTimeUnixNano: startNs.toString(),
                  endTimeUnixNano: endNs.toString(),
                  status: { code: s.status === 'ok' ? 1 : 2, message: s.status },
                  attributes: Object.entries(s.attributes)
                    .filter(([, v]) => v !== null && v !== undefined)
                    .map(([key, v]) => ({
                      key,
                      value:
                        typeof v === 'number'
                          ? Number.isInteger(v)
                            ? { intValue: String(v) }
                            : { doubleValue: v }
                          : typeof v === 'boolean'
                            ? { boolValue: v }
                            : { stringValue: String(v) },
                    })),
                }
              }),
            },
          ],
        },
      ],
    }
  }
}
