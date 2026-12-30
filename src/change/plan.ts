/** Several changes for one goal: prepared together, run in order, checked at the end. */
import { getDriver } from '../drivers/registry.js'
import { runAudit } from '../engine/audit.js'
import { evaluate } from '../goals/evaluate.js'
import { assertGoalsKept } from '../goals/guard.js'
import { rereadBuckets } from '../goals/overview.js'
import { sectionsToChange } from '../goals/remedy.js'
import { covers, ruleText } from '../goals/scope.js'
import { getGoal, storeOf } from '../goals/store.js'
import { executeOp, type Outcome } from './apply.js'
import { sectionFrom, sectionVersion } from './config.js'
import { ChangeError } from './errors.js'
import { assertSameTarget, freeze, permanent } from './freeze.js'
import type { TransferJob } from './jobs.js'
import { eachLimit } from './jobs.js'
import { configOp, describeError, type Resolved, resolveIntent } from './resolve.js'
import type {
  Change,
  ChangeReceipt,
  ConfigValues,
  GoalCheck,
  Intent,
  PlanStep,
  SingleOp,
} from './types.js'

export const MAX_STEPS = 20
/** Meeting one goal in many buckets is the same few steps again and again. */
export const MAX_GOAL_STEPS = 100

export interface StepRequest {
  connectionId?: string
  bucket: string
  intent: Intent
  /** Audit finding codes and goals this step should clear. */
  solves?: string[]
}

/** The parts a plain change and a step have in common. */
export type Unit = Pick<
  PlanStep,
  'connectionId' | 'bucket' | 'title' | 'op' | 'targets' | 'solves' | 'receipt'
> & { status: Change['status'] | PlanStep['status'] }

/** A plain change, or each step of a plan. */
export function unitsOf(change: Change): Unit[] {
  const { op } = change
  if (op.kind === 'goal') return []
  return op.kind === 'plan' ? op.steps : [{ ...change, op }]
}

const nothingLeft = (notes: string[]) =>
  new ChangeError('noop', notes.join('\n') || 'Nothing to change.')

/** What each goal needs in its bucket. A bucket that needs nothing, or that nothing here can help, is noted. */
async function expandGoals(
  requests: StepRequest[],
  notes: string[],
  signal?: AbortSignal,
): Promise<StepRequest[]> {
  const out: StepRequest[][] = requests.map((r) => [r])
  await eachLimit(requests, 4, async (req, i) => {
    const { intent } = req
    if (intent.type !== 'goal') return
    signal?.throwIfAborted()
    const goal = getGoal(intent.goal)
    if (!goal) throw new ChangeError('not_found', `There is no goal "${intent.goal}".`)
    const driver = getDriver(req.connectionId)
    const bucket = req.bucket.trim()
    const place = { connection: driver.id, bucket, provider: driver.provider }
    const skip = (why: string) => {
      notes.push(`Left out for "${bucket}": ${why}`)
      out[i] = []
    }
    if (!covers(goal, driver.id, bucket)) return skip('The goal is not about this bucket.')
    try {
      const gov = await driver.getBucketGovernance(bucket)
      const verdict = evaluate(goal, { ...place, settings: gov })
      if (verdict.status === 'met' || verdict.status === 'exempt') return skip('It meets the goal.')
      if (verdict.status === 'unknown') return skip(verdict.unknown.join(' '))
      const sections = sectionsToChange(goal, place, gov)
      if (sections.length === 0) return skip('There is nothing here that could change this.')
      out[i] = sections.map((section) => ({
        ...req,
        intent: { ...intent, section },
        solves: [...(req.solves ?? []), goal.id],
      }))
    } catch (err) {
      if (signal?.aborted) throw err
      skip(describeError(err))
    }
  })
  return out.flat()
}

/**
 * Freezes each step against the current state. Fixes of one bucket section are merged into one step:
 * each is a full replacement of that section, so separate writes would conflict with each other.
 */
