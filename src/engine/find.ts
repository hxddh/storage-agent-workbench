/**
 * Finds objects by age, size, name or class, and keeps what was found for an hour, so that a change
 * can be proposed for "these" without anybody writing out thousands of keys. A folder that can be
 * listed quickly is listed. A larger one is looked up in the provider's inventory when there is a
 * recent one, and else listed within a fixed budget. A result that is not whole says so.
 */
import { randomBytes } from 'node:crypto'
import { isNotFound } from '../drivers/errors.js'
import type { ObjectEntry, StorageDriver } from '../drivers/types.js'
import { analyzeBucketInventory, discoverBucketInventories } from './inventory.js'
import { waitFor } from './space.js'

const DAY = 864e5
/** As many objects as one change can hold. */
export const MAX_FOUND = 20_000
const QUICK_PAGES = 10
const MAX_PAGES = 1000
const TIME_LIMIT_MS = 45_000
/** Inventories are written daily or weekly. */
const INVENTORY_FOR_MS = 8 * DAY
const COLD_DAYS = 90
const EXAMPLES = 10
const FOLDERS_SHOWN = 50
const MAX_FOLDERS = 20_000

export interface FindConditions {
  prefix?: string
  olderThanDays?: number
  newerThanDays?: number
  minBytes?: number
  maxBytes?: number
  nameEndsWith?: string
  nameContains?: string
  storageClass?: string
}
type Found = Pick<ObjectEntry, 'key' | 'size' | 'lastModified' | 'storageClass' | 'etag'>

export interface FindOptions extends FindConditions {
  /** Which ones come first, and are kept when there are more than `limit`. */
  orderBy?: 'size' | 'age'
  limit?: number
  /** Also add up what was found per folder. */
  byFolder?: boolean
  timeLimitMs?: number
  signal?: AbortSignal
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
const count = (n: number) => n.toLocaleString('en-US')
const timeOf = (o: Found) => (o.lastModified ? Date.parse(o.lastModified) : Number.NaN)

type Test = (o: Found) => boolean | undefined

/** Whether an object is meant. Undefined: its age matters and is not known. */
function testFor(c: FindConditions, now = Date.now()): Test {
  const before = c.olderThanDays === undefined ? undefined : now - c.olderThanDays * DAY
  const after = c.newerThanDays === undefined ? undefined : now - c.newerThanDays * DAY
  const end = c.nameEndsWith?.toLowerCase()
  const part = c.nameContains?.toLowerCase()
  const cls = c.storageClass?.toUpperCase()
  return (o) => {
    const key = o.key.toLowerCase()
    if (c.minBytes !== undefined && o.size < c.minBytes) return false
    if (c.maxBytes !== undefined && o.size > c.maxBytes) return false
    if (end && !key.endsWith(end)) return false
    if (part && !key.includes(part)) return false
    if (cls && (o.storageClass || 'STANDARD').toUpperCase() !== cls) return false
    if (before === undefined && after === undefined) return true
    const at = timeOf(o)
    if (Number.isNaN(at)) return undefined
    return (before === undefined || at <= before) && (after === undefined || at >= after)
  }
}

interface FolderSum {
  prefix: string
  objects: number
  bytes: number
  newest?: string
  bytesOlderThan90Days: number
}

/** Adds up what matches, and keeps the first `limit` in the order that was asked for. */
class Matches {
  read = 0
  lastKey = ''
  objects = 0
  bytes = 0
  ageUnknown = 0
  private kept: Found[] = []
  private readonly folders = new Map<string, FolderSum>()
  private readonly cold = Date.now() - COLD_DAYS * DAY

  constructor(
    private readonly test: Test,
    private readonly prefix: string,
    private readonly limit: number,
    private readonly orderBy: FindOptions['orderBy'],
  ) {}

  add(o: Found) {
    this.read++
    this.lastKey = o.key
    const match = this.test(o)
    if (match === undefined) this.ageUnknown++
    if (!match) return
    this.objects++
    this.bytes += o.size
    this.addToFolder(o)
    if (!this.orderBy && this.kept.length >= this.limit) return
    const { key, size, lastModified, storageClass, etag } = o
    this.kept.push({ key, size, lastModified, storageClass, etag })
    if (this.kept.length >= 2 * this.limit) this.sort()
  }

