/** Judges a goal from facts that were read before. Pure: it asks nobody anything. */
import { canonicalStatement, fullyDescribed } from '../change/config.js'
import type {
  BucketGovernance,
  BucketTotals,
  CloudProvider,
  LifecycleRuleView,
  PublicAccessBlockConfig,
} from '../drivers/types.js'
import { publicStatements } from '../storage/policy-eval.js'
import { bytesText, exceptionsFor, overlap, prefixesOf } from './scope.js'
import type { GoalException, GoalSpec, Problem, Verdict } from './types.js'

export interface BucketFacts {
  connection: string
  bucket: string
  provider: CloudProvider
  /** Settings, or why they could not be read. Absent: not read yet. */
  settings?: BucketGovernance | { error: string }
  totals?: BucketTotals | { error: string }
}

interface Found {
  problems: Problem[]
  unknown: string[]
  notes: string[]
}
const nothing = (): Found => ({ problems: [], unknown: [], notes: [] })
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`
const under = (prefix: string) => (prefix ? ` under "${prefix}"` : '')

const isAws = (provider: CloudProvider) => provider === 'aws' || provider === 'sandbox'
export const allBlocked = (b?: PublicAccessBlockConfig | null) =>
  Boolean(
    b?.blockPublicAcls && b.ignorePublicAcls && b.blockPublicPolicy && b.restrictPublicBuckets,
  )

// ---------------------------------------------------------------- not public

/** Where in the bucket a statement reaches, as the start of the keys. */
function statementPrefixes(statement: Record<string, unknown>, bucket: string): string[] {
  const field = Object.entries(statement).find(([k]) => k.toLowerCase() === 'resource')?.[1]
  const list = Array.isArray(field) ? field : field === undefined ? [] : [field]
  if (list.length === 0) return ['']
  return list.map((r) => {
    const text = String(r)
    const at = text.lastIndexOf(`${bucket}/`)
    return at < 0 ? '' : text.slice(at + bucket.length + 1).replace(/[*?$].*$/s, '')
  })
}

export interface AccessSettings {
  acl?: string
  policy?: Record<string, unknown> | null
  block?: PublicAccessBlockConfig | null
  ownership?: string
}

export function accessProblems(
  goal: GoalSpec,
  exceptions: GoalException[],
  bucket: string,
  provider: CloudProvider,
  s: AccessSettings,
): Problem[] {
  const out: Problem[] = []
  const aws = isAws(provider)
  if (s.acl && /public|authenticated-read/i.test(s.acl) && !(aws && s.block?.ignorePublicAcls)) {
    out.push({
      key: 'acl',
      size: /write/i.test(s.acl) ? 2 : 1,
      message: `The bucket ACL is ${s.acl}.`,
    })
  }
  if (!(aws && s.block?.restrictPublicBuckets)) {
    for (const statement of publicStatements(s.policy)) {
      const reach = statementPrefixes(statement, bucket)
      if (!reach.some((r) => prefixesOf(goal).some((p) => overlap(r, p)))) continue
      const left = reach.filter((r) => !exceptions.some((e) => e.prefix && r.startsWith(e.prefix)))
      if (left.length === 0) continue
      const name = Object.entries(statement).find(([k]) => k.toLowerCase() === 'sid')?.[1]
      out.push({
        key: `policy:${JSON.stringify(canonicalStatement(statement))}`,
        message: `The policy statement ${name ? `"${String(name)}"` : 'without a name'} lets anyone in${under(left.includes('') ? '' : left[0]!)}.`,
      })
    }
  }
  // With ACLs turned off for the bucket, a public object needs a public policy, which is seen above.
  const objectsCanBePublic =
    aws && s.ownership !== 'BucketOwnerEnforced' && !s.block?.ignorePublicAcls
  if (objectsCanBePublic && exceptions.length === 0) {
    out.push({
      key: 'block',
      message: 'Block Public Access is not fully on, so single objects can still be made public.',
    })
  }
  return out
}

function judgeAccess(
  goal: GoalSpec,
  exceptions: GoalException[],
  f: BucketFacts,
  s: BucketGovernance,
) {
  const out = nothing()
  const readable = (section: string) =>
    !s.unreadableSections?.some((x) => x === section) &&
    !s.unsupportedSections?.some((x) => x === section)
  if (f.provider === 'r2') {
    out.unknown.push(
      'The API of R2 does not say whether public access is on. Look in the Cloudflare dashboard.',
    )
    return out
  }
  const block = readable('publicAccessBlock') ? s.publicAccessBlock : undefined
  if (isAws(f.provider) && allBlocked(block)) return out
  out.problems = accessProblems(goal, exceptions, f.bucket, f.provider, {
    acl: readable('acl') ? s.acl : undefined,
    policy: readable('policy') ? s.policy : undefined,
    block,
    ownership: readable('ownership') ? s.ownership : undefined,
  })
  const unread = (['publicAccessBlock', 'policy', 'acl'] as const).filter((x) =>
    s.unreadableSections?.includes(x),
  )
  if (unread.includes('publicAccessBlock')) {
    out.problems = out.problems.filter((p) => p.key !== 'block')
  }
  if (unread.length > 0) out.unknown.push(`Could not be read: ${unread.join(', ')}.`)
  if (!readable('acl') && !readable('policy') && unread.length === 0) {
    out.unknown.push('This storage does not say who can read the bucket.')
  }
  if (!isAws(f.provider)) {
    out.notes.push('A single object can have a public ACL of its own. That is not visible here.')
  }
  return out
}

// ---------------------------------------------------------------- lifecycle

/** Fields that make a rule reach less than its prefix says, or keep a number of versions. */
const LIMITS =
  /"(tags?|and|not|objectsizelessthan|objectsizegreaterthan|newernoncurrentversions|noncurrentversionstoretain)":/i
const certain = (r: LifecycleRuleView) =>
  fullyDescribed(r) || !LIMITS.test(JSON.stringify(r.raw ?? {}))
const covers = (r: LifecycleRuleView, prefix: string) => prefix.startsWith(r.prefix ?? '')

type DaysField = 'expirationDays' | 'noncurrentExpirationDays' | 'abortIncompleteMultipartDays'

/** The shortest time after which some rule surely does this for every object under the prefix. */
function soonest(
  rules: LifecycleRuleView[],
  prefix: string,
  days: (r: LifecycleRuleView) => number | undefined,
  maxSkippedBytes = 0,
) {
  let sure: number | undefined
  let maybe: LifecycleRuleView | undefined
  for (const r of rules) {
    const n = days(r)
    if (r.status !== 'Enabled' || n === undefined) continue
    if (covers(r, prefix) && certain(r) && (r.minObjectSizeBytes ?? 0) <= maxSkippedBytes) {
      sure = Math.min(sure ?? Infinity, n)
    } else if (overlap(r.prefix ?? '', prefix)) maybe = r
  }
  return { sure, maybe }
}

/** 1: infrequent access, 2: archive, undefined: not known. */
export function coldness(storageClass: string): number | undefined {
  if (/archive|glacier/i.test(storageClass)) return 2
  if (/(^|_|zone)ia$|infrequent|^cold$|intelligent/i.test(storageClass)) return 1
  return /standard/i.test(storageClass) ? 0 : undefined
}

/** An enabled rule that deletes at a time our fields do not show, such as a fixed date. */
function deletesUnseen(r: LifecycleRuleView): boolean {
  if (r.status !== 'Enabled' || r.expirationDays || fullyDescribed(r)) return false
  const raw = JSON.stringify(r.raw ?? {})
  if (
    /"(date|createdbeforedate|dategreaterthan)":/i.test(raw) &&
    /"expiration|"deleteobject"/i.test(raw)
  ) {
    return true
  }
  return /"expiration":/i.test(raw) && !/"expiredobjectdeletemarker":/i.test(raw)
}

export function lifecycleProblems(
  goal: GoalSpec,
  exceptions: GoalException[],
  rules: LifecycleRuleView[],
  /** The bucket keeps, or may keep, old versions. */
  versioned: boolean,
): Found {
  const out = nothing()
  const { rule } = goal
  const need = (
    prefix: string,
    limit: number,
    field: DaysField,
    text: { none: string; late: (n: number) => string },
  ) => {
    const { sure, maybe } = soonest(rules, prefix, (r) => r[field])
    if (sure !== undefined && sure <= limit) return true
    if (maybe && (maybe[field] ?? 0) <= limit) {
      out.unknown.push(
        `Rule "${maybe.id}" does this for only some objects${under(prefix)}, or under conditions that cannot be judged here.`,
      )
    } else {
      out.problems.push({
        key: `${field}:${prefix}`,
        size: sure ?? Infinity,
        message: `${sure === undefined ? text.none : text.late(sure)}${under(prefix)}.`,
      })
    }
    return false
  }

  if (rule.kind === 'retention') {
    if (rule.keepDays) {
      const keep = rule.keepDays
      const reached = (r: LifecycleRuleView) =>
        prefixesOf(goal).some((p) => overlap(r.prefix ?? '', p)) &&
        !exceptions.some((e) => e.prefix && (r.prefix ?? '').startsWith(e.prefix))
      for (const r of rules.filter(reached)) {
        if (r.status === 'Enabled' && r.expirationDays && r.expirationDays < keep) {
          out.problems.push({
            key: `early:${r.prefix ?? ''}`,
            size: keep - r.expirationDays,
            message: `Rule "${r.id}" deletes objects${under(r.prefix ?? '')} after ${days(r.expirationDays)}.`,
          })
        } else if (deletesUnseen(r)) {
          out.unknown.push(`It is not clear when rule "${r.id}" deletes objects.`)
        }
      }
    }
    if (rule.deleteAfterDays) {
      const limit = rule.deleteAfterDays
      for (const p of prefixesOf(goal)) {
        need(p, limit, 'expirationDays', {
          none: 'No rule deletes the objects',
          late: (n) => `The objects are deleted only after ${days(n)}`,
        })
        if (!versioned) continue
        need(p, limit, 'noncurrentExpirationDays', {
          none: 'The bucket keeps old versions, and no rule deletes them',
          late: (n) => `The old versions stay for ${days(n)} more`,
        })
      }
    }
  } else if (rule.kind === 'cleanup') {
    for (const p of prefixesOf(goal)) {
      if (rule.uploadsDays) {
        need(p, rule.uploadsDays, 'abortIncompleteMultipartDays', {
          none: 'No rule removes unfinished uploads',
          late: (n) => `Unfinished uploads are removed only after ${days(n)}`,
        })
      }
      if (rule.oldVersionsDays && versioned) {
        need(p, rule.oldVersionsDays, 'noncurrentExpirationDays', {
          none: 'No rule removes old versions',
          late: (n) => `Old versions are removed only after ${days(n)}`,
        })
      }
    }
  } else if (rule.kind === 'tiering') {
    const wanted = rule.to === 'archive' ? 2 : 1
    const moves = (r: LifecycleRuleView) => {
      const list = (r.transitions ?? []).flatMap((t) =>
        t.days !== undefined && (coldness(t.storageClass) ?? 0) >= wanted ? [t.days] : [],
      )
      return list.length > 0 ? Math.min(...list) : undefined
    }
    for (const p of prefixesOf(goal)) {
      const { sure, maybe } = soonest(rules, p, moves, 128 * 1024)
      const gone = soonest(rules, p, (r) => r.expirationDays).sure
      if (Math.min(sure ?? Infinity, gone ?? Infinity) <= rule.afterDays) continue
      const custom = rules.find(
        (r) =>
          r.status === 'Enabled' &&
          overlap(r.prefix ?? '', p) &&
          r.transitions?.some(
            (t) => t.days === undefined || coldness(t.storageClass) === undefined,
          ),
      )
      if (custom || (maybe && moves(maybe)! <= rule.afterDays)) {
        out.unknown.push(
          `Rule "${(custom ?? maybe)!.id}" moves only some objects${under(p)}, or in a way that cannot be judged here.`,
        )
        continue
      }
      out.problems.push({
        key: `tiering:${p}`,
        size: sure ?? Infinity,
        message:
          sure === undefined
            ? `No rule moves the objects to ${rule.to === 'archive' ? 'archive' : 'infrequent access'}${under(p)}.`
            : `The objects are moved only after ${days(sure)}${under(p)}.`,
      })
    }
  }
  return out
}

function judgeLifecycle(
  goal: GoalSpec,
  exceptions: GoalException[],
  f: BucketFacts,
  s: BucketGovernance,
): Found {
  if (s.unsupportedSections?.includes('lifecycle')) {
    return { ...nothing(), unknown: ['This storage does not show its lifecycle rules.'] }
  }
  if (s.unreadableSections?.includes('lifecycle')) {
    return { ...nothing(), unknown: ['Could not be read: lifecycle.'] }
  }
  const unclear =
    s.versioning === 'Unknown' ||
    s.unreadableSections?.includes('versioning') ||
    s.unsupportedSections?.includes('versioning')
  const judge = (versioned: boolean) =>
    lifecycleProblems(goal, exceptions, s.lifecycleRules, versioned)
  // Suspended buckets still hold the versions they had.
  const out = judge(!unclear && s.versioning !== 'Disabled')
  if (unclear && judge(true).problems.length > out.problems.length) {
    out.unknown.push('It could not be read whether the bucket keeps old versions.')
  }
  return out
}

// ---------------------------------------------------------------- capacity

const DAY = 86_400_000

/** How much was added over about 30 days, or over the shorter time there is. */
export function growthOf(
  trend: BucketTotals['trend'],
): { bytes: number; days: number } | undefined {
  const last = trend.at(-1)
  if (!last) return undefined
  const end = Date.parse(last.date)
  const first = trend.find((p) => end - Date.parse(p.date) <= 30.5 * DAY)!
  const span = Math.round((end - Date.parse(first.date)) / DAY)
  return span > 0 ? { bytes: last.bytes - first.bytes, days: span } : undefined
}

function judgeCapacity(goal: GoalSpec, f: BucketFacts): Found {
  const out = nothing()
  const { rule } = goal
  if (rule.kind !== 'capacity') return out
  if (!f.totals) out.unknown.push('Not checked yet.')
  else if ('error' in f.totals) out.unknown.push(f.totals.error)
  else {
    const { totalBytes, trend } = f.totals
    if (rule.maxBytes && totalBytes > rule.maxBytes) {
      out.problems.push({
        key: 'size',
        size: totalBytes,
        message: `It holds ${bytesText(totalBytes)}.`,
      })
    }
    if (rule.maxGrowthBytes) {
      const growth = growthOf(trend)
      if (growth && growth.bytes > rule.maxGrowthBytes) {
        out.problems.push({
          key: 'growth',
          size: growth.bytes,
          message: `It grew by ${bytesText(growth.bytes)} in ${days(growth.days)}.`,
        })
      } else if (!growth || growth.days < 25) {
        out.unknown.push(
          `There are only ${days(growth?.days ?? 0)} of history so far. 25 days are needed.`,
        )
      }
    }
  }
  return out
}

export function evaluate(goal: GoalSpec, f: BucketFacts): Verdict {
  const exceptions = exceptionsFor(goal, f.connection, f.bucket)
  const whole = exceptions.find((e) => !e.prefix)
  if (whole) return { status: 'exempt', ...nothing(), reason: whole.reason }
  let found: Found
  if (goal.rule.kind === 'capacity') found = judgeCapacity(goal, f)
  else if (!f.settings) found = { ...nothing(), unknown: ['Not checked yet.'] }
  else if ('error' in f.settings) found = { ...nothing(), unknown: [f.settings.error] }
  else if (goal.rule.kind === 'private') found = judgeAccess(goal, exceptions, f, f.settings)
  else found = judgeLifecycle(goal, exceptions, f, f.settings)
  const status = found.problems.length > 0 ? 'unmet' : found.unknown.length > 0 ? 'unknown' : 'met'
  return { status, ...found }
}