export async function freezeSteps(
  asked: StepRequest[],
  signal?: AbortSignal,
): Promise<{ steps: PlanStep[]; notes: string[]; independent: boolean }> {
  if (asked.length === 0) throw new ChangeError('invalid', 'A plan needs at least one step.')
  const independent = asked.every((r) => r.intent.type === 'goal')
  const max = independent ? MAX_GOAL_STEPS : MAX_STEPS
  if (asked.length > max) {
    throw new ChangeError(
      'invalid',
      `A plan can have ${max} steps, not ${asked.length}. Split it into two goals.`,
    )
  }
  const notes: string[] = []
  // Two connections can reach the same bucket. The second fix would only meet a conflict.
  const seen = new Set<string>()
  const distinct = asked.filter((r) => {
    if (r.intent.type !== 'goal') return true
    const id = JSON.stringify([
      storeOf(getDriver(r.connectionId).id),
      r.bucket.trim(),
      r.intent.goal,
    ])
    return !seen.has(id) && Boolean(seen.add(id))
  })
  const requests = await expandGoals(distinct, notes, signal)
  if (requests.length === 0) throw nothingLeft(notes)
  const many = asked.length > 1 || requests.length > 1
  const frozen: Array<{ at: number; step: PlanStep }> = []

  const freezeOne = async (req: StepRequest, i: number) => {
    const { intent } = req
    const bucket = req.bucket.trim()
    if (!bucket) throw new ChangeError('invalid', 'A bucket is required.')
    if (many && (intent.type === 'put' || intent.type === 'share')) {
      throw new ChangeError('invalid', `"${intent.type}" cannot be part of a plan.`)
    }
    const driver = getDriver(req.connectionId)
    const sameSection = (section: string) =>
      frozen.find(
        ({ step: s }) =>
          s.connectionId === driver.id &&
          s.bucket === bucket &&
          s.op.kind === 'config' &&
          s.op.section === section,
      )
    const resolved = await resolveIntent(intent, {
      driver,
      bucket,
      connect: getDriver,
      signal,
      planned: (section) => {
        const op = sameSection(section)?.step.op
        return op?.kind === 'config' ? { value: op.after } : undefined
      },
    })
    const { op } = resolved
    const old = op.kind === 'config' ? sameSection(op.section) : undefined
    const step = freeze(
      old
        ? {
            ...resolved,
            title: `${old.step.title}; ${resolved.title}`,
            notes: [...new Set([...old.step.notes, ...resolved.notes])],
          }
        : resolved,
      { driver, bucket, solves: [...(old?.step.solves ?? []), ...(req.solves ?? [])] },
    )
    if (independent) notes.push(...(await assertGoalsKept([step])))
    if (old) old.step = step
    else frozen.push({ at: i, step })
  }

  const run = async (req: StepRequest, i: number) => {
    try {
      await freezeOne(req, i)
    } catch (err) {
      if (!many || signal?.aborted) throw err
      if (independent || (err instanceof ChangeError && err.code === 'noop')) {
        notes.push(`Left out for "${req.bucket}": ${describeError(err)}`)
        return
      }
      const hint =
        i > 0 && err instanceof ChangeError && err.code === 'not_found'
          ? ' Every step is prepared against how things are now, before any step has run.'
          : ''
      throw new ChangeError(
        err instanceof ChangeError ? err.code : 'invalid',
        `Step ${i + 1}: ${describeError(err)}${hint}`,
      )
    }
  }
  if (independent) {
    // Steps for one bucket build on each other, different buckets do not.
    const groups = new Map<string, number[]>()
    for (const [i, r] of requests.entries()) {
      const key = JSON.stringify([getDriver(r.connectionId).id, r.bucket.trim()])
      groups.set(key, [...(groups.get(key) ?? []), i])
    }
    await eachLimit([...groups.values()], 4, async (group) => {
      for (const i of group) await run(requests[i]!, i)
    })
  } else for (const [i, req] of requests.entries()) await run(req, i)

  const steps = frozen.sort((a, b) => a.at - b.at).map((f) => f.step)
  if (steps.length === 0) throw nothingLeft(notes)
  if (!independent) notes.push(...(await assertGoalsKept(steps)))
  await confirmFindings(steps, notes, signal)
  return { steps, notes, independent }
}

const placeOf = (u: { connectionId: string; bucket: string }) =>
  JSON.stringify([u.connectionId, u.bucket])

