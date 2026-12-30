/**
 * Shared recursive bucket object search kernel (Single Source of Truth for HTTP API & Agent tools).
 *
 * Uses true `limit + 1` lookahead so `truncated: true` is NEVER falsely reported when the bucket
 * contains exactly `limit` matching objects and no further matches exist.
 */
import type { ObjectEntry, StorageDriver } from '../drivers/types.js'

export interface SearchBucketOptions {
  prefix?: string
  query: string
  limit?: number
  maxScan?: number
  maxPages?: number
  signal?: AbortSignal
}

export interface SearchBucketResult {
  bucket: string
  prefix: string
  query: string
  objects: ObjectEntry[]
  scanned: number
  /** More matches exist or may exist, because the search stopped early. */
  truncated: boolean
  /** Every object under the prefix was looked at, so "not here" is certain. */
  complete: boolean
  /** The last key looked at when it stopped early. Keys after it were not searched. */
  searchedTo?: string
  /** What was searched, in one sentence for people and agents. */
  coverage: string
}

/** macOS writes "é" as two characters, a keyboard as one. They are the same name to a person. */
const comparable = (text: string) => text.normalize('NFC').toLowerCase()

export async function searchBucketObjects(
  driver: StorageDriver,
  bucket: string,
  opts: SearchBucketOptions,
): Promise<SearchBucketResult> {
  const prefix = opts.prefix || ''
  const rawQuery = opts.query.trim()
  const q = comparable(rawQuery.trim())
  const maxMatches =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && Math.trunc(opts.limit) >= 1
      ? Math.min(2000, Math.trunc(opts.limit))
      : 100
  const maxScan =
    typeof opts.maxScan === 'number' &&
    Number.isFinite(opts.maxScan) &&
    Math.trunc(opts.maxScan) >= 1
      ? Math.min(50_000, Math.trunc(opts.maxScan))
      : 10_000
  const maxPages =
    typeof opts.maxPages === 'number' &&
    Number.isFinite(opts.maxPages) &&
    Math.trunc(opts.maxPages) >= 1
      ? Math.min(50, Math.trunc(opts.maxPages))
      : 20

  const matches: ObjectEntry[] = []
  let scanned = 0
  let truncated = false
  let lastKey: string | undefined
  let cursor: string | undefined
  let pages = 0

  while (pages < maxPages) {
    if (opts.signal?.aborted) throw new Error('Search aborted')
    pages++
    const page = await driver.listObjects(bucket, {
      prefix,
      delimiter: '',
      cursor,
      maxKeys: 1000,
    })

    let stopEarly = false
    for (let i = 0; i < page.objects.length; i++) {
      const obj = page.objects[i]!
      if (obj.isFolder) continue
      if (scanned >= maxScan) {
        truncated = true
        stopEarly = true
        break
      }
      scanned++
      lastKey = obj.key
      if (!q || comparable(obj.key).includes(q)) {
        if (matches.length < maxMatches) {
          matches.push(obj)
        } else {
          // Confirmed (maxMatches + 1)-th matching object exists -> true truncation
          truncated = true
          stopEarly = true
          break
        }
      }
    }

    if (stopEarly) break
    if (!page.truncated) break
    if (!page.nextCursor || pages >= maxPages || scanned >= maxScan) {
      truncated = true
      break
    }
    cursor = page.nextCursor
  }

  const where = prefix ? `under "${prefix}"` : 'in the bucket'
  const count = scanned.toLocaleString('en-US')
  const coverage = truncated
    ? `${matches.length === 0 ? 'Not found in the part that was searched' : 'Only part was searched'}: ${count} objects ${where}, up to the key "${lastKey ?? ''}". Later keys were not looked at. Search inside a folder to go further.`
    : `All ${count} objects ${where} were searched.`
  return {
    bucket,
    prefix,
    query: rawQuery,
    objects: matches,
    scanned,
    truncated,
    complete: !truncated,
    ...(truncated && lastKey !== undefined ? { searchedTo: lastKey } : {}),
    coverage,
  }
}
