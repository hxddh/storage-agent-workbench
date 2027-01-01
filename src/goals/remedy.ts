/** What to change in one bucket so that it meets a goal. Only builds the new settings. */
import { fullyDescribed, policyStatements } from '../change/config.js'
import { ChangeError } from '../change/errors.js'
import type { ConfigSection, ConfigValues, Risk } from '../change/types.js'
import type { BucketGovernance, CloudProvider, LifecycleRuleView } from '../drivers/types.js'
import {
  accessProblems,
  allBlocked,
  lifecycleProblems,
  onlyPart,
  perPrefix,
  startOf,
  statementReach,
} from './evaluate.js'
import { exceptionsFor, overlap, prefixesOf } from './scope.js'
import type { GoalException, GoalSpec } from './types.js'

export interface Place {
  connection: string
  bucket: string
  provider: CloudProvider
}

const aws = (p: CloudProvider) => p === 'aws' || p === 'sandbox'
const unsupported = (message: string) => new ChangeError('unsupported', message)

/** The sections that have to change, in the order in which to change them. */
export function sectionsToChange(
  goal: GoalSpec,
  at: Place,
  gov: BucketGovernance,
): ConfigSection[] {
  if (goal.rule.kind === 'capacity') {
    throw unsupported(
      'No setting limits the size of a bucket. Decide what can be deleted or moved: folders that no rule looks after are listed under unmanaged data.',
    )
  }
  if (goal.rule.kind !== 'private') return ['lifecycle']
  const exceptions = exceptionsFor(goal, at.connection, at.bucket)
  const keys = accessProblems(goal, exceptions, at.bucket, at.provider, {
    acl: gov.acl,
    policy: gov.policy,
    block: gov.publicAccessBlock,
    ownership: gov.ownership,
  }).map((p) => p.key)
  // Turning on Block Public Access covers the ACL and the policy, but would also close a folder
  // that is public on purpose.
  if (aws(at.provider) && !onlyPart(goal, exceptions) && !allBlocked(gov.publicAccessBlock)) {
    return keys.length > 0 ? ['publicAccessBlock'] : []
  }
  return [
    ...(keys.some((k) => k.startsWith('policy:')) ? (['policy'] as const) : []),
    ...(keys.includes('acl') ? (['acl'] as const) : []),
  ]
}

const CLASSES: Partial<Record<CloudProvider, { infrequent: string; archive?: string }>> = {
  aws: { infrequent: 'STANDARD_IA', archive: 'GLACIER' },
  sandbox: { infrequent: 'STANDARD_IA', archive: 'GLACIER' },
  oss: { infrequent: 'IA', archive: 'Archive' },
  cos: { infrequent: 'STANDARD_IA', archive: 'ARCHIVE' },
  bos: { infrequent: 'STANDARD_IA', archive: 'ARCHIVE' },
  r2: { infrequent: 'STANDARD_IA' },
}

const slug = (prefix: string) =>
  prefix
    ? `-${prefix
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40)}`
    : ''

class RuleSet {
  constructor(readonly rules: LifecycleRuleView[]) {}

  add(name: string, prefix: string, action: Partial<LifecycleRuleView>) {
    const base = `goal-${name}${slug(prefix)}`
    let id = base
    for (let n = 2; this.rules.some((r) => r.id === id); n++) id = `${base}-${n}`
    this.rules.push({ id, status: 'Enabled', prefix, ...action })
  }

  /** Changes a rule in place, unless it holds something we would lose. */
  edit(rule: LifecycleRuleView, patch: Partial<LifecycleRuleView>) {
    if (!fullyDescribed(rule)) {
      throw unsupported(
        `Lifecycle rule "${rule.id}" has settings that cannot be edited here (tags, dates, version counts or provider-specific fields). Edit it in the provider console.`,
      )
    }
    this.rules[this.rules.indexOf(rule)] = { ...rule, raw: undefined, ...patch }
  }

  /** A rule for exactly this prefix that already does this, only too late. */
  late(prefix: string, days: (r: LifecycleRuleView) => number | undefined, limit: number) {
    return this.rules.find(
      (r) =>
        r.status === 'Enabled' &&
        (r.prefix ?? '') === prefix &&
        !r.minObjectSizeBytes &&
        (days(r) ?? 0) > limit &&
        fullyDescribed(r),
    )
  }
}

