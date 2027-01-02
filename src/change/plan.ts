/** Several changes for one goal: prepared together, run in order, checked at the end. */
import { getDriver } from '../drivers/registry.js'
import { runAudit } from '../engine/audit.js'
import { evaluate } from '../goals/evaluate.js'
import { assertGoalsKept } from '../goals/guard.js'
import {
  connectionsInUse,
  failuresOf,
  judge,
  once,
  refreshOverview,
  rereadBuckets,
  storedFacts,
} from '../goals/overview.js'
import { leftoverRules, sectionsToChange } from '../goals/remedy.js'
import { asksOf, covers, ruleText } from '../goals/scope.js'
import { factsOf, getGoal, keyOf, listGoals, storeOf } from '../goals/store.js'
import type { Goal } from '../goals/types.js'
import { executeOp, type Outcome } from './apply.js'
import { sameJson, sectionFrom, sectionVersion } from './config.js'
import { ChangeError } from './errors.js'
import { assertSameTarget, freeze, permanent } from './freeze.js'
import type { TransferJob } from './jobs.js'
import { eachLimit } from './jobs.js'
import { configOp, describeError, moveObjects, type Resolved, resolveIntent } from './resolve.js'
import { lookUp } from './select.js'
import { getChange } from './store.js'
import { groupsOf, rangesText } from './summary.js'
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
/**
 * Meeting one goal in many buckets is the same few steps again and again. More than this would make
 * a record that is slow to save after every step.
 */
export const MAX_GOAL_BUCKETS = 1000
/** Different buckets do not wait for each other. */
const AT_ONCE = 4

export interface StepRequest {
  connectionId?: string
  /** Empty only with a goal: every bucket that does not meet it. */
  bucket: string
  intent: Intent
  /** Audit finding codes and goals this step should clear. */
  solves?: string[]
}

/** The parts a plain change and a step have in common. */
export type Unit = Pick<
  PlanStep,
  'connectionId' | 'bucket' | 'title' | 'op' | 'targets' | 'solves' | 'receipt' | 'undoneBy'
> & { status: Change['status'] | PlanStep['status'] }

/** A plain change, or each step of a plan. */
export function unitsOf(change: Change): Unit[] {
  const { op } = change
  if (op.kind === 'goal') return []
  return op.kind === 'plan' ? op.steps : [{ ...change, op }]
}

/** Buckets where a rule made for the old goal still does more than the new one asks, as last read. */
export function leftoverPlaces(before: Goal, after: Goal | null, find = leftoverRules) {
  const others = listGoals().filter((g) => g.id !== before.id)
  return once(storedFacts([before]), () => false).filter((f) => {
    if (!covers(before, f.connection, f.bucket)) return false
    const s = f.settings
    return s && !('error' in s) && find(before, after, f, s.lifecycleRules, others).length > 0
  })
}

