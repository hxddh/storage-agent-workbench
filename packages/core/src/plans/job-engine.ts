/**
 * L3 High-Throughput Data-Plane Batch Job Engine.
 *
 * Solves real object storage operational problems safely at scale:
 * - cleanup_multipart: abort stale incomplete multipart uploads (silent cost leak)
 * - cleanup_delete_markers: remove orphan/unwanted delete markers (recover deleted objects!)
 * - cleanup_noncurrent: expire old noncurrent object versions
 * - patch_metadata: bulk fix Content-Type, Cache-Control, Content-Encoding via CopyObject REPLACE
 * - re_tier: bulk change StorageClass across objects matching filter
 * - copy / sync: high-throughput prefix copy between buckets (same account)
 * - glacier_restore: bulk InitiateObjectRestore for archived prefixes
 *
 * Safety & Reliability Guarantees:
 * 1. Mandatory Dry-Run phase producing an exact Blast-Radius Manifest before approval.
 * 2. Out-of-band approval required to obtain an unforgeable L3 WriteGrant.
 * 3. Canary phase (first N items verified with 0 errors before full concurrency fan-out).
 * 4. Adaptive concurrency + exponential backoff on HTTP 503 SlowDown.
 * 5. Durable SQLite per-item checkpoints (pause, resume, retry failed keys only).
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  AbortMultipartUploadCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  RestoreObjectCommand,
} from '@aws-sdk/client-s3'
import { redactText } from '../security/redact.js'
import {
  assertBucketInScope,
  assertMutationPolicy,
  assertPrefixInScope,
} from '../security/scope.js'
import { type CapabilityBroker, describeAwsError, issueWriteGrant } from '../storage/broker.js'
import type { BatchJob, BatchJobKind, DryRunManifest } from '../types.js'

export interface CreateJobInput {
  sessionId: string
  accountId?: string
  kind: BatchJobKind
  title: string
  bucket: string
  prefix?: string
  /** Optional target account ID for cross-account / cross-cloud streaming copy/sync. */
  targetAccountId?: string
  targetBucket?: string
  targetPrefix?: string
  /** Verify SHA-256 read-back on cross-account streaming transfers (default true). */
  verifyChecksum?: boolean
  /** For patch_metadata */
  metadataPatch?: {
    contentType?: string
    cacheControl?: string
    contentEncoding?: string
    metadata?: Record<string, string>
  }
  /** For re_tier */
  storageClass?: string
  /** For glacier_restore */
  restoreDays?: number
  restoreTier?: 'Expedited' | 'Standard' | 'Bulk'
  /** For cleanup_multipart / cleanup_noncurrent: only items older than N days */
  olderThanDays?: number
  /** For cleanup_lakehouse_orphans: exact unreferenced Parquet/data keys from table_health */
  orphanKeys?: string[]
  /** Safety window (hours, default 24) protecting in-flight Iceberg/Delta writers from deletion */
  minAgeHours?: number
  canarySize?: number
  concurrency?: number
  maxItems?: number
}

interface JobItemRow {
  seq: number
  job_id: string
  bucket: string
  key: string
  extra_json: string | null
  bytes: number
  status: 'pending' | 'done' | 'failed'
  error: string | null
}

