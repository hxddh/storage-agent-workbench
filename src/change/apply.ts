/** Carries out a frozen ChangeOp. The only module allowed to call a driver's write methods. */
import { Readable, Transform } from 'node:stream'
import { classifyStorageError } from '../drivers/errors.js'
import type { ObjectStat, StorageDriver, WritePrecondition } from '../drivers/types.js'
import { matchesWritten, sectionFrom, sectionVersion, writeSection } from './config.js'
import { ChangeError } from './errors.js'
import { eachLimit, jobs, type TransferJob } from './jobs.js'
import { describeError, statOrNull } from './resolve.js'
import type { Change, ChangeOp, ChangeReceipt, ChangeStatus, CopyItem } from './types.js'

const PARALLEL_WRITES = 6
const MAX_REPORTED_PROBLEMS = 200
const VERIFY_DELAYS_MS = [0, 300, 1000, 2500]

export interface PutBody {
  data: Buffer | Readable
  length?: number
  maxBytes: number
}

export interface ApplyContext {
  driver: StorageDriver
  bucket: string
  connect: (connectionId: string) => StorageDriver
  body?: PutBody
  /** Called with the running job, for progress and cancellation. */
  onJob?: (job: TransferJob) => void
}

type Outcome = { status: ChangeStatus; receipt: ChangeReceipt }

class Tally {
  done = 0
  readonly problems: ChangeReceipt['problems'] = []
  problemsTotal = 0
  readonly warnings: string[] = []
  constructor(readonly total: number) {}

  problem(key: string, reason: 'conflict' | 'error', message: string): void {
    this.problemsTotal++
    if (this.problems.length < MAX_REPORTED_PROBLEMS) this.problems.push({ key, reason, message })
  }

  outcome(extra: Partial<ChangeReceipt> = {}): Outcome {
    const status: ChangeStatus =
      this.done === this.total && this.problemsTotal === 0
        ? 'applied'
        : this.done > 0
          ? 'partial'
          : this.problems.length > 0 && this.problems.every((p) => p.reason === 'conflict')
            ? 'conflict'
            : 'failed'
    return {
      status,
      receipt: {
        finishedAt: new Date().toISOString(),
        itemsTotal: this.total,
        itemsDone: this.done,
        problems: this.problems,
        problemsTotal: this.problemsTotal,
        ...(this.warnings.length > 0 ? { warnings: this.warnings } : {}),
        ...(status === 'applied' ? {} : { error: this.problems[0]?.message }),
        ...extra,
      },
    }
  }
}

const isPrecondition = (err: unknown) => {
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } }
  return (
    e?.name === 'PreconditionFailed' ||
    e?.code === 'PreconditionFailed' ||
    e?.$metadata?.httpStatusCode === 412
  )
}

const CHANGED = 'It changed after this was proposed, so it was left alone.'

async function guard(tally: Tally, key: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    tally.done++
  } catch (err) {
    if ((err instanceof ChangeError && err.code === 'conflict') || isPrecondition(err)) {
      tally.problem(key, 'conflict', err instanceof ChangeError ? err.message : CHANGED)
    } else tally.problem(key, 'error', describeError(err))
  }
}

/** Is the destination still what the approver saw? Returns the server-side condition to send along. */
async function checkDestination(
  driver: StorageDriver,
  bucket: string,
  key: string,
  destEtag: string | null,
): Promise<{ condition: WritePrecondition; current: ObjectStat | null }> {
  const current = await statOrNull(driver, bucket, key)
  if (destEtag === null ? current !== null : (current?.etag ?? '') !== destEtag || !current) {
    throw new ChangeError('conflict', CHANGED)
  }
  if (!driver.conditionalWrites) return { condition: {}, current }
  return {
    condition: destEtag === null ? { ifNoneMatch: '*' } : destEtag ? { ifMatch: destEtag } : {},
    current,
  }
}

