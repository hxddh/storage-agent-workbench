/**
 * What an enabled lifecycle rule would do to the objects that are in the bucket now: which names
 * its prefix matches, how many objects, and what a move costs. A few requests per rule. Every
 * statement has a number or a listing behind it; what could not be found out is said as such.
 */
import type { Risk, StepImpact } from '../change/types.js'
import type { LifecycleRuleView, StorageDriver } from '../drivers/types.js'
import { perPrefix } from '../goals/evaluate.js'
import { bytesText } from '../goals/scope.js'
import {
  archiveOverhead,
  classPricing,
  minimumBillableBytes,
  minimumStorageDays,
  needsRestore,
} from '../storage/cost.js'
import { readTotals, waitFor } from './space.js'

const MAX_REQUESTS_PER_RULE = 20
/** So many objects of a whole bucket are listed, to know their age. For more the total must do. */
const LIST_WHOLE = 10_000
const DAY = 86_400_000
const TIME_LIMIT_MS = 30_000
const CONCURRENCY = 4
const NAMES_SHOWN = 5
/** A one-time fee from here on is worth a separate confirmation. */
const FEE_RISK_USD = 10

const num = (n: number) => n.toLocaleString('en-US')
const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 4 : 2 })}`
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

interface Matched {
  /** Absent when it could not be counted. */
  count?: number
  /** `count` is only what was seen before the limit. */
  atLeast: boolean
  /** Monitoring counts old versions too, and knows nothing of a size filter. */
  atMost?: boolean
  source: string
  bytes?: number
  /** The size of each that is older than the rule allows. Absent when only a total is known. */
  due?: Map<string, number>
}

/** True when the rule also filters by tag, which a listing does not show. */
const hasTagFilter = (rule: LifecycleRuleView) => /"tags?":/i.test(JSON.stringify(rule.raw ?? {}))

/** All rules together. An object that several rules delete is counted once. */
function impactOfAll(
  results: Array<{ rule: LifecycleRuleView; matched: Matched; noFolder?: string }>,
): StepImpact {
  const noFolder = results.flatMap((r) => r.noFolder ?? [])
  const about = results.filter((r) => !r.noFolder)
  const out: StepImpact = {
    ...(noFolder.length > 0 && about.length === 0 ? { noFolder } : {}),
    ...(about.some((r) => r.rule.noncurrentExpirationDays !== undefined)
      ? { oldVersions: true as const }
      : {}),
  }
  const deleting = about.filter((r) => r.rule.expirationDays !== undefined)
  if (deleting.length === 0) return out
  // A total is of the whole bucket, so it holds what every other rule is about.
  const total = deleting.find((r) => !r.matched.due)?.matched
  if (total) {
    const { count: objects, bytes } = total
    if (objects === undefined || bytes === undefined) return { ...out, uncounted: true }
    return { ...out, removes: { objects, bytes, bound: 'atMost' } }
  }
  const due = new Map(deleting.flatMap((r) => [...r.matched.due!]))
  const tagged = deleting.some((r) => hasTagFilter(r.rule))
  const atLeast = deleting.some((r) => r.matched.atLeast)
  // Some of them may not have the tag, and there may be more: that is no limit in any direction.
  if (tagged && atLeast) return { ...out, uncounted: true }
  const bound = tagged ? 'atMost' : atLeast ? 'atLeast' : 'exact'
  return { ...out, removes: { objects: due.size, bytes: sizeOf(due), bound } }
}

const sizeOf = (due: Map<string, number>) => [...due.values()].reduce((n, size) => n + size, 0)

export async function lifecycleImpact(
  driver: StorageDriver,
  bucket: string,
  rules: LifecycleRuleView[],
  signal?: AbortSignal,
): Promise<{ notes: string[]; risks: Risk[]; impact: StepImpact }> {
  const deadline = Date.now() + TIME_LIMIT_MS
  const active = rules
    .flatMap(perPrefix)
    .filter(
      (r) =>
        r.status === 'Enabled' &&
        (r.transitions?.length ||
          r.expirationDays !== undefined ||
          r.noncurrentExpirationDays !== undefined),
    )
  const list = (prefix: string, delimiter: string, cursor?: string) =>
    waitFor(
      driver.listObjects(bucket, { prefix, delimiter, cursor, maxKeys: 1000 }),
      deadline - Date.now(),
      signal,
    )

  /** Which names the prefix matches, and a note when that may not be what the author meant. */
  const checkPrefix = async (label: string, prefix: string, notes: string[]) => {
    const page = await list(prefix, '/')
    const names = [...page.folders, ...page.objects]
      .map((e) => e.key)
      .filter((key) => key !== prefix)
      .sort()
    if (names.length === 0 && page.objects.length === 0) {
      notes.push(
        `${label}: nothing in the bucket starts with "${prefix}" now. Check the prefix for a typo.`,
      )
      return false
    }
    if (!prefix.endsWith('/') && (names.length > 1 || page.truncated)) {
      const more = page.truncated
        ? ' and more'
        : names.length > NAMES_SHOWN
          ? ` and ${names.length - NAMES_SHOWN} more`
          : ''
      notes.push(
        `${label}: the prefix "${prefix}" is plain text, not a folder. It matches ${names
          .slice(0, NAMES_SHOWN)
          .map((n) => `"${n}"`)
          .join(', ')}${more}. End it with "/" to match one folder only.`,
      )
    }
    return true
  }

  const countObjects = async (rule: LifecycleRuleView, limit: number): Promise<Matched> => {
    const min = rule.minObjectSizeBytes ?? -1
    const before = Date.now() - (rule.expirationDays ?? Infinity) * DAY
    const due = new Map<string, number>()
    let count = 0
    let cursor: string | undefined
    for (let i = 0; i < limit; i++) {
      const page = await list(rule.prefix ?? '', '', cursor)
      const matched = page.objects.filter((o) => !o.isFolder && o.size > min)
      count += matched.length
      for (const o of matched) {
        if (Date.parse(o.lastModified ?? '') < before) due.set(o.key, o.size)
      }
      if (!page.truncated) return { count, atLeast: false, source: 'listed now', due }
      cursor = page.nextCursor
      if (!cursor) break
    }
    return { count, atLeast: true, source: 'listed now', due }
  }

  // Several rules for the whole bucket share one read of its totals.
  let bucketCount: Promise<Matched | undefined> | undefined
  const monitoredCount = async () => {
    const report = await readTotals(driver, bucket, signal)
    if (report.state === 'unknown' || report.totals.objectCount === undefined) return undefined
    const { objectCount, totalBytes, source, asOf } = report.totals
    return {
      count: objectCount,
      bytes: totalBytes,
      atLeast: false,
      atMost: true,
      source: `${source}, ${asOf}`,
    }
  }

  const impactOf = async (rule: LifecycleRuleView) => {
    const notes: string[] = []
    const risks: Risk[] = []
    const label = `Rule "${rule.id}"`
    const prefix = rule.prefix ?? ''
    let matched: Matched = { atLeast: true, source: '' }
    let noFolder: string | undefined
    try {
      if (prefix && !(await checkPrefix(label, prefix, notes))) {
        matched = { count: 0, atLeast: false, source: 'listed now' }
        noFolder = prefix
      } else if (rule.transitions?.length || rule.expirationDays !== undefined) {
        if (!prefix) {
          bucketCount ??= monitoredCount()
          const total = await bucketCount
          const few = rule.expirationDays !== undefined && (total?.count ?? 0) <= LIST_WHOLE
          if (total && !few) matched = total
        }
        if (matched.count === undefined) {
          matched = await countObjects(rule, MAX_REQUESTS_PER_RULE - 1)
        }
        const where = prefix ? `under "${prefix}"` : 'in the whole bucket'
        const filter = hasTagFilter(rule) ? ' before its tag filter' : ''
        notes.push(
          `${label} applies to ${matched.atLeast ? 'at least ' : matched.atMost ? 'at most ' : ''}${num(matched.count!)} ${
            matched.count === 1 ? 'object' : 'objects'
          } ${where}${filter} (${matched.source}${matched.atMost ? ', old versions included' : ''}).`,
        )
        const { due } = matched
        if (rule.expirationDays !== undefined && due && due.size > 0) {
          notes.push(
            `${label} deletes ${matched.atLeast ? 'at least ' : ''}${num(due.size)} of them (${bytesText(sizeOf(due))}) soon, because they are older than ${rule.expirationDays} days.`,
          )
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      notes.push(`${label}: what it applies to could not be checked: ${messageOf(err)}`)
    }

    for (const { days, storageClass } of rule.transitions ?? []) {
      const { provider } = driver
      const restore = needsRestore(provider, storageClass)
      const facts: string[] = []
      const price = classPricing(provider, storageClass)
      let expensive = false
      if (price) {
        const per1k = price.transitionPer1kUsd
        const estimated = price.basis === 'estimate' ? ', an unverified estimate' : ''
        const rate = `${usd(per1k)} per 1,000 objects${estimated}`
        if (matched.count === undefined || matched.atLeast) {
          const seen = matched.count
            ? `, so at least ${usd((matched.count / 1000) * per1k)} if all of them move`
            : ''
          facts.push(`request fee ${rate}${seen}; the total is not known`)
          expensive = per1k > 0
        } else {
          const fee = (matched.count / 1000) * per1k
          facts.push(`one-time request fee of at most ${usd(fee)} (${rate})`)
          expensive = fee > FEE_RISK_USD
        }
      } else facts.push('its request fee is not known here')

      const minDays = minimumStorageDays(provider, storageClass)
      if (minDays) facts.push(`every object is billed for at least ${minDays} days`)
      const minBytes = minimumBillableBytes(provider, storageClass)
      if (minBytes) facts.push(`objects under ${minBytes / 1024} KiB are billed as that size`)
      const overhead = archiveOverhead(provider, storageClass)
      if (overhead.own) {
        facts.push(`${(overhead.own + overhead.standard) / 1024} KiB of metadata is added to each`)
      }
      if (restore) facts.push('objects must be restored before they can be read')
      const when = days === undefined ? '' : ` after ${days} days`
      const text = `${label} moves objects to ${storageClass}${when}: ${facts.join('; ')}.`

      const archive = restore || /ARCHIVE|GLACIER/i.test(storageClass)
      if ((archive && !prefix) || expensive) {
        risks.push({
          code: 'cost',
          message: archive && !prefix ? `${text} This covers the whole bucket.` : text,
        })
      } else notes.push(text)

      if (minDays && days !== undefined && rule.expirationDays !== undefined) {
        const kept = rule.expirationDays - days
        if (kept < minDays) {
          notes.push(
            `${label} deletes objects ${kept} days after moving them to ${storageClass}, but ${minDays} days are billed.`,
          )
        }
      }
    }
    return { notes, risks, rule, matched, noFolder }
  }

  const results: Array<Awaited<ReturnType<typeof impactOf>>> = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, active.length) }, async () => {
      while (next < active.length) {
        const i = next++
        results[i] = await impactOf(active[i]!)
      }
    }),
  )
  return {
    notes: results.flatMap((r) => r.notes),
    risks: results.flatMap((r) => r.risks),
    impact: impactOfAll(results),
  }
}