function lifecycleFor(
  goal: GoalSpec,
  exceptions: GoalException[],
  at: Place,
  rules: LifecycleRuleView[],
  versioned: boolean,
): LifecycleRuleView[] {
  const set = new RuleSet([...rules])
  const { rule } = goal
  const open = new Set(
    lifecycleProblems(goal, exceptions, rules, versioned, at.provider).problems.map((p) => p.key),
  )
  const within = (
    field: 'expirationDays' | 'noncurrentExpirationDays' | 'abortIncompleteMultipartDays',
    name: string,
    limit: number,
  ) => {
    for (const prefix of prefixesOf(goal)) {
      if (!open.has(`${field}:${prefix}`)) continue
      const late = set.late(prefix, (r) => r[field], limit)
      // A move must come before the deletion within one rule.
      if (
        late &&
        !(field === 'expirationDays' && late.transitions?.some((t) => (t.days ?? 0) >= limit))
      ) {
        set.edit(late, { [field]: limit })
      } else set.add(`${name}-${limit}d`, prefix, { [field]: limit })
    }
  }
  if (rule.kind === 'retention') {
    if (rule.keepDays) {
      const keep = rule.keepDays
      const early = set.rules.filter(
        (r) =>
          r.status === 'Enabled' &&
          r.expirationDays &&
          r.expirationDays < keep &&
          perPrefix(r).some(
            ({ prefix = '' }) =>
              prefixesOf(goal).some((p) => overlap(prefix, p)) &&
              !exceptions.some((e) => e.prefix && prefix.startsWith(e.prefix)),
          ),
      )
      for (const r of early) set.edit(r, { expirationDays: keep })
    }
    if (rule.deleteAfterDays) {
      within('expirationDays', 'delete', rule.deleteAfterDays)
      within('noncurrentExpirationDays', 'old-versions', rule.deleteAfterDays)
    }
  } else if (rule.kind === 'cleanup') {
    if (rule.uploadsDays) within('abortIncompleteMultipartDays', 'uploads', rule.uploadsDays)
    if (rule.oldVersionsDays) {
      within('noncurrentExpirationDays', 'old-versions', rule.oldVersionsDays)
    }
  } else if (rule.kind === 'tiering') {
    const storageClass = CLASSES[at.provider]?.[rule.to]
    if (!storageClass) {
      throw unsupported(
        `It is not known here which storage class of this provider means ${rule.to === 'archive' ? 'archive' : 'infrequent access'}. Add the rule in the provider console.`,
      )
    }
    if (aws(at.provider) && rule.to === 'infrequent' && rule.afterDays < 30) {
      throw unsupported('S3 moves objects to infrequent access after 30 days at the earliest.')
    }
    for (const prefix of prefixesOf(goal)) {
      if (!open.has(`tiering:${prefix}`)) continue
      // A later move to a colder class is a decision of its own and stays as it is.
      const moves = (r: LifecycleRuleView) =>
        r.transitions?.length === 1 && r.transitions[0]!.storageClass === storageClass
          ? r.transitions[0]!.days
          : undefined
      const late = set.late(prefix, moves, rule.afterDays)
      if (late) {
        set.edit(late, { transitions: [{ ...late.transitions![0]!, days: rule.afterDays }] })
      } else {
        set.add(`${rule.to}-${rule.afterDays}d`, prefix, {
          transitions: [{ days: rule.afterDays, storageClass }],
        })
      }
    }
  }
  return set.rules
}

/** The complete new value of one section. */
export function remedy(
  goal: GoalSpec,
  at: Place,
  section: ConfigSection,
  current: ConfigValues[ConfigSection],
  versioned: boolean,
): { value: ConfigValues[ConfigSection]; notes: string[]; risks?: Risk[] } {
  const exceptions = exceptionsFor(goal, at.connection, at.bucket)
  if (section === 'lifecycle') {
    const cur = current as ConfigValues['lifecycle']
    return {
      value: { ...cur, rules: lifecycleFor(goal, exceptions, at, cur.rules, versioned) },
      notes: [],
    }
  }
  const notes: string[] = []
  if (section === 'publicAccessBlock') {
    return {
      value: {
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: true,
        restrictPublicBuckets: true,
      },
      notes,
    }
  }
  const part = onlyPart(goal, exceptions)
  const closesMore = (what: string): Risk[] => [
    {
      code: 'closes_more',
      message: `${what} is about more than this goal, so what is public outside of it closes too.`,
    },
  ]
  if (section === 'acl') {
    return { value: 'private', notes, ...(part ? { risks: closesMore('The bucket ACL') } : {}) }
  }
  const policy = current as ConfigValues['policy']
  const fine = (s: Record<string, unknown>) =>
    accessProblems(goal, exceptions, at.bucket, at.provider, {
      policy: { Statement: [s] },
      block: {
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: false,
        restrictPublicBuckets: false,
      },
    }).length === 0
  const outside = (s: Record<string, unknown>) =>
    statementReach(s, at.bucket).some((pattern) => {
      const from = startOf(pattern)
      return (
        !prefixesOf(goal).some((p) => from.startsWith(p)) ||
        exceptions.some((e) => e.prefix?.startsWith(from))
      )
    })
  let more = false
  const kept = (policyStatements(policy) as Array<Record<string, unknown>>).flatMap((s) => {
    if (fine(s)) return [s]
    // The part that is public on purpose stays.
    const field = Object.keys(s).find((k) => k.toLowerCase() === 'resource')
    const list = field && Array.isArray(s[field]) ? (s[field] as unknown[]) : []
    const rest = list.filter((r) => fine({ ...s, [field!]: [r] }))
    const lost = list.filter((r) => !rest.includes(r))
    more ||= part && outside(lost.length > 0 ? { ...s, [field!]: lost } : s)
    return rest.length > 0 ? [{ ...s, [field!]: rest }] : []
  })
  const field = policy && 'statement' in policy ? 'statement' : 'Statement'
  return {
    value: kept.length > 0 ? { ...policy, [field]: kept } : null,
    notes,
    ...(more ? { risks: closesMore('A policy statement') } : {}),
  }
}