/** A goal without a bucket is about every bucket that does not meet it. */
async function everyBucket(asked: StepRequest[], notes: string[]): Promise<StepRequest[]> {
  const isOpen = (r: StepRequest) =>
    ['goal', 'goal_leftovers'].includes(r.intent.type) && !r.bucket.trim()
  if (!asked.some(isOpen)) return asked
  await refreshOverview()
  const requests = asked.flatMap((req) => {
    if (req.intent.type !== 'goal_leftovers' || req.bucket.trim()) return [req]
    const op = getChange(req.intent.change)?.op
    if (op?.kind !== 'goal' || !op.before) return [req]
    const places = leftoverPlaces(op.before, getGoal(op.before.id))
    if (places.length === 0) notes.push('The goal left no rules behind.')
    return places.map((p) => ({ ...req, connectionId: p.connection, bucket: p.bucket }))
  })
  const out = requests.flatMap((req) => {
    if (!isOpen(req) || req.intent.type !== 'goal') return [req]
    const goal = getGoal(req.intent.goal)
    if (!goal) throw new ChangeError('not_found', `There is no goal "${req.intent.goal}".`)
    const only = req.connectionId && getDriver(req.connectionId).id
    // A connection that is named is asked itself: another one can reach the same buckets.
    const places = judge(goal, storedFacts([goal], only || undefined))
    const unread = failuresOf(only ? [only] : connectionsInUse([goal])).filter((f) =>
      asksOf(goal, f.connection),
    )
    for (const f of unread) {
      notes.push(`"${f.connection}" could not be read, so buckets may be missing: ${f.error}`)
    }
    const unknown = places.filter((p) => p.status === 'unknown').length
    if (unknown > 0) {
      notes.push(
        `${unknown} bucket(s) are not part of this, because it is not known whether they meet the goal.`,
      )
    }
    const unmet = places.filter((p) => p.status === 'unmet')
    if (unmet.length === 0 && unread.length === 0)
      notes.push(`No bucket needs anything for "${ruleText(goal.rule)}".`)
    return unmet.map((p) => ({ ...req, connectionId: p.connection, bucket: p.bucket }))
  })
  if (out.length > MAX_GOAL_BUCKETS) {
    notes.push(
      `These are the first ${MAX_GOAL_BUCKETS} of ${out.length}. Propose it again afterwards for the rest.`,
    )
  }
  return out.slice(0, MAX_GOAL_BUCKETS)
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
 * Steps that put a setting back come first, and others build on them. A provider refuses a public
 * policy or ACL while public access is blocked, so a looser block goes before those, a tighter after.
 */
function backFirst(requests: StepRequest[]): StepRequest[] {
  const rank = ({ intent, connectionId, bucket }: StepRequest) => {
    if (intent.type !== 'put_back') return 3
    if (intent.section !== 'publicAccessBlock') return 1
    const facts = factsOf(keyOf(getDriver(connectionId).id), bucket.trim())
    const now = facts?.settings && !('error' in facts.settings) ? facts.settings : undefined
    const was = facts?.seen?.settings?.publicAccessBlock
    const looser = Object.entries(now?.publicAccessBlock ?? {}).some(
      ([k, on]) => on && !was?.[k as keyof typeof was],
    )
    return looser ? 0 : 2
  }
  return requests
    .map((r) => ({ r, rank: rank(r) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ r }) => r)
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
  // Each of them is right by itself, whatever becomes of the others.
  const independent = asked.every((r) =>
    ['goal', 'goal_leftovers', 'fix', 'put_back'].includes(r.intent.type),
  )
  const max = independent ? MAX_GOAL_BUCKETS : MAX_STEPS
  if (asked.length > max) {
    throw new ChangeError(
      'invalid',
      `A plan can have ${max} steps, not ${asked.length}. Split it into two goals.`,
    )
  }
  const notes: string[] = []
  const named = await everyBucket(asked, notes)
  // Two connections can reach the same bucket. The second fix would only meet a conflict.
  const seen = new Set<string>()
  const distinct = named.filter((r) => {
    if (r.intent.type !== 'goal') return true
    const id = JSON.stringify([
      storeOf(getDriver(r.connectionId).id),
      r.bucket.trim(),
      r.intent.goal,
    ])
    return !seen.has(id) && Boolean(seen.add(id))
  })
  const expanded = await expandGoals(distinct, notes, signal)
  const requests = independent ? backFirst(expanded) : expanded
  if (requests.length === 0) throw nothingLeft(notes)
  const many = named.length > 1 || requests.length > 1
  const frozen: Array<{ at: number; step: PlanStep }> = []

  const freezeOne = async (req: StepRequest, i: number) => {
    const { intent } = req
    const bucket = req.bucket.trim()
    if (!bucket) throw new ChangeError('invalid', 'A bucket is required.')
    if (many && (intent.type === 'put' || intent.type === 'share')) {
      throw new ChangeError('invalid', `"${intent.type}" cannot be part of a plan.`)
    }
    const driver = getDriver(req.connectionId)
    const targetPlace = storePlaceOf({ connectionId: driver.id, bucket })
    const sameSection = (section: string) =>
      frozen.find(
        ({ step: s }) =>
          storePlaceOf(s) === targetPlace && s.op.kind === 'config' && s.op.section === section,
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
            // The second remedy starts from the result of the first, so it does not see these again.
            risks: [
              ...old.step.risks.filter((r) => r.code === 'closes_more'),
              ...(resolved.risks ?? []),
            ],
            impact: {
              ...resolved.impact,
              ...(old.step.impact?.publicNow ? { publicNow: true as const } : {}),
            },
          }
        : resolved,
      { driver, bucket, solves: [...(old?.step.solves ?? []), ...(req.solves ?? [])] },
    )
    if (independent) {
      // What is harmless alone can break a goal together with an earlier step for the same bucket.
      const earlier = frozen.filter((f) => f !== old && storePlaceOf(f.step) === targetPlace)
      notes.push(...(await assertGoalsKept([...earlier.map((f) => f.step), step])))
    }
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
      const key = storePlaceOf({
        connectionId: getDriver(r.connectionId).id,
        bucket: r.bucket.trim(),
      })
      groups.set(key, [...(groups.get(key) ?? []), i])
    }
    await eachLimit([...groups.values()], 4, async (group) => {
      for (const i of group) await run(requests[i]!, i)
    })
  } else for (const [i, req] of requests.entries()) await run(req, i)

  // What is public now matters most, so it is read first.
  const open = (s: PlanStep) => Number(Boolean(s.impact?.publicNow))
  frozen.sort((a, b) => (independent ? open(b.step) - open(a.step) : 0) || a.at - b.at)
  // Then the same change in many buckets has one range of numbers. Steps for one bucket stay in order.
  const once = new Set(frozen.map((f) => placeOf(f.step))).size === frozen.length
  const order =
    independent && once
      ? groupsOf(frozen.map((f) => f.step)).flatMap((g) => g.steps)
      : [...frozen.keys()]
  const steps = order.map((i) => frozen[i]!.step)
  if (steps.length === 0) throw nothingLeft(notes)
  if (!independent) notes.push(...(await assertGoalsKept(steps)))
  await confirmFindings(steps, notes, signal)
  noteNeeds(steps)
  return { steps, notes, independent }
}