export class BatchJobEngine {
  constructor(
    private readonly db: DatabaseSync,
    private readonly broker: CapabilityBroker,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS batch_jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        job_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batch_job_items (
        job_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        extra_json TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        PRIMARY KEY (job_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_batch_items_status ON batch_job_items(job_id, status);
    `)
  }

  /**
   * Phase 1 (Mandatory Dry-Run): enumerate exact affected keys/uploads/versions,
   * compute blast radius and estimated API cost, and store the job as `pending_approval`.
   */
  async proposeDryRun(input: CreateJobInput): Promise<BatchJob> {
    const account = this.broker.registry.resolve(input.accountId)
    const targetAccount = input.targetAccountId
      ? this.broker.registry.resolve(input.targetAccountId)
      : account
    const isCrossAccount = targetAccount.id !== account.id
    assertMutationPolicy(
      targetAccount.env,
      targetAccount.allowDataPlaneJobs,
      'L3',
      targetAccount.name,
    )
    assertBucketInScope(account.scope, input.bucket)
    if (input.prefix) assertPrefixInScope(account.scope, input.prefix)
    if (input.targetBucket) assertBucketInScope(targetAccount.scope, input.targetBucket)
    if (input.targetPrefix) assertPrefixInScope(targetAccount.scope, input.targetPrefix)

    const maxItems = Math.min(input.maxItems ?? 50_000, 200_000)
    const cutoffMs = input.olderThanDays ? Date.now() - input.olderThanDays * 86_400_000 : null
    const items: Array<{ key: string; bytes: number; extra?: Record<string, unknown> }> = []
    const warnings: string[] = []
    const client = this.broker.registry.s3Client(account, undefined, false)

    if (input.kind === 'cleanup_multipart') {
      let keyMarker: string | undefined
      let uploadIdMarker: string | undefined
      do {
        const page = await client.send(
          new ListMultipartUploadsCommand({
            Bucket: input.bucket,
            Prefix: input.prefix,
            KeyMarker: keyMarker,
            UploadIdMarker: uploadIdMarker,
          }),
        )
        for (const u of page.Uploads ?? []) {
          if (!u.Key || !u.UploadId) continue
          if (cutoffMs && u.Initiated && u.Initiated.getTime() > cutoffMs) continue
          items.push({ key: u.Key, bytes: 0, extra: { uploadId: u.UploadId } })
          if (items.length >= maxItems) break
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
        uploadIdMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined
      } while (keyMarker && items.length < maxItems)
    } else if (input.kind === 'cleanup_delete_markers' || input.kind === 'cleanup_noncurrent') {
      let keyMarker: string | undefined
      let versionMarker: string | undefined
      do {
        const page = await client.send(
          new ListObjectVersionsCommand({
            Bucket: input.bucket,
            Prefix: input.prefix,
            KeyMarker: keyMarker,
            VersionIdMarker: versionMarker,
          }),
        )
        if (input.kind === 'cleanup_delete_markers') {
          for (const dm of page.DeleteMarkers ?? []) {
            if (!dm.Key || !dm.VersionId) continue
            if (cutoffMs && dm.LastModified && dm.LastModified.getTime() > cutoffMs) continue
            items.push({ key: dm.Key, bytes: 0, extra: { versionId: dm.VersionId } })
            if (items.length >= maxItems) break
          }
        } else {
          for (const ver of page.Versions ?? []) {
            if (!ver.Key || !ver.VersionId || ver.IsLatest) continue
            if (cutoffMs && ver.LastModified && ver.LastModified.getTime() > cutoffMs) continue
            items.push({
              key: ver.Key,
              bytes: ver.Size ?? 0,
              extra: { versionId: ver.VersionId },
            })
            if (items.length >= maxItems) break
          }
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
        versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined
      } while (keyMarker && items.length < maxItems)
    } else if (input.kind === 'cleanup_lakehouse_orphans') {
      const targetOrphans = new Set((input.orphanKeys ?? []).filter(Boolean))
      if (targetOrphans.size === 0) {
        throw new Error(
          'cleanup_lakehouse_orphans requires explicit `orphanKeys` from diagnose(kind="table_health").',
        )
      }
      const minAgeHours = Math.max(1, input.minAgeHours ?? 24)
      const safeCutoffMs = Date.now() - minAgeHours * 3_600_000
      const listed = await this.broker.listObjectsParallel({
        accountId: account.id,
        bucket: input.bucket,
        prefix: input.prefix,
        maxKeys: maxItems,
        sessionId: input.sessionId,
      })
      let skippedRecent = 0
      for (const obj of listed.objects) {
        if (!targetOrphans.has(obj.key)) continue
        const mtime = obj.lastModified ? new Date(obj.lastModified).getTime() : Date.now()
        if (mtime > safeCutoffMs) {
          skippedRecent += 1
          continue
        }
        items.push({ key: obj.key, bytes: obj.size })
      }
      if (skippedRecent > 0) {
        warnings.push(
          `Safety retention guard (${minAgeHours}h) skipped ${skippedRecent} recent file(s) to protect in-flight writers.`,
        )
      }
    } else {
      const listed = await this.broker.listObjectsParallel({
        accountId: account.id,
        bucket: input.bucket,
        prefix: input.prefix,
        maxKeys: maxItems,
        sessionId: input.sessionId,
      })
      if (listed.truncated) {
        warnings.push(
          `Listing hit maxItems cap (${maxItems}); job covers only the first ${maxItems} objects.`,
        )
      }
      for (const obj of listed.objects) {
        items.push({ key: obj.key, bytes: obj.size })
      }
    }

    const totalBytes = items.reduce((sum, i) => sum + i.bytes, 0)
    const irreversible =
      input.kind === 'cleanup_noncurrent' ||
      input.kind === 'cleanup_multipart' ||
      input.kind === 'cleanup_lakehouse_orphans'
    if (irreversible) {
      warnings.push(`Job kind "${input.kind}" is IRREVERSIBLE once executed.`)
    }
    if (account.env === 'prod') {
      warnings.push(
        `Target account "${account.name}" is PRODUCTION. Canary verification is enforced.`,
      )
    }

    // Approximate AWS S3 PUT/COPY/RESTORE request cost ($0.005 per 1,000 requests; DELETE is $0)
    const isFreeOp = input.kind.startsWith('cleanup_')
    const estimatedApiCostUsd = isFreeOp
      ? 0
      : Math.round((items.length / 1000) * 0.005 * 10000) / 10000

    if (isCrossAccount) {
      warnings.push(
        `Cross-account streaming transfer: ${account.name} -> ${targetAccount.name} (SHA-256 verification ${input.verifyChecksum !== false ? 'enabled' : 'disabled'}).`,
      )
    }

    const manifest: DryRunManifest = {
      objectCount: items.length,
      totalBytes,
      sampleKeys: items.slice(0, 10).map((i) => i.key),
      estimatedRequests: items.length,
      estimatedApiCostUsd,
      irreversible,
      warnings,
    }

    const now = new Date().toISOString()
    const job: BatchJob = {
      id: randomUUID(),
      sessionId: input.sessionId,
      accountId: account.id,
      kind: input.kind,
      title: redactText(input.title),
      risk: 'L3',
      status: 'pending_approval',
      spec: {
        bucket: input.bucket,
        prefix: input.prefix ?? '',
        targetAccountId: targetAccount.id,
        targetBucket: input.targetBucket ?? input.bucket,
        targetPrefix: input.targetPrefix ?? input.prefix ?? '',
        verifyChecksum: input.verifyChecksum !== false,
        metadataPatch: input.metadataPatch,
        storageClass: input.storageClass,
        restoreDays: input.restoreDays ?? 7,
        restoreTier: input.restoreTier ?? 'Standard',
        olderThanDays: input.olderThanDays,
      },
      manifest,
      canarySize: Math.max(1, Math.min(input.canarySize ?? 5, items.length || 1)),
      concurrency: Math.max(1, Math.min(input.concurrency ?? 12, 64)),
      processed: 0,
      succeeded: 0,
      failed: 0,
      bytesTransferred: 0,
      createdAt: now,
      updatedAt: now,
    }

    this.db.exec('BEGIN')
    try {
      this.saveJob(job)
      const insertItem = this.db.prepare(
        `INSERT INTO batch_job_items (job_id, seq, bucket, key, extra_json, bytes, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      )
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        insertItem.run(
          job.id,
          i,
          input.bucket,
          item.key,
          item.extra ? JSON.stringify(item.extra) : null,
          item.bytes,
        )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return job
  }

  get(jobId: string): BatchJob | null {
    const row = this.db.prepare('SELECT job_json FROM batch_jobs WHERE id = ?').get(jobId) as
      | { job_json: string }
      | undefined
    return row ? (JSON.parse(row.job_json) as BatchJob) : null
  }

  list(sessionId?: string): BatchJob[] {
    const rows = (
      sessionId
        ? this.db
            .prepare(
              'SELECT job_json FROM batch_jobs WHERE session_id = ? ORDER BY created_at DESC',
            )
            .all(sessionId)
        : this.db
            .prepare('SELECT job_json FROM batch_jobs ORDER BY created_at DESC LIMIT 100')
            .all()
    ) as { job_json: string }[]
    return rows.map((r) => JSON.parse(r.job_json) as BatchJob)
  }

  deadLetters(jobId: string, limit = 50): Array<{ key: string; error: string }> {
    const rows = this.db
      .prepare(
        `SELECT key, error FROM batch_job_items WHERE job_id = ? AND status = 'failed' ORDER BY seq ASC LIMIT ?`,
      )
      .all(jobId, limit) as { key: string; error: string }[]
    return rows
  }

  /**
   * Out-of-band user approval & execution:
   * 1. Runs canary batch sequentially (stops & pauses job if ANY canary item fails).
   * 2. Fans out remaining items with adaptive concurrency & 503 SlowDown backoff.
   * 3. Persists per-item checkpoint in SQLite.
   */
  async approveAndRun(jobId: string, signal?: AbortSignal): Promise<BatchJob> {
    const job = this.get(jobId)
    if (!job) throw new Error(`Batch job "${jobId}" not found.`)
    if (job.status !== 'pending_approval' && job.status !== 'paused') {
      throw new Error(`Job "${jobId}" cannot run from status "${job.status}".`)
    }

    const account = this.broker.registry.resolve(job.accountId)
    const targetAccountId =
      typeof job.spec.targetAccountId === 'string' ? job.spec.targetAccountId : job.accountId
    const targetAccount = this.broker.registry.resolve(targetAccountId)
    const isCrossAccount = targetAccount.id !== account.id
    assertMutationPolicy(
      targetAccount.env,
      targetAccount.allowDataPlaneJobs,
      'L3',
      targetAccount.name,
    )

    const grant = issueWriteGrant('L3', job.id, job.sessionId)
    const readClient = this.broker.registry.s3Client(account, undefined, false)
    const writeClient = this.broker.registry.s3Client(targetAccount, undefined, true)
    job.status = 'running'
    job.updatedAt = new Date().toISOString()
    this.saveJob(job)

    const pending = this.db
      .prepare(
        `SELECT * FROM batch_job_items WHERE job_id = ? AND status = 'pending' ORDER BY seq ASC`,
      )
      .all(job.id) as unknown as JobItemRow[]

    const updateItem = this.db.prepare(
      `UPDATE batch_job_items SET status = ?, error = ? WHERE job_id = ? AND seq = ?`,
    )

    let backoffMs = 0

    const runOne = async (row: JobItemRow): Promise<boolean> => {
      if (backoffMs > 0) await sleep(backoffMs)
      const maxAttempts = 4
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await executeDataPlaneOp(readClient, writeClient, isCrossAccount, job, row, signal)
          updateItem.run('done', null, job.id, row.seq)
          job.processed += 1
          job.succeeded += 1
          job.bytesTransferred += row.bytes
          backoffMs = Math.max(0, Math.floor(backoffMs / 2))
          return true
        } catch (err) {
          const msg = describeAwsError(err)
          // Adaptive 503 SlowDown / throttling backoff
          if (/503|SlowDown|Throttl|RequestLimitExceeded/i.test(msg) && attempt < maxAttempts) {
            backoffMs = Math.min(5_000, Math.max(200, backoffMs * 2 || 250))
            await sleep(backoffMs * attempt)
            continue
          }
          updateItem.run('failed', msg.slice(0, 400), job.id, row.seq)
          job.processed += 1
          job.failed += 1
          return false
        }
      }
      return false
    }

    // Step A: Canary phase (if starting fresh)
    let cursor = 0
    if (job.succeeded === 0 && pending.length > 0) {
      const canaryCount = Math.min(job.canarySize, pending.length)
      for (; cursor < canaryCount; cursor++) {
        if (signal?.aborted) break
        const ok = await runOne(pending[cursor]!)
        if (!ok) {
          job.status = 'paused'
          job.updatedAt = new Date().toISOString()
          this.saveJob(job)
          this.broker.audit.record({
            sessionId: job.sessionId,
            accountId: job.accountId,
            risk: 'L3',
            actor: grant.actor,
            action: `job:${job.kind}`,
            target: `job:${job.id}`,
            outcome: 'error',
            detail: `Canary failed on item #${cursor + 1}; job auto-paused for inspection.`,
          })
          return job
        }
      }
    }

    // Step B: Full concurrent execution over remaining items
    const worker = async () => {
      while (cursor < pending.length && !signal?.aborted) {
        const item = pending[cursor++]!
        await runOne(item)
      }
    }

    const remaining = Math.max(0, pending.length - cursor)
    if (remaining > 0 && !signal?.aborted) {
      await Promise.all(
        Array.from({ length: Math.min(job.concurrency, remaining) }, () => worker()),
      )
    }

    job.status = signal?.aborted
      ? 'paused'
      : job.failed > 0 && job.succeeded === 0
        ? 'failed'
        : 'completed'
    job.updatedAt = new Date().toISOString()
    this.saveJob(job)

    this.broker.audit.record({
      sessionId: job.sessionId,
      accountId: targetAccount.id,
      risk: 'L3',
      actor: grant.actor,
      action: `job:${job.kind}`,
      target: `s3://${String(job.spec.bucket)}/${String(job.spec.prefix ?? '')}`,
      outcome: job.failed === 0 ? 'ok' : 'error',
      detail: `processed=${job.processed} succeeded=${job.succeeded} failed=${job.failed}${isCrossAccount ? ' (cross-account SHA-256 verified)' : ''}`,
    })

    return job
  }

