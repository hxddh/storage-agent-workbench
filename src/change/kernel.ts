/**
 * The only way anything is written to cloud storage:
 *   propose (read, freeze, assess) -> confirm -> apply (re-check, write, read back) -> receipt.
 * Undo is just another change, so it gets the same checks.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { getDriver } from '../drivers/registry.js'
import type { StorageDriver } from '../drivers/types.js'
import { renderTerraform } from '../engine/hcl.js'
import { executeChange, type PutBody } from './apply.js'
import { sectionFrom, sectionVersion } from './config.js'
import { unifiedDiff } from './diff.js'
import { ChangeError } from './errors.js'
import type { TransferJob } from './jobs.js'
import { configOp, describeError, type Resolved, resolveIntent } from './resolve.js'
import { assessRisks } from './risk.js'
import { claimChange, getChange, insertChange, rejectPending, saveChange } from './store.js'
import type { Actor, Change, ChangeOp, ConfigValues, Intent } from './types.js'

/** Emits `change` with every new or updated Change made by this process. */
export const changeEvents = new EventEmitter()

const DIFF_LINES = 300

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
            ? op.items.map((i) => `${i.destEtag === null ? '+' : '~'} ${i.destKey}`)
            : op.items.map((i) => `~ ${i.key} -> ${op.storageClass}`)
  const shown = lines.slice(0, DIFF_LINES)
  if (lines.length > shown.length) {
    shown.push(`… and ${lines.length - shown.length} more; open the change to see every item.`)
  }
  return shown.join('\n')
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
    title,
    op,
    notes,
    risks,
    needsConfirm: actor !== 'human' || risks.length > 0,
    status: 'pending',
    diff: describeOp(op),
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

  const run = async (onJob?: (job: TransferJob) => void): Promise<Change> => {
    try {
      const { status, receipt } = await executeChange(change, {
        driver: getDriver(change.connectionId),
        bucket: change.bucket,
        connect: getDriver,
        body: opts.body,
        onJob: (job) => {
          publish({ ...change, jobId: job.id })
          onJob?.(job)
        },
      })
      const done = publish({ ...change, status, receipt })
      if (done.undoOf && (status === 'applied' || status === 'partial')) {
        const original = getChange(done.undoOf)
        if (original) publishOriginal({ ...original, undoneBy: done.id })
      }
      return done
    } catch (err) {
      const conflict = err instanceof ChangeError && err.code === 'conflict'
      return publish({
        ...change,
        status: conflict ? 'conflict' : 'failed',
        receipt: {
          finishedAt: new Date().toISOString(),
          itemsTotal: 1,
          itemsDone: 0,
          problems: [],
          problemsTotal: 0,
          error: describeError(err),
        },
      })
    }
  }

  if (!opts.background) return run()
  return new Promise((resolve) => {
    run(() => resolve(change)).then(resolve)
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
    return receipt?.observedVersion ? undefined : 'What was written could not be read back.'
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
  const resolved = await resolveIntent(intent, { driver, bucket, connect: getDriver })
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
