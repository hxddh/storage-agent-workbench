/**
 * The only way anything is written to cloud storage:
 *   propose (read, freeze, assess) -> confirm -> apply (re-check, write, read back) -> receipt.
 * A plan is one change with several steps. Undo is just another change, so it gets the same checks.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { assertGoalsKept, exceptionsAt } from '../goals/guard.js'
import { goalInput, MAX_EXCEPTIONS, newGoal } from '../goals/input.js'
import { rememberOwn } from '../goals/news.js'
import { affected, knowRenewed, rereadBuckets } from '../goals/overview.js'
import { adjustedRules } from '../goals/remedy.js'
import {
  contradiction,
  covers,
  goalText,
  ruleText,
  versionsClash,
  withStores,
} from '../goals/scope.js'
import { factsOf, getGoal, keyOf, listGoals, replaceGoal, storeOf } from '../goals/store.js'
import type { Goal, GoalSpec, GoalStatus } from '../goals/types.js'
import type { PutBody } from './apply.js'
import { sameJson } from './config.js'
import { ChangeError } from './errors.js'
import { visible } from './freeze.js'
import type { TransferJob } from './jobs.js'
import {
  checkGoals,
  freezeSteps,
  leftoverPlaces,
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
  releasePending,
  saveChange,
} from './store.js'
import { groupsOf, rangesText } from './summary.js'
import type { Actor, Change, ChangeOp, ChangeReceipt, PlanStep, Risk } from './types.js'

/** Emits `change` with every new or updated Change made by this process. */
export const changeEvents = new EventEmitter()

const MAX_GOAL = 300
const MAX_REASON = 2000
/** So long a plan may take before the caller is told that it runs, instead of how it ended. */
const WATCH_MS = 1500

const list = (names: string[]) => [...new Set(names)].join(', ')

function store(change: Change): Change {
  insertChange(change)
  changeEvents.emit('change', change)
  return change
}

const newId = () => `chg_${randomUUID().replaceAll('-', '').slice(0, 16)}`

type GoalEdit = NonNullable<Extract<ChangeOp, { kind: 'plan' }>['goals']>[number]

const goalRisks = (edits: GoalEdit[] = []): Risk[] =>
  edits.map(({ before, after }) => ({
    code: 'goal',
    message: after
      ? `An exception is added to the goal "${visible(ruleText(before.rule))}".`
      : `The goal "${visible(ruleText(before.rule))}" is removed.`,
  }))

/** One risk of many steps is one line. */
export function risksOf(
  steps: Array<{ step: PlanStep; i: number }>,
  goals: GoalEdit[] = [],
): Risk[] {
  const all = steps.flatMap(({ step: s, i }) => s.risks.map((r) => ({ ...r, i, bucket: s.bucket })))
  const own = [...Map.groupBy(all, (r) => `${r.code}\0${r.message}`).values()].map((same) => {
    const { code, message, i, bucket } = same[0]!
    return {
      code,
      message:
        same.length === 1
          ? `Step ${i + 1}, ${bucket}: ${message}`
          : `Steps ${rangesText(same.map((r) => r.i + 1))}: ${message}`,
    }
  })
  return [...goalRisks(goals), ...own]
}

