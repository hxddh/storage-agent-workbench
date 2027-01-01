/**
 * Listings that were shown before, so that going back to a folder shows it at once. Each one is read
 * again when it is shown: this is never what an action is decided on, only what is seen meanwhile.
 */
import { apiJson, qs } from './api'
import type { ListPage } from './types'

export interface Place {
  conn: string
  bucket: string
  prefix: string
}
export const idOf = (p: Place) => `${p.conn}\0${p.bucket}\0${p.prefix}`

interface Seen {
  page: ListPage
  scroll: number
}
const KEEP = 60
const PAGE = 1000
/** A folder that is read again is read as far as it was, but not without an end. */
const MAX_PAGES = 30
const seen = new Map<string, Seen>()
const early = new Map<string, Promise<ListPage>>()

export const readPage = (p: Place, cursor?: string, signal?: AbortSignal) =>
  apiJson<ListPage>(`/api/objects${qs({ ...p, maxKeys: PAGE, cursor })}`, { signal })

/** Everything that was loaded before, read again. */
export async function readAgain(p: Place, rows: number, signal?: AbortSignal): Promise<ListPage> {
  const id = idOf(p)
  const first = early.get(id)
  early.delete(id)
  let page = await (first ?? readPage(p, undefined, signal))
  for (let n = 1; n < MAX_PAGES && page.nextCursor && size(page) < rows; n++) {
    page = join(page, await readPage(p, page.nextCursor, signal))
  }
  return page
}
export const size = (p: ListPage) => p.folders.length + p.objects.length
export const join = (a: ListPage, b: ListPage): ListPage => ({
  ...b,
  folders: [...a.folders, ...b.folders],
  objects: [...a.objects, ...b.objects],
})

/** Starts to read a folder when the mouse goes down on it: that is earlier than the second click. */
export function readEarly(p: Place): void {
  const id = idOf(p)
  if (early.has(id)) return
  const answer = readPage(p)
  early.set(id, answer)
  answer.catch(() => {})
  setTimeout(() => {
    if (early.get(id) === answer) early.delete(id)
  }, 2000)
}

/** "This folder is empty" is only said after looking, so an empty one is never remembered. */
export function remember(p: Place, page: ListPage): void {
  const id = idOf(p)
  const scroll = seen.get(id)?.scroll ?? 0
  seen.delete(id)
  if (size(page) === 0) return
  seen.set(id, { page, scroll })
  if (seen.size > KEEP) seen.delete(seen.keys().next().value!)
}
export function rememberScroll(p: Place, scroll: number): void {
  const s = seen.get(idOf(p))
  if (s) s.scroll = scroll
}
export const recall = (p: Place) => seen.get(idOf(p))
/** The same name can mean another account after a connection was saved. */
export function forgetLists(): void {
  seen.clear()
  early.clear()
}
