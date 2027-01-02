/**
 * Finds folders whose names carry dates, such as logs/dt=2023-12-27/, and that no lifecycle rule
 * looks after. Only names of folders are listed, with the same small request budget for a bucket of
 * any size. A listing is sorted, so the first page already holds the oldest dates.
 */
import { eachLimit } from '../change/jobs.js'
import type { StorageDriver } from '../drivers/types.js'
import { waitFor } from './space.js'

export const MAX_DATED_REQUESTS = 60
const TIME_LIMIT_MS = 30_000
const CONCURRENCY = 4
/** A folder of folders, such as logs/app-1/2024-01-01/, is looked into this far. */
const MAX_CHILDREN = 12
const DAY_MS = 864e5
/** app-2024-01-01, web-2024-01-01: so many different starts in one folder. */
const MAX_GROUPS = 8
/** Younger than this, there is nothing that has piled up. */
const MIN_AGE_DAYS = 30

export interface DatedFolder {
  /**
   * A folder, or the start of the dated names, such as logs/gw-20, when other names are next to them
   * or not all names were seen. Empty: the bucket.
   */
  prefix: string
  /** What all dated names in the folder start with, up to the century. A rule for this covers them. */
  start?: string
  /** Oldest and newest date in the names that were seen: a day, a month or a year. */
  since: string
  /** Absent when there are too many names to see the newest. */
  until?: string
  /** Names without a date start like this too. A rule would reach them. */
  mixed?: boolean
}

export interface DatedReport {
  folders: DatedFolder[]
  /** Folders without a rule whose names say nothing about time. */
  undated: number
  /** Folders not looked into: too deep, not allowed, or the budget or the time ran out. */
  notRead: number
  /** The top of the bucket has more names than one page. */
  moreAtTop?: boolean
  requests: number
}

const YEAR = '(20\\d\\d)'
const MONTH = '(0[1-9]|1[0-2])'
const DAY = '(0[1-9]|[12]\\d|3[01])'
const FULL = new RegExp(`(?<!\\d)${YEAR}([-_.]?)${MONTH}\\2${DAY}(?!\\d)`)
const TO_MONTH = new RegExp(`(?<!\\d)${YEAR}[-_.]${MONTH}(?![\\d])`)
/** Without a separator these are too easily some other number, so they must be the whole value. */
const COMPACT_MONTH = new RegExp(`^(?:[A-Za-z_]+=)?${YEAR}${MONTH}$`)
const ONLY_YEAR = new RegExp(`^(?:[A-Za-z_]+=)?${YEAR}$`)
const PART = /^(?:[A-Za-z_]+=)?(\d{1,2})$/

/** The date in one name, as far as it goes. */
export function dateIn(name: string): string | undefined {
  const full = FULL.exec(name)
  const month = full ? null : (TO_MONTH.exec(name) ?? COMPACT_MONTH.exec(name))
  return full
    ? `${full[1]}-${full[3]}-${full[4]}`
    : month
      ? `${month[1]}-${month[2]}`
      : ONLY_YEAR.exec(name)?.[1]
}

const beforeDate = (name: string) =>
  name.slice(0, (FULL.exec(name) ?? TO_MONTH.exec(name) ?? /20\d\d/.exec(name))?.index ?? 0)

interface Names {
  names: Name[]
  truncated: boolean
}
interface Name {
  key: string
  name: string
  isFolder: boolean
}
/** A year alone goes on until its end, so it counts as later than a day in it. */
export const laterDate = (a: string, b: string) => (`${a}~` > `${b}~` ? a : b)

const OUT_OF_BUDGET = Symbol('out of budget')

