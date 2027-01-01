/** Carries out a frozen ChangeOp. The only module allowed to call a driver's write methods. */
import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { classifyStorageError, isNotFound } from '../drivers/errors.js'
import type { ObjectStat, StorageDriver, WritePrecondition } from '../drivers/types.js'
import { matchesWritten, sectionFrom, sectionVersion, writeSection } from './config.js'
import { ChangeError } from './errors.js'
import { eachLimit, jobs, type TransferJob } from './jobs.js'
import { assertNoSuchBucket, describeError, statOrNull } from './resolve.js'
import type { ChangeReceipt, ChangeStatus, CopyItem, SingleOp } from './types.js'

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

export type Outcome = {
  status: ChangeStatus
  receipt: ChangeReceipt
  /** A person asked to stop. Everything in flight was still finished. */
  cancelled?: boolean
}

class Tally {
  done = 0
  readonly problems: ChangeReceipt['problems'] = []
  problemsTotal = 0
  readonly warnings: string[] = []
  constructor(readonly total: number) {}

  /** The same fact about many objects is said once. */
  warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message)
  }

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

const CHANGED = 'It changed after this was proposed, so it was left alone.'

async function guard(tally: Tally, key: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    tally.done++
  } catch (err) {
    if (
      (err instanceof ChangeError && err.code === 'conflict') ||
      classifyStorageError(err) === 'precondition'
    ) {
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
  return {
    condition: destEtag === null ? { ifNoneMatch: '*' } : destEtag ? { ifMatch: destEtag } : {},
    current,
  }
}

/**
 * Runs one object write. A lost answer, or a retry the SDK made after one, looks like a failure or a
 * conflict although the object was stored, so look before saying so. `ours` proves it is our write.
 */
async function writeObject(
  at: { driver: StorageDriver; bucket: string; key: string; before: ObjectStat | null },
  write: () => Promise<unknown>,
  ours: (now: ObjectStat) => boolean,
): Promise<void> {
  try {
    await write()
  } catch (err) {
    const kind = classifyStorageError(err)
    if (err instanceof ChangeError || kind === 'forbidden' || kind === 'not_found') throw err
    const now = await statOrNull(at.driver, at.bucket, at.key).catch(() => undefined)
    if (now === undefined) {
      throw new Error(`${describeError(err)} It is unknown whether it was written.`)
    }
    if (now && ours(now)) return
    const same =
      now?.etag === at.before?.etag &&
      now?.lastModified === at.before?.lastModified &&
      now?.storageClass === at.before?.storageClass
    if (same) throw err
    if (kind === 'precondition') throw new ChangeError('conflict', CHANGED)
    throw new Error(
      `${describeError(err)} The object is now different from before, but it is unknown whether this change did that. Check it.`,
    )
  }
}

/** A rewrite resets the object's own ACL, so it is sent again, or the rewrite is refused. */
async function ownAcl(
  driver: StorageDriver,
  bucket: string,
  key: string,
  tally: Tally,
): Promise<string | undefined> {
  let acl: string | null
  try {
    acl = await driver.getObjectAcl(bucket, key)
  } catch {
    tally.warn(
      'The access settings (ACL) of some objects could not be read. If they had their own, those are now reset.',
    )
    return undefined
  }
  if (acl === 'custom') {
    throw new ChangeError(
      'unsupported',
      "It grants access to specific accounts, which rewriting it would remove. Use the provider's own tool.",
    )
  }
  return acl ?? undefined
}

async function applyConfig(
  op: Extract<SingleOp, { kind: 'config' }>,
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

/** The delete marker that hides a key now, if it can be found. */
async function latestMarker(
  driver: StorageDriver,
  bucket: string,
  key: string,
): Promise<string | undefined> {
  const page = await driver
    .listObjectVersions(bucket, { prefix: key, maxKeys: 100 })
    .catch(() => null)
  return page?.versions.find((v) => v.key === key && v.isLatest && v.isDeleteMarker)?.versionId
}

async function applyDelete(
  op: Extract<SingleOp, { kind: 'delete' }>,
  { driver, bucket }: ApplyContext,
): Promise<Outcome> {
  // The person confirmed a delete that can be undone. Without versions it would be permanent.
  if (
    op.versioned &&
    op.items.some((i) => !i.versionId) &&
    (await driver.getVersioning(bucket)) !== 'Enabled'
  ) {
    throw new ChangeError(
      'conflict',
      'The bucket no longer keeps versions, so this delete could not be undone. Nothing was deleted. Propose it again.',
    )
  }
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
    const requested = ready.map((i) => ({
      key: i.key,
      versionId: i.versionId,
      ...(!i.versionId && i.etag ? { ifMatch: i.etag } : {}),
    }))
    const res = await driver.deleteObjects(bucket, requested)
    tally.done = res.deleted
    for (const i of res.items) {
      // Without versioning Enabled the marker replaces the last version, so nothing can be restored.
      const marker = i.deleteMarkerVersionId === 'null' ? undefined : i.deleteMarkerVersionId
      deleted.push({ key: i.key, deleteMarkerVersionId: marker })
    }
    const versions = new Set(ready.filter((i) => i.versionId).map((i) => i.key))
    for (const e of res.errors) {
      // A lost answer looks like a failure, so check. Exact versions are left as reported.
      const gone =
        !versions.has(e.key) &&
        (await statOrNull(driver, bucket, e.key).catch(() => undefined)) === null
      if (gone) {
        tally.done++
        const marker = op.versioned ? await latestMarker(driver, bucket, e.key) : undefined
        if (op.versioned && !marker) {
          tally.warn(
            'The answer to some deletes was lost, so they cannot be undone from here. Look under deleted objects to restore them.',
          )
        }
        deleted.push({ key: e.key, deleteMarkerVersionId: marker })
        continue
      }
      tally.problem(e.key, /precondition/i.test(e.message) ? 'conflict' : 'error', e.message)
    }
  }
  return tally.outcome({ deleted })
}

async function applyUndelete(
  op: Extract<SingleOp, { kind: 'undelete' }>,
  { driver, bucket }: ApplyContext,
): Promise<Outcome> {
  const tally = new Tally(op.items.length)
  await eachLimit(op.items, PARALLEL_WRITES, (item) =>
    guard(tally, item.key, async () => {
      // Deleting a version is permanent, so prove again that each one is a delete marker.
      const markers = new Set<string>()
      let latest: string | undefined
      let cursor: string | undefined
      do {
        const page = await driver.listObjectVersions(bucket, { prefix: item.key, cursor })
        for (const v of page.versions) {
          if (v.key !== item.key) continue
          if (v.isDeleteMarker) markers.add(v.versionId)
          if (v.isLatest) latest = v.versionId
        }
        cursor =
          page.truncated && !page.versions.some((v) => v.key !== item.key)
            ? page.nextCursor
            : undefined
      } while (cursor)
      if (
        !item.markerVersionIds.every((id) => markers.has(id)) ||
        !item.markerVersionIds.includes(latest ?? '')
      )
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

function limitBody(
  body: PutBody,
  onBytes: (total: number) => void,
  onMd5: (hex: string) => void,
): Buffer | Readable {
  const md5 = createHash('md5')
  if (!(body.data instanceof Readable)) {
    onMd5(md5.update(body.data).digest('hex'))
    return body.data
  }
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
      md5.update(chunk)
      onBytes(total)
      done(null, chunk)
    },
    flush(done) {
      const short = body.length !== undefined && total !== body.length
      if (!short) onMd5(md5.digest('hex'))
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
  op: Extract<SingleOp, { kind: 'put' }>,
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
  const tally = new Tally(1)
  const acl = keep ? await ownAcl(driver, bucket, op.key, tally) : undefined
  let md5: string | undefined
  const stream = limitBody(
    body,
    (bytes) => jobs.progress(job, { bytesDone: bytes }),
    (hex) => {
      md5 = hex
    },
  )
  try {
    const put = () =>
      driver.putObject(bucket, op.key, stream, {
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
              native: current.native,
              acl,
            }
          : {}),
        onProgress: (loaded) => jobs.progress(job, { bytesDone: Math.max(job.bytesDone, loaded) }),
      })
    await writeObject({ driver, bucket, key: op.key, before: current }, put, (now) => {
      if (md5 === undefined) return false
      const etag = now.etag?.toLowerCase()
      if (etag === md5) return true
      // An upload in parts has another kind of ETag. It was not there a moment ago, so a new object
      // in parts with exactly this size is the one whose answer was lost.
      const fresh = etag !== current?.etag?.toLowerCase()
      return fresh && /-\d+$/.test(etag ?? '') && now.size === body.length
    })
  } finally {
    if (stream instanceof Readable && !stream.destroyed) stream.destroy()
  }
  const written = await statOrNull(driver, bucket, op.key).catch(() => undefined)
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

const SOURCE_CHANGED = 'The source object changed or was deleted after this was proposed.'

interface ObjectAt {
  driver: StorageDriver
  bucket: string
  key: string
}

/**
 * A copy does not take along who may read the object, nor a KMS key. Passing the access on could
 * open the new place without anyone having agreed, so it is said instead. In a plan that stops the
 * step that deletes the original.
 */
async function warnOfLoss(
  source: ObjectStat,
  from: ObjectAt,
  to: ObjectAt,
  tally: Tally,
): Promise<void> {
  // The proposal says that this cannot always be seen.
  const acl = await from.driver.getObjectAcl(from.bucket, from.key).catch(() => null)
  if (acl) {
    tally.warn(
      'Some objects have access settings (ACL) of their own. The copies do not have them and follow their new bucket.',
    )
  }
  const keyOf = (o: ObjectStat | null) => (o?.native as { SSEKMSKeyId?: string })?.SSEKMSKeyId
  if (keyOf(source)) {
    const copy = await to.driver.statObject(to.bucket, to.key).catch(() => null)
    if (!keyOf(copy)) {
      tally.warn('Some objects are encrypted with a KMS key. The copies are not.')
    }
  }
}

async function copyOne(
  item: CopyItem,
  op: Extract<SingleOp, { kind: 'copy' }>,
  { driver, bucket, connect }: ApplyContext,
  tally: Tally,
  signal: AbortSignal,
): Promise<void> {
  const dest = connect(op.destConnectionId)
  const source = await statOrNull(driver, bucket, item.key)
  if (!source || (item.etag && source.etag !== item.etag)) {
    throw new ChangeError('conflict', SOURCE_CHANGED)
  }
  const { condition, current } = await checkDestination(
    dest,
    op.destBucket,
    item.destKey,
    item.destEtag,
  )
  const at = { driver: dest, bucket: op.destBucket, key: item.destKey, before: current }
  const ours = (now: ObjectStat) => now.size === source.size && now.etag === source.etag
  // Left out, the copy would become the default class. S3 names that default only by omission.
  const storageClass =
    op.storageClass ??
    (dest.provider === driver.provider && source.storageClass !== 'STANDARD'
      ? source.storageClass
      : undefined)
  if (dest.id === driver.id) {
    const copy = () =>
      driver.copyObject(bucket, item.key, op.destBucket, item.destKey, {
        ...condition,
        sourceIfMatch: source.etag,
        storageClass,
      })
    await writeObject(at, copy, ours)
    return warnOfLoss(source, { driver, bucket, key: item.key }, at, tally)
  }
  if (source.tagsUnreadable) tally.warn(`${item.key}: tags could not be read and were not copied.`)
  if (Object.keys(source.native ?? {}).some((k) => /^(expires|websiteredirect)/i.test(k))) {
    tally.warn(
      'The expiry date or website redirect of some objects was not copied: another connection may not support it.',
    )
  }
  const { stream, etag } = await driver.getObjectStream(bucket, item.key)
  // The read can fail before the writer attaches; the writer reports it, this only stops a crash.
  stream.on('error', () => {})
  if (etag !== source.etag) {
    stream.destroy()
    throw new ChangeError('conflict', SOURCE_CHANGED)
  }
  const stop = () => stream.destroy(new Error('Cancelled by user'))
  signal.addEventListener('abort', stop, { once: true })
  try {
    const put = () =>
      dest.putObject(op.destBucket, item.destKey, stream, {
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
        storageClass,
      })
    await writeObject(at, put, ours)
    await warnOfLoss(source, { driver, bucket, key: item.key }, at, tally)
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
  if (!signal.aborted) return out
  if (out.status !== 'applied') {
    out.receipt.error = `Cancelled: ${tally.done} of ${tally.total} were written.`
  }
  return { ...out, cancelled: true }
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
    const status =
      out.status === 'applied'
        ? 'completed'
        : signal.aborted
          ? 'cancelled'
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

/**
 * For a write without an ETag to prove it: after a failure that does not say whether the write
 * happened, look, and only report failure when it did not.
 */
async function orSeen(write: () => Promise<unknown>, seen: () => Promise<boolean>): Promise<void> {
  try {
    await write()
  } catch (err) {
    const kind = classifyStorageError(err)
    if (err instanceof ChangeError || kind === 'forbidden') throw err
    const there = await seen().catch(() => undefined)
    if (there) return
    throw there === undefined
      ? new Error(`${describeError(err)} It is unknown whether it was written.`)
      : err
  }
}

/** Carries out one change, or one step of a plan. */
export async function executeOp(
  change: { id: string; title: string; op: SingleOp },
  ctx: ApplyContext,
): Promise<Outcome> {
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
        guard(tally, u.key, () =>
          driver.abortMultipartUpload(bucket, u.key, u.uploadId).catch(async (err) => {
            // Already gone, or the answer to an abort that worked was lost: ask again to find out.
            if (isNotFound(err)) return
            const again = await driver.abortMultipartUpload(bucket, u.key, u.uploadId).then(
              () => true,
              (e) => isNotFound(e),
            )
            if (!again) throw err
          }),
        ),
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
        applyBatch(op.items, j, signal, async (item, tally) => {
          const { condition, current } = await checkDestination(
            driver,
            bucket,
            item.key,
            item.etag ?? '',
          )
          const acl = await ownAcl(driver, bucket, item.key, tally)
          const rewrite = () =>
            driver.copyObject(bucket, item.key, bucket, item.key, {
              ...condition,
              sourceIfMatch: item.etag,
              storageClass: op.storageClass,
              acl,
            })
          await writeObject(
            { driver, bucket, key: item.key, before: current },
            rewrite,
            (now) =>
              now.size === item.size &&
              now.storageClass?.toUpperCase() === op.storageClass.toUpperCase(),
          )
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
        await orSeen(
          () => driver.setObjectTags(bucket, op.key, op.after),
          async () => {
            const now = await driver.statObject(bucket, op.key)
            if (now.tagsUnreadable) throw new Error('unreadable')
            return JSON.stringify(sorted(now.tags)) === JSON.stringify(sorted(op.after))
          },
        )
        return undefined
      })
    case 'folder':
      return single(async () => {
        const { condition } = await checkDestination(driver, bucket, op.prefix, null)
        await orSeen(
          () =>
            driver.putObject(bucket, op.prefix, Buffer.alloc(0), {
              ...condition,
              contentType: 'application/x-directory',
            }),
          async () => (await statOrNull(driver, bucket, op.prefix)) !== null,
        )
        return undefined
      })
    case 'create_bucket':
      return single(async () => {
        // us-east-1 answers a repeated CreateBucket with success and resets the bucket's ACL.
        await assertNoSuchBucket(driver, bucket)
        await orSeen(
          () => driver.createBucket!(bucket),
          // Only a bucket of this account counts: the name can belong to someone else.
          async () => (await driver.listBuckets()).some((b) => b.name === bucket),
        )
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