  private addToFolder(o: Found) {
    const slash = o.key.indexOf('/', this.prefix.length)
    let prefix = slash < 0 ? '(files here)' : o.key.slice(0, slash + 1)
    if (!this.folders.has(prefix) && this.folders.size >= MAX_FOLDERS) prefix = '(other)'
    let sum = this.folders.get(prefix)
    if (!sum) {
      sum = { prefix, objects: 0, bytes: 0, bytesOlderThan90Days: 0 }
      this.folders.set(prefix, sum)
    }
    sum.objects++
    sum.bytes += o.size
    const at = timeOf(o)
    if (at <= this.cold) sum.bytesOlderThan90Days += o.size
    if (!Number.isNaN(at) && !(Date.parse(sum.newest ?? '') >= at)) sum.newest = o.lastModified
  }

  private sort() {
    const { orderBy } = this
    if (orderBy === 'size') this.kept.sort((a, b) => b.size - a.size)
    // Objects without a date come last.
    if (orderBy === 'age') {
      const rank = (o: Found) => {
        const t = timeOf(o)
        return Number.isNaN(t) ? Infinity : t
      }
      this.kept.sort((a, b) => rank(a) - rank(b) || 0)
    }
    this.kept.length = Math.min(this.limit, this.kept.length)
  }

  first(): Found[] {
    this.sort()
    return this.kept
  }

  folderSums() {
    const all = [...this.folders.values()].sort(
      (a, b) => b.bytesOlderThan90Days - a.bytesOlderThan90Days || b.bytes - a.bytes,
    )
    const more = all.length - FOLDERS_SHOWN
    return {
      folders: all.slice(0, FOLDERS_SHOWN),
      ...(more > 0 ? { foldersNotShown: more } : {}),
    }
  }
}

/** Lists page by page until the end, the page limit or the deadline. True: there is no more. */
async function listInto(
  driver: StorageDriver,
  bucket: string,
  at: { prefix: string; cursor?: string },
  maxPages: number,
  deadline: number,
  onObject: (o: ObjectEntry) => void,
  signal?: AbortSignal,
  enough: () => boolean = () => false,
): Promise<boolean> {
  for (let page = 0; page < maxPages && Date.now() < deadline && !enough(); page++) {
    const { prefix, cursor } = at
    const res = await waitFor(
      driver.listObjects(bucket, { prefix, delimiter: '', cursor, maxKeys: 1000 }),
      deadline - Date.now(),
      signal,
    )
    for (const o of res.objects) if (!o.isFolder) onObject(o)
    if (!res.truncated) return true
    if (!res.nextCursor) return false
    at.cursor = res.nextCursor
  }
  return false
}

/** When the inventory was taken: S3 writes it in the path, the others only leave the file's date. */
async function takenAt(driver: StorageDriver, bucket: string, key: string) {
  const inPath = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})Z\/[^/]*$/.exec(key)
  if (inPath) return `${inPath[1]}T${inPath[2]}:${inPath[3]}:00Z`
  return (await driver.statObject(bucket, key)).lastModified
}

interface Reading {
  matches: Matches
  complete: boolean
  asOf?: string
  why?: string
}

