/**
 * How much a bucket holds and what it costs. Whole-bucket totals come from the provider's own
 * monitoring, never from a listing. One folder at a time is read by listing it, with the same fixed
 * request budget for a bucket of any size. Nothing is sampled or extrapolated: a read that stops
 * early says so, and its numbers are lower bounds.
 */
import type { BucketTotals, CloudProvider, StorageDriver } from '../drivers/types.js'
import { archiveOverhead, classPricing, minimumBillableBytes } from '../storage/cost.js'
import type {
  ClassCost,
  FolderReport,
  FolderUsage,
  ReadState,
  SpaceReport,
  TotalsReport,
} from './space-types.js'

const KIB = 1024
const GIB = 1024 ** 3
const SMALL = 128 * KIB
const LARGEST_SHOWN = 10
/** Enough to show every folder a person could pick from. The rest is summed in "(other)". */
const FOLDERS_SHOWN = 1000
const MAX_FOLDERS_TRACKED = 10_000
const CONCURRENCY = 8
const TIME_LIMIT_MS = 120_000
const TOTALS_TIMEOUT_MS = 30_000
export const MAX_FOLDER_REQUESTS = 1000

const SIZE_RANGES: Array<[label: string, below: number]> = [
  ['< 16 KiB', 16 * KIB],
  ['16–128 KiB', 128 * KIB],
  ['128 KiB–1 MiB', KIB ** 2],
  ['1–64 MiB', 64 * KIB ** 2],
  ['64 MiB–1 GiB', GIB],
  ['> 1 GiB', Number.POSITIVE_INFINITY],
]

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
const roundUsd = (usd: number) => Math.round(usd * 10_000) / 10_000

/** A sum of money that is unknown as soon as one part of it has no price. */
class Money {
  usd: number | undefined = 0
  add(part: number | undefined) {
    this.usd = this.usd === undefined || part === undefined ? undefined : this.usd + part
  }
  /** Spread into a report, so that an unknown price is absent and not zero. */
  get field(): { monthlyUsd?: number } {
    return this.usd === undefined ? {} : { monthlyUsd: roundUsd(this.usd) }
  }
}

function monthlyUsd(provider: CloudProvider, storageClass: string, size: number) {
  const price = classPricing(provider, storageClass)?.gbMonthUsd
  if (price === undefined) return undefined
  const overhead = archiveOverhead(provider, storageClass)
  const own = Math.max(size, minimumBillableBytes(provider, storageClass)) + overhead.own
  const standard = overhead.standard && classPricing(provider, 'STANDARD')!.gbMonthUsd
  return (own * price + overhead.standard * standard) / GIB
}

interface FolderEntry {
  prefix: string
  name: string
  isFolder: boolean
  bytes: number
  objectCount: number
  small: number
  cost: Money
  state?: ReadState
}

const newEntry = (prefix: string, name: string, isFolder: boolean): FolderEntry => ({
  prefix,
  name,
  isFolder,
  bytes: 0,
  objectCount: 0,
  small: 0,
  cost: new Money(),
})

function mergeEntry(into: FolderEntry, from: FolderEntry) {
  into.bytes += from.bytes
  into.objectCount += from.objectCount
  into.small += from.small
  into.cost.add(from.cost.usd)
  if (from.state && from.state !== 'complete') into.state = 'stopped'
}

const TABLE_FILE =
  /(^|\/)_delta_log\/|\/metadata\/[^/]+\.metadata\.json$|\.lance\/_(versions|latest)/

/** Adds up objects one by one without keeping them. Used for listings and for inventories. */
export class UsageTotals {
  objectCount = 0
  bytes = 0
  small = 0
  minimumSizeExtraBytes = 0
  old = { count: 0, bytes: 0, deleteMarkers: 0, cost: new Money() }

  private readonly cost = new Money()
  private readonly folders = new Map<string, FolderEntry>()
  private readonly other: FolderEntry
  private readonly sizes = SIZE_RANGES.map(([label]) => ({ label, count: 0, bytes: 0 }))
  private readonly classes = new Map<string, { count: number; bytes: number; cost: Money }>()
  private largest: FolderReport['largest'] = []
  /** A file that only a lakehouse table has. */
  private tables = false

  constructor(
    private readonly prefix: string,
    private readonly provider: CloudProvider,
  ) {
    this.other = newEntry(prefix, '(other)', false)
  }

  /** Makes a folder show up even when nothing in it is read. */
  addFolder(prefix: string, name = prefix.slice(this.prefix.length, -1) || '/'): FolderEntry {
    let entry = this.folders.get(prefix)
    if (!entry) {
      if (this.folders.size >= 2 * MAX_FOLDERS_TRACKED) this.dropSmallFolders()
      entry = newEntry(prefix, name, true)
      this.folders.set(prefix, entry)
    }
    return entry
  }

