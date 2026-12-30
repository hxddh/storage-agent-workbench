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
/** Younger than this, there is nothing that has piled up. */
const MIN_AGE_DAYS = 30

export interface DatedFolder {
  /** A folder, or the start of the dated names when other names are next to them. Empty: the bucket. */
  prefix: string
  /** Oldest and newest date in the names that were seen: a day, a month or a year. */
  since: string
  /** Absent when there are too many names to see the newest. */
  until?: string
  /** It also holds names without a date. A rule for the folder would reach them too. */
  mixed?: boolean
}

export interface DatedReport {
  folders: DatedFolder[]
  /** Folders without a rule whose names say nothing about time. */
  undated: number
  /** Folders that were not looked into: the budget or the time ran out. */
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
export function dateIn(name: string, today = new Date().toISOString().slice(0, 10)) {
  const full = FULL.exec(name)
  const month = full ? null : (TO_MONTH.exec(name) ?? COMPACT_MONTH.exec(name))
  const date = full
    ? `${full[1]}-${full[3]}-${full[4]}`
    : month
      ? `${month[1]}-${month[2]}`
      : ONLY_YEAR.exec(name)?.[1]
  // A date to come is an expiry date or not a date at all.
  return date && date <= today ? date : undefined
}

const beforeDate = (name: string) =>
  name.slice(0, (FULL.exec(name) ?? TO_MONTH.exec(name) ?? /20\d\d/.exec(name))?.index ?? 0)

interface Names {
  names: Array<{ key: string; name: string; isFolder: boolean }>
  truncated: boolean
}
interface Dated {
  prefix: string
  since: string
  until?: string
  mixed: boolean
}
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
  const today = now.toISOString().slice(0, 10)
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
    return {
      names: [...page.folders, ...page.objects]
        .filter((e) => e.key !== prefix)
        .map((e) => ({
          key: e.key,
          name: e.key.slice(prefix.length).replace(/\/$/, ''),
          isFolder: e.key.endsWith('/'),
        })),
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

  const datesOf = async (
    folder: string,
    { names, truncated }: Names,
  ): Promise<Dated | undefined> => {
    const found = names
      .flatMap((n) => {
        const date = dateIn(n.name, today)
        return date ? [{ ...n, date }] : []
      })
      .sort((a, b) => a.date.localeCompare(b.date))
    let oldest = found[0]
    let newest = found.at(-1)
    if (!oldest || !newest) return undefined
    // Next to other names, only the dated ones are meant: logs/gateway- and not all of logs/.
    const start = beforeDate(oldest.name)
    const others = names.filter((n) => !dateIn(n.name, today))
    const own =
      start !== '' &&
      (others.length > 0 || truncated) &&
      found.every((n) => beforeDate(n.name) === start) &&
      !others.some((n) => n.name.startsWith(start))
    const mixed = others.length > 0 && !own
    // 2023/12/27/: two more steps to the oldest day.
    let since = oldest.date
    let until: string | undefined = newest.date
    while (oldest.isFolder && since.length < 10) {
      const inside = await parts(oldest.key, since)
      if (inside.length === 0) break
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
    if (truncated) {
      // The newest names are on some later page. The names of this month are asked for directly.
      until = undefined
      const text = FULL.exec(names.at(-1)!.name) ?? undefined
      if (text) {
        const month = `${today.slice(0, 4)}${text[2]}${today.slice(5, 7)}`
        const before = names.at(-1)!.name.slice(0, text.index)
        const page = await list(`${folder}${before}${month}`)
        until = page.names
          .map((n) => dateIn(n.key.slice(folder.length).split('/')[0]!, today))
          .filter((d) => d !== undefined)
          .sort()
          .at(-1)
      }
    }
    return { prefix: own ? folder + start : folder, since, until, mixed }
  }
  const piledUp = (d: Dated) => d.since <= recent.slice(0, d.since.length) && d.since !== d.until
  const entry = (d: Dated): DatedFolder => ({
    prefix: d.prefix,
    since: d.since,
    ...(d.until ? { until: d.until } : {}),
    ...(d.mixed ? { mixed: true } : {}),
  })

  const top = await list('')
  const out: DatedReport = { folders: [], undated: 0, notRead: 0, requests: 0 }
  if (top.truncated) out.moreAtTop = true
  const finish = () => {
    out.requests = requests
    out.folders.sort((a, b) => a.since.localeCompare(b.since) || a.prefix.localeCompare(b.prefix))
    return out
  }
  if (managed('')) return finish()
  const guarded = async (work: () => Promise<void>) => {
    try {
      await work()
    } catch (err) {
      // One folder the key may not list says nothing about the others.
      if (signal?.aborted) throw err
      out.notRead++
    }
  }
  await guarded(async () => {
    const dates = await datesOf('', top)
    // A rule for the whole bucket would reach everything else in it.
    if (dates && piledUp(dates) && !(dates.prefix === '' && dates.mixed)) {
      out.folders.push(entry(dates))
    }
  })

  const folders = top.names.filter((n) => n.isFolder && !dateIn(n.name, today) && !managed(n.key))
  // First every folder once, then one level deeper with what is left of the budget.
  const deeper: Array<{ key: string; inside: Names }> = []
  await eachLimit(folders, CONCURRENCY, ({ key }) =>
    guarded(async () => {
      const inside = await list(key)
      const dates = await datesOf(key, inside)
      if (dates) {
        if (piledUp(dates)) out.folders.push(entry(dates))
      } else if (inside.names.some((n) => n.isFolder)) deeper.push({ key, inside })
      else out.undated++
    }),
  )
  for (const { key, inside } of deeper) {
    const children = inside.names.filter((n) => n.isFolder && !managed(n.key))
    const read = children.slice(0, MAX_CHILDREN)
    const found: DatedFolder[] = []
    let whole = children.length === inside.names.length && read.length === children.length
    let stopped = false
    await eachLimit(read, CONCURRENCY, (child) =>
      guarded(async () => {
        let dates: Dated | undefined
        try {
          dates = await datesOf(child.key, await list(child.key))
        } catch (err) {
          whole = false
          stopped = true
          throw err
        }
        if (dates && piledUp(dates)) found.push(entry(dates))
        if (dates?.prefix !== child.key || !piledUp(dates)) whole = false
      }),
    )
    if (whole && !inside.truncated && found.length > 1) {
      // All of it is dated, so one rule for the parent is enough.
      const last = found.map((f) => f.until)
      out.folders.push(
        entry({
          prefix: key,
          since: found.map((f) => f.since).sort()[0]!,
          until: last.some((d) => !d) ? undefined : (last.sort().at(-1) as string),
          mixed: found.some((f) => f.mixed),
        }),
      )
    } else {
      out.folders.push(...found)
      if (found.length === 0 && !stopped) out.undated++
      if (children.length > read.length || inside.truncated) out.notRead++
    }
  }
  return finish()
}