export async function findDatedFolders(
  driver: Pick<StorageDriver, 'listObjects'>,
  bucket: string,
  opts: {
    /** A rule or a goal already covers all of this. Such folders are not looked into. */
    managed: (prefix: string) => boolean
    signal?: AbortSignal
    now?: Date
  },
): Promise<DatedReport> {
  const { managed, signal } = opts
  const now = opts.now ?? new Date()
  // It can be tomorrow already where the names are written.
  const today = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10)
  const recent = new Date(now.getTime() - MIN_AGE_DAYS * DAY_MS).toISOString().slice(0, 10)
  const deadline = Date.now() + TIME_LIMIT_MS
  let requests = 0

  const list = async (prefix: string): Promise<Names> => {
    if (requests >= MAX_DATED_REQUESTS || Date.now() >= deadline) throw OUT_OF_BUDGET
    requests++
    const page = await waitFor(
      driver.listObjects(bucket, { prefix, delimiter: '/', maxKeys: 1000 }),
      deadline - Date.now(),
      signal,
    )
    const folders = page.folders
      .filter((e) => e.key !== prefix)
      .map((e) => ({
        key: e.key,
        name: e.key.slice(prefix.length).replace(/\/$/, ''),
        isFolder: true,
      }))
    const files = page.objects
      .filter((e) => e.key !== prefix)
      .map((e) => ({
        key: e.key,
        name: e.key.slice(prefix.length).replace(/\/$/, ''),
        isFolder: e.key.endsWith('/'),
      }))
    return {
      names: [...folders, ...files],
      truncated: page.truncated,
    }
  }

  /** Months in a folder of a year, or days in one of a month. */
  const parts = async (folder: string, date: string) => {
    const max = date.length === 4 ? 12 : 31
    return (await list(folder)).names
      .flatMap(({ key, name }) => {
        const n = Number(PART.exec(name)?.[1])
        const found = `${date}-${String(n).padStart(2, '0')}`
        return n >= 1 && n <= max && found <= today ? [{ key, date: found }] : []
      })
      .sort((a, b) => a.date.localeCompare(b.date))
  }

  /** One group of dated names with the same start. Undefined: only numbers, or nothing old enough. */
  const groupOf = async (
    folder: string,
    start: string,
    group: Array<Name & { date: string }>,
    { names, truncated }: Names,
    alone: boolean,
  ): Promise<DatedFolder | undefined> => {
    const past = group.filter((n) => n.date <= today).sort((a, b) => a.date.localeCompare(b.date))
    let oldest = past[0]
    let newest = past.at(-1)
    if (!oldest || !newest) return undefined
    // 2023/12/27/: two more steps to the oldest day. Skip empty oldest year folders if later years exist.
    let since = oldest.date
    let until: string | undefined = newest.date
    let oldestIdx = 0
    while (oldest.isFolder && since.length < 10) {
      const inside = await parts(oldest.key, since)
      if (inside.length === 0) {
        if (since.length === 4 && oldestIdx + 1 < past.length) {
          oldestIdx++
          oldest = past[oldestIdx]!
          since = oldest.date
          continue
        }
        // users/2001/ is a number, unless something says that it is a year.
        if (since.length === 4 && !oldest.name.includes('=')) return undefined
        break
      }
      // With a single year or month, its own parts say how long it goes on.
      const single: boolean = until === since
      oldest = { ...oldest, ...inside[0]! }
      since = oldest.date
      if (single) {
        newest = { ...newest, ...inside.at(-1)! }
        until = newest.date
      }
      if (!oldest.key.endsWith('/')) break
    }
    const lastFolderKey = names.filter((n) => n.isFolder).at(-1)?.key
    const lastFileKey = names.filter((n) => !n.isFolder).at(-1)?.key
    const groupTail = group.at(-1)!
    const atPageEnd = groupTail.isFolder
      ? groupTail.key === lastFolderKey
      : groupTail.key === lastFileKey
    if (truncated && atPageEnd) {
      // The newest names are on some later page. The names of this month are asked for directly.
      until = undefined
      const text = FULL.exec(groupTail.name)
      if (text) {
        const month = now.toISOString().slice(0, 7)
        const page = await list(`${folder}${start}${month.replace('-', text[2]!)}`)
        const last = page.names
          .map((n) => dateIn(n.key.slice(folder.length).split('/')[0]!))
          .filter((d) => d !== undefined && d <= today)
          .sort()
          .at(-1)
        until = last && page.truncated ? month : last
      }
    }
    if (since > recent.slice(0, since.length) || since === until) return undefined
    // All dates here are in this century. Only these names are meant when there are or may be others.
    const prefix = alone ? folder : `${folder}${start}20`
    const mixed =
      !alone && names.some((n) => !dateIn(n.name) && `${folder}${n.name}`.startsWith(prefix))
    return {
      prefix,
      ...(alone ? { start: `${folder}${start}20` } : {}),
      since,
      ...(until ? { until } : {}),
      ...(mixed ? { mixed: true } : {}),
    }
  }

  /** What piles up directly in a folder. `dates`: there are some, old enough or not. */
  const datesOf = async (folder: string, inside: Names) => {
    const groups = new Map<string, Array<Name & { date: string }>>()
    for (const n of inside.names) {
      const date = dateIn(n.name)
      if (!date) continue
      const start = beforeDate(n.name)
      groups.set(start, [...(groups.get(start) ?? []), { ...n, date }])
    }
    const all = [...groups]
    const open = all.filter(([start]) => !managed(`${folder}${start}20`))
    const alone =
      !inside.truncated &&
      open.length === 1 &&
      all.length === 1 &&
      inside.names.every((n) => dateIn(n.name))
    const found: DatedFolder[] = []
    for (const [start, group] of open.slice(0, MAX_GROUPS)) {
      const one = await groupOf(folder, start, group, inside, alone)
      // A goal cannot name such a folder: a star stands for any text.
      if (one?.prefix.includes('*')) out.notRead++
      else if (one) found.push(one)
    }
    if (open.length > MAX_GROUPS) out.notRead++
    return { found, dates: all.length > 0 }
  }

  const out: DatedReport = { folders: [], undated: 0, notRead: 0, requests: 0 }
  const guarded = async (work: () => Promise<void>) => {
    try {
      await work()
    } catch (err) {
      // One folder the key may not list says nothing about the others.
      if (signal?.aborted) throw err
      out.notRead++
    }
  }
  const byAge = (a: DatedFolder, b: DatedFolder) =>
    a.since.localeCompare(b.since) || a.prefix.localeCompare(b.prefix)
  const plainFolders = ({ names }: Names) =>
    names.filter((n) => n.isFolder && !dateIn(n.name) && !managed(n.key))

  const top = await list('')
  if (top.truncated) out.moreAtTop = true
  if (!managed('')) {
    await guarded(async () => void out.folders.push(...(await datesOf('', top)).found))
    // First every folder once, then one level deeper with what is left of the budget.
    const deeper: Array<{ key: string; inside: Names; counted: boolean }> = []
    await eachLimit(plainFolders(top), CONCURRENCY, ({ key }) =>
      guarded(async () => {
        const inside = await list(key)
        const { found, dates } = await datesOf(key, inside)
        out.folders.push(...found)
        if (plainFolders(inside).length > 0) deeper.push({ key, inside, counted: dates })
        else if (!dates && !inside.names.every((n) => managed(n.key))) out.undated++
      }),
    )
    for (const { key, inside, counted } of deeper) {
      const children = plainFolders(inside)
      const read = children.slice(0, MAX_CHILDREN)
      const found: DatedFolder[] = []
      let whole = children.length === inside.names.length && read.length === children.length
      let dates = counted
      const before = out.notRead
      await eachLimit(read, CONCURRENCY, (child) =>
        guarded(async () => {
          let own: Awaited<ReturnType<typeof datesOf>> | undefined
          try {
            const names = await list(child.key)
            own = await datesOf(child.key, names)
            // Deeper than this nothing is read.
            if (plainFolders(names).length > 0) out.notRead++
          } finally {
            if (own?.found.length !== 1 || own.found[0]!.prefix !== child.key) whole = false
          }
          found.push(...own.found)
          dates ||= own.dates
        }),
      )
      if (children.length > read.length || inside.truncated) out.notRead++
      if (whole && !inside.truncated && found.length > 1) {
        // All of it is dated, so one rule for the parent is enough.
        const last = found.map((f) => f.until)
        const until = last.every((d) => d !== undefined) ? last.reduce(laterDate) : undefined
        out.folders.push({
          prefix: key,
          since: found.map((f) => f.since).sort()[0]!,
          ...(until ? { until } : {}),
        })
      } else {
        out.folders.push(...found)
        if (!dates && out.notRead === before) out.undated++
      }
    }
  }
  out.requests = requests
  out.folders.sort(byAge)
  return out
}