const goalDiff = ({ before, after }: GoalEdit) =>
  [`- ${visible(goalText(before))}`, ...(after ? [`+ ${visible(goalText(after))}`] : [])].join('\n')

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
    goals?: GoalEdit[]
    draft?: boolean
  },
): Change {
  const { actor, undoOf, goals } = meta
  const goal = visible(meta.goal?.trim() ?? '').slice(0, MAX_GOAL)
  const reason = (meta.reason?.trim() ?? '')
    .split('\n')
    .map(visible)
    .join('\n')
    .slice(0, MAX_REASON)
  const now = new Date().toISOString()
  const only = steps.length === 1 && !goals ? steps[0]! : undefined
  const {
    status: _status,
    permanent: _permanent,
    undoneBy: _undoneBy,
    ...single
  } = only ?? steps[0]!
  const risks = only
    ? only.risks
    : risksOf(
        steps.map((step, i) => ({ step, i })),
        goals,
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
          title: undoOf
            ? steps.length === 1
              ? steps[0]!.title
              : `Undo: ${undoOf.title}`
            : goal || `${steps.length} changes`,
          op: {
            kind: 'plan',
            steps,
            ...(meta.independent ? { independent: true } : {}),
            ...(goals ? { goals } : {}),
          } as ChangeOp,
          targets: [],
          notes: [],
          diff: [
            ...(goals ?? []).map(goalDiff),
            ...groupsOf(steps).map(({ title, steps: at }) => {
              const first = steps[at[0]!]!
              return at.length === 1
                ? `# ${at[0]! + 1}. ${first.title}\n${first.diff}`
                : `# ${rangesText(at.map((i) => i + 1))}. ${title} in ${at.length} buckets: ${at.map((i) => steps[i]!.bucket).join(', ')}\n${first.diff}`
            }),
          ].join('\n\n'),
        }),
    ...(goal ? { goal } : {}),
    ...(reason ? { reason } : {}),
    notes: [...(only?.notes ?? []), ...(meta.notes ?? []).map(visible)],
    risks,
    needsConfirm:
      actor !== 'human' ||
      !only ||
      risks.length > 0 ||
      (only.op.kind === 'move' && only.op.items.length > 1),
    status: 'pending',
    ...(undoOf ? { undoOf: undoOf.id } : {}),
  }
  return meta.draft ? change : store(change)
}

/** One goal, one approval. With a single step this is an ordinary change. */
export async function proposePlan(req: {
  goal?: string
  reason?: string
  steps: StepRequest[]
  actor: Actor
  signal?: AbortSignal
  /** Throws when these exact steps may not even be proposed. */
  check?: (steps: PlanStep[]) => void
  /** Only to look at: it is not stored, nobody is asked, and it cannot be applied. */
  draft?: boolean
}): Promise<Change> {
  if (req.steps.length > 1 && !req.goal?.trim()) {
    throw new ChangeError('invalid', 'A plan needs a goal.')
  }
  const { steps, notes, independent } = await freezeSteps(req.steps, req.signal)
  req.check?.(steps)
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
  /** As for a plan. */
  draft?: boolean
}): Change {
  const before = req.id ? getGoal(req.id) : null
  if (req.id && !before) throw new ChangeError('not_found', `There is no goal "${req.id}".`)
  if (before && req.from && !sameJson(goalInput(before), goalInput(req.from))) {
    throw new ChangeError('conflict', 'This goal was changed in the meantime. Nothing was saved.')
  }
  if (!before && !req.spec) throw new ChangeError('invalid', 'Which goal?')
  const after = req.spec && withStores(before ? { ...before, ...req.spec } : newGoal(req.spec))
  return recordGoal(before, after, req)
}

