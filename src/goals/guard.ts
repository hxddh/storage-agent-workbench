/**
 * Stops a change that would break a goal. It is asked twice for every change, when it is proposed and
 * again before it is applied, because a goal can be added in between.
 */
import { ChangeError } from '../change/errors.js'
import { eachLimit } from '../change/jobs.js'
import { changesSince } from '../change/store.js'
import type { Change, ConfigSection, ConfigValues, PlanStep, SingleOp } from '../change/types.js'
import { getDriver, listConnections } from '../drivers/registry.js'
import type { BucketGovernance, BucketTotals, CloudProvider } from '../drivers/types.js'
import { growthOf, judgeAccess, judgeLifecycle, perPrefix } from './evaluate.js'
import { listConnection } from './overview.js'
import { covers, exceptionsFor, goalText, reachesKey } from './scope.js'
import {
  factsOf,
  historyOf,
  keyOf,
  listedAt,
  listGoals,
  placeOf,
  storeOf,
  wasListed,
} from './store.js'
import type { Goal, GoalException, GoalSpec, Problem } from './types.js'

const DAY = 86_400_000

interface Judged {
  problems: Problem[]
  early?: Problem[]
  unknown: string[]
}

/** The settings with one section as a change has it. */
function withSection(
  gov: BucketGovernance,
  section: ConfigSection,
  value: unknown,
): BucketGovernance {
  const known = {
    ...gov,
    unreadableSections: gov.unreadableSections?.filter((s) => s !== section),
  }
  if (section === 'policy') return { ...known, policy: value as ConfigValues['policy'] }
  if (section === 'acl') return { ...known, acl: value as string }
  if (section === 'publicAccessBlock') {
    return { ...known, publicAccessBlock: value as ConfigValues['publicAccessBlock'] }
  }
  if (section === 'lifecycle') {
    return { ...known, lifecycleRules: (value as ConfigValues['lifecycle']).rules }
  }
  return gov
}

/** Everything the first pattern reaches is also reached by the second. */
const within = (a: string, b: string) =>
  a === b || (/^[^*?$]*\*$/.test(b) && a.startsWith(b.slice(0, -1)))

/** Only what gets worse counts: a change may improve a bucket that does not meet the goal yet. */
function worse(before: Judged, after: Judged): string | undefined {
  const had = [...before.problems, ...(before.early ?? [])]
  const known = (p: Problem) =>
    had.some(
      (q) =>
        q.key === p.key &&
        (q.size ?? 0) >= (p.size ?? 0) &&
        (p.reach ?? ['*']).every((r) => (q.reach ?? ['*']).some((old) => within(r, old))),
    )
  const problem = [...after.problems, ...(after.early ?? [])].find((p) => !known(p))
  if (problem) return problem.message
  const clean = before.problems.length === 0 && before.unknown.length === 0
  return clean ? after.unknown[0] : undefined
}

/** Objects that would be gone although they must be kept for longer. */
function tooYoung(items: Array<{ key: string; lastModified?: string }>, keepDays: number) {
  const young = items.filter(
    (i) => !(Date.now() - Date.parse(i.lastModified ?? '') >= keepDays * DAY),
  )
  return young.length > 0
    ? `${young.length} of the objects ${young.length === 1 ? 'is' : 'are'} younger than ${keepDays} days, for example ${young[0]!.key}.`
    : undefined
}

/** The bucket that an op writes to. A copy writes to its destination. */
const writtenPlace = (s: Pick<PlanStep, 'connectionId' | 'bucket' | 'op'>) =>
  s.op.kind === 'copy'
    ? { connection: s.op.destConnectionId, bucket: s.op.destBucket }
    : { connection: s.connectionId, bucket: s.bucket }

type Step = Pick<PlanStep, 'connectionId' | 'bucket' | 'provider' | 'op' | 'risks'>
interface At {
  connection: string
  bucket: string
}

/** Other connections for which the same bucket name means the same bucket. */
const twinsOf = (connection: string) => {
  const store = storeOf(connection)
  return listConnections()
    .map((c) => c.id)
    .filter((id) => id !== connection && storeOf(id) === store)
}

/** The listing of another connection can be older than the bucket, so it is read again. */
const LISTING_FOR_MS = 60_000
async function lookForNewBuckets(goals: Goal[], places: At[]): Promise<void> {
  const stale = new Set(
    places.flatMap((at) =>
      twinsOf(at.connection).filter(
        (id) =>
          !factsOf(keyOf(id), at.bucket) &&
          wasListed(keyOf(id)) &&
          Date.now() - listedAt(keyOf(id)) > LISTING_FOR_MS &&
          goals.some((g) => covers(g, id, at.bucket)),
      ),
    ),
  )
  // One that cannot be listed now stays as it was known.
  await eachLimit([...stale], 4, async (id) => {
    await listConnection(id).catch(() => undefined)
  })
}

