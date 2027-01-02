/** The one way the agent and MCP clients can ask for a cloud write. */
import { z } from 'zod'
import { ChangeError } from '../change/errors.js'
import { INTENT_TYPES, parseIntent } from '../change/intent.js'
import { type ChangeView, changeView, proposeGoal, proposePlan } from '../change/kernel.js'
import type { StepRequest } from '../change/plan.js'
import { groupsOf, rangesText, removalText } from '../change/summary.js'
import {
  type Actor,
  type ChangeReceipt,
  CONFIG_SECTIONS,
  FIX_IDS,
  type PlanStep,
} from '../change/types.js'
import { getDriver } from '../drivers/registry.js'
import { foundBefore, recheck } from '../engine/find.js'
import { goalShape, parseGoal } from '../goals/input.js'
import { affected } from '../goals/overview.js'
import type { BucketFilter, FilterFor } from '../safety/policy.js'
import { toolArgs } from './args.js'
import { bucketsOf } from './query.js'

export const PROPOSE_DESCRIPTION = `Propose what reaches the user's goal, as one plan the person approves once. This reads the current state and prepares exact diffs; nothing is written until then.
goal: what will be true afterwards, in the user's words. reason: what you found that makes this necessary. steps: 1-20 entries, run in order; the run stops at the first step that fails. All steps are prepared against how things are now, so a step cannot use the result of an earlier one. solves: audit finding codes of that bucket that the step clears; they are checked again after the run. Fixes of the same bucket section are merged.
draft: true only tries it: you get the same plan with its effects, risks and refusals, the person sees nothing, and nothing is stored. Try a plan first when it is about many buckets, deletes something or could break a goal, correct it, and then send the same call without draft.
buckets: instead of a bucket, for a step of type goal, fix or put_back: one SELECT over the tables of inspect_storage query that returns connection and bucket. The step is then done in each of them, up to 1000. Example: SELECT connection, bucket FROM buckets WHERE encryption = 'None'. Never list many buckets as single steps.
Each step has a type:
- goal (goalId): what is needed to meet a goal of the person. Prefer this whenever a goal is not met. Leave bucket out to cover every bucket that does not meet it, however many, in this one step; name a bucket, or only a connection, to cover less. Never list the buckets yourself
- fix (fix, optional days, corsRule): enable_bpa, remove_public_policy, enable_encryption, add_abort_multipart_rule, add_noncurrent_expiration_rule, add_cors_rule
- config (section, value, baseVersion): replace one whole section. Read it first with bucket_config and pass versions[section] as baseVersion.
  policy: policy JSON or null | cors: rule[] | lifecycle: {rules:[{id,status,prefix,transitions,expirationDays,...}]}, always the complete list | publicAccessBlock: 4 booleans or null | encryption: {algorithm,kmsKeyId} or null | referer: {allowEmpty,referers} or null | acl: private, public-read, public-read-write or authenticated-read
- put_back (section): one setting as the person last saw it, for rows of the table news with can_put_back = 1. What was changed through this tool since stays
- delete (keys, or items with versionId, and/or prefixes); undelete (keys); abort_multiparts (olderThanHours)
- copy and move (keys and/or prefixes, destBucket, destPrefix, destConnection). move checks each copy before it deletes the original and replaces nothing. base: start of the old keys that the new ones leave out. destKey instead of destPrefix: the new name of one object. To rename the folder a/old/: move, prefixes [a/old/], base a/old/, destPrefix a/new/
- prefixes: whole folders, each ending in "/", at most 20,000 objects in one change. For more, propose a lifecycle rule
- sync (prefix, destBucket, destPrefix, destConnection): adds and updates, never deletes
- storage_class (keys, storageClass); tags (key, tags: the full new set); folder (prefix); create_bucket; share (key, expiresInSec, method): the link is shown to the person, not to you
- delete, copy, move and storage_class also take found (the id from inspect_storage find) instead of keys: the exact objects are looked up, and those that changed since are left out and counted. Never write out keys that you can name this way
A change that would break a goal is refused, and the refusal names the goal. Tell the person. Never work around it, and propose to change a goal only when they ask for that.
If the target changed since you read it you get a conflict: read again and propose again.`