/** What a recent inventory says, or undefined when there is none that can be used. */
async function fromInventory(
  driver: StorageDriver,
  bucket: string,
  prefix: string,
  matches: () => Matches,
  /** What a listing of the same place has shown already. */
  listed: { read: number; sample: Found[] },
  deadline: number,
  signal?: AbortSignal,
): Promise<Reading | undefined> {
  const time = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
  const stop = signal ? AbortSignal.any([signal, time]) : time
  const refs = await discoverBucketInventories(driver, bucket, stop).catch(() => [])
  signal?.throwIfAborted()
  const whole = refs.filter((r) => prefix.startsWith(r.sourcePrefix ?? ''))
  for (const ref of whole.slice(0, 2)) {
    const found = matches()
    try {
      const asOf = await takenAt(driver, ref.bucket, ref.manifestKey)
      if (!asOf || Date.now() - Date.parse(asOf) > INVENTORY_FOR_MS) continue
      // These were there by then, so an inventory of this place names them.
      const due = new Set(
        listed.sample.filter((o) => timeOf(o) < Date.parse(asOf) - 2 * DAY).map((o) => o.key),
      )
      const known = due.size
      try {
        const report = await analyzeBucketInventory(driver, bucket, ref.manifestKey, {
          inventoryBucket: ref.bucket,
          prefix,
          maxRows: 2_000_000,
          maxFiles: 50,
          signal: stop,
          onObject: (o) => {
            due.delete(o.key)
            found.add(o)
          },
        })
        // It leaves out what is known to be there, or does not say how old things are.
        if (found.read < listed.read || due.size > known / 10) continue
        if (found.ageUnknown > found.read / 2) continue
        return { matches: found, complete: report.state === 'complete', asOf, why: report.reason }
      } catch (err) {
        if (!time.aborted || signal?.aborted || found.read === 0) throw err
        return { matches: found, complete: false, asOf, why: 'The time ran out.' }
      }
    } catch {
      signal?.throwIfAborted()
    }
  }
  return undefined
}

interface Kept {
  connection: string
  bucket: string
  test: Test
  objects: Found[]
  at: number
}
const KEPT_FOR_MS = 3600_000
const MAX_KEPT = 20
const kept = new Map<string, Kept>()

function keep(found: Kept): string {
  for (const [id, k] of kept) {
    if (kept.size >= MAX_KEPT || Date.now() - k.at > KEPT_FOR_MS) kept.delete(id)
  }
  const id = `found_${randomBytes(4).toString('hex')}`
  kept.set(id, found)
  return id
}

/** All results that can still be used. */
export const allFound = (): Array<[id: string, found: Kept]> =>
  [...kept].filter(([, k]) => Date.now() - k.at <= KEPT_FOR_MS)

/** What was found under this id. */
export function foundBefore(id: string): Kept {
  const found = kept.get(id.trim())
  if (!found || Date.now() - found.at > KEPT_FOR_MS) {
    throw new Error(
      `There is no result "${id}" any more. Results are kept for an hour. Run inspect_storage find again.`,
    )
  }
  return found
}

export async function findObjects(driver: StorageDriver, bucket: string, opts: FindOptions) {
  const { prefix = '', signal, orderBy } = opts
  const deadline = Date.now() + (opts.timeLimitMs ?? TIME_LIMIT_MS)
  const limit = Math.min(MAX_FOUND, opts.limit ?? MAX_FOUND)
  const test = testFor(opts)
  const matches = () => new Matches(test, prefix, limit, orderBy)

  const listed: Reading = { matches: matches(), complete: false }
  const at: { prefix: string; cursor?: string } = { prefix }
  const sample: Found[] = []
  const list = async (pages: number) => {
    try {
      listed.complete = await listInto(
        driver,
        bucket,
        at,
        pages,
        deadline,
        (o) => {
          listed.matches.add(o)
          if (listed.matches.read % 20 === 0) sample.push(o)
        },
        signal,
      )
    } catch (err) {
      if (signal?.aborted || (listed.matches.read === 0 && Date.now() < deadline)) throw err
      listed.why = Date.now() < deadline ? messageOf(err) : undefined
    }
  }
  await list(QUICK_PAGES)
  // What was written in the last days is not in an inventory.
  const inventory =
    listed.complete || opts.newerThanDays !== undefined
      ? undefined
      : await fromInventory(
          driver,
          bucket,
          prefix,
          matches,
          { read: listed.matches.read, sample },
          // Leaves time to go on listing when it is of no use.
          Date.now() + Math.floor((deadline - Date.now()) * 0.6),
          signal,
        )
  if (!listed.complete && !inventory && !listed.why) await list(MAX_PAGES - QUICK_PAGES)

  const { matches: m, complete, asOf, why } = inventory ?? listed
  const objects = m.first()
  const bytes = objects.reduce((sum, o) => sum + o.size, 0)
  const where = prefix ? `under "${prefix}"` : 'in the bucket'
  const source = inventory ? `of the inventory of ${asOf}` : where
  return {
    ...(objects.length > 0
      ? {
          found: keep({
            connection: driver.id,
            bucket,
            test,
            objects,
            at: Date.now(),
          }),
        }
      : {}),
    matched: { objects: m.objects, bytes: m.bytes },
    ...(objects.length < m.objects
      ? {
          kept: { objects: objects.length, bytes },
          keptMeans: `"found" stands for only ${count(objects.length)} of them: ${orderBy === 'size' ? 'the largest' : orderBy === 'age' ? 'the oldest' : 'the first that were read'}.`,
        }
      : {}),
    examples: objects.slice(0, EXAMPLES).map(({ etag: _etag, ...o }) => o),
    ...(opts.byFolder ? m.folderSums() : {}),
    ...(m.ageUnknown > 0 ? { leftOutBecauseAgeIsUnknown: m.ageUnknown } : {}),
    source: inventory ? 'inventory' : 'listing',
    ...(asOf ? { asOf } : {}),
    complete,
    coverage: complete
      ? `All ${count(m.read)} objects ${source} were looked at.${inventory ? ' Later writes are not in it, and its settings can leave out folders.' : ''}`
      : `Only part was read: ${count(m.read)} objects ${source}, up to the key "${m.lastKey}". ${why ? `${why} ` : ''}All numbers are of that part. Name a folder to read it in full.`,
    ageMeans: 'Age counts from the last write. When an object was last read is not known.',
  }
}