/** `solves` holds audit finding codes and IDs of goals. */
const isGoal = (code: string) => code.startsWith('goal_')

/** One bucket audit per bucket that any unit names findings for. */
async function auditPlaces(
  units: Array<Pick<Unit, 'connectionId' | 'bucket' | 'solves'>>,
  signal?: AbortSignal,
) {
  const places = new Map(
    units.filter((u) => u.solves?.some((c) => !isGoal(c))).map((u) => [placeOf(u), u]),
  )
  type Audited = Awaited<ReturnType<typeof runAudit>>['buckets'][number]
  const found = new Map<string, Audited>()
  await eachLimit([...places], 4, async ([place, { connectionId, bucket }]) => {
    try {
      const report = await runAudit(getDriver(connectionId), { bucket, signal })
      if (report.buckets[0]) found.set(place, report.buckets[0])
    } catch (err) {
      if (signal?.aborted) throw err
    }
  })
  return found
}

/** A finding that is not there now would later be reported as solved, so it is taken out. */
async function confirmFindings(steps: PlanStep[], notes: string[], signal?: AbortSignal) {
  const audited = await auditPlaces(steps, signal)
  for (const step of steps) {
    if (!step.solves) continue
    const codes = new Set(audited.get(placeOf(step))?.findings.map((f) => f.code))
    const asked = [...new Set(step.solves)]
    step.solves = asked.filter((c) => isGoal(c) || codes.has(c))
    const missing = asked.filter((c) => !isGoal(c) && !codes.has(c))
    if (missing.length > 0) {
      notes.push(
        `The audit of "${step.bucket}" does not show ${missing.join(', ')} now, so that will not be checked afterwards.`,
      )
    }
    if (step.solves.length === 0) delete step.solves
  }
}

/** What the audit reads to find a problem. For any other code, everything must have been read. */
const FOUND_IN: Record<string, string[]> = {
  BPA: ['publicAccessBlock'],
  PUBLIC_BUCKET_POLICY: ['policy'],
  NO_DEFAULT_ENCRYPTION: ['encryption'],
  INCOMPLETE_MULTIPARTS: ['multiparts'],
  NO_ABORT_MPU_RULE: ['lifecycle'],
  VERSIONING_NO_EXPIRE: ['lifecycle', 'versioning'],
}

/** Audits the buckets again and says for each finding whether it is gone. Never throws. */
export async function checkGoals(units: Unit[]): Promise<GoalCheck[]> {
  const audited = await auditPlaces(units)
  const read = await rereadBuckets(
    [
      ...new Map(units.filter((u) => u.solves?.some(isGoal)).map((u) => [placeOf(u), u])).values(),
    ].map((u) => ({ connection: u.connectionId, bucket: u.bucket })),
  ).catch(() => [])
  return units.flatMap((u) =>
    (u.solves ?? []).map((code): GoalCheck => {
      const base = { connectionId: u.connectionId, bucket: u.bucket, code }
      if (isGoal(code)) {
        const goal = getGoal(code)
        const facts = read.find((f) => f.connection === u.connectionId && f.bucket === u.bucket)
        if (!goal || !facts) {
          return { ...base, result: 'unknown', message: 'The bucket could not be checked again.' }
        }
        const { status, problems, unknown } = evaluate(goal, facts)
        const name = ruleText(goal.rule)
        if (status === 'unmet') {
          return { ...base, result: 'open', message: problems.map((p) => p.message).join(' ') }
        }
        if (status === 'unknown') return { ...base, result: 'unknown', message: unknown.join(' ') }
        return { ...base, result: 'solved', message: `The bucket now meets the goal "${name}".` }
      }
      const now = audited.get(placeOf(u))
      if (!now || now.status === 'failed') {
        return { ...base, result: 'unknown', message: 'The bucket could not be audited again.' }
      }
      // A partly fixed problem can come back under a sibling code, e.g. BPA_MISSING as BPA_INCOMPLETE.
      const family = code.replace(/_(MISSING|INCOMPLETE)$/, '')
      const still = now.findings.find(
        (f) => f.code.replace(/_(MISSING|INCOMPLETE)$/, '') === family,
      )
      if (still) {
        const later =
          u.op.kind === 'config' && u.op.section === 'lifecycle' && u.status === 'applied'
        const wait = later
          ? '. The new rule works on its own schedule, so check again in some days'
          : ''
        return { ...base, result: 'open', message: `${still.title}${wait}.` }
      }
      const from = FOUND_IN[family]
      const unread = from
        ? now.unreadable.some((section) => from.includes(section))
        : now.unreadable.length > 0
      return unread
        ? {
            ...base,
            result: 'unknown',
            message: `Not everything could be read: ${now.unreadable.join(', ')}.`,
          }
        : { ...base, result: 'solved', message: 'A new audit no longer finds it.' }
    }),
  )
}

