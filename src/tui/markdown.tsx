/**
 * Clean, zero-dependency Markdown renderer for Ink Terminal UI.
 * Renders headings, bold, inline code, bullet lists, aligned Markdown tables, and fenced code blocks.
 */
import { Box, Text } from 'ink'
import type { ReactNode } from 'react'

function renderInline(line: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let idx = 0
  for (const m of line.matchAll(re)) {
    const start = m.index ?? 0
    if (start > last) {
      out.push(<Text key={`${keyPrefix}_t_${idx++}`}>{line.slice(last, start)}</Text>)
    }
    const token = m[0]!
    if (token.startsWith('`')) {
      out.push(
        <Text key={`${keyPrefix}_c_${idx++}`} color="cyan">
          {token.slice(1, -1)}
        </Text>,
      )
    } else if (token.startsWith('**')) {
      out.push(
        <Text key={`${keyPrefix}_b_${idx++}`} bold>
          {token.slice(2, -2)}
        </Text>,
      )
    }
    last = start + token.length
  }
  if (last < line.length) {
    out.push(<Text key={`${keyPrefix}_e_${idx++}`}>{line.slice(last)}</Text>)
  }
  return out
}

type Block =
  | { id: string; kind: 'code'; lang: string; lines: Array<{ id: string; text: string }> }
  | { id: string; kind: 'table'; rows: Array<{ id: string; cells: string[] }> }
  | { id: string; kind: 'line'; text: string }

function parseBlocks(md: string): Block[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const startLine = i
    const line = lines[i]!
    const fence = /^```([^\s`]*)/.exec(line.trim())
    if (fence) {
      const lang = fence[1] || ''
      const codeLines: Array<{ id: string; text: string }> = []
      i++
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push({ id: `cl_${startLine}_${i}`, text: lines[i]! })
        i++
      }
      i++
      blocks.push({ id: `blk_code_${startLine}`, kind: 'code', lang, lines: codeLines })
      continue
    }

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
          .map((cell) => cell.trim())
      const rows: Array<{ id: string; cells: string[] }> = [
        { id: `tr_${startLine}_h`, cells: splitRow(line) },
      ]
      i += 2
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push({ id: `tr_${startLine}_${i}`, cells: splitRow(lines[i]!) })
        i++
      }
      blocks.push({ id: `blk_tbl_${startLine}`, kind: 'table', rows })
      continue
    }

    blocks.push({ id: `blk_ln_${startLine}`, kind: 'line', text: line })
    i++
  }
  return blocks
}

export function MarkdownText({ text }: { text: string }) {
  const blocks = parseBlocks(text)
  return (
    <Box flexDirection="column">
      {blocks.map((b) => {
        if (b.kind === 'code') {
          return (
            <Box
              key={b.id}
              flexDirection="column"
              borderStyle="round"
              borderColor="gray"
              paddingX={1}
              marginY={0}
            >
              {b.lang ? (
                <Text color="gray" dimColor>
                  {b.lang}
                </Text>
              ) : null}
              {b.lines.map((cl) => (
                <Text key={cl.id} color="greenBright">
                  {cl.text}
                </Text>
              ))}
            </Box>
          )
        }
        if (b.kind === 'table') {
          const cols = Math.max(...b.rows.map((r) => r.cells.length))
          const widths = Array.from({ length: cols }, (_, ci) =>
            Math.min(38, Math.max(...b.rows.map((r) => (r.cells[ci] || '').length), 3)),
          )
          return (
            <Box key={b.id} flexDirection="column" marginY={0}>
              {b.rows.map((row) => {
                const isHeader = row.id.endsWith('_h')
                return (
                  <Text key={row.id} bold={isHeader} color={isHeader ? 'cyan' : undefined}>
                    {widths
                      .map((w, ci) => (row.cells[ci] || '').slice(0, w).padEnd(w, ' '))
                      .join(' │ ')}
                  </Text>
                )
              })}
            </Box>
          )
        }

        const t = b.text
        if (!t.trim()) return <Text key={b.id}> </Text>
        const hMatch = /^(#{1,3})\s+(.*)$/.exec(t)
        if (hMatch) {
          return (
            <Text key={b.id} bold color={hMatch[1]!.length === 1 ? 'cyan' : 'yellow'}>
              {hMatch[2]}
            </Text>
          )
        }
        if (/^[-*]\s+/.test(t.trim())) {
          const indent = t.match(/^\s*/)?.[0]?.length ?? 0
          return (
            <Box key={b.id} paddingLeft={Math.min(indent, 6)}>
              <Text color="cyan">• </Text>
              <Text>{renderInline(t.trim().slice(2), b.id)}</Text>
            </Box>
          )
        }
        if (t.trim().startsWith('> ')) {
          return (
            <Box key={b.id} paddingLeft={1}>
              <Text color="gray">│ {t.trim().slice(2)}</Text>
            </Box>
          )
        }
        return <Text key={b.id}>{renderInline(t, b.id)}</Text>
      })}
    </Box>
  )
}