const TYPES = INTENT_TYPES.filter((t) => t !== 'put' && t !== 'goal_leftovers') as [
  string,
  ...string[],
]

const stepShape = {
  type: z.enum(TYPES),
  connection: z.string().optional(),
  bucket: z.string().optional().describe('Required, except for a goal step that covers all'),
  buckets: z
    .string()
    .optional()
    .describe('SELECT that returns connection and bucket, instead of bucket'),
  goalId: z.string().optional(),
  fix: z.enum(FIX_IDS).optional(),
  days: z.number().int().optional(),
  corsRule: toolArgs({
    allowedOrigins: z.array(z.string()),
    allowedMethods: z.array(z.string()),
    allowedHeaders: z.array(z.string()).optional(),
    exposeHeaders: z.array(z.string()).optional(),
    maxAgeSeconds: z.number().int().optional(),
  }).optional(),
  section: z.enum(CONFIG_SECTIONS).optional(),
  value: z.unknown().optional().describe('config: the complete new value of the section'),
  baseVersion: z.string().optional(),
  key: z.string().optional(),
  keys: z.array(z.string()).optional(),
  items: z.array(toolArgs({ key: z.string(), versionId: z.string().optional() })).optional(),
  found: z.string().optional().describe('Id from inspect_storage find, instead of keys'),
  prefix: z.string().optional(),
  prefixes: z.array(z.string()).optional().describe('Folders with everything in them'),
  olderThanHours: z.number().optional(),
  destConnection: z.string().optional(),
  destBucket: z.string().optional(),
  destPrefix: z.string().optional(),
  destKey: z.string().optional(),
  base: z.string().optional(),
  storageClass: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  expiresInSec: z.number().int().optional(),
  method: z.enum(['GET', 'PUT']).optional(),
  solves: z.array(z.string()).optional().describe('Audit finding codes, e.g. BPA_MISSING'),
}

export const proposeShape = {
  goal: z.string().min(1),
  reason: z.string().optional(),
  steps: z.array(toolArgs(stepShape)).min(1).max(20),
  draft: z.boolean().optional().describe('Only try it. The person is not asked'),
}

export const proposeArgs = toolArgs(proposeShape)
export type ProposeInput = z.infer<typeof proposeArgs>

const TAKES_FOUND = ['delete', 'copy', 'move', 'storage_class']

const TAKES_BUCKETS = ['goal', 'fix', 'put_back']

/** One step for each bucket that the query of a step names. */
async function withBuckets(
  input: ProposeInput,
  filter: FilterFor | undefined,
  signal?: AbortSignal,
): Promise<ProposeInput> {
  const steps: ProposeInput['steps'] = []
  for (const [i, { buckets, ...step }] of input.steps.entries()) {
    if (!buckets?.trim()) {
      steps.push(step)
      continue
    }
    const invalid = (why: string) => new ChangeError('invalid', `Step ${i + 1}: ${why}`)
    if (!TAKES_BUCKETS.includes(step.type)) {
      throw invalid(`"buckets" works for ${TAKES_BUCKETS.join(', ')}, not for ${step.type}.`)
    }
    if (step.bucket?.trim()) throw invalid('Give either "buckets" or bucket, not both.')
    const places = await bucketsOf(buckets, { filter, signal })
    if (places.length === 0) throw new ChangeError('noop', 'The query for "buckets" names none.')
    steps.push(...places.map((p) => ({ ...step, ...p })))
  }
  return { ...input, steps }
}

/**
 * Puts the exact keys in place of each `found` id. What changed since it was found is left out, and
 * `leftOut` says how much.
 */