const failedReceipt = (err: unknown): Outcome => ({
  status: err instanceof ChangeError && err.code === 'conflict' ? 'conflict' : 'failed',
  receipt: {
    finishedAt: new Date().toISOString(),
    itemsTotal: 1,
    itemsDone: 0,
    problems: [],
    problemsTotal: 0,
    error: describeError(err),
  },
})

/** Runs one unit. Never throws: whatever happens ends up in the receipt. */
export async function runUnit(
  changeId: string,
  unit: Unit,
  run: Pick<Parameters<typeof executeOp>[1], 'body' | 'onJob'>,
): Promise<Outcome> {
  try {
    assertSameTarget(unit)
    return await executeOp(
      { id: changeId, title: unit.title, op: unit.op },
      { ...run, driver: getDriver(unit.connectionId), bucket: unit.bucket, connect: getDriver },
    )
  } catch (err) {
    return failedReceipt(err)
  }
}

/** Runs the steps in order. Unless they are independent, the first that did not fully work is the last. */
export async function runSteps(
  changeId: string,
  steps: PlanStep[],
  publish: (steps: PlanStep[]) => void,
  onJob: (job: TransferJob) => void,
  independent = false,
): Promise<Outcome> {
  let now = steps
  const set = (i: number, patch: Partial<PlanStep>) => {
    now = now.map((s, k) => (k === i ? { ...s, ...patch } : s))
    publish(now)
  }
  const active = steps.flatMap((s, i) => (s.status === 'dropped' ? [] : [i]))
  const failed: string[] = []
  let stopped: { index: number; why: string; status: Outcome['status'] } | undefined
  for (const [n, i] of active.entries()) {
    if (stopped) {
      set(i, { status: 'skipped' })
      continue
    }
    set(i, { status: 'applying' })
    const { status, receipt, cancelled } = await runUnit(changeId, now[i]!, { onJob })
    set(i, { status: status as PlanStep['status'], receipt })
    // A copy with warnings lost something, such as tags, and a later step may delete the original.
    const unproven =
      (receipt.verified && receipt.verified !== 'verified') ||
      (now[i]!.op.kind === 'copy' && receipt.warnings?.length)
    if (independent) {
      if (status !== 'applied') failed.push(`Step ${i + 1}: ${receipt.error ?? status}`)
    } else if (status !== 'applied') stopped = { index: i, why: receipt.error ?? status, status }
    else if (n < active.length - 1 && (cancelled || unproven)) {
      const why = cancelled ? 'Cancelled by user.' : (receipt.warnings?.[0] ?? 'Not confirmed.')
      stopped = { index: i, why, status }
    }
  }
  const done = active.filter((i) => now[i]!.status === 'applied').length
  const warnings = active.flatMap((i) =>
    (now[i]!.receipt?.warnings ?? []).map((w) => `Step ${i + 1}: ${w}`),
  )
  const receipt: ChangeReceipt = {
    finishedAt: new Date().toISOString(),
    itemsTotal: active.length,
    itemsDone: done,
    problems: [],
    problemsTotal: 0,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(stopped
      ? { error: `Stopped at step ${stopped.index + 1}: ${stopped.why}` }
      : failed.length > 0
        ? { error: failed.join(' ') }
        : {}),
  }
  const status =
    done === active.length
      ? 'applied'
      : done > 0 || stopped?.status === 'partial'
        ? 'partial'
        : (stopped?.status ?? 'failed')
  return { status, receipt }
}