/** The newest measurement of a bucket, through whichever connection it was made. */
function measuredAt(at: At): { history: BucketTotals['trend']; since: string } {
  // Size and time have to come from the same connection, or what lies between is not counted.
  const measured = [at.connection, ...twinsOf(at.connection)].flatMap((id) => {
    const history = historyOf(placeOf(id), at.bucket)
    if (history.length === 0) return []
    const totals = factsOf(keyOf(id), at.bucket)?.totals
    // Of a day alone the hour is not known. Counting something twice is safer than leaving it out.
    const day = `${history.at(-1)!.date}T00`
    const asOf = totals && !('error' in totals) ? totals.asOf : ''
    return [{ history, since: asOf > day ? asOf : day }]
  })
  if (measured.length === 0) return { history: [], since: '' }
  return measured.reduce((a, b) => (b.since > a.since ? b : a))
}

/**
 * The exceptions of a goal for this bucket, or undefined when the goal is not about it. The same
 * bucket can be reached through another connection than the one the goal names. Only a connection
 * whose buckets were listed, without this one, is known not to have it.
 */
export function exceptionsAt(goal: GoalSpec, at: At): GoalException[] | undefined {
  const others = twinsOf(at.connection)
  const has = (id: string) =>
    goal.scope.buckets.includes(at.bucket) ||
    keyOf(id) === keyOf(at.connection) ||
    Boolean(factsOf(keyOf(id), at.bucket))
  const judge = (names: string[]) => {
    if (!names.some((id) => covers(goal, id, at.bucket))) return undefined
    const found = names.flatMap((id) => exceptionsFor(goal, id, at.bucket))
    return found.some((e) => !e.prefix) ? null : found
  }
  const known = judge([at.connection, ...others.filter(has)])
  if (known !== undefined) return known ?? undefined
  // One that may have the bucket can bring the goal here, but its exceptions excuse nobody else.
  for (const id of others) {
    const found = !has(id) && !wasListed(keyOf(id)) ? judge([id]) : undefined
    if (found) return found
  }
  return undefined
}

const SECTIONS: Partial<Record<Goal['rule']['kind'], ConfigSection[]>> = {
  private: ['policy', 'acl', 'publicAccessBlock'],
  retention: ['lifecycle'],
  tiering: ['lifecycle'],
  cleanup: ['lifecycle'],
}
const replaces = (op: SingleOp) =>
  op.kind === 'copy'
    ? op.items.some((i) => i.destEtag !== null)
    : op.kind === 'put' && op.destEtag !== null

/** Other settings of the bucket decide what this step means. */
const needsSettings = (goal: Goal, { op }: Step) =>
  op.kind === 'config'
    ? Boolean(SECTIONS[goal.rule.kind]?.includes(op.section))
    : goal.rule.kind === 'retention' && Boolean(goal.rule.keepDays) && replaces(op)

function breaks(
  goal: Goal,
  exceptions: GoalException[],
  step: Step,
  gov: BucketGovernance | undefined,
  /** What this step adds to the bucket, and what it adds together with everything not measured yet. */
  adds: number,
  unmeasured: () => number,
): string | undefined {
  const { op } = step
  const { rule } = goal
  const at = writtenPlace(step)
  if (op.kind === 'config') {
    if (!gov || !needsSettings(goal, step)) return undefined
    const judge = (value: unknown): Judged => {
      const now = withSection(gov, op.section, value)
      const place = { bucket: at.bucket, provider: step.provider as CloudProvider }
      return rule.kind === 'private'
        ? judgeAccess(goal, exceptions, place, now)
        : judgeLifecycle(goal, exceptions, now)
    }
    return worse(judge(op.before), judge(op.after))
  }
  if (rule.kind === 'retention' && rule.keepDays) {
    const keep = rule.keepDays
    const inScope = (key: string) => reachesKey(goal, exceptions, key)
    if (op.kind === 'delete') {
      return tooYoung(
        op.items.filter((i) => !i.marker && inScope(i.key)),
        keep,
      )
    }
    // Replacing an object destroys it at once, or later when a rule removes its old version early.
    const gone = (key: string) =>
      step.risks.some((r) => r.code === 'overwrite') ||
      gov?.lifecycleRules
        .flatMap(perPrefix)
        .some(
          (r) =>
            r.status === 'Enabled' &&
            (r.noncurrentExpirationDays ?? keep) < keep &&
            key.startsWith(r.prefix ?? ''),
        )
    const replaced =
      op.kind === 'copy'
        ? op.items.map((i) => ({ ...i, key: i.destKey }))
        : op.kind === 'put'
          ? [op]
          : []
    return tooYoung(
      replaced
        .filter((i) => i.destEtag !== null && inScope(i.key) && gone(i.key))
        .map((i) => ({ key: i.key, lastModified: i.destModified })),
      keep,
    )
  }
  if (rule.kind === 'capacity' && adds > 0) {
    // A provider reports no size for an empty bucket. What was written here still counts.
    const { history } = measuredAt(at)
    const added = unmeasured()
    if (rule.maxBytes && (history.at(-1)?.bytes ?? 0) + added > rule.maxBytes) {
      return 'The bucket would become larger than that.'
    }
    if (rule.maxGrowthBytes && (growthOf(history)?.bytes ?? 0) + added > rule.maxGrowthBytes) {
      return 'The bucket would grow by more than that.'
    }
  }
  return undefined
}

