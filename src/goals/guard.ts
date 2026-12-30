/**
 * Stops a change that would break a goal. It is asked twice for every change, when it is proposed and
 * again before it is applied, because a goal can be added in between.
 */
import { ChangeError } from '../change/errors.js'
import type { ConfigValues, PlanStep, SingleOp } from '../change/types.js'
import type { CloudProvider } from '../drivers/types.js'
import { type AccessSettings, accessProblems, lifecycleProblems } from './evaluate.js'
import { covers, exceptionsFor, goalText, reachesKey } from './scope.js'
import { historyOf, listGoals, placeOf } from './store.js'
import type { Goal, GoalException, Problem } from './types.js'

const DAY = 86_400_000

interface Judged {
  problems: Problem[]
  unknown: string[]
}

function judgeConfig(
  goal: Goal,
  exceptions: GoalException[],
  step: Pick<PlanStep, 'bucket' | 'provider'>,
  op: Extract<SingleOp, { kind: 'config' }>,
  value: unknown,
): Judged {
  const provider = step.provider as CloudProvider
  const none = { problems: [], unknown: [] }
  if (goal.rule.kind === 'private') {
    const known: AccessSettings =
      op.section === 'policy'
        ? { policy: value as ConfigValues['policy'] }
        : op.section === 'acl'
          ? { acl: value as string }
          : op.section === 'publicAccessBlock'
            ? { block: value as ConfigValues['publicAccessBlock'] }
            : {}
    // The state of the block is only known here when it is what changes.
    return {
      problems: accessProblems(goal, exceptions, step.bucket, provider, known).filter(
        (p) => p.key !== 'block' || op.section === 'publicAccessBlock',
      ),
      unknown: [],
    }
  }
  if (op.section !== 'lifecycle') return none
  const { rules } = value as ConfigValues['lifecycle']
  return lifecycleProblems(goal, exceptions, rules, true)
}

/** Only what gets worse counts: a change may improve a bucket that does not meet the goal yet. */
function worse(before: Judged, after: Judged): string | undefined {
  const had = new Map(before.problems.map((p) => [p.key, p.size ?? 0]))
  const problem = after.problems.find((p) => !had.has(p.key) || (p.size ?? 0) > had.get(p.key)!)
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

function breaks(goal: Goal, step: Step): string | undefined {
  const { op } = step
  const at = writtenPlace(step)
  if (!covers(goal, at.connection, at.bucket)) return undefined
  const exceptions = exceptionsFor(goal, at.connection, at.bucket)
  if (exceptions.some((e) => !e.prefix)) return undefined
  const { rule } = goal
  if (op.kind === 'config') {
    const judge = (value: unknown) => judgeConfig(goal, exceptions, step, op, value)
    return worse(judge(op.before), judge(op.after))
  }
  if (rule.kind === 'retention' && rule.keepDays) {
    const inScope = (key: string) => reachesKey(goal, exceptions, key)
    if (op.kind === 'delete') {
      return tooYoung(
        op.items.filter((i) => inScope(i.key)),
        rule.keepDays,
      )
    }
    // Replacing an object destroys it unless the bucket keeps versions, which is what this risk says.
    if (!step.risks.some((r) => r.code === 'overwrite')) return undefined
    if (op.kind === 'copy') {
      return tooYoung(
        op.items
          .filter((i) => i.destEtag !== null && inScope(i.destKey))
          .map((i) => ({ key: i.destKey, lastModified: i.destModified })),
        rule.keepDays,
      )
    }
    if (op.kind === 'put' && op.destEtag !== null && inScope(op.key)) {
      return tooYoung([{ key: op.key, lastModified: op.destModified }], rule.keepDays)
    }
  }
  if (rule.kind === 'capacity' && rule.maxBytes) {
    const added =
      op.kind === 'copy'
        ? op.items.reduce((n, i) => n + (i.destEtag === null ? i.size : 0), 0)
        : op.kind === 'put'
          ? (op.size ?? 0)
          : 0
    const last = added > 0 ? historyOf(placeOf(at.connection), at.bucket).at(-1) : undefined
    if (last && last.bytes + added > rule.maxBytes) {
      return 'The bucket would become larger than that.'
    }
  }
  return undefined
}

export function assertGoalsKept(steps: Step[]): void {
  const goals = listGoals()
  for (const step of steps) {
    for (const goal of goals) {
      const why = breaks(goal, step)
      if (!why) continue
      throw new ChangeError(
        'goal',
        `This breaks the goal "${goalText(goal)}". ${why} Change the goal first, or add an exception to it.`,
      )
    }
  }
}
