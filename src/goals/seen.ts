/**
 * What a person last saw of a bucket, and how the settings differ from that now. What is done through
 * this tool is part of what was seen, so a difference was made somewhere else. Pure.
 */
import { sameJson, sectionVersion } from '../change/config.js'
import { configRisks } from '../change/risk.js'
import type { ConfigSection, ConfigValues, SingleOp } from '../change/types.js'
import type {
  BucketGovernance,
  CloudProvider,
  EncryptionConfig,
  GovernanceSection,
  LifecycleRuleView,
} from '../drivers/types.js'
import { certain, publicNow } from './evaluate.js'
import { bytesText } from './scope.js'
import type { GoalSpec } from './types.js'

export interface Seen {
  /** When the settings were last as they are kept here. */
  at?: string
  settings?: BucketGovernance
  bytes?: number
  /** When that size was measured. */
  bytesAt?: string
}

export interface Difference {
  text: string
  /** Data can be lost, or anyone can read it. */
  urgent?: true
  /** The setting that can be put back. */
  section?: ConfigSection
}

/** What is compared, and the fields that hold it. CORS rules are not among what is stored. */
const FIELDS = {
  policy: ['policy'],
  acl: ['acl', 'aclHasMore'],
  publicAccessBlock: ['publicAccessBlock'],
  lifecycle: ['lifecycleRules', 'lifecycleTransitionMinSize'],
  encryption: ['encryption', 'encryptionKmsKeyId', 'encryptionBucketKey'],
  referer: ['referer'],
  versioning: ['versioning'],
  ownership: ['ownership'],
} as const satisfies Partial<Record<GovernanceSection, readonly (keyof BucketGovernance)[]>>
type Kept = keyof typeof FIELDS
const KEPT = Object.keys(FIELDS) as Kept[]
const WRITABLE = [
  'policy',
  'acl',
  'publicAccessBlock',
  'lifecycle',
  'encryption',
  'referer',
] as const
type Writable = (typeof WRITABLE)[number]

const isKnown = (s: BucketGovernance, section: GovernanceSection) =>
  !s.unreadableSections?.includes(section) &&
  !s.unsupportedSections?.includes(section) &&
  !(section === 'versioning' && s.versioning === 'Unknown')

function withSection(to: BucketGovernance, from: BucketGovernance, section: Kept) {
  const without = (list?: GovernanceSection[]) => list?.filter((s) => s !== section)
  return {
    ...to,
    ...Object.fromEntries(FIELDS[section].map((f) => [f, from[f]])),
    unreadableSections: without(to.unreadableSections),
    unsupportedSections: without(to.unsupportedSections),
  } as BucketGovernance
}

/** What of `now` could be read replaces what was kept, and the rest stays. */
export function takeOver(kept: BucketGovernance, now: BucketGovernance): BucketGovernance {
  let out = kept
  for (const section of KEPT) if (isKnown(now, section)) out = withSection(out, now, section)
  return { ...out, ...blocksOf(now) }
}

/** What keeps everyone out from above the bucket's own policy and ACL, as far as it could be read. */
const blocksOf = (s: BucketGovernance) => ({
  ...(s.accountPublicAccessBlock === undefined
    ? {}
    : { accountPublicAccessBlock: s.accountPublicAccessBlock }),
  ...(s.publicBlocked === undefined ? {} : { publicBlocked: s.publicBlocked }),
})

/** All that is compared, so that two readings with the same words can be told apart. */
export const stateOf = (s: BucketGovernance) => [
  s.accountPublicAccessBlock,
  s.publicBlocked,
  ...KEPT.map((section) => {
    if (!isKnown(s, section)) return null
    const value = keptValue(s, section as ConfigSection)
    return value === undefined
      ? FIELDS[section].map((f) => s[f])
      : sectionVersion(section as ConfigSection, value as never)
  }),
]

/** The setting as it was kept. Undefined when it was not known, or cannot be written as a whole. */
export function keptValue(s: BucketGovernance, section: ConfigSection): unknown {
  if (!isKnown(s, section) || (section === 'acl' && (s.aclHasMore || !s.acl))) return undefined
  switch (section) {
    case 'lifecycle':
      return { rules: s.lifecycleRules, transitionMinSize: s.lifecycleTransitionMinSize }
    case 'encryption':
      return !s.encryption || s.encryption === 'None'
        ? null
        : {
            algorithm: s.encryption as EncryptionConfig['algorithm'],
            kmsKeyId: s.encryptionKmsKeyId,
            bucketKeyEnabled: s.encryptionBucketKey,
          }
    case 'acl':
      return s.acl
    case 'policy':
    case 'publicAccessBlock':
    case 'referer':
      return s[section] ?? null
    default:
      return undefined
  }
}

