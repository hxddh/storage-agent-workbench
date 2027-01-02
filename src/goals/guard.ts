/**
 * Stops a change that would break a goal. It is asked twice for every change, when it is proposed and
 * again before it is applied, because a goal can be added in between.
 */
import { ChangeError } from '../change/errors.js'
import { eachLimit } from '../change/jobs.js'
import type { ConfigSection, ConfigValues, PlanStep, SingleOp } from '../change/types.js'
import { getDriver, listConnections } from '../drivers/registry.js'
import type { BucketGovernance, CloudProvider } from '../drivers/types.js'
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
  s.op.kind === 'copy' || s.op.kind === 'move'
    ? { connection: s.op.destConnectionId, bucket: s.op.destBucket }
    : { connection: s.connectionId, bucket: s.bucket }

/** Where it can break a goal. A move takes something away from its source and replaces nothing. */
const guardedPlace = (s: Pick<PlanStep, 'connectionId' | 'bucket' | 'op'>) =>
  s.op.kind === 'move' ? { connection: s.connectionId, bucket: s.bucket } : writtenPlace(s)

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
): string | undefined {
  const { op } = step
  const { rule } = goal
  const at = guardedPlace(step)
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
    if (op.kind === 'move') {
      // What stays under the same goal is still kept, and its time starts anew.
      const to = exceptionsAt(goal, { connection: op.destConnectionId, bucket: op.destBucket })
      return tooYoung(
        op.items.filter((i) => inScope(i.key) && !(to && reachesKey(goal, to, i.destKey))),
        keep,
      )
    }
    // Replacing an object destroys it at once, or later when a rule removes its old version early.
    const replaced =
      op.kind === 'copy'
        ? op.items.map((i) => ({ ...i, key: i.destKey }))
        : op.kind === 'put'
          ? [op]
          : []
    const touched = replaced.filter((i) => i.destEtag !== null && inScope(i.key))
    if (touched.length > 0 && gov?.unreadableSections?.includes('lifecycle')) {
      return 'The lifecycle rules of this bucket could not be read, so it is not known whether replaced versions are deleted early.'
    }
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
    return tooYoung(
      touched
        .filter((i) => gone(i.key))
        .map((i) => ({ key: i.key, lastModified: i.destModified })),
      keep,
    )
  }
  return undefined
}

/** What a step adds to the bucket it writes to. */
const addedBytes = ({ op }: Step): number =>
  op.kind === 'copy' || op.kind === 'move'
    ? op.items.reduce((n, i) => n + i.size - (i.destSize ?? 0), 0)
    : op.kind === 'put'
      ? (op.size ?? 0) - (op.destSize ?? 0)
      : 0

/** A limit of size warns. It stops nobody: what is stored is measured once a day. */
function pastLimit(goal: Goal, at: At, adds: number): boolean {
  const { rule } = goal
  if (rule.kind !== 'capacity' || adds <= 0) return false
  const history = historyOf(placeOf(at.connection), at.bucket)
  const last = history.at(-1)?.bytes
  return (
    (rule.maxBytes !== undefined && last !== undefined && last + adds > rule.maxBytes) ||
    (rule.maxGrowthBytes !== undefined &&
      (growthOf(history)?.bytes ?? 0) + adds > rule.maxGrowthBytes)
  )
}

/**
 * Throws when a goal would be broken. Returns what the person should know about the goals. With
 * `unread`, a bucket that cannot be read is noted there by step instead of stopping all the others.
 */
export async function assertGoalsKept(
  steps: Step[],
  goals = listGoals(),
  unread?: Map<number, string>,
): Promise<string[]> {
  if (goals.length === 0) return []
  await lookForNewBuckets(
    goals,
    steps.flatMap((s) =>
      s.op.kind === 'move' ? [guardedPlace(s), writtenPlace(s)] : [guardedPlace(s)],
    ),
  )
  // A bucket is the same one through every connection that reaches it.
  const asked = steps.flatMap((step, index) => {
    const at = guardedPlace(step)
    const about = goals.flatMap((goal) => {
      const exceptions = exceptionsAt(goal, at)
      return exceptions ? [{ goal, exceptions }] : []
    })
    return about.length > 0
      ? [{ step, index, at, id: JSON.stringify([storeOf(at.connection), at.bucket]), about }]
      : []
  })
  const places = new Map(
    asked
      .filter(({ step, about }) => about.some(({ goal }) => needsSettings(goal, step)))
      .map(({ id, at }) => [id, at]),
  )
  const settings = new Map<string, BucketGovernance>()
  const failed = new Map<string, string>()
  await eachLimit([...places], 6, async ([id, at]) => {
    try {
      settings.set(id, await getDriver(at.connection).getBucketGovernance(at.bucket))
    } catch (err) {
      const why = `The settings of "${at.bucket}" could not be read, so it is not known whether a goal would be broken: ${err instanceof Error ? err.message : String(err)}`
      if (!unread) throw new ChangeError('unreadable', why)
      failed.set(id, why)
    }
  })
  const notes = new Set<string>()
  for (const { step, index, at, id, about } of asked) {
    const why = failed.get(id)
    if (why) {
      unread!.set(index, why)
      continue
    }
    const gov = settings.get(id)
    for (const { goal, exceptions } of about) {
      const broken = breaks(goal, exceptions, step, gov)
      if (!broken) continue
      throw new ChangeError(
        'goal',
        `This breaks the goal "${goalText(goal)}". ${broken} Change the goal first, or add an exception to it.`,
      )
    }
    // The next step meets the bucket as this one leaves it.
    if (gov && step.op.kind === 'config') {
      settings.set(id, withSection(gov, step.op.section, step.op.after))
    }
  }
  const added = new Map<string, number>()
  for (const step of steps) {
    const to = writtenPlace(step)
    const store = storeOf(to.connection)
    const moves = step.op.kind === 'move' && storeOf(step.connectionId) === store
    // What only gets another name takes no more room.
    if (moves && step.bucket === to.bucket) continue
    const key = JSON.stringify([store, to.bucket])
    added.set(key, (added.get(key) ?? 0) + addedBytes(step))
    for (const goal of goals) {
      if (goal.rule.kind !== 'capacity' || !exceptionsAt(goal, to)) continue
      if (pastLimit(goal, to, added.get(key)!)) {
        notes.add(`After this, "${to.bucket}" no longer meets the goal "${goalText(goal)}".`)
      }
    }
  }
  return [...notes]
}
