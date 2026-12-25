import { Fragment, type ReactNode } from 'react'

interface MarkdownViewProps {
  text: string
  onOpenEvidence?: (callId: string) => void
  onRunSql?: (sql: string) => void
}

/**
 * Zero-dependency lightweight Markdown renderer for Storage Agent answers.
 * Supports headings, fenced code blocks (with 1-click Copy & "Run in SQL Lab"),
 * Markdown tables, lists, bold/inline-code, and clickable `#ev-<callId>` evidence links.
 */
export function MarkdownView({ text, onOpenEvidence, onRunSql }: MarkdownViewProps) {
  const blocks = parseBlocks(text)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, lineHeight: 1.55 }}>
      {blocks.map((block, i) => {
        if (block.type === 'code') {
          const isSql = /^(sql|duckdb)$/i.test(block.lang)
          return (
            <div
              key={i}
              style={{
                border: '1px solid #2a3347',
                borderRadius: 6,
                overflow: 'hidden',
                background: '#0b101b',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '4px 10px',
                  background: '#131b2c',
                  fontSize: 11,
                  color: '#94a3b8',
                }}
              >
                <span>{block.lang || 'code'}</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  {isSql && onRunSql && (
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={() => onRunSql(block.code)}
                    >
                      Run SQL
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => navigator.clipboard?.writeText(block.code)}
                  >
                    Copy
                  </button>
                </div>
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 10,
                  overflowX: 'auto',
                  fontSize: 12,
                  color: '#e2e8f0',
                }}
              >
                <code>{block.code}</code>
              </pre>
            </div>
          )
        }
        if (block.type === 'table') {
          return (
            <div key={i} style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr>
                    {block.headers.map((h, hi) => (
                      <th
                        key={hi}
                        style={{
                          textAlign: 'left',
                          padding: '6px 8px',
                          borderBottom: '1px solid #334155',
                          color: '#93c5fd',
                        }}
                      >
                        {renderInline(h, onOpenEvidence)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={ri}>
                      {row.map((cell, ci) => (
                        <td
                          key={ci}
                          style={{
                            padding: '5px 8px',
                            borderBottom: '1px solid #1e293b',
                          }}
                        >
                          {renderInline(cell, onOpenEvidence)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (block.type === 'heading') {
          const sizes: Record<number, number> = { 1: 18, 2: 16, 3: 14, 4: 13 }
          return (
            <div
              key={i}
              style={{
                fontWeight: 700,
                fontSize: sizes[block.level] ?? 13,
                color: '#f8fafc',
                marginTop: 4,
              }}
            >
              {renderInline(block.text, onOpenEvidence)}
            </div>
          )
        }
        if (block.type === 'list') {
          return (
            <ul key={i} style={{ margin: 0, paddingLeft: 20 }}>
              {block.items.map((item, ii) => (
                <li key={ii} style={{ marginBottom: 3 }}>
                  {renderInline(item, onOpenEvidence)}
                </li>
              ))}
            </ul>
          )
        }
        return (
          <p key={i} style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
            {renderInline(block.text, onOpenEvidence)}
          </p>
        )
      })}
    </div>
  )
}

type Block =
  | { type: 'code'; lang: string; code: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'heading'; level: number; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'paragraph'; text: string }

function parseBlocks(raw: string): Block[] {
  const lines = raw.split(/\r?\n/)
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i++
      continue
    }
    const fence = /^```([a-zA-Z0-9_-]*)\s*$/.exec(line.trim())
    if (fence) {
      const lang = fence[1] ?? ''
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!)
        i++
      }
      i++ // closing fence
      out.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      out.push({ type: 'heading', level: heading[1]!.length, text: heading[2]! })
      i++
      continue
    }
    // Markdown table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
    ) {
      const splitRow = (r: string) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim())
      const headers = splitRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(splitRow(lines[i]!))
        i++
      }
      out.push({ type: 'table', headers, rows })
      continue
    }
    // Unordered or ordered list
    if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*(?:[-*]|\d+\.)\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))
        i++
      }
      out.push({ type: 'list', items })
      continue
    }
    // Paragraph
    const para: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.trim().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i]!) &&
      !(
        lines[i]!.includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
      )
    ) {
      para.push(lines[i]!)
      i++
    }
    out.push({ type: 'paragraph', text: para.join('\n') })
  }
  return out
}

function renderInline(
  text: string,
  onOpenEvidence?: (callId: string) => void,
  depth = 0,
): ReactNode[] {
  const tokenRe =
    /(\[[^\]]+\]\(#ev-[a-zA-Z0-9_-]+\)|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|#ev-[a-zA-Z0-9_-]+|`[^`]+`|\*\*[^*]+\*\*)/g
  const parts: ReactNode[] = []
  let last = 0
  let idx = 0
  for (const m of text.matchAll(tokenRe)) {
    const start = m.index ?? 0
    if (start > last) parts.push(<Fragment key={idx++}>{text.slice(last, start)}</Fragment>)
    const tok = m[0]!
    const evLink = /^\[([^\]]+)\]\(#ev-([a-zA-Z0-9_-]+)\)$/.exec(tok)
    const httpLink = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(tok)
    if (evLink) {
      const callId = evLink[2]!
      parts.push(
        <button
          key={idx++}
          type="button"
          className="pill"
          style={{
            cursor: 'pointer',
            border: '1px solid #38bdf8',
            background: '#0c233a',
            color: '#7dd3fc',
          }}
          onClick={() => onOpenEvidence?.(callId)}
        >
          {evLink[1]} (#ev-{callId})
        </button>,
      )
    } else if (httpLink) {
      parts.push(
        <a
          key={idx++}
          href={httpLink[2]!}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: '#38bdf8', textDecoration: 'underline' }}
        >
          {depth < 2 ? renderInline(httpLink[1]!, onOpenEvidence, depth + 1) : httpLink[1]!}
        </a>,
      )
    } else if (tok.startsWith('#ev-')) {
      const callId = tok.slice(4)
      parts.push(
        <button
          key={idx++}
          type="button"
          className="pill"
          style={{
            cursor: 'pointer',
            border: '1px solid #38bdf8',
            background: '#0c233a',
            color: '#7dd3fc',
          }}
          onClick={() => onOpenEvidence?.(callId)}
        >
          {tok}
        </button>,
      )
    } else if (tok.startsWith('`')) {
      parts.push(
        <code
          key={idx++}
          style={{
            background: '#1e293b',
            padding: '1px 5px',
            borderRadius: 4,
            fontSize: '0.9em',
            color: '#93c5fd',
          }}
        >
          {tok.slice(1, -1)}
        </code>,
      )
    } else if (tok.startsWith('**')) {
      const inner = tok.slice(2, -2)
      parts.push(
        <strong key={idx++}>
          {depth < 2 ? renderInline(inner, onOpenEvidence, depth + 1) : inner}
        </strong>,
      )
    }
    last = start + tok.length
  }
  if (last < text.length) parts.push(<Fragment key={idx++}>{text.slice(last)}</Fragment>)
  return parts
}