async function withFoundKeys(
  input: ProposeInput,
  signal?: AbortSignal,
): Promise<{ input: ProposeInput; leftOut: object }> {
  const notes: string[] = []
  const invalid = (why: string) => new ChangeError('invalid', why)
  const steps: ProposeInput['steps'] = []
  for (const [i, step] of input.steps.entries()) {
    const { found: id, ...rest } = step
    if (!id) {
      steps.push(rest)
      continue
    }
    if (!TAKES_FOUND.includes(step.type)) {
      throw invalid(`"found" works for ${TAKES_FOUND.join(', ')}, not for ${step.type}.`)
    }
    if (step.keys || step.items) throw invalid('Give either "found" or keys, not both.')
    const found = foundBefore(id)
    if (
      (step.bucket && step.bucket !== found.bucket) ||
      (step.connection && getDriver(step.connection).id !== found.connection)
    ) {
      throw invalid(`"${id}" was found in ${found.connection}/${found.bucket}, not there.`)
    }
    const { keys, gone, changed, notChecked } = await recheck(
      getDriver(found.connection),
      found,
      signal,
    )
    const parts = [
      gone && `${gone} no longer exist`,
      changed && `${changed} changed since they were found`,
      notChecked && `${notChecked} could not be checked again; find them in a smaller folder`,
    ].filter(Boolean)
    if (keys.length === 0) {
      throw invalid(`None of the objects can be used: ${parts.join(', ')}. Run find again.`)
    }
    if (parts.length > 0) {
      notes.push(
        `Step ${i + 1} is about ${keys.length} of ${found.objects.length} objects: ${parts.join(', ')}.`,
      )
    }
    steps.push({ ...rest, connection: found.connection, bucket: found.bucket, keys })
  }
  return {
    input: { ...input, steps },
    leftOut: notes.length > 0 ? { leftOut: notes } : {},
  }
}

function stepRequest(
  input: ProposeInput['steps'][number],
  current: string | undefined,
): StepRequest {
  const { connection, bucket, destConnection, solves, goalId, buckets: _b, ...rest } = input
  const raw: Record<string, unknown> = { ...rest, goal: goalId }
  if (destConnection) raw.destConnectionId = destConnection
  if (input.type === 'delete' && !input.items && input.keys) {
    raw.items = input.keys.map((key) => ({ key }))
    raw.keys = undefined
  }
  // Models often fill every field; an absent value is not an unknown field.
  for (const k of Object.keys(raw)) {
    if (raw[k] === undefined || (raw[k] === null && !(k === 'value' && input.type === 'config')))
      delete raw[k]
  }
  if (bucket?.trim()) {
    return { connectionId: connection || current, bucket, intent: intentOf(raw), solves }
  }
  if (input.type !== 'goal')
    throw new ChangeError('invalid', `A ${input.type} step needs a bucket.`)
  // All buckets of the goal, on whichever connection, unless one was named.
  return { connectionId: connection || undefined, bucket: '', intent: intentOf(raw), solves }
}

/** An error names the fields as this tool calls them. */
function intentOf(raw: Record<string, unknown>) {
  try {
    return parseIntent(raw)
  } catch (err) {
    if (!(err instanceof ChangeError)) throw err
    const words = err.message
      .replaceAll('destConnectionId', 'destConnection')
      .replace(/^Invalid change: goal:/, 'Invalid change: goalId:')
      .replace(/needs goal\b/, 'needs goalId')
    throw new ChangeError(err.code, words)
  }
}

/** What the steps really do, in the words of a proposal: every bucket and every key, old and new. */
function exactSteps(asked: ProposeInput['steps'], frozen: PlanStep[]): object[] {
  return frozen.flatMap(({ connectionId, bucket, op }) => {
    const place = { connection: connectionId, bucket }
    // A goal step that named no bucket is about this one.
    const wide = asked.filter((s) => !s.bucket?.trim()).map((s) => ({ ...s, ...place }))
    if (!('items' in op)) return [...wide, { type: op.kind, ...place, ...op }]
    const to =
      op.kind === 'copy' || op.kind === 'move'
        ? {
            destConnection: op.destConnectionId,
            destBucket: op.destBucket,
            destKeys: op.items.map((i) => i.destKey),
          }
        : {}
    const keys = op.items.map((i) => i.key)
    const syncs = op.kind === 'copy' && asked.some((s) => s.type === 'sync')
    const copies = op.kind !== 'copy' || asked.some((s) => s.type === 'copy')
    return [
      ...wide,
      ...(syncs ? [{ type: 'sync', ...place, ...to, keys }] : []),
      ...(copies ? [{ type: op.kind, ...place, ...to, keys }] : []),
    ]
  })
}

