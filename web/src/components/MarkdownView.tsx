import { Check, Copy } from 'lucide-react'
import { Fragment, useState } from 'react'
import { copyToClipboard } from '../api'

function CodeBlock(props: { lang: string; code: string; uiLang?: 'zh' | 'en' }) {
  const [copied, setCopied] = useState(false)
  return (
    <div
      className="my-2.5 overflow-hidden rounded-xl border"
      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
    >
      <div
        className="flex items-center justify-between border-b px-3 py-1.5 font-mono-num text-[10.5px]"
        style={{
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-muted)',
          backgroundColor: 'var(--bg-panel)',
        }}
      >
        <span>{props.lang || 'code'}</span>
        <button
          type="button"
          onClick={() => {
            void copyToClipboard(props.code).then((ok) => {
              if (ok) {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              }
            })
          }}
          className="btn-ghost flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied
            ? props.uiLang === 'zh'
              ? '已复制'
              : 'Copied'
            : props.uiLang === 'zh'
              ? '复制'
              : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono-num text-[11px] leading-relaxed">
        <code>{props.code}</code>
      </pre>
    </div>
  )
}

function renderInline(text: string, onJumpUri?: (uri: string) => void) {
  const parts = text.split(
    /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|(?:s3|oss|cos):\/\/[^\s)`"'，。；：！？）》】]+)/g,
  )
  return parts.map((part, idx) => {
    if (!part) return null
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="break-all rounded-md px-1.5 py-0.5 font-mono-num text-[11px] text-indigo-700 dark:text-indigo-300"
          style={{ backgroundColor: 'var(--bg-elevated)' }}
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      )
    }
    const lm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    if (lm) {
      return (
        <a
          key={idx}
          href={lm[2]}
          target="_blank"
          rel="noreferrer"
          className="break-all text-indigo-600 underline decoration-indigo-500/35 hover:decoration-indigo-500 dark:text-indigo-400"
        >
          {lm[1]}
        </a>
      )
    }
    if (/^(?:s3|oss|cos):\/\//i.test(part) && onJumpUri) {
      const cleaned = part.replace(/[.,;:!?]+$/, '')
      const trailing = part.slice(cleaned.length)
      return (
        <Fragment key={idx}>
          <button
            type="button"
            onClick={() => onJumpUri(cleaned)}
            className="break-all font-mono-num text-[11.5px] text-indigo-600 underline decoration-indigo-500/35 hover:decoration-indigo-500 dark:text-indigo-400"
          >
            {cleaned}
          </button>
          {trailing}
        </Fragment>
      )
    }
    return <Fragment key={idx}>{part}</Fragment>
  })
}

export function MarkdownView(props: {
  text: string
  uiLang?: 'zh' | 'en'
  onJumpUri?: (uri: string) => void
}) {
  const lines = props.text.split('\n')
  const blocks: Array<
    | { kind: 'code'; lang: string; code: string }
    | { kind: 'table'; headers: string[]; rows: string[][] }
    | { kind: 'heading'; level: number; text: string }
    | { kind: 'list'; items: string[]; ordered: boolean }
    | { kind: 'quote'; text: string }
    | { kind: 'p'; text: string }
  > = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!)
        i++
      }
      i++
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') })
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
      blocks.push({ kind: 'table', headers, rows })
      continue
    }

    const hm = /^(#{1,4})\s+(.+)$/.exec(line.trim())
    if (hm) {
      blocks.push({ kind: 'heading', level: hm[1]!.length, text: hm[2]! })
      i++
      continue
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''))
        i++
      }
      blocks.push({ kind: 'list', items, ordered: false })
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      blocks.push({ kind: 'list', items, ordered: true })
      continue
    }

    if (line.trim().startsWith('> ')) {
      const qLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('> ')) {
        qLines.push(lines[i]!.trim().slice(2))
        i++
      }
      blocks.push({ kind: 'quote', text: qLines.join(' ') })
      continue
    }

    if (!line.trim()) {
      i++
      continue
    }

    const pLines: string[] = [line]
    i++
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.trim().startsWith('```') &&
      !lines[i]!.trim().startsWith('> ') &&
      !(
        lines[i]!.includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
      ) &&
      !/^#{1,4}\s+/.test(lines[i]!.trim()) &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!)
    ) {
      pLines.push(lines[i]!)
      i++
    }
    blocks.push({ kind: 'p', text: pLines.join('\n') })
  }

  return (
    <div className="space-y-2 break-words text-[12.5px] leading-relaxed">
      {blocks.map((b, idx) => {
        if (b.kind === 'code')
          return <CodeBlock key={idx} lang={b.lang} code={b.code} uiLang={props.uiLang} />
        if (b.kind === 'heading') {
          const cls =
            b.level === 1
              ? 'text-[14px] font-bold tracking-tight pt-1'
              : b.level === 2
                ? 'text-[13px] font-semibold tracking-tight pt-1'
                : b.level === 3
                  ? 'text-[12.5px] font-semibold'
                  : 'text-[12px] font-semibold opacity-90'
          return (
            <div key={idx} className={cls}>
              {renderInline(b.text, props.onJumpUri)}
            </div>
          )
        }
        if (b.kind === 'table') {
          return (
            <div
              key={idx}
              className="overflow-x-auto rounded-xl border"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <table className="w-full border-collapse text-left font-mono-num text-[11px]">
                <thead>
                  <tr style={{ backgroundColor: 'var(--bg-elevated)' }}>
                    {b.headers.map((h, hi) => (
                      <th
                        key={hi}
                        className="whitespace-nowrap border-b px-2.5 py-1.5 font-semibold"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r, ri) => (
                    <tr
                      key={ri}
                      className="border-b last:border-b-0"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      {r.map((c, ci) => (
                        <td key={ci} className="px-2.5 py-1.5">
                          {renderInline(c, props.onJumpUri)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        if (b.kind === 'list') {
          const Tag = b.ordered ? 'ol' : 'ul'
          return (
            <Tag key={idx} className={`space-y-1 pl-4 ${b.ordered ? 'list-decimal' : 'list-disc'}`}>
              {b.items.map((it, ii) => (
                <li key={ii}>{renderInline(it, props.onJumpUri)}</li>
              ))}
            </Tag>
          )
        }
        if (b.kind === 'quote') {
          return (
            <blockquote
              key={idx}
              className="border-l-2 border-indigo-500/50 pl-3 italic"
              style={{ color: 'var(--text-secondary)' }}
            >
              {renderInline(b.text, props.onJumpUri)}
            </blockquote>
          )
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            {renderInline(b.text, props.onJumpUri)}
          </p>
        )
      })}
    </div>
  )
}
