/** Turns a result into JSON text a model can take in, saying exactly what was left out. */
import { redactSecrets, redactValue } from '../safety/redact.js'

export const MAX_CHARS = 30_000
const MAX_STRING = 8_000

type Node = Record<string, unknown> | unknown[]

function arraysIn(node: unknown, path: string, out: Array<{ path: string; list: unknown[] }>) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) out.push({ path, list: node })
  for (const [k, v] of Object.entries(node as Node)) arraysIn(v, path ? `${path}.${k}` : k, out)
}

/** What a list itself takes, without the lists inside it, which can be cut on their own. */
function ownSize(list: unknown[]): number {
  return JSON.stringify(list, (_k, v) =>
    Array.isArray(v) && v !== list && v.length > 1 ? undefined : v,
  ).length
}

function clipStrings(node: unknown): void {
  if (!node || typeof node !== 'object') return
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && v.length > MAX_STRING) {
      ;(node as Record<string, unknown>)[k] =
        `${v.slice(0, MAX_STRING)}… [${v.length - MAX_STRING} more characters not shown]`
    } else clipStrings(v)
  }
}

export function toolText(value: unknown): string {
  // Before serialising: afterwards the quotes inside a string are escaped and secrets look different.
  const plain = redactValue(JSON.parse(JSON.stringify(value ?? null)))
  let text = JSON.stringify(plain, null, 1)
  if (text.length > MAX_CHARS && plain && typeof plain === 'object') {
    const root = { result: plain } as { result: unknown }
    clipStrings(root)
    const total = new Map<unknown[], { path: string; count: number }>()
    for (;;) {
      text = JSON.stringify(plain, null, 1)
      if (text.length <= MAX_CHARS) break
      const lists: Array<{ path: string; list: unknown[] }> = []
      arraysIn(plain, '', lists)
      const biggest = lists
        .filter((l) => l.list.length > 1)
        .map((l) => ({ ...l, size: ownSize(l.list) }))
        .sort((a, b) => b.size - a.size || b.path.length - a.path.length)[0]
      if (!biggest) break
      if (!total.has(biggest.list)) {
        total.set(biggest.list, { path: biggest.path, count: biggest.list.length })
      }
      biggest.list.length = Math.floor(biggest.list.length / 2)
    }
    if (total.size > 0) {
      const live: Array<{ path: string; list: unknown[] }> = []
      arraysIn(plain, '', live)
      const kept = new Set(live.map((l) => l.list))
      const notShown = [...total]
        .filter(([list]) => kept.has(list))
        .map(([list, t]) => `${t.path || 'list'}: showing ${list.length} of ${t.count}`)
      const wrapped = Array.isArray(plain) ? { items: plain } : (plain as Record<string, unknown>)
      text = JSON.stringify({ outputCut: notShown, ...wrapped }, null, 1)
    }
  }
  if (text.length > MAX_CHARS * 1.2) {
    text = `${text.slice(0, MAX_CHARS)}\n… [cut: ${text.length - MAX_CHARS} more characters. Ask for less.]`
  }
  return redactSecrets(text)
}