/** `allow` throws when the person's deny rules forbid these steps. */
export async function propose(
  input: ProposeInput,
  actor: Actor,
  {
    signal,
    current,
    allow,
    filter,
  }: {
    signal?: AbortSignal
    /** The connection of steps that name none. */
    current?: string
    allow: (input: { steps: object[] }) => void
    filter?: FilterFor
  },
): Promise<{ change: ChangeView; leftOut: object }> {
  // First as it was sent, so that a forbidden place is not even read.
  allow({
    steps: input.steps.map((s) =>
      s.found || s.buckets || (s.type === 'goal' && !s.bucket?.trim())
        ? s
        : { ...s, connection: s.connection || current },
    ),
  })
  const { input: exact, leftOut } = await withFoundKeys(
    await withBuckets(input, filter, signal),
    signal,
  )
  allow(exact)
  const { goal, reason, draft } = exact
  const steps = exact.steps.map((s) => stepRequest(s, current))
  const check = (frozen: PlanStep[]) => allow({ steps: exactSteps(exact.steps, frozen) })
  return {
    change: changeView(await proposePlan({ goal, reason, steps, actor, signal, check, draft })),
    leftOut,
  }
}

export const PROPOSE_GOAL_DESCRIPTION = `Turn what the person requires into a goal that is checked from then on, or change (goalId) or remove (goalId, remove) one. They confirm the exact sentence; it changes nothing in the cloud. Only when they state a lasting requirement, never on your own idea.
kind: private (not public) | retention (deleteAfterDays and/or keepDays) | tiering (afterDays, to) | cleanup (uploadsDays and/or oldVersionsDays) | capacity (maxBytes and/or maxGrowthBytes, per bucket). Anything else cannot be a goal: say so.
Limit it with connections, buckets and prefixes as they said. Ask when the number or the buckets are not clear. For a change, give the complete new goal. An exception needs their reason.
draft: true only tries it and says which buckets meet it now; the person sees nothing.
Afterwards, the table goal_status of inspect_storage query says which buckets do not meet it, and propose_change with one step of type goal and its goalId fixes them.`

export const proposeGoalShape = {
  ...goalShape,
  exceptions: z.array(toolArgs(goalShape.exceptions.unwrap().element.shape)).optional(),
  kind: goalShape.kind.optional(),
  goalId: z.string().optional(),
  remove: z.boolean().optional(),
  reason: z.string().optional(),
  draft: z.boolean().optional(),
}
export const proposeGoalArgs = toolArgs(proposeGoalShape)

export function proposeGoalFrom(input: z.infer<typeof proposeGoalArgs>, actor: Actor) {
  const { goalId, remove, reason, draft, ...spec } = input
  const given = Object.fromEntries(
    Object.entries(spec).filter(([, v]) => v !== undefined && v !== null),
  )
  return changeView(
    proposeGoal({ id: goalId, spec: remove ? null : parseGoal(given), reason, actor, draft }),
  )
}

function withoutLink(receipt: ChangeReceipt | undefined) {
  if (!receipt) return {}
  const { shareUrl: _link, observed: _observed, ...safe } = receipt
  return { receipt: shortChecks(safe) }
}

/** A goal about all buckets names them in its notes, also those the agent may not know of. */
function mayTell(note: string, op: ChangeView['op'], mayRead?: BucketFilter): boolean {
  if (op.kind !== 'goal' || !op.after || !mayRead) return true
  return !affected(op.after).some(
    (b) => !mayRead(b.connection, b.bucket) && note.includes(b.bucket),
  )
}

const MAX_DIFF_LINES = 100
/** From here on, steps that say the same are one entry. */
const STEPS_ONE_BY_ONE = 20
const NAMES_SHOWN = 20