/** HEAD requests for what a fresh listing did not reach. */
const MAX_HEADS = 1000
const HEADS_AT_ONCE = 16
const RECHECK_PAGES = 100
const RECHECK_MS = 30_000

function commonPrefix(keys: string[]): string {
  let common = keys[0] ?? ''
  for (const k of keys) while (!k.startsWith(common)) common = common.slice(0, -1)
  // Not half of a character that takes two places.
  return common.replace(/[\uD800-\uDBFF]$/, '')
}

/** As it was when it was found. */
const unchanged = (now: Found, then: Found) =>
  now.etag && then.etag
    ? now.etag === then.etag
    : Math.floor(timeOf(now) / 1000) === Math.floor(timeOf(then) / 1000) && now.size === then.size

/**
 * The keys of a result that are still what was found. The others are counted: `gone`, `changed`
 * (written again, or no longer matching), and `notChecked`, which are left out as well.
 */
export async function recheck(driver: StorageDriver, found: Kept, signal?: AbortSignal) {
  const open = new Map(found.objects.map((o) => [o.key, o]))
  const good = new Set<string>()
  let gone = 0
  let changed = 0
  const judge = (now: Found) => {
    const then = open.get(now.key)
    if (!then) return
    open.delete(now.key)
    if (unchanged(now, then) && found.test(now)) good.add(now.key)
    else changed++
  }
  if (open.size > HEADS_AT_ONCE) {
    const prefix = commonPrefix([...open.keys()])
    const deadline = Date.now() + RECHECK_MS
    try {
      const all = await listInto(
        driver,
        found.bucket,
        { prefix },
        RECHECK_PAGES,
        deadline,
        judge,
        signal,
        () => open.size === 0,
      )
      if (all) {
        gone = open.size
        open.clear()
      }
    } catch (err) {
      if (signal?.aborted || Date.now() < deadline) throw err
    }
  }
  const rest = [...open.keys()].slice(0, MAX_HEADS)
  await Promise.all(
    Array.from({ length: HEADS_AT_ONCE }, async () => {
      for (let key = rest.pop(); key !== undefined; key = rest.pop()) {
        signal?.throwIfAborted()
        try {
          judge(await driver.statObject(found.bucket, key))
        } catch (err) {
          if (!isNotFound(err)) continue
          open.delete(key)
          gone++
        }
      }
    }),
  )
  return {
    keys: found.objects.flatMap((o) => (good.has(o.key) ? [o.key] : [])),
    gone,
    changed,
    notChecked: open.size,
  }
}