  setState(folder: string, state: ReadState) {
    const entry = this.folders.get(folder)
    if (entry) {
      entry.state = state
      return
    }
    if (this.folders.size < MAX_FOLDERS_TRACKED) {
      this.addFolder(folder).state = state
    } else if (state !== 'complete' && this.other.state !== 'unreadable') {
      this.other.state = state
    }
  }

  /** Bounds memory: the smaller half moves to "(other)". */
  private dropSmallFolders() {
    const sorted = [...this.folders].sort((a, b) => b[1].bytes - a[1].bytes)
    for (const [key, entry] of sorted.slice(MAX_FOLDERS_TRACKED)) {
      mergeEntry(this.other, entry)
      this.folders.delete(key)
    }
  }

  addObject(key: string, rawSize: number, storageClass?: string, lastModified?: string) {
    const size = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0
    const sc = storageClass || 'STANDARD'
    const usd = monthlyUsd(this.provider, sc, size)
    this.tables ||= TABLE_FILE.test(key)
    this.objectCount++
    this.bytes += size
    this.cost.add(usd)
    if (size < SMALL) this.small++
    this.minimumSizeExtraBytes += Math.max(0, minimumBillableBytes(this.provider, sc) - size)

    const range = this.sizes[SIZE_RANGES.findIndex(([, below]) => size < below)]!
    range.count++
    range.bytes += size

    let cls = this.classes.get(sc)
    if (!cls) {
      cls = { count: 0, bytes: 0, cost: new Money() }
      this.classes.set(sc, cls)
    }
    cls.count++
    cls.bytes += size
    cls.cost.add(usd)

    const slash = key.indexOf('/', this.prefix.length)
    let entry: FolderEntry
    if (slash >= 0) entry = this.addFolder(key.slice(0, slash + 1))
    else {
      // An S3 key is never empty, so this cannot be the entry of a folder.
      entry = this.folders.get('') ?? newEntry(this.prefix, '(files here)', false)
      this.folders.set('', entry)
    }
    entry.bytes += size
    entry.objectCount++
    if (size < SMALL) entry.small++
    entry.cost.add(usd)

    if (this.largest.length < LARGEST_SHOWN || size > this.largest.at(-1)!.size) {
      this.largest.push({ key, size, storageClass: sc, lastModified })
      this.largest.sort((a, b) => b.size - a.size)
      this.largest.length = Math.min(LARGEST_SHOWN, this.largest.length)
    }
  }

  addOldVersion(size: number, storageClass = 'STANDARD') {
    const bytes = Number.isFinite(size) && size > 0 ? size : 0
    this.old.count++
    this.old.bytes += bytes
    this.old.cost.add(monthlyUsd(this.provider, storageClass, bytes))
  }

  /** `state` is for folders without one of their own. */
  report(state: ReadState, oldState: ReadState) {
    const ranked = [...this.folders.values()]
      .map((f) => ({ ...f, state: f.state ?? state }))
      .sort((a, b) => b.bytes - a.bytes || b.objectCount - a.objectCount)
    const other = newEntry(this.prefix, this.other.name, false)
    if (this.other.objectCount > 0) mergeEntry(other, { ...this.other, state })
    for (const entry of ranked.slice(FOLDERS_SHOWN)) mergeEntry(other, entry)
    const shown = ranked.slice(0, FOLDERS_SHOWN)
    // Whatever has no entry of its own is here, so the entries always add up to the total.
    if (other.objectCount > 0 || ranked.length > FOLDERS_SHOWN) {
      shown.push({ ...other, state: other.state ?? 'complete' })
    }
    const folders: FolderUsage[] = shown.map(({ cost, small, ...f }) => ({
      ...f,
      smallUnder128KiB: small,
      ...cost.field,
    }))
    const classes: ClassCost[] = [...this.classes]
      .map(([storageClass, c]) => ({
        storageClass,
        bytes: c.bytes,
        objectCount: c.count,
        ...c.cost.field,
      }))
      .sort((a, b) => b.bytes - a.bytes)
    const { count, bytes, deleteMarkers, cost } = this.old
    return {
      objectCount: this.objectCount,
      bytes: this.bytes,
      ...this.cost.field,
      classes,
      folders,
      sizes: this.sizes,
      largest: this.largest,
      ...(this.tables ? { tables: true } : {}),
      smallUnder128KiB: this.small,
      minimumSizeExtraBytes: this.minimumSizeExtraBytes,
      oldVersions:
        oldState === 'unreadable'
          ? { state: oldState }
          : { state: oldState, count, bytes, ...cost.field, deleteMarkers },
    }
  }
}

class TimeoutError extends Error {}