/** Why something that ran cannot be undone, or undefined if it can. */
export function unitBlocker({
  status,
  op,
  receipt,
}: Pick<Unit, 'status' | 'op' | 'receipt'>): string | undefined {
  if (status === 'interrupted' || status === 'applying') {
    return 'It is not known what was written. Check the target.'
  }
  if (status !== 'applied' && status !== 'partial') return 'It was not applied.'
  const never = permanent(op)
  if (never) return never
  if (op.kind === 'config' && !(receipt?.verified === 'verified' && receipt.observedVersion)) {
    return 'Reading it back did not show what was written, so undoing could discard something else.'
  }
  if (op.kind === 'delete' && !receipt?.deleted?.some((d) => d.deleteMarkerVersionId)) {
    return 'The delete markers are not known. Look under deleted objects to restore them.'
  }
  return undefined
}

/** Prepares the reverse of one applied unit. Refused if someone has changed the target since. */
async function reverse(unit: Unit): Promise<PlanStep> {
  assertSameTarget(unit, true)
  const driver = getDriver(unit.connectionId)
  const { bucket, receipt } = unit
  const op: SingleOp = unit.op
  const title = `Undo: ${unit.title}`
  if (op.kind === 'config') {
    const gov = await driver.getBucketGovernance(bucket)
    const now = sectionFrom(gov, op.section)
    if (sectionVersion(op.section, now) !== receipt!.observedVersion) {
      throw new ChangeError(
        'conflict',
        `The ${op.section} of "${bucket}" was changed again after this. Undoing would discard that, so edit it by hand.`,
      )
    }
    const resolved: Resolved = {
      title,
      op: configOp(op.section, now, op.before as ConfigValues[typeof op.section]),
      notes: [],
      keepsVersions: gov.versioning === 'Enabled',
    }
    return freeze(resolved, { driver, bucket })
  }
  const markers = (receipt?.deleted ?? []).flatMap((d) =>
    d.deleteMarkerVersionId ? [[d.key, d.deleteMarkerVersionId] as const] : [],
  )
  const intent: Intent =
    op.kind === 'tags'
      ? { type: 'tags', key: op.key, tags: op.before, baseTags: op.after }
      : { type: 'undelete', keys: markers.map(([key]) => key) }
  const resolved = await resolveIntent(intent, {
    driver,
    bucket,
    connect: getDriver,
    ownMarkers: new Map(markers),
  })
  return freeze({ ...resolved, title }, { driver, bucket })
}

/** The reverse of everything that can be undone, last step first. */
export async function reverseUnits(units: Unit[]): Promise<{ steps: PlanStep[]; notes: string[] }> {
  if (units.length === 1) return { steps: [await reverse(units[0]!)], notes: [] }
  const steps: PlanStep[] = []
  const notes: string[] = []
  let refused: unknown
  for (const unit of [...units].reverse()) {
    const blocker = unitBlocker(unit)
    if (blocker) {
      if (unit.receipt) notes.push(`Not undone: ${unit.title}. ${blocker}`)
      continue
    }
    try {
      steps.push(await reverse(unit))
    } catch (err) {
      if (!(err instanceof ChangeError)) throw err
      refused ??= err
      notes.push(`Not undone: ${unit.title}. ${err.message}`)
    }
  }
  if (steps.length === 0) throw refused ?? nothingLeft(notes)
  return { steps: blockFirst(steps), notes }
}

/** AWS refuses a public policy while Block Public Access is on, so the block is always put back first. */
function blockFirst(steps: PlanStep[]): PlanStep[] {
  const isSection = (s: PlanStep, section: string) =>
    s.op.kind === 'config' && s.op.section === section
  const out = [...steps]
  for (const block of steps.filter((s) => isSection(s, 'publicAccessBlock'))) {
    const policy = out.findIndex((s) => isSection(s, 'policy') && placeOf(s) === placeOf(block))
    const at = out.indexOf(block)
    if (policy >= 0 && policy < at) out.splice(policy, 0, ...out.splice(at, 1))
  }
  return out
}