/** A step that removes originals is only right when the step that copies them has run. */
function noteNeeds(steps: PlanStep[]): void {
  const copied = new Map<string, number[]>()
  for (const [i, step] of steps.entries()) {
    const { op } = step
    if (op.kind !== 'copy' && op.kind !== 'delete' && op.kind !== 'move') continue
    const ids = op.items.map(({ key }) => JSON.stringify([storePlaceOf(step), key]))
    if (op.kind === 'copy') {
      for (const id of ids) copied.set(id, [...(copied.get(id) ?? []), i])
      continue
    }
    const needs = [...new Set(ids.flatMap((id) => copied.get(id) ?? []))]
    if (needs.length > 0) step.needs = needs
  }
}

const placeOf = (u: { connectionId: string; bucket: string }) =>
  JSON.stringify([u.connectionId, u.bucket])

const storePlaceOf = (u: { connectionId: string; bucket: string }) => {
  try {
    return JSON.stringify([storeOf(u.connectionId), u.bucket])
  } catch {
    return placeOf(u)
  }
}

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
  const checks = units.flatMap((u) =>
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
  // A bucket that needed several steps for one goal still has one answer.
  return [...new Map(checks.map((c) => [JSON.stringify(c), c])).values()]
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

/** One reason for many steps is said once. */
function failuresText(failed: Array<{ i: number; why: string }>): string {
  return [...Map.groupBy(failed, (f) => f.why)]
    .map(
      ([why, list]) => `Step ${rangesText(list.map((f) => f.i + 1).sort((a, b) => a - b))}: ${why}`,
    )
    .join(' ')
}

/** Runs the steps in order. Unless they are independent, the first that did not fully work is the last. */
export async function runSteps(
  changeId: string,
  steps: PlanStep[],
  publish: (steps: PlanStep[]) => void,
  onJob: (job: TransferJob) => void,
  independent = false,
  /** Steps that must not run, and why. */
  unread = new Map<number, string>(),
): Promise<Outcome> {
  let now = steps
  const set = (i: number, patch: Partial<PlanStep>) => {
    now = now.map((s, k) => (k === i ? { ...s, ...patch } : s))
    publish(now)
  }
  const active = steps.flatMap((s, i) => (s.status === 'dropped' ? [] : [i]))
  const failed: Array<{ i: number; why: string; status: Outcome['status'] }> = []
  let stopped: { index: number; why: string; status: Outcome['status'] } | undefined
  const runStep = async (i: number, n: number) => {
    if (stopped) return set(i, { status: 'skipped' })
    set(i, { status: 'applying' })
    const no = unread.get(i)
    const { status, receipt, cancelled } = no
      ? failedReceipt(new ChangeError('unreadable', no))
      : await runUnit(changeId, now[i]!, { onJob })
    set(i, { status: status as PlanStep['status'], receipt })
    // A copy with warnings lost something, such as tags, and a later step may delete the original.
    const unproven =
      (receipt.verified && receipt.verified !== 'verified') ||
      (now[i]!.op.kind === 'copy' && receipt.warnings?.length)
    if (independent) {
      if (status !== 'applied') failed.push({ i, why: receipt.error ?? status, status })
    } else if (status !== 'applied') stopped = { index: i, why: receipt.error ?? status, status }
    else if (n < active.length - 1 && (cancelled || unproven)) {
      const why = cancelled ? 'Cancelled by user.' : (receipt.warnings?.[0] ?? 'Not confirmed.')
      stopped = { index: i, why, status }
    }
  }
  if (independent) {
    const byBucket = Map.groupBy(active, (i) => storePlaceOf(steps[i]!))
    await eachLimit([...byBucket.values()], AT_ONCE, async (own) => {
      for (const i of own) await runStep(i, 0)
    })
  } else for (const [n, i] of active.entries()) await runStep(i, n)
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
        ? { error: failuresText(failed) }
        : {}),
  }
  const allConflict =
    independent && failed.length > 0 && failed.every((f) => f.status === 'conflict')
  const status =
    done === active.length
      ? 'applied'
      : done > 0 || stopped?.status === 'partial'
        ? 'partial'
        : allConflict
          ? 'conflict'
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
  if (op.kind === 'move' && !receipt?.moved?.length) return 'Nothing was moved.'
  return undefined
}