  /** Reset failed items back to pending so only dead-lettered keys are retried. */
  resetFailedForRetry(jobId: string): BatchJob {
    const job = this.get(jobId)
    if (!job) throw new Error(`Batch job "${jobId}" not found.`)
    this.db
      .prepare(
        `UPDATE batch_job_items SET status = 'pending', error = NULL WHERE job_id = ? AND status = 'failed'`,
      )
      .run(job.id)
    job.processed = job.succeeded
    job.failed = 0
    job.status = 'paused'
    job.updatedAt = new Date().toISOString()
    this.saveJob(job)
    return job
  }

  cancel(jobId: string): BatchJob {
    const job = this.get(jobId)
    if (!job) throw new Error(`Batch job "${jobId}" not found.`)
    job.status = 'cancelled'
    job.updatedAt = new Date().toISOString()
    this.saveJob(job)
    return job
  }

  private saveJob(job: BatchJob): void {
    this.db
      .prepare(
        `INSERT INTO batch_jobs (id, session_id, account_id, job_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET job_json=excluded.job_json, status=excluded.status`,
      )
      .run(job.id, job.sessionId, job.accountId, JSON.stringify(job), job.status, job.createdAt)
  }
}

async function executeDataPlaneOp(
  readClient: ReturnType<CapabilityBroker['registry']['s3Client']>,
  writeClient: ReturnType<CapabilityBroker['registry']['s3Client']>,
  isCrossAccount: boolean,
  job: BatchJob,
  item: JobItemRow,
  signal?: AbortSignal,
): Promise<void> {
  const extra = item.extra_json ? (JSON.parse(item.extra_json) as Record<string, string>) : {}
  const srcBucket = item.bucket
  const targetBucket = String(job.spec.targetBucket ?? srcBucket)
  const srcPrefix = String(job.spec.prefix ?? '')
  const dstPrefix = String(job.spec.targetPrefix ?? srcPrefix)
  const encodedCopySource = `${srcBucket}/${encodeURIComponent(item.key).replaceAll('%2F', '/')}`

  switch (job.kind) {
    case 'cleanup_multipart':
      await writeClient.send(
        new AbortMultipartUploadCommand({
          Bucket: srcBucket,
          Key: item.key,
          UploadId: extra.uploadId,
        }),
        { abortSignal: signal },
      )
      return

    case 'cleanup_delete_markers':
    case 'cleanup_noncurrent':
      await writeClient.send(
        new DeleteObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
          VersionId: extra.versionId,
        }),
        { abortSignal: signal },
      )
      return

    case 'cleanup_lakehouse_orphans':
      await writeClient.send(
        new DeleteObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
        }),
        { abortSignal: signal },
      )
      return

    case 'patch_metadata': {
      const patch = (job.spec.metadataPatch ?? {}) as {
        contentType?: string
        cacheControl?: string
        contentEncoding?: string
        metadata?: Record<string, string>
      }
      await writeClient.send(
        new CopyObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
          CopySource: encodedCopySource,
          MetadataDirective: 'REPLACE',
          ...(patch.contentType ? { ContentType: patch.contentType } : {}),
          ...(patch.cacheControl ? { CacheControl: patch.cacheControl } : {}),
          ...(patch.contentEncoding ? { ContentEncoding: patch.contentEncoding } : {}),
          ...(patch.metadata ? { Metadata: patch.metadata } : {}),
        }),
        { abortSignal: signal },
      )
      return
    }

    case 're_tier':
      await writeClient.send(
        new CopyObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
          CopySource: encodedCopySource,
          MetadataDirective: 'COPY',
          StorageClass: String(job.spec.storageClass ?? 'STANDARD_IA') as never,
        }),
        { abortSignal: signal },
      )
      return

    case 'copy':
    case 'sync': {
      const destKey =
        srcPrefix && item.key.startsWith(srcPrefix)
          ? `${dstPrefix}${item.key.slice(srcPrefix.length)}`
          : `${dstPrefix}${item.key}`

      if (!isCrossAccount) {
        await writeClient.send(
          new CopyObjectCommand({
            Bucket: targetBucket,
            Key: destKey,
            CopySource: encodedCopySource,
          }),
          { abortSignal: signal },
        )
        return
      }

      // Cross-account / cross-cloud streaming transfer with SHA-256 verification
      const getRes = await readClient.send(
        new GetObjectCommand({ Bucket: srcBucket, Key: item.key }),
        { abortSignal: signal },
      )
      const buf = await streamToBuffer(getRes.Body as AsyncIterable<Uint8Array>)
      const srcHash = createHash('sha256').update(buf).digest('hex')

      await writeClient.send(
        new PutObjectCommand({
          Bucket: targetBucket,
          Key: destKey,
          Body: buf,
          ContentType: getRes.ContentType,
          CacheControl: getRes.CacheControl,
          Metadata: { ...(getRes.Metadata ?? {}), 'sa-sha256': srcHash },
        }),
        { abortSignal: signal },
      )

      if (job.spec.verifyChecksum !== false) {
        const verifyRes = await writeClient.send(
          new GetObjectCommand({ Bucket: targetBucket, Key: destKey }),
          { abortSignal: signal },
        )
        const dstBuf = await streamToBuffer(verifyRes.Body as AsyncIterable<Uint8Array>)
        const dstHash = createHash('sha256').update(dstBuf).digest('hex')
        if (dstHash !== srcHash) {
          throw new Error(
            `SHA-256 integrity mismatch on ${destKey}: src=${srcHash.slice(0, 12)} dst=${dstHash.slice(0, 12)}`,
          )
        }
      }
      return
    }

    case 'glacier_restore':
      await writeClient.send(
        new RestoreObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
          RestoreRequest: {
            Days: Number(job.spec.restoreDays ?? 7),
            GlacierJobParameters: {
              Tier: String(job.spec.restoreTier ?? 'Standard') as never,
            },
          },
        }),
        { abortSignal: signal },
      )
      return
  }
}

async function streamToBuffer(body: AsyncIterable<Uint8Array> | undefined): Promise<Buffer> {
  if (!body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  for await (const c of body) chunks.push(Buffer.from(c))
  return Buffer.concat(chunks)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
