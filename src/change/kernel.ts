/**
 * The only way anything is written to cloud storage:
 *   propose (read, freeze, assess) -> confirm -> apply (re-check, write, read back) -> receipt.
 * Undo is just another change, so it gets the same checks.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { connectionTarget, getDriver } from '../drivers/registry.js'
import type { StorageDriver } from '../drivers/types.js'
import { renderTerraform } from '../engine/hcl.js'
import { executeChange, type PutBody } from './apply.js'
import { sectionFrom, sectionVersion } from './config.js'
import { unifiedDiff } from './diff.js'
import { ChangeError } from './errors.js'
import type { TransferJob } from './jobs.js'
import { configOp, describeError, MAX_ITEMS, type Resolved, resolveIntent } from './resolve.js'
import { assessRisks } from './risk.js'
import { claimChange, getChange, insertChange, rejectPending, saveChange } from './store.js'
import type { Actor, Change, ChangeOp, ConfigValues, Intent } from './types.js'

/** Emits `change` with every new or updated Change made by this process. */
export const changeEvents = new EventEmitter()

/** Everything but a large sync fits. */
const DIFF_LINES = MAX_ITEMS

/**
 * Keys come from the cloud. Line breaks, control and text-direction characters in them could forge
 * what the approver reads, so they are shown as codes.
 */