/** Waits no longer than `ms`. Drivers take no signal for listings, so an abort only stops waiting. */
export async function waitFor<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error('Scan aborted')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError('No answer in time')), Math.max(1, ms))
        onAbort = () => reject(new Error('Scan aborted'))
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** What the totals of a bucket cost per month, by class. */
export function totalsCost(
  provider: CloudProvider,
  totals: Pick<BucketTotals, 'classes' | 'totalBytes'>,
): { classes: ClassCost[]; monthlyUsd?: number; rough?: true } {
  const cost = new Money()
  let rough = false
  const classes = totals.classes
    .map((c): ClassCost => {
      const tier = classPricing(provider, c.storageClass)
      const price = tier?.gbMonthUsd
      if (c.bytes > 0 && tier?.basis === 'estimate') rough = true
      const usd = c.bytes === 0 ? 0 : price === undefined ? undefined : (c.bytes / GIB) * price
      cost.add(usd)
      return { ...c, ...(usd === undefined ? {} : { monthlyUsd: roundUsd(usd) }) }
    })
    .sort((a, b) => b.bytes - a.bytes)
  if (classes.length === 0 && totals.totalBytes > 0) cost.add(undefined)
  return { classes, ...cost.field, ...(rough ? { rough } : {}) }
}

/** Whole-bucket totals from the provider, or why there are none. Never throws, except on abort. */
export async function readTotals(
  driver: StorageDriver,
  bucket: string,
  signal?: AbortSignal,
): Promise<TotalsReport> {
  if (!driver.getBucketTotals) {
    return { state: 'unknown', reason: 'This storage does not report whole-bucket totals.' }
  }
  try {
    const totals = await waitFor(driver.getBucketTotals(bucket, signal), TOTALS_TIMEOUT_MS, signal)
    return { state: 'known', totals, ...totalsCost(driver.provider, totals) }
  } catch (err) {
    if (signal?.aborted) throw err
    return { state: 'unknown', reason: messageOf(err) }
  }
}

/** One listing that is read page by page, and can be put aside and continued. */
interface Listing {
  folder?: string
  next: () => Promise<{ truncated: boolean; nextCursor?: string }>
  pages: number
  state: ReadState | 'open'
  error?: string
}

