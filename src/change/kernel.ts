/**
 * The only way anything is written to cloud storage:
 *   propose (read, freeze, assess) -> confirm -> apply (re-check, write, read back) -> receipt.
 * A plan is one change with several steps. Undo is just another change, so it gets the same checks.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { assertGoalsKept } from '../goals/guard.js'
import { goalInput, newGoal } from '../goals/input.js'
import { affected, rereadBuckets } from '../goals/overview.js'
import { contradiction, covers, goalText, ruleText } from '../goals/scope.js'
import { getGoal, listGoals, replaceGoal } from '../goals/store.js'
import type { Goal, GoalSpec, GoalStatus } from '../goals/types.js'
import type { PutBody } from './apply.js'
import { sameJson } from './config.js'
import { ChangeError } from './errors.js'
import { visible } from './freeze.js'
import type { TransferJob } from './jobs.js'
import {
  checkGoals,
  freezeSteps,
  reverseUnits,
  runSteps,
  runUnit,
  type StepRequest,
  type Unit,
  unitBlocker,
  unitsOf,
} from './plan.js'
import { describeError } from './resolve.js'
import {
  claimChange,
  getChange,
  insertChange,
  keepAlive,
  rejectPending,
  saveChange,
} from './store.js'
import type { Actor, Change, ChangeOp, PlanStep } from './types.js'

/** Emits `change` with every new or updated Change made by this process. */
export const changeEvents = new EventEmitter()

const MAX_GOAL = 300
const MAX_REASON = 2000

const list = (names: string[]) => [...new Set(names)].join(', ')

function store(change: Change): Change {
  insertChange(change)
  changeEvents.emit('change', change)
  return change
}

const newId = () => `chg_${randomUUID().replaceAll('-', '').slice(0, 16)}`

/** Stores one step as a plain change, or several as a plan. */
function record(
  steps: PlanStep[],
  meta: {
    actor: Actor
    goal?: string
    reason?: string
    notes?: string[]
    undoOf?: Change
    independent?: boolean
  },
): Change {
  const { actor, undoOf } = meta
  const goal = visible(meta.goal?.trim() ?? '').slice(0, MAX_GOAL)
  const reason = (meta.reason?.trim() ?? '')
    .split('\n')
    .map(visible)
    .join('\n')
    .slice(0, MAX_REASON)
  const now = new Date().toISOString()
  const only = steps.length === 1 ? steps[0]! : undefined
  const { status: _status, permanent: _permanent, ...single } = only ?? steps[0]!
  const risks = only
    ? only.risks
    : steps.flatMap((s, i) =>
        s.risks.map((r) => ({ ...r, message: `Step ${i + 1}, ${s.bucket}: ${r.message}` })),
      )
  const change: Change = {
    id: newId(),
    createdAt: now,
    updatedAt: now,
    actor,
    ...(only
      ? single
      : {
          connectionId: list(steps.map((s) => s.connectionId)),
          provider: list(steps.map((s) => s.provider)),
          bucket: list(steps.map((s) => s.bucket)),
          title: undoOf ? `Undo: ${undoOf.title}` : goal || `${steps.length} changes`,
          op: {
            kind: 'plan',
            steps,
            ...(meta.independent ? { independent: true } : {}),
          } as ChangeOp,
          targets: [],
          notes: [],
          diff: steps.map((s, i) => `# ${i + 1}. ${s.title}\n${s.diff}`).join('\n\n'),
        }),
    ...(goal ? { goal } : {}),
    ...(reason ? { reason } : {}),
    notes: [...(only?.notes ?? []), ...(meta.notes ?? []).map(visible)],
    risks,
    needsConfirm: actor !== 'human' || !only || risks.length > 0,
    status: 'pending',
    ...(undoOf ? { undoOf: undoOf.id } : {}),
  }
  return store(change)
}

/** One goal, one approval. With a single step this is an ordinary change. */
export async function proposePlan(req: {
  goal?: string
  reason?: string
  steps: StepRequest[]
  actor: Actor
  signal?: AbortSignal
}): Promise<Change> {
  if (req.steps.length > 1 && !req.goal?.trim()) {
    throw new ChangeError('invalid', 'A plan needs a goal.')
  }
  const { steps, notes, independent } = await freezeSteps(req.steps, req.signal)
  return record(steps, { ...req, notes, independent })
}

