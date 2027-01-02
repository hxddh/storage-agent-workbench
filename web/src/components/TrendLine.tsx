/** One line: how much the bucket held each day. Drawn from the days the provider really reported. */
import { useState } from 'react'
import { formatBytes, type Lang } from '../i18n'

interface Point {
  date: string
  bytes: number
  objectCount?: number
}

const DAY = 86_400_000

/** A round step in binary units, so that the labels are whole numbers. */
function niceStep(range: number): number {
  const unit = 1024 ** Math.floor(Math.log(Math.max(range, 1)) / Math.log(1024))
  const raw = range / unit / 2
  const round = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((n) => n >= raw)
  return (round ?? 1000) * unit
}

export function TrendLine(props: { lang: Lang; points: Point[] }) {
  const points = props.points.filter(
    (p) => Number.isFinite(Date.parse(p.date)) && Number.isFinite(p.bytes) && p.bytes >= 0,
  )
  const [at, setAt] = useState<number | null>(null)
  if (points.length < 2) return null
  const zh = props.lang === 'zh'
  const values = points.map((p) => p.bytes)
  const max = Math.max(...values)
  const min = Math.min(...values)
  // From zero, unless that would press every change flat. The labels say where it starts.
  const from = min > max / 2 ? min : 0
  const step = niceStep(max - from || max || 1)
  const low = Math.floor(from / step) * step
  const high = Math.max(low + step, Math.ceil(max / step) * step)
  const ticks = Array.from(
    { length: Math.round((high - low) / step) + 1 },
    (_, i) => low + i * step,
  )

  const start = Date.parse(points[0]!.date)
  const span = Math.max(DAY, Date.parse(points.at(-1)!.date) - start)
  const finite = (n: number) => (Number.isFinite(n) ? n : 0)
  const x = (p: Point) => finite(((Date.parse(p.date) - start) / span) * 100)
  const y = (bytes: number) => finite(100 - ((bytes - low) / (high - low)) * 100)
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(p)} ${y(p.bytes)}`).join('')

  const change = points.at(-1)!.bytes - points[0]!.bytes
  const days = Math.round(span / DAY)
  const summary = `${zh ? `${days} 天` : `${days} days`} ${change < 0 ? '−' : '+'}${formatBytes(Math.abs(change))}`
  const shown = at === null || at >= points.length ? null : points[at]!
  const last = points.at(-1)!
  const dot = shown ?? last

  const find = (clientX: number, box: DOMRect) => {
    if (box.width <= 0) return
    const pct = ((clientX - box.left) / box.width) * 100
    let best = 0
    for (const [i, p] of points.entries()) {
      if (Math.abs(x(p) - pct) < Math.abs(x(points[best]!) - pct)) best = i
    }
    setAt(best)
  }

  return (
    <div data-testid="trend">
      <div className="mb-3.5 text-xs">
        <span className="font-semibold">{zh ? '容量变化' : 'Size over time'}</span>{' '}
        <span style={{ color: 'var(--text-secondary)' }}>{summary}</span>
      </div>
      <div className="flex gap-2">
        <div className="relative w-16 shrink-0 text-right font-mono-num text-[11px]">
          {ticks.map((v) => (
            <span
              key={v}
              className="absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${y(v)}%`, color: 'var(--text-muted)' }}
            >
              {formatBytes(v)}
            </span>
          ))}
        </div>
        <div
          role="img"
          aria-label={`${zh ? '容量变化' : 'Size over time'}: ${points[0]!.date} ${formatBytes(points[0]!.bytes)}, ${last.date} ${formatBytes(last.bytes)}`}
          className="relative h-28 min-w-0 flex-1"
          onPointerMove={(e) => find(e.clientX, e.currentTarget.getBoundingClientRect())}
          onPointerLeave={() => setAt(null)}
        >
          {ticks.map((v) => (
            <div
              key={v}
              className="absolute inset-x-0 h-px"
              style={{ top: `${y(v)}%`, backgroundColor: 'var(--border-subtle)' }}
            />
          ))}
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
            className="absolute inset-0 h-full w-full overflow-visible"
          >
            <path
              d={path}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {shown && (
            <div
              className="absolute inset-y-0 w-px"
              style={{ left: `${x(shown)}%`, backgroundColor: 'var(--border-strong)' }}
            />
          )}
          <div
            className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
            style={{
              left: `${x(dot)}%`,
              top: `${y(dot.bytes)}%`,
              backgroundColor: 'var(--accent)',
              borderColor: 'var(--bg-panel)',
            }}
          />
          {shown && (
            <div
              data-testid="trend-tooltip"
              className="surface-float pointer-events-none absolute top-0 z-10 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px]"
              style={x(shown) > 50 ? { right: `${102 - x(shown)}%` } : { left: `${x(shown) + 2}%` }}
            >
              <div className="font-semibold">{formatBytes(shown.bytes)}</div>
              <div style={{ color: 'var(--text-muted)' }}>
                {shown.objectCount !== undefined &&
                  `${shown.objectCount.toLocaleString()} ${zh ? '个对象' : 'objects'} · `}
                {shown.date.slice(0, 10)}
              </div>
            </div>
          )}
        </div>
      </div>
      <div
        className="mt-1.5 flex justify-between pl-18 font-mono-num text-[11px]"
        style={{ color: 'var(--text-muted)' }}
      >
        <span>{points[0]!.date.slice(0, 10)}</span>
        <span>{last.date.slice(0, 10)}</span>
      </div>
      <details className="mt-1.5 text-[11px]">
        <summary className="cursor-pointer" style={{ color: 'var(--text-muted)' }}>
          {zh ? '按天查看' : 'By day'}
        </summary>
        <div className="mt-1 max-h-44 overflow-y-auto">
          <table className="font-mono-num tabular-nums">
            <tbody>
              {[...points].reverse().map((p) => (
                <tr key={p.date}>
                  <td className="py-0.5 pr-5">{p.date.slice(0, 10)}</td>
                  <td className="py-0.5 pr-5 text-right">{formatBytes(p.bytes)}</td>
                  <td className="py-0.5 text-right">{p.objectCount?.toLocaleString() ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}