const ANYWHERE: GoalSpec = {
  rule: { kind: 'private' },
  scope: { connections: [], buckets: [], prefixes: [] },
  exceptions: [],
}
type Place = { connection: string; bucket: string; provider: CloudProvider }
export const isOpen = (at: Place, s: BucketGovernance) => publicNow(ANYWHERE, at, s)

/** An older rule already deleted the same at least as early. */
const noWorse = (before: LifecycleRuleView[], r: LifecycleRuleView) =>
  certain(r) &&
  before.some((b) => {
    const sooner = (f: 'expirationDays' | 'noncurrentExpirationDays') =>
      r[f] === undefined || (b[f] ?? Infinity) <= r[f]
    return (
      b.status === 'Enabled' &&
      certain(b) &&
      (b.minObjectSizeBytes ?? 0) <= (r.minObjectSizeBytes ?? 0) &&
      (r.prefix ?? '').startsWith(b.prefix ?? '') &&
      sooner('expirationDays') &&
      sooner('noncurrentExpirationDays')
    )
  })

function lifecycleTexts(before: LifecycleRuleView[], after: LifecycleRuleView[]): Difference[] {
  const op = {
    kind: 'config',
    section: 'lifecycle',
    before: { rules: before },
    after: { rules: after.filter((r) => !noWorse(before, r)) },
  } as unknown as Extract<SingleOp, { kind: 'config' }>
  const plain = (r: LifecycleRuleView) => ({ ...r, id: '', raw: undefined })
  const on = after.filter((r) => r.status === 'Enabled')
  const gone = before.filter(
    (r) => r.status === 'Enabled' && !on.some((n) => n.id === r.id || sameJson(plain(n), plain(r))),
  )
  const out: Difference[] = [
    ...configRisks(op).map((r) => ({ text: r.message, urgent: true as const })),
    ...gone.map((r) => ({ text: `The lifecycle rule "${r.id}" is gone or turned off.` })),
  ]
  return out.length > 0 ? out : [{ text: 'The lifecycle rules were changed.' }]
}

const CHANGED: Record<Exclude<Writable, 'lifecycle'>, string> = {
  policy: 'The bucket policy was changed.',
  acl: 'The bucket ACL was changed.',
  publicAccessBlock: 'Block Public Access was changed.',
  encryption: 'The default encryption was changed.',
  referer: 'The referer restriction was changed.',
}

/** Settings that could not be read now or then are left out: they say nothing. */
export function differences(at: Place, was: BucketGovernance, is: BucketGovernance): Difference[] {
  // The setting of the account is read with two more requests, which can fail by themselves.
  const account = (s: BucketGovernance, other: BucketGovernance): BucketGovernance => ({
    ...s,
    ...blocksOf(other),
    ...blocksOf(s),
  })
  const [before, after] = [account(was, is), account(is, was)]
  const readable = (['policy', 'acl', 'publicAccessBlock'] as const).every(
    (s) => before.unreadableSections?.includes(s) === after.unreadableSections?.includes(s),
  )
  const open = isOpen(at, after)
  const opened = readable && open && !isOpen(at, before)
  const out: Difference[] = []
  const known = (s: GovernanceSection) => isKnown(before, s) && isKnown(after, s)
  // Grants to single accounts are only known to be there, so they cannot be put back.
  const grants = Boolean(before.aclHasMore) !== Boolean(after.aclHasMore)
  if (
    known('acl') &&
    (before.aclHasMore || after.aclHasMore) &&
    (grants || before.acl !== after.acl)
  ) {
    out.push({ text: CHANGED.acl, ...(opened ? { urgent: true as const } : {}) })
  }
  if (
    known('ownership') &&
    before.ownership === 'BucketOwnerEnforced' &&
    after.ownership &&
    after.ownership !== before.ownership
  ) {
    out.push({ text: 'ACLs count in this bucket again.' })
  }
  if (before.publicBlocked && after.publicBlocked === false) {
    out.push({ text: 'Block Public Access was turned off.', ...(opened ? { urgent: true } : {}) })
  }
  for (const section of WRITABLE) {
    const [a, b] = [keptValue(before, section), keptValue(after, section)]
    if (a === undefined || b === undefined) continue
    if (sectionVersion(section, a as never) === sectionVersion(section, b as never)) continue
    if (section === 'lifecycle') {
      const rules = (v: unknown) => (v as ConfigValues['lifecycle']).rules
      out.push(...lifecycleTexts(rules(a), rules(b)).map((d) => ({ ...d, section })))
      continue
    }
    const op = { kind: 'config', section, before: a, after: b } as Extract<
      SingleOp,
      { kind: 'config' }
    >
    const texts = configRisks(op).map((r) =>
      r.message === 'The new policy lets anyone access this bucket.' && !open
        ? 'The new policy would let anyone in, but Block Public Access stops it.'
        : r.message,
    )
    const urgent = opened && section !== 'encryption' && section !== 'referer'
    for (const text of texts.length > 0 ? texts : [CHANGED[section]]) {
      out.push({ text, section, ...(urgent ? { urgent: true as const } : {}) })
    }
  }
  if (
    isKnown(before, 'versioning') &&
    isKnown(after, 'versioning') &&
    before.versioning === 'Enabled' &&
    after.versioning !== 'Enabled'
  ) {
    out.push({
      text: 'Versioning is off now, so what is overwritten or deleted cannot be restored.',
      urgent: true,
    })
  }
  if (opened) out.unshift({ text: 'Anyone can read something in this bucket now.', urgent: true })
  return out.sort((a, b) => Number(Boolean(b.urgent)) - Number(Boolean(a.urgent)))
}