async function applyConfig(
  op: Extract<ChangeOp, { kind: 'config' }>,
  ctx: ApplyContext,
): Promise<Outcome> {
  const { driver, bucket } = ctx
  const now = sectionFrom(await driver.getBucketGovernance(bucket), op.section)
  if (sectionVersion(op.section, now) !== op.beforeVersion) {
    throw new ChangeError(
      'conflict',
      `The ${op.section} of "${bucket}" changed after this was proposed. Nothing was written; propose it again.`,
    )
  }
  let writeError: unknown
  try {
    await writeSection(driver, bucket, op.section, op.after as never)
  } catch (err) {
    // A timeout or a 5xx does not say whether the write happened, so look before reporting failure.
    const kind = classifyStorageError(err)
    if (kind !== 'network' && kind !== 'other' && kind !== 'throttled') throw err
    writeError = err
  }

  const base = { finishedAt: '', itemsTotal: 1, itemsDone: 1, problems: [], problemsTotal: 0 }
  let receipt: ChangeReceipt = { ...base, verified: 'unreadable' }
  // Bucket settings can take a moment to become visible, so look more than once before judging.
  for (const delay of VERIFY_DELAYS_MS) {
    if (delay) await new Promise((r) => setTimeout(r, delay))
    try {
      const seen = sectionFrom(await driver.getBucketGovernance(bucket), op.section)
      const ok = matchesWritten(op.section, op.after as never, seen as never)
      receipt = {
        ...base,
        verified: ok ? 'verified' : 'mismatch',
        observed: seen,
        observedVersion: sectionVersion(op.section, seen),
      }
      if (ok) break
    } catch {
      // Keep the last thing we actually saw.
    }
  }
  if (writeError && receipt.verified !== 'verified') {
    const unknown =
      receipt.verified === 'unreadable' ? ' It is unknown whether it took effect.' : ''
    throw new Error(`${describeError(writeError)}${unknown}`)
  }
  if (receipt.verified === 'mismatch') {
    receipt.warnings = [
      'The write was accepted, but reading it back shows something different. Check it.',
    ]
  } else if (receipt.verified === 'unreadable') {
    receipt.warnings = ['The write was accepted, but it could not be read back to confirm.']
  }
  return { status: 'applied', receipt: { ...receipt, finishedAt: new Date().toISOString() } }
}

async function applyDelete(
  op: Extract<ChangeOp, { kind: 'delete' }>,
  { driver, bucket }: ApplyContext,
): Promise<Outcome> {
  const tally = new Tally(op.items.length)
  const ready: typeof op.items = []
  await eachLimit(op.items, 12, async (item) => {
    // An explicit version never changes, so only current objects need the check.
    if (item.versionId) return void ready.push(item)
    try {
      const stat = await statOrNull(driver, bucket, item.key)
      if (!stat) tally.problem(item.key, 'conflict', 'It no longer exists.')
      else if ((stat.etag ?? '') !== (item.etag ?? '')) tally.problem(item.key, 'conflict', CHANGED)
      else ready.push(item)
    } catch (err) {
      tally.problem(item.key, 'error', describeError(err))
    }
  })
  const deleted: NonNullable<ChangeReceipt['deleted']> = []
  if (ready.length > 0) {
    const res = await driver.deleteObjects(
      bucket,
      ready.map((i) => ({
        key: i.key,
        versionId: i.versionId,
        ...(driver.conditionalWrites && !i.versionId && i.etag ? { ifMatch: i.etag } : {}),
      })),
    )
    tally.done = res.deleted
    for (const i of res.items)
      deleted.push({ key: i.key, deleteMarkerVersionId: i.deleteMarkerVersionId })
    for (const e of res.errors) {
      tally.problem(e.key, /precondition/i.test(e.message) ? 'conflict' : 'error', e.message)
    }
  }
  return tally.outcome({ deleted })
}

async function applyUndelete(
  op: Extract<ChangeOp, { kind: 'undelete' }>,
  { driver, bucket }: ApplyContext,
): Promise<Outcome> {
  const tally = new Tally(op.items.length)
  await eachLimit(op.items, PARALLEL_WRITES, (item) =>
    guard(tally, item.key, async () => {
      // Deleting a version is permanent, so prove again that each one is a delete marker.
      const markers = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await driver.listObjectVersions(bucket, { prefix: item.key, cursor })
        for (const v of page.versions) {
          if (v.key === item.key && v.isDeleteMarker) markers.add(v.versionId)
        }
        cursor =
          page.truncated && !page.versions.some((v) => v.key > item.key)
            ? page.nextCursor
            : undefined
      } while (cursor)
      if (!item.markerVersionIds.every((id) => markers.has(id)))
        throw new ChangeError('conflict', CHANGED)
      const res = await driver.deleteObjects(
        bucket,
        item.markerVersionIds.map((versionId) => ({ key: item.key, versionId })),
      )
      if (res.errors[0]) throw new Error(res.errors[0].message)
      if (!(await statOrNull(driver, bucket, item.key))) {
        throw new Error('The delete markers were removed, but the object is still not visible.')
      }
    }),
  )
  return tally.outcome()
}

function limitBody(body: PutBody, onBytes: (total: number) => void): Buffer | Readable {
  if (!(body.data instanceof Readable)) return body.data
  let total = 0
  const source = body.data
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      total += chunk.byteLength
      if (total > body.maxBytes) {
        done(
          new ChangeError(
            'invalid',
            `The upload is larger than the limit of ${body.maxBytes} bytes.`,
          ),
        )
        return
      }
      onBytes(total)
      done(null, chunk)
    },
    flush(done) {
      const short = body.length !== undefined && total !== body.length
      done(
        short ? new Error(`Upload ended early: ${total} of ${body.length} bytes arrived.`) : null,
      )
    },
  })
  counter.on('error', () => source.unpipe(counter))
  source.on('error', (err) => counter.destroy(err))
  source.on('aborted', () =>
    counter.destroy(new Error('The upload was interrupted by the sender.')),
  )
  return source.pipe(counter)
}