function stepsForModel(steps: PlanStep[]) {
  if (steps.length <= STEPS_ONE_BY_ONE) {
    return {
      steps: steps.map(({ connectionId, bucket, title, status, solves, notes, receipt }, i) => ({
        step: i + 1,
        connectionId,
        bucket,
        title,
        status,
        solves,
        notes,
        ...withoutLink(receipt),
      })),
    }
  }
  const same = Map.groupBy(
    groupsOf(steps).flatMap((g) => g.steps.map((i) => ({ i, title: g.title }))),
    ({ i, title }) =>
      JSON.stringify([
        title,
        steps[i]!.status,
        steps[i]!.receipt?.error,
        steps[i]!.receipt?.warnings,
      ]),
  )
  return {
    stepsTotal: steps.length,
    stepGroups: [...same.values()].map((list) => {
      const { status, receipt, notes, solves } = steps[list[0]!.i]!
      return {
        steps: rangesText(list.map(({ i }) => i + 1).sort((a, b) => a - b)),
        count: list.length,
        title: list[0]!.title,
        status,
        solves,
        ...(list.length === 1 ? { notes } : {}),
        buckets: list
          .slice(0, NAMES_SHOWN)
          .map(({ i }) => `${steps[i]!.connectionId}/${steps[i]!.bucket}`),
        ...(list.length > NAMES_SHOWN ? { bucketsNotShown: list.length - NAMES_SHOWN } : {}),
        ...(receipt?.error ? { error: receipt.error } : {}),
        ...(receipt?.warnings ? { warnings: receipt.warnings } : {}),
      }
    }),
  }
}

/** Results of a check that say the same are one line, so that the open ones are never cut off. */
function shortChecks(receipt: ChangeReceipt) {
  const checks = receipt.checks
  if (!checks || checks.length <= STEPS_ONE_BY_ONE) return receipt
  const order = ['open', 'unknown', 'solved']
  return {
    ...receipt,
    checks: [...Map.groupBy(checks, (c) => `${c.code}\0${c.result}\0${c.message}`).values()]
      .sort((a, b) => order.indexOf(a[0]!.result) - order.indexOf(b[0]!.result))
      .map((list) => ({
        code: list[0]!.code,
        result: list[0]!.result,
        message: list[0]!.message,
        count: list.length,
        buckets: list.slice(0, NAMES_SHOWN).map((c) => `${c.connectionId}/${c.bucket}`),
      })),
  }
}

const DRAFT_NEXT =
  'This was only tried. Nothing is stored and the person has not seen it. If it is right, send the same call without draft; else correct it.'

/** What a trial says: as a change, but with nothing that could be taken for one. */
export function draftForModel(change: ChangeView, mayRead?: BucketFilter) {
  const {
    id: _id,
    status: _status,
    createdAt: _at,
    needsConfirm: _c,
    ...rest
  } = changeForModel(change, mayRead)
  return { draft: true, ...rest, next: DRAFT_NEXT }
}

/** The part of a change a model needs: no 1,000-item lists, no Terraform unless there is some. */
export function changeForModel(change: ChangeView, mayRead?: BucketFilter) {
  const {
    op,
    provider: _provider,
    updatedAt: _updated,
    targets: _targets,
    receipt,
    ...rest
  } = change
  const lines = rest.diff.split('\n')
  return {
    ...rest,
    ...(rest.notes ? { notes: rest.notes.filter((n) => mayTell(n, op, mayRead)) } : {}),
    diff:
      lines.length > MAX_DIFF_LINES
        ? `${lines.slice(0, MAX_DIFF_LINES).join('\n')}\n… ${lines.length - MAX_DIFF_LINES} more lines; the person sees all.`
        : rest.diff,
    ...(op.kind === 'plan' ? { ...stepsForModel(op.steps), effect: removalText(op.steps) } : {}),
    ...withoutLink(receipt),
    ...(receipt?.shareUrl ? { note: 'The link was created and shown to the person.' } : {}),
  }
}