export function proposeChange(
  req: StepRequest & { actor: Actor; signal?: AbortSignal },
): Promise<Change> {
  const { actor, signal, ...step } = req
  return proposePlan({ steps: [step], actor, signal })
}

const NAMES_SHOWN = 5

/** Adds, changes (`id`) or removes (`spec: null`) a goal. The person confirms exactly this text. */
export function proposeGoal(req: {
  id?: string
  spec: GoalSpec | null
  /** The goal the person started from, to notice what somebody else changed since. */
  from?: GoalSpec
  reason?: string
  actor: Actor
}): Change {
  const before = req.id ? getGoal(req.id) : null
  if (req.id && !before) throw new ChangeError('not_found', `There is no goal "${req.id}".`)
  if (before && req.from && !sameJson(goalInput(before), goalInput(req.from))) {
    throw new ChangeError('conflict', 'This goal was changed in the meantime. Nothing was saved.')
  }
  if (!before && !req.spec) throw new ChangeError('invalid', 'Which goal?')
  const after = req.spec && (before ? { ...before, ...req.spec } : newGoal(req.spec))
  return recordGoal(before, after, req)
}

function recordGoal(
  before: Goal | null,
  after: Goal | null,
  meta: { actor: Actor; reason?: string; undoOf?: Change },
): Change {
  const text = (g: Goal | null) => (g ? visible(goalText(g)) : undefined)
  if (before && after && sameJson(goalInput(before), goalInput(after)))
    throw new ChangeError('noop', 'The goal already says this.')
  const notes: string[] = []
  if (after) {
    const places = affected(after)
    const clash = listGoals().find(
      (g) =>
        g.id !== after.id &&
        (contradiction(g, after) || places.some((p) => contradiction(g, after, p))),
    )
    if (clash) {
      throw new ChangeError(
        'invalid',
        `No bucket can meet this goal and "${goalText(clash)}" at the same time.`,
      )
    }
    const names = [...new Set(places.map((p) => p.bucket))]
    const more = names.length - NAMES_SHOWN
    notes.push(
      names.length === 0
        ? 'No known bucket matches this goal.'
        : `It is about ${names.length} bucket(s) now: ${names.slice(0, NAMES_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
    )
    const count = (s: GoalStatus) => places.filter((p) => p.status === s).length
    if (names.length > 0) {
      notes.push(
        `${count('met')} meet it, ${count('unmet')} do not, ${count('unknown')} are not known or not checked yet.`,
      )
    }
    notes.push('A goal changes nothing in the cloud by itself.')
  }
  const verb = after ? (before ? 'Change goal' : 'New goal') : 'Remove goal'
  const now = new Date().toISOString()
  const reason = visible(meta.reason?.trim() ?? '').slice(0, MAX_REASON)
  const risks = before
    ? [
        {
          code: 'goal' as const,
          message: 'What this goal stopped until now can become possible.',
        },
      ]
    : []
  return store({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    actor: meta.actor,
    connectionId: '',
    provider: '',
    bucket: '',
    title: `${verb}: ${visible(ruleText((after ?? before)!.rule))}`,
    ...(reason ? { reason } : {}),
    op: { kind: 'goal', before, after },
    targets: [],
    notes: notes.map(visible),
    risks,
    needsConfirm: meta.actor !== 'human' || risks.length > 0,
    status: 'pending',
    diff: [before && `- ${text(before)}`, after && `+ ${text(after)}`].filter(Boolean).join('\n'),
    ...(meta.undoOf ? { undoOf: meta.undoOf.id } : {}),
  })
}

function applyGoal(change: Change): Change {
  const { op } = change
  if (op.kind !== 'goal') throw new ChangeError('invalid', 'Not a goal.')
  const receipt = {
    finishedAt: new Date().toISOString(),
    itemsTotal: 1,
    itemsDone: 1,
    problems: [],
    problemsTotal: 0,
  }
  let done: Change
  try {
    replaceGoal(op.before, op.after)
    done = saveChange({ ...change, status: 'applied', receipt })
  } catch (err) {
    done = saveChange({
      ...change,
      status: err instanceof ChangeError && err.code === 'conflict' ? 'conflict' : 'failed',
      receipt: { ...receipt, itemsDone: 0, error: describeError(err) },
    })
  }
  changeEvents.emit('change', done)
  const original = done.undoOf && done.status === 'applied' ? getChange(done.undoOf) : null
  if (original) publishOriginal({ ...original, undoneBy: done.id })
  return done
}

/**
 * Apply a pending change. `confirmed` must only ever be set from a person's explicit approval of this
 * exact change. With `background`, resolves as soon as a long-running job has started.
 */
export async function applyChange(
  id: string,
  opts: {
    confirmed: boolean
    body?: PutBody
    background?: boolean
    /** Plans: 0-based steps the person took out. */
    drop?: number[]
  },
): Promise<Change> {
  const proposed = getChange(id)
  if (!proposed) throw new ChangeError('not_found', `Change "${id}" not found.`)
  if (proposed.needsConfirm && !opts.confirmed) {
    throw new ChangeError('confirm_required', 'This change needs a person to confirm it.')
  }
  if (proposed.op.kind === 'put' && !opts.body) {
    throw new ChangeError('invalid', 'This change needs the object content.')
  }
  if (proposed.op.kind === 'goal') return applyGoal(claimChange(id))
  const drop = new Set(opts.drop)
  const total = proposed.op.kind === 'plan' ? proposed.op.steps.length : 0
  if (drop.size > 0 && (drop.size >= total || [...drop].some((i) => !(i in unitsOf(proposed))))) {
    throw new ChangeError('invalid', 'These steps cannot be taken out: at least one must stay.')
  }
  // A goal can have been added since this was proposed, and only now the real size of an upload is
  // known. Without a length it can become as large as is allowed.
  const { body } = opts
  const size =
    body && (body.length ?? (Buffer.isBuffer(body.data) ? body.data.length : body.maxBytes))
  await assertGoalsKept(
    proposed.op.kind === 'plan'
      ? proposed.op.steps.filter((_s, i) => !drop.has(i))
      : [{ ...proposed, op: proposed.op.kind === 'put' ? { ...proposed.op, size } : proposed.op }],
  )
  let change = claimChange(id)
  // The size that arrived counts towards a limit until the provider measures the bucket again.
  if (change.op.kind === 'put' && size !== undefined && body?.length !== undefined) {
    change = { ...change, op: { ...change.op, size } }
  }
  const publish = (next: Change) => {
    change = saveChange(next)
    // saveChange never stores a share link; this in-memory copy is how the caller receives it.
    changeEvents.emit('change', change)
    return change
  }

  const execute = async (started?: (job: TransferJob) => void) => {
    const onJob = (job: TransferJob) => {
      publish({ ...change, jobId: job.id })
      started?.(job)
    }
    const { op } = change
    if (op.kind === 'goal') throw new ChangeError('invalid', 'A goal is not a step.')
    if (op.kind !== 'plan') return runUnit(id, { ...change, op }, { body: opts.body, onJob })
    const steps = op.steps.map((s, i) => (drop.has(i) ? { ...s, status: 'dropped' as const } : s))
    return runSteps(
      id,
      steps,
      (now) => publish({ ...change, op: { ...op, steps: now } }),
      onJob,
      op.independent,
    )
  }
  const run = async (onJob?: (job: TransferJob) => void): Promise<Change> => {
    const stop = keepAlive(id)
    let result: Awaited<ReturnType<typeof execute>>
    try {
      result = await execute(onJob)
      const ran = unitsOf(change).filter((u) => u.status !== 'dropped')
      if (result.receipt.itemsDone > 0 && ran.some((u) => u.solves)) {
        result.receipt.checks = await checkGoals(ran)
      }
      await forgetSettings(ran)
    } finally {
      stop()
    }
    const { status, receipt } = result
    let done: Change
    try {
      done = publish({ ...change, status, receipt })
    } catch (err) {
      throw new Error(
        `The result (${status}, ${receipt.itemsDone} of ${receipt.itemsTotal} written) could not be saved: ${describeError(err)}`,
      )
    }
    // After a partial undo the rest can still be undone.
    const original = done.undoOf && status === 'applied' ? getChange(done.undoOf) : null
    if (original) {
      const could = unitsOf(original).filter((u) => !unitBlocker(u)).length
      const undone = unitsOf(done).filter((u) => u.status === 'applied').length
      if (undone >= could || original.op.kind !== 'plan') {
        publishOriginal({ ...original, undoneBy: done.id })
      }
    }
    return done
  }

  if (!opts.background) return run()
  return new Promise((resolve, reject) => {
    run(() => resolve(change)).then(resolve, reject)
  })
}

/** What was known about the settings of these buckets is old now. */
async function forgetSettings(units: Unit[]) {
  const checked = (u: Unit) => u.solves?.some((c) => c.startsWith('goal_'))
  const places = units.filter(
    (u) =>
      u.op.kind === 'config' &&
      !checked(u) &&
      listGoals().some((g) => g.rule.kind !== 'capacity' && covers(g, u.connectionId, u.bucket)),
  )
  await rereadBuckets(places.map((u) => ({ connection: u.connectionId, bucket: u.bucket }))).catch(
    () => [],
  )
}

function publishOriginal(change: Change): void {
  changeEvents.emit('change', saveChange(change))
}

export function rejectChange(id: string): Change {
  const change = rejectPending(id)
  changeEvents.emit('change', change)
  return change
}

/** Why this change cannot be undone, or undefined if it can, at least in part. */
export function undoBlocker(change: Change): string | undefined {
  if (change.undoneBy) return 'It has already been undone.'
  const { op, status } = change
  if (op.kind === 'goal') return status === 'applied' ? undefined : 'It was not applied.'
  if (op.kind !== 'plan' || (status !== 'applied' && status !== 'partial')) {
    return unitBlocker({ ...change, op: unitsOf(change)[0]!.op })
  }
  return op.steps.some((s) => !unitBlocker(s)) ? undefined : 'None of its steps can be undone.'
}

/** Propose the reverse of an applied change. Refused if someone has changed the target since. */
export async function proposeUndo(id: string, actor: Actor): Promise<Change> {
  const original = getChange(id)
  if (!original) throw new ChangeError('not_found', `Change "${id}" not found.`)
  const blocker = undoBlocker(original)
  if (blocker) throw new ChangeError('state', `This change cannot be undone: ${blocker}`)
  if (original.op.kind === 'goal') {
    const { before, after } = original.op
    if (!sameJson(getGoal((after ?? before)!.id), after)) {
      throw new ChangeError('conflict', 'This goal was changed again after this.')
    }
    return recordGoal(after, before, { actor, undoOf: original })
  }
  const { steps, notes } = await reverseUnits(unitsOf(original))
  notes.push(...(await assertGoalsKept(steps)))
  return record(steps, { actor, notes, undoOf: original })
}

/** What an API caller, the agent or an MCP client sees. Long item lists are cut unless `full`. */
export function changeView(change: Change, full = false) {
  const { op, itemsTotal } = shortOp(change.op, full)
  const blocker = undoBlocker(change)
  return {
    ...change,
    op,
    ...(itemsTotal === undefined ? {} : { itemsTotal }),
    undoable: !blocker,
    ...(blocker ? { undoBlocker: blocker } : {}),
  }
}
export type ChangeView = ReturnType<typeof changeView>

function shortOp(source: ChangeOp, full: boolean): { op: ChangeOp; itemsTotal?: number } {
  if (source.kind === 'plan') {
    const steps = source.steps.map((s) => ({ ...s, ...shortOp(s.op, full) }) as PlanStep)
    return { op: { ...source, steps } }
  }
  const op = { ...source } as ChangeOp & { items?: unknown[]; uploads?: unknown[] }
  let itemsTotal: number | undefined
  for (const field of ['items', 'uploads'] as const) {
    const list = op[field]
    if (!list) continue
    itemsTotal = list.length
    if (!full && list.length > 50) (op as Record<string, unknown>)[field] = list.slice(0, 50)
  }
  return { op, itemsTotal }
}