async function applyPut(
  op: Extract<ChangeOp, { kind: 'put' }>,
  ctx: ApplyContext,
  job: TransferJob,
  signal: AbortSignal,
): Promise<Outcome> {
  const { driver, bucket, body } = ctx
  if (!body) throw new ChangeError('invalid', 'This change needs the object content.')
  if ((body.length ?? 0) > body.maxBytes) {
    throw new ChangeError(
      'invalid',
      `The upload is larger than the limit of ${body.maxBytes} bytes.`,
    )
  }
  const { condition, current } = await checkDestination(driver, bucket, op.key, op.destEtag)
  if (op.preserve && current?.tagsUnreadable) {
    throw new ChangeError(
      'unreadable',
      'The current tags could not be read, so saving would drop them.',
    )
  }
  const keep = op.preserve && current
  const stream = limitBody(body, (bytes) => jobs.progress(job, { bytesDone: bytes }))
  try {
    await driver.putObject(bucket, op.key, stream, {
      ...condition,
      signal,
      contentLength: body.length,
      contentType: keep ? current.contentType : op.contentType,
      storageClass: keep ? current.storageClass : op.storageClass,
      ...(keep
        ? {
            cacheControl: current.cacheControl,
            contentEncoding: current.contentEncoding,
            contentDisposition: current.contentDisposition,
            contentLanguage: current.contentLanguage,
            metadata: current.metadata,
            tags: current.tags,
          }
        : {}),
      onProgress: (loaded) => jobs.progress(job, { bytesDone: Math.max(job.bytesDone, loaded) }),
    })
  } finally {
    if (stream instanceof Readable && !stream.destroyed) stream.destroy()
  }
  const written = await statOrNull(driver, bucket, op.key).catch(() => undefined)
  const tally = new Tally(1)
  tally.done = 1
  if (written === undefined)
    tally.warnings.push('Uploaded, but it could not be read back to confirm.')
  else if (!written || (body.length !== undefined && written.size !== body.length)) {
    tally.done = 0
    tally.problem(op.key, 'error', 'The uploaded object does not have the expected size. Check it.')
  }
  jobs.progress(job, { itemsDone: tally.done })
  return tally.outcome()
}

async function copyOne(
  item: CopyItem,
  op: Extract<ChangeOp, { kind: 'copy' }>,
  { driver, bucket, connect }: ApplyContext,
  tally: Tally,
  signal: AbortSignal,
): Promise<void> {
  const dest = connect(op.destConnectionId)
  const source = await statOrNull(driver, bucket, item.key)
  if (!source || (item.etag && source.etag !== item.etag)) {
    throw new ChangeError(
      'conflict',
      'The source object changed or was deleted after this was proposed.',
    )
  }
  const { condition } = await checkDestination(dest, op.destBucket, item.destKey, item.destEtag)
  if (dest.id === driver.id) {
    await driver.copyObject(bucket, item.key, op.destBucket, item.destKey, {
      ...condition,
      sourceIfMatch: source.etag,
      storageClass: op.storageClass,
    })
    return
  }
  if (source.tagsUnreadable)
    tally.warnings.push(`${item.key}: tags could not be read and were not copied.`)
  const { stream } = await driver.getObjectStream(bucket, item.key)
  // The read can fail before the writer attaches; the writer reports it, this only stops a crash.
  stream.on('error', () => {})
  const stop = () => stream.destroy(new Error('Cancelled by user'))
  signal.addEventListener('abort', stop, { once: true })
  try {
    await dest.putObject(op.destBucket, item.destKey, stream, {
      ...condition,
      signal,
      contentLength: source.size,
      contentType: source.contentType,
      cacheControl: source.cacheControl,
      contentEncoding: source.contentEncoding,
      contentDisposition: source.contentDisposition,
      contentLanguage: source.contentLanguage,
      metadata: source.metadata,
      tags: source.tags,
      storageClass: op.storageClass,
    })
  } finally {
    signal.removeEventListener('abort', stop)
    stream.destroy()
  }
}

