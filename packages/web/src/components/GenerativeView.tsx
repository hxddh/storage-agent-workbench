import { SqlBarChart } from './SqlBarChart'

export interface GenerativeViewPayload {
  id: string
  kind: 'metrics' | 'table' | 'bar_chart' | 'diff' | 'access_graph' | 'timeline'
  title: string
  subtitle?: string
  data: Record<string, unknown>
}

/**
 * True Agent-Native Generative UI renderer for `ui_view` events emitted by `render_view`.
 * Renders live interactive metrics, bar charts, tables, diffs, 9-layer access graphs,
 * and forensic timelines directly inside the conversation stream.
 */
export function GenerativeView({ view }: { view: GenerativeViewPayload }) {
  const { kind, title, subtitle, data } = view

  const copyCsv = (columns: string[], rows: Record<string, unknown>[]) => {
    const csv = [
      columns.join(','),
      ...rows.map((r) => columns.map((c) => JSON.stringify(r[c] ?? '')).join(',')),
    ].join('\n')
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
        <SqlBarChart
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
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <div>
            <div className="muted-mono" style={{ color: 'var(--danger)', marginBottom: 4 }}>
              BEFORE
            </div>
            <pre style={{ maxHeight: 240 }}>
              {typeof data.before === 'string'
                ? data.before
                : JSON.stringify(data.before ?? null, null, 2)}
            </pre>
          </div>
          <div>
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
          {(data.layers as Array<{ name: string; decision: string; detail?: string }>).map(
            (layer, i) => (
              <div
                key={i}
                className="trace-item"
                style={{
                  borderLeftColor:
                    layer.decision === 'DENY'
                      ? 'var(--danger)'
                      : layer.decision === 'ALLOW'
                        ? 'var(--ok)'
                        : 'var(--muted)',
                }}
              >
                <strong>{layer.name}</strong> —{' '}
                <span
                  className={`pill ${layer.decision === 'DENY' ? 'danger' : layer.decision === 'ALLOW' ? 'ok' : ''}`}
                >
                  {layer.decision}
                </span>
                {layer.detail ? ` · ${layer.detail}` : ''}
              </div>
            ),
          )}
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