/** After a new reading: what was not known before is known now. What differs waits for the person. */
export function seenAfter(
  seen: Seen | undefined,
  at: Place,
  now: BucketGovernance,
  readAt: string,
): Seen {
  if (!seen?.settings) return { ...seen, at: readAt, settings: now }
  let settings = seen.settings
  for (const section of KEPT) {
    if (!isKnown(settings, section) && isKnown(now, section)) {
      settings = withSection(settings, now, section)
    }
  }
  settings = { ...settings, ...blocksOf(now), ...blocksOf(settings) }
  // Also what is no news, such as versioning that is on now: turning it off again is.
  if (differences(at, settings, now).length === 0) {
    return { ...seen, at: readAt, settings: takeOver(settings, now) }
  }
  if (now.versioning === 'Enabled') settings = withSection(settings, now, 'versioning')
  return { ...seen, settings }
}

type Lifecycle = ConfigValues['lifecycle']
function withOwnRules(seen: BucketGovernance, before: Lifecycle, after: Lifecycle) {
  const byId = new Map(before.rules.map((r) => [r.id, r]))
  const now = new Map(after.rules.map((r) => [r.id, r]))
  const own = new Set(
    [...byId.keys(), ...now.keys()].filter((id) => !sameJson(byId.get(id), now.get(id))),
  )
  // Without names nobody can tell the rules apart.
  const clear = !byId.has('') && !now.has('') && isKnown(seen, 'lifecycle')
  return {
    lifecycleRules: clear
      ? [
          ...seen.lifecycleRules.filter((r) => !own.has(r.id)),
          ...after.rules.filter((r) => own.has(r.id)),
        ]
      : after.rules,
    lifecycleTransitionMinSize: after.transitionMinSize,
  }
}

/**
 * A setting that was changed here was seen. Of lifecycle rules only those that were changed: what
 * somebody else did to another rule still waits, and putting that back must not undo this.
 */
export function seenWithOwn(
  seen: Seen,
  section: ConfigSection,
  before: unknown,
  after: unknown,
): Seen {
  const { settings } = seen
  if (!settings || !(WRITABLE as readonly string[]).includes(section)) return seen
  const fields: Partial<BucketGovernance> =
    section === 'lifecycle'
      ? withOwnRules(
          settings,
          before as ConfigValues['lifecycle'],
          after as ConfigValues['lifecycle'],
        )
      : section === 'encryption'
        ? {
            encryption: (after as EncryptionConfig | null)?.algorithm ?? 'None',
            encryptionKmsKeyId: (after as EncryptionConfig | null)?.kmsKeyId,
            encryptionBucketKey: (after as EncryptionConfig | null)?.bucketKeyEnabled,
          }
        : { [section]: after, ...(section === 'acl' ? { aclHasMore: undefined } : {}) }
  return {
    ...seen,
    settings: withSection(settings, { ...settings, ...fields }, section as Writable),
  }
}

const MUCH = 10 * 1024 ** 3
const day = (at: string) => at.slice(0, 10)

/** A size that is half as large again, or half of what it was. Below 10 GiB nobody minds. */
export function sizeDifference(
  seen: Seen | undefined,
  now: { totalBytes: number; asOf: string },
): Difference | undefined {
  if (seen?.bytes === undefined || !seen.bytesAt || day(seen.bytesAt) >= day(now.asOf)) {
    return undefined
  }
  const [a, b] = [seen.bytes, now.totalBytes]
  const text = `from ${bytesText(a)} to ${bytesText(b)} since ${day(seen.bytesAt)}.`
  if (b - a >= MUCH && b >= a * 1.5) return { text: `It grew ${text}` }
  if (a - b >= MUCH && b <= a / 2) return { text: `It shrank ${text}`, urgent: true }
  return undefined
}
