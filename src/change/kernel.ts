/**
 * The only way anything is written to cloud storage:
 *   propose (read, freeze, assess) -> confirm -> apply (re-check, write, read back) -> receipt.
 * A plan is one change with several steps. Undo is just another change, so it gets the same checks.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { PutBody } from './apply.js'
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

/** Stores one step as a plain change, or several as a plan. */
function record(
  steps: PlanStep[],
  meta: {
    actor: Actor
    goal?: string
    reason?: string
    notes?: string[]
    undoOf?: Change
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
    id: `chg_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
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
          op: { kind: 'plan', steps } as ChangeOp,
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
  insertChange(change)
  changeEvents.emit('change', change)
  return change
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
  const { steps, notes } = await freezeSteps(req.steps, req.signal)
  return record(steps, { ...req, notes })
}

export function proposeChange(
  req: StepRequest & { actor: Actor; signal?: AbortSignal },
): Promise<Change> {
  const { actor, signal, ...step } = req
  return proposePlan({ steps: [step], actor, signal })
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
  const drop = new Set(opts.drop)
  const total = proposed.op.kind === 'plan' ? proposed.op.steps.length : 0
  if (drop.size > 0 && (drop.size >= total || [...drop].some((i) => !(i in unitsOf(proposed))))) {
    throw new ChangeError('invalid', 'These steps cannot be taken out: at least one must stay.')
  }
  let change = claimChange(id)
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
    if (op.kind !== 'plan') return runUnit(id, { ...change, op }, { body: opts.body, onJob })
    const steps = op.steps.map((s, i) => (drop.has(i) ? { ...s, status: 'dropped' as const } : s))
    return runSteps(id, steps, (now) => publish({ ...change, op: { ...op, steps: now } }), onJob)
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
  const { steps, notes } = await reverseUnits(unitsOf(original))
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
