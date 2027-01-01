/** The exact objects a change is about: single keys, and everything in a folder. Writes nothing. */
import { isNotFound } from '../drivers/errors.js'
import type { ObjectStat, ObjectVersion, StorageDriver } from '../drivers/types.js'
import { ChangeError } from './errors.js'
import { eachLimit } from './jobs.js'

/** More than this is work for a lifecycle rule, which the provider carries out at any size. */
export const MAX_OBJECTS = 20_000
/** So many keys are looked for in a listing first. One request tells of 1,000 objects, not of one. */
const MANY = 300
export const PARALLEL_READS = 12

export type Found = Pick<
  ObjectStat,
  'key' | 'size' | 'etag' | 'lastModified' | 'storageClass' | 'tagsUnreadable'
>

export async function statOrNull(
  driver: StorageDriver,
  bucket: string,
  key: string,
): Promise<ObjectStat | null> {
  try {
    return await driver.statObject(bucket, key)
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

export function requireKeys(keys: string[]): string[] {
  const unique = [...new Set(keys)]
  if (unique.length === 0 || unique.some((k) => !k)) {
    throw new ChangeError(
      'invalid',
      'At least one object key is required, and keys cannot be empty.',
    )
  }
  if (unique.length > MAX_OBJECTS) {
    throw new ChangeError(
      'invalid',
      `${unique.length} objects is more than one change can hold (${MAX_OBJECTS}). Split it, or use a lifecycle rule for a whole folder.`,
    )
  }
  return unique
}

/** The folder that holds all of these keys. */
function sharedFolder(keys: string[]): string {
  let start = keys[0]!
  for (const k of keys) while (!k.startsWith(start)) start = start.slice(0, -1)
  return start.slice(0, start.lastIndexOf('/') + 1)
}

/** What each key holds now, or null where nothing is. */
export async function lookUp(
  driver: StorageDriver,
  bucket: string,
  keys: string[],
  signal?: AbortSignal,
): Promise<Map<string, Found | null>> {
  const found = new Map<string, Found | null>()
  if (keys.length > MANY) {
    const wanted = new Set(keys)
    const prefix = sharedFolder(keys)
    let cursor: string | undefined
    for (let pages = 5 + Math.ceil(keys.length / 250); pages > 0; pages--) {
      signal?.throwIfAborted()
      const page = await driver.listObjects(bucket, {
        prefix,
        delimiter: '',
        cursor,
        maxKeys: 1000,
      })
      for (const o of page.objects) if (wanted.delete(o.key)) found.set(o.key, o)
      cursor = page.truncated ? page.nextCursor : undefined
      if (!cursor || wanted.size === 0) break
    }
  }
  const rest = keys.filter((k) => !found.has(k))
  await eachLimit(rest, PARALLEL_READS, async (key) => {
    signal?.throwIfAborted()
    found.set(key, await statOrNull(driver, bucket, key))
  })
  return found
}

/** Everything in a folder, with its own marker. Refused when it is too much for one change. */
async function inFolder(
  driver: StorageDriver,
  bucket: string,
  prefix: string,
  signal?: AbortSignal,
): Promise<Found[]> {
  // Without the slash it would take in other folders, and without a name the whole bucket.
  if (!prefix.endsWith('/') || prefix === '/') {
    throw new ChangeError('invalid', `A folder must end with "/": "${prefix}".`)
  }
  const marker = await statOrNull(driver, bucket, prefix)
  const out: Found[] = marker ? [marker] : []
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await driver.listObjects(bucket, { prefix, delimiter: '', cursor, maxKeys: 1000 })
    out.push(...page.objects.filter((o) => o.key !== prefix))
    if (out.length > MAX_OBJECTS) {
      throw new ChangeError(
        'unsupported',
        `"${prefix}" holds more than ${MAX_OBJECTS} objects, which is too many for one change. A lifecycle rule for this folder can delete or move them at any size. For a copy, use sync.`,
      )
    }
    cursor = page.truncated ? page.nextCursor : undefined
  } while (cursor)
  return out
}

export interface Selection {
  keys?: string[]
  /** Folders, each ending in "/", with everything in them. */
  prefixes?: string[]
}

export async function select(
  driver: StorageDriver,
  bucket: string,
  { keys = [], prefixes = [] }: Selection,
  notes: string[],
  signal?: AbortSignal,
): Promise<Found[]> {
  const folders = [...new Set(prefixes)].filter(
    (p) => !prefixes.some((q) => q !== p && p.startsWith(q)),
  )
  const all = new Map<string, Found>()
  for (const p of folders) {
    for (const o of await inFolder(driver, bucket, p, signal)) all.set(o.key, o)
  }
  const single = keys.filter((k) => !folders.some((p) => k.startsWith(p)))
  if (single.length > 0 || folders.length === 0) {
    const asked = requireKeys(single)
    const stats = await lookUp(driver, bucket, asked, signal)
    const missing = asked.filter((k) => !stats.get(k))
    for (const k of asked) {
      const o = stats.get(k)
      if (o) all.set(k, o)
    }
    if (missing.length > 0 && all.size > 0) {
      notes.push(
        `${missing.length} key(s) do not exist and are left out: ${missing.slice(0, 5).join(', ')}`,
      )
    }
  }
  if (all.size === 0) {
    throw new ChangeError(
      'not_found',
      single.length > 0 ? 'None of these objects exist.' : 'There is nothing in this folder.',
    )
  }
  if (all.size > MAX_OBJECTS) requireKeys([...all.keys()])
  return [...all.values()]
}

/** All versions of each key, newest first. A key that is missing here has none. */
export async function versionsOf(
  driver: StorageDriver,
  bucket: string,
  keys: string[],
  signal?: AbortSignal,
): Promise<Map<string, ObjectVersion[]>> {
  const found = new Map<string, ObjectVersion[]>()
  const note = (v: ObjectVersion) => {
    const list = found.get(v.key)
    if (list) list.push(v)
    else found.set(v.key, [v])
  }
  let rest = keys
  if (keys.length > MANY) {
    const wanted = new Set(keys)
    const seen: string[] = []
    let cursor: string | undefined
    for (let pages = 5 + Math.ceil(keys.length / 250); pages > 0; pages--) {
      signal?.throwIfAborted()
      const page = await driver.listObjectVersions(bucket, {
        prefix: sharedFolder(keys),
        cursor,
        maxKeys: 1000,
      })
      for (const v of page.versions) {
        if (!wanted.has(v.key)) continue
        if (!found.has(v.key)) seen.push(v.key)
        note(v)
      }
      cursor = page.truncated ? page.nextCursor : undefined
      if (!cursor) return found
    }
    // Where the listing stopped, a key can have more versions than were seen.
    for (const k of seen.slice(-1)) found.delete(k)
    rest = keys.filter((k) => !found.has(k))
  }
  await eachLimit(rest, PARALLEL_READS, async (key) => {
    let cursor: string | undefined
    do {
      signal?.throwIfAborted()
      const page = await driver.listObjectVersions(bucket, { prefix: key, cursor, maxKeys: 1000 })
      for (const v of page.versions) if (v.key === key) note(v)
      // The exact key sorts before every longer one, so once those show up we have all of ours.
      const past = page.versions.some((v) => v.key !== key)
      cursor = !past && page.truncated ? page.nextCursor : undefined
    } while (cursor)
  })
  return found
}