/** An old version of a replaced object still takes its space. */
function addedBytes({ op, risks }: Step): number {
  const freed = (i: { destSize?: number }) =>
    risks.some((r) => r.code === 'overwrite') ? (i.destSize ?? 0) : 0
  if (op.kind === 'copy') return op.items.reduce((n, i) => n + i.size - freed(i), 0)
  if (op.kind === 'delete') {
    // A delete that keeps the old version frees nothing.
    return -op.items.reduce((n, i) => n + (op.versioned && !i.versionId ? 0 : (i.size ?? 0)), 0)
  }
  return op.kind === 'put' ? (op.size ?? 0) - freed(op) : 0
}

/** What changes made here added since the provider last measured the bucket. */
function addedSince(at: At): number {
  const { since } = measuredAt(at)
  const store = storeOf(at.connection)
  const here = (s: Step) => {
    const to = writtenPlace(s)
    try {
      return to.bucket === at.bucket && storeOf(to.connection) === store
    } catch {
      return false
    }
  }
  return changesSince(since)
    .flatMap((c): Array<Step & Pick<Change, 'receipt'>> => {
      if (c.op.kind === 'goal') return []
      if (c.op.kind !== 'plan') return [{ ...c, op: c.op }]
      return c.op.steps.filter((s) => ['applied', 'partial', 'applying'].includes(s.status ?? ''))
    })
    .filter(here)
    .reduce((n, s) => {
      const { op } = s
      // Only the first problems are listed, so what is not among them need not have worked. A copy
      // counts then, and a delete only when the storage confirmed it.
      let done: SingleOp = op
      if (op.kind === 'copy') {
        const failed = new Set(s.receipt?.problems.map((p) => p.key))
        done = { ...op, items: op.items.filter((i) => !failed.has(i.key)) }
      } else if (op.kind === 'delete') {
        // Several versions of one object have the same name here: all of them or none.
        const left = new Map<string, number>()
        for (const { key } of op.items) left.set(key, (left.get(key) ?? 0) + 1)
        for (const { key } of s.receipt?.deleted ?? []) left.set(key, (left.get(key) ?? 0) - 1)
        done = { ...op, items: op.items.filter((i) => left.get(i.key) === 0) }
      }
      return n + addedBytes({ ...s, op: done })
    }, 0)
}

/** Throws when a goal would be broken. Returns what could not be checked. */
export async function assertGoalsKept(steps: Step[]): Promise<string[]> {
  const goals = listGoals()
  if (goals.length === 0) return []
  await lookForNewBuckets(goals, steps.map(writtenPlace))
  // A bucket is the same one through every connection that reaches it.
  const asked = steps.flatMap((step) => {
    const at = writtenPlace(step)
    const about = goals.flatMap((goal) => {
      const exceptions = exceptionsAt(goal, at)
      return exceptions ? [{ goal, exceptions }] : []
    })
    return about.length > 0
      ? [{ step, at, id: JSON.stringify([storeOf(at.connection), at.bucket]), about }]
      : []
  })
  const places = new Map(
    asked
      .filter(({ step, about }) => about.some(({ goal }) => needsSettings(goal, step)))
      .map(({ id, at }) => [id, at]),
  )
  const settings = new Map<string, BucketGovernance>()
  await eachLimit([...places], 6, async ([id, at]) => {
    settings.set(id, await getDriver(at.connection).getBucketGovernance(at.bucket))
  })
  const added = new Map<string, number>()
  const written = new Map<string, number>()
  const notes = new Set<string>()
  for (const { step, at, id, about } of asked) {
    const adds = addedBytes(step)
    added.set(id, (added.get(id) ?? 0) + adds)
    const unmeasured = () => {
      if (!written.has(id)) written.set(id, addedSince(at))
      return written.get(id)! + added.get(id)!
    }
    const gov = settings.get(id)
    for (const { goal, exceptions } of about) {
      const why = breaks(goal, exceptions, step, gov, adds, unmeasured)
      if (goal.rule.kind === 'capacity' && adds > 0) {
        if (measuredAt(at).history.length === 0) {
          notes.add(
            `The size of "${at.bucket}" is not known, so for the goal "${goalText(goal)}" only what was written here counts.`,
          )
        }
      }
      if (!why) continue
      throw new ChangeError(
        'goal',
        `This breaks the goal "${goalText(goal)}". ${why} Change the goal first, or add an exception to it.`,
      )
    }
    // The next step meets the bucket as this one leaves it.
    if (gov && step.op.kind === 'config') {
      settings.set(id, withSection(gov, step.op.section, step.op.after))
    }
  }
  return [...notes]
}
