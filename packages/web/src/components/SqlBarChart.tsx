interface SqlBarChartProps {
  columns: string[]
  rows: Record<string, unknown>[]
}

/** Zero-dependency SVG horizontal bar chart for DuckDB SQL Lab numeric columns. */
export function SqlBarChart({ columns, rows }: SqlBarChartProps) {
  if (columns.length < 2 || rows.length === 0) return null
  const labelCol = columns[0]!
  const numCol = columns.find((c, i) => i > 0 && typeof rows[0]?.[c] === 'number')
  if (!numCol) return null

  const items = rows.slice(0, 12).map((r) => ({
    label: String(r[labelCol] ?? '(null)').slice(0, 28),
    value: Number(r[numCol] ?? 0),
  }))
  const maxVal = Math.max(...items.map((x) => Math.abs(x.value)), 1)

  return (
    <div className="card" style={{ padding: 12, marginBottom: 10 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, color: '#93c5fd' }}>
        Visual Distribution: {labelCol} vs {numCol} (top {items.length})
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
                  background: '#0f172a',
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
              <div style={{ width: 95, textAlign: 'right', fontFamily: 'monospace' }}>
                {item.value.toLocaleString()}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