const visible = (text: string) =>
  text.replace(
    /[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu,
    (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`,
  )
const visibleLines = (text: string) => text.split('\n').map(visible).join('\n')

function describeOp(op: ChangeOp): string {
  if (op.kind === 'config') return unifiedDiff(op.before, op.after)
  if (op.kind === 'tags') return unifiedDiff(op.before, op.after)
  if (op.kind === 'put') return `${op.destEtag === null ? '+' : '~'} ${op.key}`
  if (op.kind === 'folder') return `+ ${op.prefix}`
  if (op.kind === 'create_bucket') return '+ (new bucket)'
  if (op.kind === 'share')
    return `+ ${op.method} link for ${op.key}, valid ${op.expiresInSec} seconds`
  const lines =
    op.kind === 'delete'
      ? op.items.map((i) => `- ${i.key}${i.versionId ? ` (version ${i.versionId})` : ''}`)
      : op.kind === 'undelete'
        ? op.items.map((i) => `+ ${i.key}`)
        : op.kind === 'abort_multiparts'
          ? op.uploads.map((u) => `- ${u.key} (started ${u.initiated ?? 'at an unknown time'})`)
          : op.kind === 'copy'
            ? // Replaced objects first, so that a cut list never hides them.
              [...op.items]
                .sort((a, b) => Number(a.destEtag === null) - Number(b.destEtag === null))
                .map((i) => `${i.destEtag === null ? '+' : '~'} ${i.destKey}`)
            : op.items.map((i) => `~ ${i.key} -> ${op.storageClass}`)
  const shown = lines.slice(0, DIFF_LINES).map(visible)
  if (lines.length > shown.length) {
    shown.push(
      `… and ${lines.length - shown.length} more. "sagent changes <id> --json" lists every item.`,
    )
  }
  return shown.join('\n')
}

const targetsOf = (connectionId: string, op: ChangeOp) =>
  [connectionId, ...(op.kind === 'copy' ? [op.destConnectionId] : [])].map(connectionTarget)

/** `keyRotated`: a new access key for the same place is fine. */
function assertSameTarget(change: Change, keyRotated = false): void {
  const facts = (list: Change['targets']) =>
    JSON.stringify(list.map((t) => [t.place, keyRotated || t.account]))
  if (facts(targetsOf(change.connectionId, change.op)) !== facts(change.targets)) {
    throw new ChangeError(
      'conflict',
      `The connection "${change.connectionId}" was edited and now points to a different account or endpoint than this change was made for. Nothing was written.`,
    )
  }
}

function record(
  resolved: Resolved,
  target: { driver: StorageDriver; bucket: string; actor: Actor; undoOf?: string },
): Change {
  const { driver, bucket, actor, undoOf } = target
  const { op, title, notes, keepsVersions } = resolved
  const risks = assessRisks(op, { driver, keepsVersions })
  const now = new Date().toISOString()
  const change: Change = {
    id: `chg_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
    createdAt: now,
    updatedAt: now,
    actor,
    connectionId: driver.id,
    provider: driver.provider,
    bucket,
    title: visible(title),
    op,
    targets: targetsOf(driver.id, op),
    notes: notes.map(visible),
    risks: risks.map((r) => ({ ...r, message: visible(r.message) })),
    needsConfirm: actor !== 'human' || risks.length > 0,
    status: 'pending',
    diff: visibleLines(describeOp(op)),
    ...(op.kind === 'config'
      ? {
          terraformHcl: renderTerraform({
            provider: driver.provider,
            bucket,
            section: op.section,
            value: op.after as ConfigValues[typeof op.section],
          }),
        }
      : {}),
    ...(undoOf ? { undoOf } : {}),
  }
  insertChange(change)
  changeEvents.emit('change', change)
  return change
}

export async function proposeChange(req: {
  connectionId?: string
  bucket: string
  intent: Intent
  actor: Actor
  signal?: AbortSignal
}): Promise<Change> {
  const bucket = req.bucket.trim()
  if (!bucket) throw new ChangeError('invalid', 'A bucket is required.')
  const driver = getDriver(req.connectionId)
  const resolved = await resolveIntent(req.intent, {
    driver,
    bucket,
    connect: getDriver,
    signal: req.signal,
  })
  return record(resolved, { driver, bucket, actor: req.actor })
}

/**
 * Apply a pending change. `confirmed` must only ever be set from a person's explicit approval of this
 * exact change. With `background`, resolves as soon as a long-running job has started.
 */
export async function applyChange(
  id: string,
  opts: { confirmed: boolean; body?: PutBody; background?: boolean },
): Promise<Change> {
  const proposed = getChange(id)
  if (!proposed) throw new ChangeError('not_found', `Change "${id}" not found.`)
  if (proposed.needsConfirm && !opts.confirmed) {
    throw new ChangeError('confirm_required', 'This change needs a person to confirm it.')
  }
  if (proposed.op.kind === 'put' && !opts.body) {
    throw new ChangeError('invalid', 'This change needs the object content.')
  }
  let change = claimChange(id)
  const publish = (next: Change) => {
    change = saveChange(next)
    // saveChange never stores a share link; this in-memory copy is how the caller receives it.
    changeEvents.emit('change', change)
    return change
  }

  const execute = async (onJob?: (job: TransferJob) => void) => {
    try {
      assertSameTarget(change)
      return await executeChange(change, {
        driver: getDriver(change.connectionId),
        bucket: change.bucket,
        connect: getDriver,
        body: opts.body,
        onJob: (job) => {
          publish({ ...change, jobId: job.id })
          onJob?.(job)
        },
      })
    } catch (err) {
      const conflict = err instanceof ChangeError && err.code === 'conflict'
      return {
        status: conflict ? ('conflict' as const) : ('failed' as const),
        receipt: {
          finishedAt: new Date().toISOString(),
          itemsTotal: 1,
          itemsDone: 0,
          problems: [],
          problemsTotal: 0,
          error: describeError(err),
        },
      }
    }
  }
  const run = async (onJob?: (job: TransferJob) => void): Promise<Change> => {
    const { status, receipt } = await execute(onJob)
    let done: Change
    try {
      done = publish({ ...change, status, receipt })
    } catch (err) {
      throw new Error(
        `The result (${status}, ${receipt.itemsDone} of ${receipt.itemsTotal} written) could not be saved: ${describeError(err)}`,
      )
    }
    // After a partial undo the rest can still be undone.
    if (done.undoOf && status === 'applied') {
      const original = getChange(done.undoOf)
      if (original) publishOriginal({ ...original, undoneBy: done.id })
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

/** Why this change cannot be undone, or undefined if it can. */
export function undoBlocker(change: Change): string | undefined {
  if (change.status !== 'applied' && change.status !== 'partial') return 'It was not applied.'
  if (change.undoneBy) return 'It has already been undone.'
  const { op, receipt } = change
  if (op.kind === 'config') {
    if (receipt?.verified === 'verified' && receipt.observedVersion) return undefined
    return 'Reading it back did not show what was written, so undoing could discard something else.'
  }
  if (op.kind === 'tags') return undefined
  if (op.kind === 'delete') {
    return receipt?.deleted?.some((d) => d.deleteMarkerVersionId)
      ? undefined
      : 'The objects were deleted permanently.'
  }
  return 'This kind of change has no automatic undo.'
}

/** Propose the reverse of an applied change. Refused if someone has changed the target since. */
export async function proposeUndo(id: string, actor: Actor): Promise<Change> {
  const original = getChange(id)
  if (!original) throw new ChangeError('not_found', `Change "${id}" not found.`)
  const blocker = undoBlocker(original)
  if (blocker) throw new ChangeError('state', `This change cannot be undone: ${blocker}`)
  assertSameTarget(original, true)
  const driver = getDriver(original.connectionId)
  const { op, bucket, receipt } = original
  const target = { driver, bucket, actor, undoOf: original.id }
  const title = `Undo: ${original.title}`

  if (op.kind === 'config') {
    const gov = await driver.getBucketGovernance(bucket)
    const now = sectionFrom(gov, op.section)
    if (sectionVersion(op.section, now) !== receipt!.observedVersion) {
      throw new ChangeError(
        'conflict',
        `The ${op.section} of "${bucket}" was changed again after this. Undoing would discard that, so edit it by hand.`,
      )
    }
    const back = configOp(op.section, now, op.before as ConfigValues[typeof op.section])
    return record(
      { title, op: back, notes: [], keepsVersions: gov.versioning === 'Enabled' },
      target,
    )
  }
  const intent: Intent =
    op.kind === 'tags'
      ? { type: 'tags', key: op.key, tags: op.before, baseTags: op.after }
      : {
          type: 'undelete',
          keys: receipt!.deleted!.flatMap((d) => (d.deleteMarkerVersionId ? [d.key] : [])),
        }
  const ownMarkers = new Map(
    receipt?.deleted?.flatMap((d) =>
      d.deleteMarkerVersionId ? [[d.key, d.deleteMarkerVersionId] as const] : [],
    ),
  )
  const resolved = await resolveIntent(intent, { driver, bucket, connect: getDriver, ownMarkers })
  return record({ ...resolved, title }, target)
}

/** What an API caller, the agent or an MCP client sees. Long item lists are cut unless `full`. */
export function changeView(change: Change, full = false) {
  const op = { ...change.op } as ChangeOp & { items?: unknown[]; uploads?: unknown[] }
  let itemsTotal: number | undefined
  for (const field of ['items', 'uploads'] as const) {
    const list = op[field]
    if (!list) continue
    itemsTotal = list.length
    if (!full && list.length > 50) (op as Record<string, unknown>)[field] = list.slice(0, 50)
  }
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