async function readFolder(
  driver: StorageDriver,
  bucket: string,
  prefix: string,
  requestBudget: number,
  timeLimitMs: number,
  signal?: AbortSignal,
): Promise<FolderReport> {
  const startedAt = Date.now()
  const deadline = startedAt + timeLimitMs
  let usage = new UsageTotals(prefix, driver.provider)
  let requests = 0
  let uploads = 0
  let lastKey = ''

  const listing = (
    fetchPage: (cursor?: string) => Promise<{ truncated: boolean; nextCursor?: string }>,
    folder?: string,
  ): Listing => {
    let cursor: string | undefined
    return {
      folder,
      pages: 0,
      state: 'open',
      async next() {
        const page = await fetchPage(cursor)
        cursor = page.nextCursor
        return page
      },
    }
  }

  /** Reads one page from each listing in turn, so that one huge folder does not starve the rest. */
  const read = async (listings: Listing[], limit: number, concurrency: number) => {
    let left = Math.min(limit, requestBudget - requests)
    const queue = listings.filter((l) => l.state === 'open')
    const worker = async () => {
      while (left > 0 && Date.now() < deadline) {
        const item = queue.shift()
        if (!item) return
        left--
        requests++
        try {
          const page = await waitFor(item.next(), deadline - Date.now(), signal)
          item.pages++
          if (!page.truncated) item.state = 'complete'
          else if (page.nextCursor) queue.push(item)
          else {
            item.state = 'stopped'
            item.error = 'The storage said there is more, but not how to continue.'
          }
        } catch (err) {
          if (signal?.aborted) throw err
          if (err instanceof TimeoutError) return
          item.state = item.pages > 0 ? 'stopped' : 'unreadable'
          item.error = messageOf(err)
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker))
  }

  const addObjects = (objects: Awaited<ReturnType<StorageDriver['listObjects']>>['objects']) => {
    for (const o of objects) {
      if (!o.isFolder) usage.addObject(o.key, o.size, o.storageClass, o.lastModified)
    }
  }

  // First the names of the folders, so that a read that stops can still show what there is.
  const names = new Set<string>()
  const here = listing(async (cursor) => {
    const page = await driver.listObjects(bucket, {
      prefix,
      delimiter: '/',
      cursor,
      maxKeys: 1000,
    })
    addObjects(page.objects)
    for (const f of page.folders) names.add(f.key.endsWith('/') ? f.key : `${f.key}/`)
    return page
  })
  await read([here], Math.max(1, Math.min(10, Math.floor(requestBudget / 2))), 1)

  const flat = (from: string) =>
    listing(async (cursor) => {
      const page = await driver.listObjects(bucket, {
        prefix: from,
        delimiter: '',
        cursor,
        maxKeys: 1000,
      })
      addObjects(page.objects)
      lastKey = page.objects.at(-1)?.key ?? lastKey
      return page
    }, from)

  // S3 lists old versions together with the current ones, so that listing is as long as the
  // objects themselves. It gets a fifth of the budget until the objects are done.
  const left = requestBudget - requests
  const extra = Math.min(left, Math.max(2, Math.floor(left / 5)))
  // When not every folder can get a request, reading everything in key order gets further.
  const inOrder = here.state === 'open' || names.size > left - extra
  let objectListings: Listing[]
  if (inOrder) {
    usage = new UsageTotals(prefix, driver.provider)
    objectListings = [flat(prefix)]
  } else {
    objectListings = [...names].map(flat)
  }

  const versions = listing(async (cursor) => {
    const page = await driver.listObjectVersions(bucket, { prefix, cursor, maxKeys: 1000 })
    for (const v of page.versions) {
      if (v.isDeleteMarker) usage.old.deleteMarkers++
      else if (!v.isLatest) usage.addOldVersion(v.size, v.storageClass)
    }
    return page
  })
  const multiparts = listing(async (cursor) => {
    const page = await driver.listMultipartUploads(bucket, { cursor, maxUploads: 1000 })
    uploads += page.uploads.filter((u) => u.key.startsWith(prefix)).length
    return page
  })
  if (here.state !== 'unreadable') {
    await Promise.all([
      read(objectListings, left - extra, CONCURRENCY),
      read([versions, multiparts], extra, 2),
    ])
    await read(objectListings, requestBudget, CONCURRENCY)
    await read([versions, multiparts], requestBudget, 2)
  }

  // A listing that the budget never reached was not refused: how much it holds is just not known.
  const finalState = (l: Listing): ReadState =>
    l.state !== 'open' ? l.state : here.state === 'unreadable' ? 'unreadable' : 'stopped'
  const all = [here, ...objectListings]
  const done = inOrder ? objectListings[0]!.state === 'complete' : all.every(isComplete)
  const allUnread =
    here.state === 'unreadable' ||
    (objectListings.length > 0 && objectListings.every((l) => l.state === 'unreadable'))
  const state: ReadState = allUnread ? 'unreadable' : done ? 'complete' : 'stopped'
  for (const name of names) {
    // In key order, every folder before the last key was read to its end.
    const passed =
      Buffer.compare(Buffer.from(name), Buffer.from(lastKey)) < 0 && !lastKey.startsWith(name)
    usage.setState(name, state === 'complete' || (inOrder && passed) ? 'complete' : 'stopped')
  }
  if (!inOrder) for (const l of objectListings) usage.setState(l.folder!, finalState(l))
  const failed = all.find((l) => l.error)
  const failedCount = objectListings.filter((l) => l.error).length
  const reason =
    state === 'complete'
      ? undefined
      : failed
        ? inOrder || failed === here
          ? failed.error
          : `${failedCount} of ${objectListings.length} folders could not be read to the end: ${failed.error}`
        : Date.now() >= deadline
          ? `Stopped after ${timeLimitMs / 1000} seconds. Open a subfolder to read it in full.`
          : `Stopped after ${requests} requests. Open a subfolder to read it in full.`
  const uploadState = finalState(multiparts)
  return {
    prefix,
    state,
    ...(reason ? { reason } : {}),
    requests,
    requestBudget,
    elapsedMs: Date.now() - startedAt,
    ...usage.report(state, finalState(versions)),
    unfinishedUploads:
      uploadState === 'unreadable'
        ? { state: uploadState }
        : { state: uploadState, count: uploads },
  }
}

const isComplete = (l: Listing) => l.state === 'complete'

export interface ReadSpaceOptions {
  prefix?: string
  /** Also list this folder. Without it nothing is listed at all. */
  folder?: boolean
  /** Most requests the folder read may send, 1 to 1000. */
  requestBudget?: number
  timeLimitMs?: number
  signal?: AbortSignal
}

export async function readSpace(
  driver: StorageDriver,
  bucket: string,
  opts: ReadSpaceOptions = {},
): Promise<SpaceReport> {
  const { prefix = '', signal } = opts
  const wanted = Math.trunc(Number(opts.requestBudget ?? MAX_FOLDER_REQUESTS))
  const budget = wanted >= 1 ? Math.min(MAX_FOLDER_REQUESTS, wanted) : MAX_FOLDER_REQUESTS
  const [totals, folder] = await Promise.all([
    readTotals(driver, bucket, signal),
    opts.folder
      ? readFolder(driver, bucket, prefix, budget, opts.timeLimitMs ?? TIME_LIMIT_MS, signal)
      : undefined,
  ])
  return { bucket, provider: driver.provider, totals, ...(folder ? { folder } : {}) }
}
