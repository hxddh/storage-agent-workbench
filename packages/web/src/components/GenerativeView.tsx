import type { GenerativeViewSpec } from '@storage-agent/core/client'

/**
 * Agent-Native Generative UI renderer for `ui_view` events emitted by `render_view`.
 * Renders live interactive metrics, bar charts, tables (with CSV copy), diffs,
 * 9-layer access graphs, and forensic timelines directly inside the thread stream.
 */
function escapeCsvCell(raw: unknown): string {
  let str = raw === null || raw === undefined ? '' : String(raw)
  // Neutralize spreadsheet formula injection (=, +, -, @, leading tab/CR)
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`
  if (/[",\r\n]/.test(str)) return `"${str.replaceAll('"', '""')}"`
  return str
}

export function GenerativeView({ view }: { view: GenerativeViewSpec }) {
  const { kind, title, subtitle, data } = view

  const copyCsv = (columns: string[], rows: Record<string, unknown>[]) => {
    const csv = [
      columns.map(escapeCsvCell).join(','),
      ...rows.map((r) => columns.map((c) => escapeCsvCell(r[c])).join(',')),
    ].join('\r\n')
    void navigator.clipboard?.writeText(csv)
  }

  return (
    <div className="inline-card" style={{ borderColor: 'rgba(56, 189, 248, 0.35)' }}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
        <div>
          <strong style={{ fontSize: 13.5 }}>{title}</strong>
          {subtitle && <div style={{ fontSize: 12, color: 'var(--muted)' }}>{subtitle}</div>}
        </div>
        <span className="pill ok">{kind}</span>
      </div>

      {kind === 'metrics' && Array.isArray(data.items) && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
            gap: 8,
          }}
        >
          {(data.items as Array<{ label: string; value: string | number; status?: string }>).map(
            (item, i) => (
              <div key={i} className="sim-box" style={{ marginTop: 0 }}>
                <div className="muted-mono" style={{ fontSize: 11 }}>
                  {item.label}
                </div>
                <div
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    marginTop: 2,
                    color:
                      item.status === 'danger'
                        ? 'var(--danger)'
                        : item.status === 'warn'
                          ? 'var(--warn)'
                          : item.status === 'ok'
                            ? 'var(--ok)'
                            : 'var(--text)',
                  }}
                >
                  {String(item.value)}
                </div>
              </div>
            ),
          )}
        </div>
      )}

      {kind === 'bar_chart' && Array.isArray(data.columns) && Array.isArray(data.rows) && (
        <InlineBarChart
          columns={data.columns as string[]}
          rows={data.rows as Record<string, unknown>[]}
        />
      )}

      {kind === 'table' && Array.isArray(data.columns) && Array.isArray(data.rows) && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
            <button
              type="button"
              className="btn"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={() =>
                copyCsv(data.columns as string[], data.rows as Record<string, unknown>[])
              }
            >
              Copy CSV
            </button>
          </div>
          <div style={{ overflowX: 'auto', maxHeight: 300 }}>
            <table>
              <thead>
                <tr>
                  {(data.columns as string[]).map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(data.rows as Record<string, unknown>[]).slice(0, 100).map((r, i) => (
                  <tr key={i}>
                    {(data.columns as string[]).map((c) => (
                      <td key={c}>{String(r[c] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {kind === 'diff' && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
            gap: 8,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div className="muted-mono" style={{ color: 'var(--danger)', marginBottom: 4 }}>
              BEFORE
            </div>
            <pre style={{ maxHeight: 240 }}>
              {typeof data.before === 'string'
                ? data.before
                : JSON.stringify(data.before ?? null, null, 2)}
            </pre>
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="muted-mono" style={{ color: 'var(--ok)', marginBottom: 4 }}>
              AFTER
            </div>
            <pre style={{ maxHeight: 240 }}>
              {typeof data.after === 'string'
                ? data.after
                : JSON.stringify(data.after ?? null, null, 2)}
            </pre>
          </div>
        </div>
      )}

      {kind === 'access_graph' && Array.isArray(data.layers) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {typeof data.decision === 'string' && (
            <div style={{ marginBottom: 4 }}>
              <span className={`pill ${data.decision === 'ALLOW' ? 'ok' : 'danger'}`}>
                FINAL: {data.decision}
              </span>
            </div>
          )}
          {(
            data.layers as Array<{
              layer?: string
              name?: string
              effect?: string
              decision?: string
              reason?: string
              detail?: string
            }>
          ).map((entry, i) => {
            const label = entry.layer ?? entry.name ?? `Layer ${i + 1}`
            const verdict = (entry.effect ?? entry.decision ?? 'NEUTRAL').toUpperCase()
            const note = entry.reason ?? entry.detail ?? ''
            const isDeny = verdict.includes('DENY') || verdict === 'BLOCKED'
            const isAllow = verdict === 'ALLOW'
            return (
              <div
                key={i}
                className="trace-item"
                style={{
                  borderLeftColor: isDeny
                    ? 'var(--danger)'
                    : isAllow
                      ? 'var(--ok)'
                      : 'var(--muted)',
                }}
              >
                <strong>{label}</strong> —{' '}
                <span className={`pill ${isDeny ? 'danger' : isAllow ? 'ok' : ''}`}>{verdict}</span>
                {note ? ` · ${note}` : ''}
              </div>
            )
          })}
        </div>
      )}

      {kind === 'timeline' && Array.isArray(data.events) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {(
            data.events as Array<{
              time: string
              actor: string
              action: string
              risk?: string
            }>
          ).map((ev, i) => (
            <div key={i} className="trace-item">
              <span className="muted-mono">{ev.time}</span> · <strong>{ev.actor}</strong> →{' '}
              <code>{ev.action}</code>
              {ev.risk && (
                <span
                  className={`pill ${ev.risk === 'high' || ev.risk === 'critical' ? 'danger' : 'warn'}`}
                  style={{ marginLeft: 6 }}
                >
                  {ev.risk}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.replaceAll(',', ''))
    if (Number.isFinite(n)) return n
  }
  return null
}

function InlineBarChart({ columns, rows }: { columns: string[]; rows: Record<string, unknown>[] }) {
  if (columns.length < 2 || rows.length === 0) return null
  const labelCol = columns[0]!
  const numCol = columns.find((c, i) => i > 0 && toFiniteNumber(rows[0]?.[c]) !== null)
  if (!numCol) return null

  const items = rows.slice(0, 12).map((r) => ({
    label: String(r[labelCol] ?? '(null)').slice(0, 28),
    value: toFiniteNumber(r[numCol]) ?? 0,
  }))
  const maxVal = Math.max(...items.map((x) => Math.abs(x.value)), 1)

  return (
    <div className="sim-box" style={{ marginTop: 0 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, color: 'var(--accent)' }}>
        {labelCol} vs {numCol} (top {items.length})
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {items.map((item, i) => {
          const pct = Math.max(2, Math.round((Math.abs(item.value) / maxVal) * 100))
          return (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
              <div
                style={{
                  width: 170,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {item.label}
              </div>
              <div
                style={{
                  flex: 1,
                  background: 'var(--panel-2)',
                  borderRadius: 4,
                  height: 14,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    background: 'linear-gradient(90deg, #2563eb, #38bdf8)',
                    borderRadius: 4,
                  }}
                />
              </div>
              <div style={{ width: 95, textAlign: 'right', fontFamily: 'var(--mono)' }}>
                {item.value.toLocaleString()}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
