/** Carries out a frozen ChangeOp. The only module allowed to call a driver's write methods. */
import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { classifyStorageError, isNotFound } from '../drivers/errors.js'
import type {
  ObjectStat,
  ObjectVersion,
  StorageDriver,
  WritePrecondition,
} from '../drivers/types.js'
import { matchesWritten, sectionFrom, sectionVersion, writeSection } from './config.js'
import { ChangeError } from './errors.js'
import { eachLimit, jobs, type TransferJob } from './jobs.js'
import { assertNoSuchBucket, describeError } from './resolve.js'
import { statOrNull, versionsOf } from './select.js'
import type { ChangeReceipt, ChangeStatus, CopyItem, SingleOp } from './types.js'

const PARALLEL_WRITES = 6
/** What the store does by itself, without the bytes passing through here. */
const PARALLEL_REQUESTS = 16
/** From so many objects on, a delete takes long enough to show progress and a way to stop it. */
const LONG = 200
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
 * Returns the ETag of what was written.
 */
async function writeObject(
  at: { driver: StorageDriver; bucket: string; key: string; before: ObjectStat | null },
  write: () => Promise<unknown>,
  ours: (now: ObjectStat) => boolean,
): Promise<string | undefined> {
  try {
    return ((await write()) as { etag?: string } | undefined)?.etag
  } catch (err) {
    const kind = classifyStorageError(err)
    if (err instanceof ChangeError || kind === 'forbidden' || kind === 'not_found') throw err
    const now = await statOrNull(at.driver, at.bucket, at.key).catch(() => undefined)
    if (now === undefined) {
      throw new Error(`${describeError(err)} It is unknown whether it was written.`)
    }
    if (now && ours(now)) return now.etag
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

/** A running job, for work that takes time. */
interface Watch {
  job: TransferJob
  signal: AbortSignal
}
const BATCH = 1000

/** What a person stopped says so, unless everything was done already. */
function stopped(out: Outcome, tally: Tally, signal?: AbortSignal): Outcome {
  if (!signal?.aborted) return out
  if (out.status !== 'applied') {
    out.receipt.error = `Cancelled: ${tally.done} of ${tally.total} were written.`
  }
  return { ...out, cancelled: true }
}

async function applyDelete(
  op: Extract<SingleOp, { kind: 'delete' }>,
  { driver, bucket }: ApplyContext,
  watch?: Watch,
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
  const deleted: NonNullable<ChangeReceipt['deleted']> = []
  // Each batch is checked right before it goes, so that the last one is not judged by old facts.
  for (let i = 0; i < op.items.length && !watch?.signal.aborted; i += BATCH) {
    await deleteBatch(op.items.slice(i, i + BATCH), op, { driver, bucket }, tally, deleted)
    if (watch) jobs.progress(watch.job, { itemsDone: tally.done })
  }
  return stopped(tally.outcome({ deleted }), tally, watch?.signal)
}

async function deleteBatch(
  items: Extract<SingleOp, { kind: 'delete' }>['items'],
  op: Extract<SingleOp, { kind: 'delete' }>,
  { driver, bucket }: Pick<ApplyContext, 'driver' | 'bucket'>,
  tally: Tally,
  deleted: NonNullable<ChangeReceipt['deleted']>,
): Promise<void> {
  const ready: typeof items = []
  await eachLimit(items, PARALLEL_REQUESTS, async (item) => {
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
  if (ready.length > 0) {
    const requested = ready.map((i) => ({
      key: i.key,
      versionId: i.versionId,
      ...(!i.versionId && i.etag ? { ifMatch: i.etag } : {}),
    }))
    const res = await driver.deleteObjects(bucket, requested)
    tally.done += res.deleted
    for (const i of res.items) {
      // Without versioning Enabled the marker replaces the last version, so nothing can be restored.
      const marker = i.deleteMarkerVersionId === 'null' ? undefined : i.deleteMarkerVersionId
      deleted.push({ key: i.key, deleteMarkerVersionId: marker })
    }
    const versions = new Set(ready.filter((i) => i.versionId).map((i) => i.key))
    for (const e of res.errors) {
      const explicitRefusal =
        /precondition|access\s*denied|forbidden/i.test(e.message) ||
        classifyStorageError(new Error(e.message)) === 'forbidden'
      // A lost answer looks like a failure, so check. Exact versions and explicit refusals are left as reported.
      const gone =
        !versions.has(e.key) &&
        !explicitRefusal &&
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
}

async function applyUndelete(
  op: Extract<SingleOp, { kind: 'undelete' }>,
  { driver, bucket }: ApplyContext,
  watch?: Watch,
): Promise<Outcome> {
  const tally = new Tally(op.items.length)
  for (let at = 0; at < op.items.length && !watch?.signal.aborted; at += BATCH) {
    const batch = op.items.slice(at, at + BATCH)
    const versions = await versionsOf(
      driver,
      bucket,
      batch.map((i) => i.key),
    )
    await eachLimit(batch, PARALLEL_REQUESTS, (item) =>
      guard(tally, item.key, () =>
        undeleteOne(item, versions.get(item.key) ?? [], { driver, bucket }),
      ),
    )
    if (watch) jobs.progress(watch.job, { itemsDone: tally.done })
  }
  return stopped(tally.outcome(), tally, watch?.signal)
}

/** Deleting a version is permanent, so each one is proved again to be a delete marker. */
async function undeleteOne(
  item: { key: string; markerVersionIds: string[] },
  versions: ObjectVersion[],
  { driver, bucket }: Pick<ApplyContext, 'driver' | 'bucket'>,
): Promise<void> {
  const markers = new Set(versions.flatMap((v) => (v.isDeleteMarker ? [v.versionId] : [])))
  const latest = versions.find((v) => v.isLatest)?.versionId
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
  skipAclCheck = false,
): Promise<void> {
  // The proposal says that this cannot always be seen.
  if (!skipAclCheck) {
    const acl = await from.driver.getObjectAcl(from.bucket, from.key).catch(() => null)
    if (acl) {
      tally.warn(
        'Some objects have access settings (ACL) of their own. The copies do not have them and follow their new bucket.',
      )
    }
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
  /** Of the original, when it is to be kept. */
  acl?: string,
  /** Pre-read source stat and ACL check flag when called from moveOne. */
  known?: { source: ObjectStat; skipAclCheck?: boolean },
): Promise<string | undefined> {
  const dest = connect(op.destConnectionId)
  const source = known?.source ?? (await statOrNull(driver, bucket, item.key))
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
        ...(acl ? { acl } : {}),
      })
    const written = await writeObject(at, copy, ours)
    await warnOfLoss(source, { driver, bucket, key: item.key }, at, tally, known?.skipAclCheck)
    return written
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
    const written = await writeObject(at, put, ours)
    await warnOfLoss(source, { driver, bucket, key: item.key }, at, tally, known?.skipAclCheck)
    return written
  } finally {
    signal.removeEventListener('abort', stop)
    stream.destroy()
  }
}

/**
 * Copies, looks at the copy, and only then deletes the original. Whatever goes wrong before that
 * leaves the original where it was, and each object is either moved or not.
 */
async function moveOne(
  item: CopyItem,
  op: Extract<SingleOp, { kind: 'move' }>,
  ctx: ApplyContext,
  tally: Tally,
  signal: AbortSignal,
  moved: NonNullable<ChangeReceipt['moved']>,
): Promise<void> {
  const { driver, bucket } = ctx
  const dest = ctx.connect(op.destConnectionId)
  const sameBucket = dest.id === driver.id && op.destBucket === bucket
  const source = await statOrNull(driver, bucket, item.key)
  if (!source || source.etag !== item.etag) throw new ChangeError('conflict', SOURCE_CHANGED)
  const acl = await driver.getObjectAcl(bucket, item.key).catch(() => undefined)
  const kept = 'It stays where it is.'
  if (acl === 'custom' || (acl && !sameBucket)) {
    throw new ChangeError(
      'unsupported',
      `It has access settings (ACL) of its own, which a move would lose. ${kept}`,
    )
  }
  if (acl === undefined) {
    tally.warn(
      'The access settings (ACL) of some objects could not be read. If they had their own, those are now reset.',
    )
  }
  const other = dest.id !== driver.id
  const lost = Object.keys(source.native ?? {}).some((k) => /^(expires|websiteredirect)/i.test(k))
  if (other && (source.tagsUnreadable || lost)) {
    throw new ChangeError(
      'unsupported',
      source.tagsUnreadable
        ? `Its tags could not be read, so a move would lose them. ${kept}`
        : `Its expiry date or website redirect cannot be copied, so a move would lose them. ${kept}`,
    )
  }
  const own = new Tally(1)
  const written = await copyOne(
    item,
    { ...op, kind: 'copy', skipped: 0 },
    ctx,
    own,
    signal,
    sameBucket ? (acl ?? undefined) : undefined,
    { source, skipAclCheck: true },
  )
  const copy = await statOrNull(dest, op.destBucket, item.destKey)
  const kms = (o: ObjectStat) => (o.native as { SSEKMSKeyId?: string } | undefined)?.SSEKMSKeyId
  // Only then are both ETags sums of the content.
  const plain = (o: ObjectStat) => o.native && !kms(o) && isMd5(o.etag)
  const why = !copy
    ? 'The copy could not be found afterwards.'
    : copy.size !== source.size ||
        (plain(copy) && plain(source) && copy.etag !== source.etag) ||
        (written && copy.etag && copy.etag !== written)
      ? 'The copy does not look like the original.'
      : kms(source) && !kms(copy)
        ? 'The original is encrypted with a KMS key and the copy is not.'
        : undefined
  if (why) throw new Error(`${why} The original was not deleted, so both are there.`)
  const now = await statOrNull(driver, bucket, item.key)
  if (!now) {
    throw new ChangeError(
      'conflict',
      'The original disappeared while it was copied. The copy was left at the destination.',
    )
  }
  if (now.etag !== source.etag) {
    throw new ChangeError(
      'conflict',
      'It was changed while it was copied. The original was not deleted, so both are there.',
    )
  }
  let deleteErr: string | undefined
  try {
    const res = await driver.deleteObjects(bucket, [
      { key: item.key, ...(source.etag ? { ifMatch: source.etag } : {}) },
    ])
    deleteErr = res.errors[0]?.message
  } catch (err) {
    deleteErr = describeError(err)
  }
  if (deleteErr) {
    const explicitRefusal =
      /precondition|access\s*denied|forbidden/i.test(deleteErr) ||
      classifyStorageError(new Error(deleteErr)) === 'forbidden'
    // A lost answer looks like a failure, so look unless explicitly refused.
    const gone =
      !explicitRefusal &&
      (await statOrNull(driver, bucket, item.key).catch(() => undefined)) === null
    if (!gone) {
      throw new Error(
        `It was copied, but the original could not be deleted, so both are there: ${deleteErr}`,
      )
    }
  }
  moved.push({ key: item.destKey, etag: copy!.etag })
}

async function applyBatch<T extends { key: string; size: number }>(
  items: T[],
  job: TransferJob,
  signal: AbortSignal,
  one: (item: T, tally: Tally) => Promise<void>,
  parallel = PARALLEL_WRITES,
  tally = new Tally(items.length),
): Promise<Outcome> {
  await eachLimit(items, parallel, async (item) => {
    if (signal.aborted) return
    const before = tally.done
    await guard(tally, item.key, () => one(item, tally))
    if (tally.done > before) {
      jobs.progress(job, { itemsDone: tally.done, bytesDone: job.bytesDone + item.size })
    }
  })
  return stopped(tally.outcome(), tally, signal)
}

/** Runs `work` as a visible job whose final state always matches the receipt. */
async function asJob(
  ctx: ApplyContext,
  init: Parameters<typeof jobs.start>[0],
  work: (job: TransferJob, signal: AbortSignal) => Promise<Outcome>,
): Promise<Outcome> {
  const { job, signal } = jobs.start(init)
  try {
    ctx.onJob?.(job)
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
    source: kind === 'copy' || kind === 'move' ? `${driver.id}/${bucket}` : undefined,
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
    case 'undelete': {
      const run = (watch?: Watch) =>
        op.kind === 'delete' ? applyDelete(op, ctx, watch) : applyUndelete(op, ctx, watch)
      if (op.items.length < LONG) return run()
      const kind = op.kind === 'delete' ? 'delete' : 'restore'
      const init = job(kind, `${driver.id}/${bucket}`, [])
      return asJob(ctx, { ...init, itemsTotal: op.items.length }, (j, signal) =>
        run({ job: j, signal }),
      )
    }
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
        applyBatch(op.items, j, signal, async (item, tally) => {
          await copyOne(item, op, ctx, tally, signal)
        }),
      )
    }
    case 'move': {
      const init = job('move', `${op.destConnectionId}/${op.destBucket}`, op.items)
      const moved: NonNullable<ChangeReceipt['moved']> = []
      const parallel = op.destConnectionId === driver.id ? PARALLEL_REQUESTS : PARALLEL_WRITES
      const files = op.items.filter((i) => !i.key.endsWith('/'))
      const folders = op.items.filter((i) => i.key.endsWith('/'))
      return asJob(ctx, init, async (j, signal) => {
        const tally = new Tally(op.items.length)
        if (files.length > 0) {
          await applyBatch(
            files,
            j,
            signal,
            (item, t) => moveOne(item, op, ctx, t, signal, moved),
            parallel,
            tally,
          )
        }
        // Folder markers move only after all child objects finish, never in parallel with children.
        if (folders.length > 0 && !signal.aborted) {
          await applyBatch(
            folders,
            j,
            signal,
            (item, t) => moveOne(item, op, ctx, t, signal, moved),
            parallel,
            tally,
          )
        }
        const out = stopped(tally.outcome(), tally, signal)
        return { ...out, receipt: { ...out.receipt, moved } }
      })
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

const isMd5 = (etag?: string) => Boolean(etag && /^[0-9a-f]{32}$/i.test(etag))

const sorted = (tags: Record<string, string>) =>
  Object.entries(tags).sort(([a], [b]) => (a < b ? -1 : 1))