async function applyBatch<T extends { key: string; size: number }>(
  items: T[],
  job: TransferJob,
  signal: AbortSignal,
  one: (item: T, tally: Tally) => Promise<void>,
): Promise<Outcome> {
  const tally = new Tally(items.length)
  await eachLimit(items, PARALLEL_WRITES, async (item) => {
    if (signal.aborted) return
    const before = tally.done
    await guard(tally, item.key, () => one(item, tally))
    if (tally.done > before) {
      jobs.progress(job, { itemsDone: tally.done, bytesDone: job.bytesDone + item.size })
    }
  })
  const out = tally.outcome()
  if (signal.aborted) {
    out.receipt.error = `Cancelled: ${tally.done} of ${tally.total} were written.`
  }
  return out
}

/** Runs `work` as a visible job whose final state always matches the receipt. */
async function asJob(
  ctx: ApplyContext,
  init: Parameters<typeof jobs.start>[0],
  work: (job: TransferJob, signal: AbortSignal) => Promise<Outcome>,
): Promise<Outcome> {
  const { job, signal } = jobs.start(init)
  ctx.onJob?.(job)
  try {
    const out = await work(job, signal)
    const status = signal.aborted
      ? 'cancelled'
      : out.status === 'applied'
        ? 'completed'
        : out.status === 'partial'
          ? 'partial'
          : 'failed'
    jobs.finish(job, status, out.receipt.error)
    return out
  } catch (err) {
    jobs.finish(job, signal.aborted ? 'cancelled' : 'failed', describeError(err))
    throw err
  }
}

export async function executeChange(change: Change, ctx: ApplyContext): Promise<Outcome> {
  const { op } = change
  const { driver, bucket } = ctx
  const single = async (
    write: () => Promise<Partial<ChangeReceipt> | undefined>,
  ): Promise<Outcome> => {
    const extra = await write()
    const tally = new Tally(1)
    tally.done = 1
    return tally.outcome(extra)
  }
  const job = (kind: TransferJob['kind'], destination: string, items: Array<{ size: number }>) => ({
    kind,
    changeId: change.id,
    title: change.title,
    source: kind === 'copy' ? `${driver.id}/${bucket}` : undefined,
    destination,
    itemsTotal: items.length,
    itemsDone: 0,
    bytesTotal: items.reduce((sum, i) => sum + i.size, 0),
    bytesDone: 0,
  })

  switch (op.kind) {
    case 'config':
      return applyConfig(op, ctx)
    case 'delete':
      return applyDelete(op, ctx)
    case 'undelete':
      return applyUndelete(op, ctx)
    case 'abort_multiparts': {
      const tally = new Tally(op.uploads.length)
      await eachLimit(op.uploads, PARALLEL_WRITES, (u) =>
        guard(tally, u.key, () => driver.abortMultipartUpload(bucket, u.key, u.uploadId)),
      )
      return tally.outcome()
    }
    case 'copy': {
      const init = job('copy', `${op.destConnectionId}/${op.destBucket}`, op.items)
      return asJob(ctx, { ...init, skipped: op.skipped }, (j, signal) =>
        applyBatch(op.items, j, signal, (item, tally) => copyOne(item, op, ctx, tally, signal)),
      )
    }
    case 'storage_class':
      return asJob(ctx, job('storage-class', `${driver.id}/${bucket}`, op.items), (j, signal) =>
        applyBatch(op.items, j, signal, async (item) => {
          const { condition } = await checkDestination(driver, bucket, item.key, item.etag ?? '')
          await driver.copyObject(bucket, item.key, bucket, item.key, {
            ...condition,
            sourceIfMatch: item.etag,
            storageClass: op.storageClass,
          })
        }),
      )
    case 'put':
      return asJob(
        ctx,
        job('upload', `${driver.id}/${bucket}/${op.key}`, [{ size: op.size ?? 0 }]),
        (j, signal) => applyPut(op, ctx, j, signal),
      )
    case 'tags':
      return single(async () => {
        const stat = await driver.statObject(bucket, op.key)
        if (
          stat.tagsUnreadable ||
          JSON.stringify(sorted(stat.tags)) !== JSON.stringify(sorted(op.before))
        ) {
          throw new ChangeError(
            'conflict',
            `The tags of "${op.key}" changed after this was proposed.`,
          )
        }
        await driver.setObjectTags(bucket, op.key, op.after)
        return undefined
      })
    case 'folder':
      return single(async () => {
        const { condition } = await checkDestination(driver, bucket, op.prefix, null)
        await driver.putObject(bucket, op.prefix, Buffer.alloc(0), {
          ...condition,
          contentType: 'application/x-directory',
        })
        return undefined
      })
    case 'create_bucket':
      return single(async () => {
        await driver.createBucket!(bucket)
        return undefined
      })
    case 'share':
      return single(async () => ({
        shareUrl: await driver.getPresignedUrl(bucket, op.key, op.expiresInSec, op.method),
      }))
  }
}

const sorted = (tags: Record<string, string>) =>
  Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : 1))