function recordGoal(
  before: Goal | null,
  after: Goal | null,
  meta: { actor: Actor; reason?: string; undoOf?: Change; draft?: boolean },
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
    for (const g of listGoals()) {
      if (g.id === after.id) continue
      if (!versionsClash(g, after) && !places.some((p) => versionsClash(g, after, p))) continue
      notes.push(
        `The goal "${goalText(g)}" does not go with this one: removing old versions earlier than that would lose what was replaced or deleted. No rule for old versions can be added where both apply.`,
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
  const left = before ? leftoverPlaces(before, after) : []
  if (left.length > 0) {
    notes.push(
      `In ${left.length} bucket(s) a rule that was made for this goal goes on as before: ${left
        .slice(0, NAMES_SHOWN)
        .map((p) => p.bucket)
        .join(
          ', ',
        )}${left.length > NAMES_SHOWN ? ` and ${left.length - NAMES_SHOWN} more` : ''}. The next step is to remove it.`,
    )
  }
  const own = before ? leftoverPlaces(before, after, adjustedRules) : []
  if (own.length > 0) {
    notes.push(
      `In ${own.length} bucket(s) a rule of your own does exactly what this goal asked for. It may have been changed for it and stays as it is, so look at it: ${own
        .slice(0, NAMES_SHOWN)
        .map((p) => p.bucket)
        .join(', ')}${own.length > NAMES_SHOWN ? ` and ${own.length - NAMES_SHOWN} more` : ''}.`,
    )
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
  const change: Change = {
    id: newId(),
    createdAt: now,
    updatedAt: now,
    actor: meta.actor,
    connectionId: '',
    provider: '',
    bucket: '',
    title: `${verb}: ${visible(ruleText((after ?? before)!.rule))}`,
    ...(reason ? { reason } : {}),
    op: { kind: 'goal', before, after, ...(left.length > 0 ? { leftovers: left.length } : {}) },
    targets: [],
    notes: notes.map(visible),
    risks,
    needsConfirm: meta.actor !== 'human' || risks.length > 0,
    status: 'pending',
    diff: [before && `- ${text(before)}`, after && `+ ${text(after)}`].filter(Boolean).join('\n'),
    ...(meta.undoOf ? { undoOf: meta.undoOf.id } : {}),
  }
  return meta.draft ? change : store(change)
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
 * exact change. With `background`, resolves as soon as it is clear that it takes longer.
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
  if (proposed.op.kind === 'goal') {
    return applyGoal(
      claimChange(id, { mine: placesWritten(proposed), of: (c) => placesWritten(c) }),
    )
  }
  const drop = new Set(opts.drop)
  const total = proposed.op.kind === 'plan' ? proposed.op.steps.length : 0
  if (drop.size > 0 && proposed.op.kind === 'plan' && proposed.op.goals) {
    throw new ChangeError('invalid', 'The steps of this undo belong together. Undo fewer instead.')
  }
  if (drop.size > 0 && (drop.size >= total || [...drop].some((i) => !(i in unitsOf(proposed))))) {
    throw new ChangeError('invalid', 'These steps cannot be taken out: at least one must stay.')
  }
  if (drop.size > 0 && proposed.op.kind === 'plan') {
    for (const [i, { needs }] of proposed.op.steps.entries()) {
      const gone = drop.has(i) ? undefined : needs?.find((n) => drop.has(n))
      if (gone === undefined) continue
      throw new ChangeError(
        'invalid',
        `Step ${i + 1} removes what step ${gone + 1} was to copy. Take both out, or none.`,
      )
    }
  }
  // A goal can have been added since this was proposed, and only now the real size of an upload is
  // known. Without a length it can become as large as is allowed.
  const { body } = opts
  const size =
    body && (body.length ?? (Buffer.isBuffer(body.data) ? body.data.length : body.maxBytes))
  const edits = proposed.op.kind === 'plan' ? proposed.op.goals : undefined
  const unread = new Map<number, string>()
  let change = claimChange(id, {
    mine: placesWritten(proposed, drop),
    of: (c) => placesWritten(c),
  })
  const checkGoalsOnce = async () => {
    unread.clear()
    if (proposed.op.kind === 'goal') return
    if (proposed.op.kind === 'plan') {
      const { steps, independent } = proposed.op
      const active = steps.flatMap((step, i) => (drop.has(i) ? [] : [{ step, i }]))
      const seen = independent ? new Map<number, string>() : undefined
      await assertGoalsKept(
        active.map((a) => a.step),
        withEdits(edits),
        seen,
      )
      for (const [n, why] of seen ?? []) unread.set(active[n]!.i, why)
    } else {
      const op = proposed.op.kind === 'put' ? { ...proposed.op, size } : proposed.op
      await assertGoalsKept([{ ...proposed, op }])
    }
  }
  try {
    const goalsBefore = JSON.stringify(listGoals())
    await checkGoalsOnce()
    if (JSON.stringify(listGoals()) !== goalsBefore) await checkGoalsOnce()
  } catch (err) {
    releasePending(id)
    throw err
  }
  if (edits?.some(({ before }) => !sameJson(getGoal(before.id), before))) {
    change = saveChange({
      ...change,
      status: 'conflict',
      receipt: nothingDone('This goal was changed in the meantime. Nothing was saved.'),
    })
    changeEvents.emit('change', change)
    return change
  }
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
      unread,
    )
  }
  const run = async (onJob?: (job: TransferJob) => void): Promise<Change> => {
    const stop = keepAlive(id)
    let result: Awaited<ReturnType<typeof execute>>
    let ran: Unit[] = []
    try {
      result = await execute(onJob)
      ran = unitsOf(change).filter((u) => u.status !== 'dropped')
      if (result.receipt.itemsDone > 0 && ran.some((u) => u.solves)) {
        result.receipt.checks = await checkGoals(ran)
      }
      if (edits) change = keepGoals(change, edits, ran, result.receipt)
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
    try {
      await knowRenewed(ran.map((u) => u.connectionId))
      rememberOwn(unitsOf(done))
      await forgetSettings(ran)
    } catch {
      // Best-effort cache invalidation; never fail an already-published change.
    }
    const original = done.undoOf ? getChange(done.undoOf) : null
    if (original) markUndone(original, done)
    return done
  }

  if (!opts.background) return run()
  return new Promise((resolve, reject) => {
    // A plan for many buckets takes minutes. Whoever watches sees its steps end one by one.
    const wait = change.op.kind === 'plan' ? setTimeout(() => resolve(change), WATCH_MS) : undefined
    run(() => resolve(change))
      .then(resolve, reject)
      .finally(() => clearTimeout(wait))
  })
}

/**
 * The bucket settings and objects that a change has still to write or is writing, and how to name
 * them. Two changes must not write the same thing at once: two moves to one place would both find
 * it free, and then delete both originals.
 */
function placesWritten(change: Change, drop?: Set<number>): Map<string, string> {
  if (change.op.kind === 'goal') {
    return new Map([[JSON.stringify(['__goals__']), 'goals']])
  }
  const entries = unitsOf(change).flatMap((u, i): Array<[string, string]> => {
    const { op, status } = u
    if (drop?.has(i)) return []
    if (change.op.kind === 'plan' && status !== 'pending' && status !== 'applying') return []
    const store = (connection: string) => {
      try {
        return storeOf(connection)
      } catch {
        // The connection is gone, and with it every way to write there.
        return connection
      }
    }
    const objects = (connection: string, bucket: string, keys: string[]) => {
      const at = store(connection)
      return keys.map((key): [string, string] => [
        JSON.stringify([at, bucket, 'object', key]),
        `object "${key}" in "${bucket}"`,
      ])
    }
    const here = (keys: string[]) => objects(u.connectionId, u.bucket, keys)
    switch (op.kind) {
      case 'config':
        return [
          [
            JSON.stringify([store(u.connectionId), u.bucket, op.section]),
            `${op.section} of "${u.bucket}"`,
          ],
        ]
      case 'copy':
      case 'move':
        return [
          ...objects(
            op.destConnectionId,
            op.destBucket,
            op.items.map((o) => o.destKey),
          ),
          // A copy only reads its originals, and notices when they change.
          ...(op.kind === 'move' ? here(op.items.map((o) => o.key)) : []),
        ]
      case 'delete':
      case 'undelete':
      case 'storage_class':
        return here(op.items.map((o) => o.key))
      case 'put':
      case 'tags':
        return here([op.key])
      case 'folder':
        return here([op.prefix])
      case 'create_bucket':
        return [
          [JSON.stringify([store(u.connectionId), u.bucket, 'bucket']), `bucket "${u.bucket}"`],
        ]
      case 'abort_multiparts':
        return [
          [
            JSON.stringify([store(u.connectionId), u.bucket, 'multiparts']),
            `uploads in "${u.bucket}"`,
          ],
        ]
      default:
        return []
    }
  })
  if (change.op.kind === 'plan' && change.op.goals?.length) {
    entries.push([JSON.stringify(['__goals__']), 'goals'])
  }
  return new Map(entries)
}

const nothingDone = (error: string) => ({
  finishedAt: new Date().toISOString(),
  itemsTotal: 1,
  itemsDone: 0,
  problems: [],
  problemsTotal: 0,
  error,
})

/**
 * A goal gives way only to what was really undone. It is changed after the writes, so that a program
 * that dies in the middle leaves no bucket out of its goals that was not undone.
 */
function keepGoals(change: Change, edits: GoalEdit[], ran: Unit[], receipt: ChangeReceipt): Change {
  const back = new Set(
    ran
      .filter((u) => u.status === 'applied')
      .map((u) => JSON.stringify([u.connectionId, u.bucket])),
  )
  const missed = new Set<string>()
  let moved = false
  const made = edits.flatMap((edit): GoalEdit[] => {
    const { before, after } = edit
    let next: Goal | null = back.size > 0 ? after : before
    if (after && back.size > 0) {
      const exceptions = after.exceptions.filter((e, i) => {
        if (i < before.exceptions.length || back.has(JSON.stringify([e.connection, e.bucket])))
          return true
        missed.add(e.bucket)
        return false
      })
      next = exceptions.length > before.exceptions.length ? { ...after, exceptions } : before
    }
    if (sameJson(next, before)) return []
    try {
      replaceGoal(before, next)
    } catch {
      moved = true
      return []
    }
    return [{ before, after: next }]
  })
  if (moved) {
    addWarning(
      receipt,
      'Somebody changed the goal in the meantime, so it stays as it is now. What was undone may not meet it.',
    )
  } else if (made.length === 0)
    addWarning(receipt, 'The goal was not changed, because nothing was undone.')
  else if (missed.size > 0) {
    addWarning(
      receipt,
      `No exception was added for ${[...missed].join(', ')}, because nothing was undone there.`,
    )
  }
  if (change.op.kind !== 'plan') return change
  const { goals: _asked, ...op } = change.op
  return { ...change, op: made.length > 0 ? { ...op, goals: made } : op }
}

const addWarning = (receipt: ChangeReceipt, text: string) => {
  receipt.warnings = [...(receipt.warnings ?? []), text]
}

/** The goals as they are once a change has edited them. */
const withEdits = (edits: GoalEdit[] = []) =>
  listGoals().flatMap((g) => {
    const edit = edits.find((e) => e.before.id === g.id)
    return edit ? (edit.after ?? []) : [g]
  })

/** Each step that was taken back is marked. The rest can still be undone. */
function markUndone(original: Change, undo: Change): void {
  if (original.op.kind !== 'plan') {
    if (undo.status === 'applied') publishOriginal({ ...original, undoneBy: undo.id })
    return
  }
  const back = new Set(
    (undo.op.kind === 'plan' ? undo.op.steps : [undo]).flatMap((s) =>
      s.status === 'applied' && s.reverses !== undefined ? [s.reverses] : [],
    ),
  )
  if (back.size === 0) return
  const steps = original.op.steps.map((s, i) => (back.has(i) ? { ...s, undoneBy: undo.id } : s))
  publishOriginal({
    ...original,
    op: { ...original.op, steps },
    ...(steps.every((s) => s.undoneBy || unitBlocker(s)) ? { undoneBy: undo.id } : {}),
  })
}

/** What was known about the settings of these buckets is old now. */
async function forgetSettings(units: Unit[]) {
  const checked = (u: Unit) => u.solves?.some((c) => c.startsWith('goal_'))
  const places = units.filter(
    (u) =>
      u.op.kind === 'config' &&
      !checked(u) &&
      (Boolean(factsOf(keyOf(u.connectionId), u.bucket)?.settings) ||
        listGoals().some((g) => g.rule.kind !== 'capacity' && covers(g, u.connectionId, u.bucket))),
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
  if (op.kind !== 'plan') return unitBlocker({ ...change, op })
  // A run that was cut off knows which steps it had finished.
  if (!['applied', 'partial', 'interrupted'].includes(status)) return 'It was not applied.'
  return op.steps.some((s) => !s.undoneBy && !unitBlocker(s))
    ? undefined
    : status === 'interrupted'
      ? 'It is not known what was written. Check the target.'
      : 'None of its steps can be undone.'
}

/** Goals of a unit that it was made for and that still ask the same of its bucket. */
const goalsOf = (u: Unit): Goal[] =>
  listGoals().filter(
    (g) =>
      u.solves?.includes(g.id) && exceptionsAt(g, { connection: u.connectionId, bucket: u.bucket }),
  )

export interface UndoOptions {
  actor: Actor
  /** 0-based steps of a plan. Without them everything that can be undone. */
  steps?: number[]
  /** Leaves these buckets out of the goals that asked for the change, for this reason. */
  exception?: string
  /** Removes the goals that asked for the change. */
  removeGoals?: boolean
}

/**
 * Propose the reverse of an applied change. Refused if someone has changed the target since. A change
 * that was made for a goal cannot go back while the goal stands, so the goal can change with it.
 */
export async function proposeUndo(id: string, opts: UndoOptions): Promise<Change> {
  const { actor, removeGoals } = opts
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
  const units = unitsOf(original)
  const only = opts.steps?.length ? [...new Set(opts.steps)] : undefined
  if (only?.some((i) => !units[i])) throw new ChangeError('invalid', 'There is no such step.')
  const chosen = units.filter(
    (u, i) => (!only || only.includes(i)) && !u.undoneBy && !unitBlocker(u),
  )
  const exception = visible(opts.exception?.trim() ?? '').slice(0, 200)
  const edits = new Map<string, GoalEdit>()
  for (const u of chosen) {
    for (const goal of goalsOf(u)) {
      if (removeGoals) edits.set(goal.id, { before: goal, after: null })
      else if (exception) {
        const now = edits.get(goal.id)?.after ?? goal
        const has = now.exceptions.some(
          (e) => e.connection === u.connectionId && e.bucket === u.bucket && !e.prefix,
        )
        if (has) continue
        const out = { connection: u.connectionId, bucket: u.bucket, reason: exception }
        if (now.exceptions.length >= MAX_EXCEPTIONS) {
          throw new ChangeError('invalid', `A goal can have ${MAX_EXCEPTIONS} exceptions.`)
        }
        edits.set(goal.id, {
          before: goal,
          after: withStores({ ...now, exceptions: [...now.exceptions, out] }),
        })
      } else if (
        // Known without reading anything: it made the bucket meet the goal, so undoing breaks it.
        original.receipt?.checks?.some(
          (c) =>
            c.code === goal.id &&
            c.result === 'solved' &&
            c.bucket === u.bucket &&
            c.connectionId === u.connectionId,
        )
      ) {
        throw new ChangeError(
          'goal',
          `This was done for the goal "${goalText(goal)}", which still stands. To undo it, leave the bucket out of the goal or remove the goal at the same time.`,
        )
      }
    }
  }
  const goals = edits.size > 0 ? [...edits.values()] : undefined
  const { steps, notes } = await reverseUnits(units, only)
  if (original.op.kind === 'plan' && original.op.goals) {
    notes.push('The goals stay as they are now. Change them on the first page if they should too.')
  }
  // Not every bucket can go back, and only those that do need an exception.
  const back = new Set(steps.map((s) => JSON.stringify([s.connectionId, s.bucket])))
  const needed = new Set(steps.flatMap((s) => units[s.reverses ?? -1]?.solves ?? []))
  for (const edit of goals ?? []) {
    if (!edit.after) continue
    edit.after = {
      ...edit.after,
      exceptions: edit.after.exceptions.filter(
        (e, i) =>
          i < edit.before.exceptions.length || back.has(JSON.stringify([e.connection, e.bucket])),
      ),
    }
  }
  const kept = goals?.filter((g) =>
    g.after ? g.after.exceptions.length > g.before.exceptions.length : needed.has(g.before.id),
  )
  notes.push(...(await assertGoalsKept(steps, withEdits(kept))))
  return record(steps, {
    actor,
    notes,
    undoOf: original,
    goals: kept?.length ? kept : undefined,
    independent: original.op.kind === 'plan' && original.op.independent,
  })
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
    ...(change.op.kind === 'goal' || blocker ? {} : goalsBehind(change)),
    ...(blocker ? { undoBlocker: blocker } : {}),
  }
}
export type ChangeView = ReturnType<typeof changeView>

/** The goals that stand in the way of an undo, for the choice what to do with them. */
function goalsBehind(change: Change): { behind?: Array<{ id: string; text: string }> } {
  const asked = new Set(unitsOf(change).flatMap((u) => (u.undoneBy ? [] : (u.solves ?? []))))
  const goals = asked.size > 0 ? listGoals().filter((g) => asked.has(g.id)) : []
  return goals.length > 0
    ? { behind: goals.map((g) => ({ id: g.id, text: visible(goalText(g)) })) }
    : {}
}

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
