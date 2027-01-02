/** Turns a result into JSON text a model can take in, saying exactly what was left out. */
import { redactSecrets, redactValue } from '../safety/redact.js'

export const MAX_CHARS = 30_000
const MAX_STRING = 8_000

type Node = Record<string, unknown> | unknown[]

function arraysIn(node: unknown, path: string, out: Array<{ path: string; list: unknown[] }>) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) out.push({ path, list: node })
  for (const [k, v] of Object.entries(node as Node)) {
    // The rows of a table are cut as rows, never inside one.
    if (Array.isArray(node) && Array.isArray(v)) continue
    arraysIn(v, path ? `${path}.${k}` : k, out)
  }
}

/** What a list itself takes, without the lists inside it, which can be cut on their own. */
function ownSize(list: unknown[]): number {
  return JSON.stringify(list, function (this: unknown, _k, v) {
    return Array.isArray(v) && v !== list && v.length > 1 && !Array.isArray(this) ? undefined : v
  }).length
}

/** The beginning, and the end, where a log or an error says how it went. */
function ends(text: string, max: number): string {
  const tail = Math.floor(max / 5)
  return `${text.slice(0, max - tail)}… [${text.length - max} characters in between not shown] …${text.slice(-tail)}`
}

function clipStrings(node: unknown): void {
  if (!node || typeof node !== 'object') return
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && v.length > MAX_STRING) {
      ;(node as Record<string, unknown>)[k] = ends(v, MAX_STRING)
    } else clipStrings(v)
  }
}

function biggestList(node: unknown) {
  const lists: Array<{ path: string; list: unknown[] }> = []
  arraysIn(node, '', lists)
  return lists
    .filter((l) => l.list.length > 1)
    .map((l) => ({ ...l, size: ownSize(l.list) }))
    .sort((a, b) => b.size - a.size || b.path.length - a.path.length)[0]
}

const LAST_KEPT = 3

/** `offset`: leaves out that many entries of the longest list, to read on after a cut. */
export function toolText(value: unknown, offset = 0): string {
  // Before serialising: afterwards the quotes inside a string are escaped and secrets look different.
  const plain = redactValue(JSON.parse(JSON.stringify(value ?? null)))
  const longest = biggestList(plain)
  if (offset > 0) longest?.list.splice(0, offset)
  let text = JSON.stringify(plain)
  if (text.length > MAX_CHARS && plain && typeof plain === 'object') {
    clipStrings({ result: plain })
    const cut = new Map<unknown[], { path: string; count: number; tail: number }>()
    for (;;) {
      text = JSON.stringify(plain)
      if (text.length <= MAX_CHARS) break
      const biggest = biggestList(plain)
      if (!biggest) break
      const { list, path } = biggest
      const keep = Math.floor(list.length / 2)
      const tail = Math.min(LAST_KEPT, keep >> 2)
      cut.set(list, { path: path || 'list', count: cut.get(list)?.count ?? list.length, tail })
      list.splice(keep - tail, list.length - keep)
    }
    if (cut.size > 0) {
      const live: Array<{ path: string; list: unknown[] }> = []
      arraysIn(plain, '', live)
      const kept = new Set(live.map((l) => l.list))
      const shown = [...cut].filter(([list]) => kept.has(list))
      const at = longest && shown.find(([list]) => list === longest.list)?.[1]
      const readOn =
        at &&
        `${at.path}: the last ${at.tail} entries here are the end of the list. For those before them, make the same call with "offset": ${offset + longest.list.length - at.tail}.`
      const wrapped = Array.isArray(plain) ? { items: plain } : (plain as Record<string, unknown>)
      text = JSON.stringify({
        outputCut: shown.map(([l, t]) => `${t.path}: showing ${l.length} of ${t.count}`),
        ...(readOn ? { readOn } : {}),
        ...wrapped,
      })
    }
  }
  if (text.length > MAX_CHARS * 1.2) text = `${ends(text, MAX_CHARS)}\n[Cut. Ask for less.]`
  return redactSecrets(text)
}