type Lifecycle = ConfigValues['lifecycle']

/**
 * The rules as they are now, with only those put back that this change wrote. Undefined when one of
 * them was changed since, or when the rules cannot be told apart.
 */
export function rulesBack(
  before: Lifecycle,
  written: Lifecycle,
  now: Lifecycle,
): Lifecycle | undefined {
  const byId = ({ rules }: Lifecycle) => {
    const map = new Map(rules.map((r) => [r.id, r]))
    return map.size === rules.length && !map.has('') ? map : undefined
  }
  const [b, w, n] = [byId(before), byId(written), byId(now)]
  if (!b || !w || !n || before.transitionMinSize !== written.transitionMinSize) return undefined
  const mine = [...new Set([...b.keys(), ...w.keys()])].filter(
    (id) => !sameJson(b.get(id), w.get(id)),
  )
  if (mine.some((id) => !sameJson(w.get(id), n.get(id)))) return undefined
  const rules = now.rules.flatMap((r) => (mine.includes(r.id) ? (b.get(r.id) ?? []) : [r]))
  const gone = mine.flatMap((id) => (n.has(id) ? [] : (b.get(id) ?? [])))
  return { ...now, rules: [...rules, ...gone] }
}

/** Prepares the reverse of one applied unit. Refused if someone has changed the target since. */
async function reverse(unit: Unit): Promise<PlanStep> {
  // Keys get renewed, and what was done before must still go back.
  assertSameTarget(unit, true)
  const driver = getDriver(unit.connectionId)
  const { bucket, receipt } = unit
  const op: SingleOp = unit.op
  const title = `Undo: ${unit.title}`
  if (op.kind === 'config') {
    const gov = await driver.getBucketGovernance(bucket)
    const now = sectionFrom(gov, op.section)
    const changed = sectionVersion(op.section, now) !== receipt!.observedVersion
    const merged =
      changed && op.section === 'lifecycle'
        ? rulesBack(op.before as Lifecycle, receipt!.observed as Lifecycle, now as Lifecycle)
        : undefined
    if (changed && !merged) {
      throw new ChangeError(
        'conflict',
        `The ${op.section} of "${bucket}" was changed again after this. Undoing would discard that, so edit it by hand.`,
      )
    }
    const resolved: Resolved = {
      title,
      op: configOp(op.section, now, (merged ?? op.before) as ConfigValues[typeof op.section]),
      notes: merged
        ? ['Other rules of this bucket were changed since. They stay as they are now.']
        : [],
      keepsVersions: gov.versioning === 'Enabled',
    }
    return freeze(resolved, { driver, bucket })
  }
  if (op.kind === 'move') {
    const to = getDriver(op.destConnectionId)
    const moved = new Map(receipt!.moved!.map((m) => [m.key, m.etag]))
    const notes: string[] = []
    const there = await lookUp(to, op.destBucket, [...moved.keys()])
    const pairs = op.items.flatMap((i) => {
      const src = there.get(i.destKey)
      return src && moved.has(i.destKey) && src.etag === moved.get(i.destKey)
        ? [{ src, destKey: i.key }]
        : []
    })
    if (pairs.length === 0) {
      throw new ChangeError('conflict', 'The moved objects were changed or deleted since.')
    }
    if (pairs.length < moved.size) {
      notes.push(
        `${moved.size - pairs.length} of the moved objects were changed or deleted since and are left alone.`,
      )
    }
    const back = await moveObjects(
      { driver: to, bucket: op.destBucket },
      { driver, bucket },
      pairs,
      { notes, title: () => title },
    )
    return freeze(back, { driver: to, bucket: op.destBucket })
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

/**
 * The reverse of everything that can be undone, last step first. `only`: the steps the person chose.
 * Different buckets are read at the same time, or 100 of them would take a minute.
 */
export async function reverseUnits(
  units: Unit[],
  only?: number[],
): Promise<{ steps: PlanStep[]; notes: string[] }> {
  if (units.length === 1) {
    return { steps: [{ ...(await reverse(units[0]!)), reverses: 0 }], notes: [] }
  }
  const found: Array<{ i: number; step: PlanStep }> = []
  const notes: string[] = []
  let refused: unknown
  const asked = units
    .flatMap((unit, i) => (only && !only.includes(i) ? [] : [{ unit, i }]))
    .reverse()
  await eachLimit(asked, AT_ONCE, async ({ unit, i }) => {
    if (unit.undoneBy) return
    const blocker = unitBlocker(unit)
    if (blocker) {
      if (only || unit.receipt || unit.status === 'applying') {
        notes.push(`Not undone: ${unit.title}. ${blocker}`)
      }
      return
    }
    try {
      found.push({ i, step: { ...(await reverse(unit)), reverses: i } })
    } catch (err) {
      // One bucket that is gone or cannot be read must not hold all the others.
      refused ??= err
      notes.push(`Not undone: ${unit.title}. ${describeError(err)}`)
    }
  })
  if (found.length === 0) throw refused ?? nothingLeft(notes)
  return { steps: blockFirst(found.sort((a, b) => b.i - a.i).map((f) => f.step)), notes }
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
