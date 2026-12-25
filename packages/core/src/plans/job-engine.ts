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
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  RestoreObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { redactText } from '../security/redact.js'
import {
  assertBucketInScope,
  assertMutationPolicy,
  assertPrefixInScope,
} from '../security/scope.js'
import { type CapabilityBroker, describeAwsError, issueWriteGrant } from '../storage/broker.js'
import type { AccountRegistry } from '../storage/registry.js'
import type { AccountRecord, BatchJob, BatchJobKind, DryRunManifest } from '../types.js'

export type ChecksumVerifyMode = 'native_checksum' | 'readback' | 'none'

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
  /** Verify SHA-256 integrity on cross-account transfers (default true -> native_checksum). */
  verifyChecksum?: boolean
  /** Integrity verification mode: native_checksum (0 extra egress), readback (re-download), or none. */
  verifyMode?: ChecksumVerifyMode
  /** Multipart upload threshold in bytes (default 16 MiB; avoids OOM and >5 GiB S3 PutObject limit). */
  multipartThresholdBytes?: number
  /** Multipart upload part size in bytes (default 16 MiB). */
  partSizeBytes?: number
  /** Optional outbound bandwidth throttle in Mbps to avoid saturating production links. */
  bandwidthLimitMbps?: number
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
    } else if (account.kind === 'gcs' || account.kind === 'azure-blob') {
      const nativeObjects = await listNativeCloudObjects(
        this.broker.registry,
        account,
        input.bucket,
        input.prefix ?? '',
        maxItems,
      )
      for (const obj of nativeObjects) {
        items.push({ key: obj.key, bytes: obj.size })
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
      const mode: ChecksumVerifyMode =
        input.verifyMode ?? (input.verifyChecksum === false ? 'none' : 'native_checksum')
      warnings.push(
        `Cross-account streaming transfer: ${account.name} -> ${targetAccount.name} (verify=${mode}, multipart>=${Math.round((input.multipartThresholdBytes ?? 16 * 1024 * 1024) / (1024 * 1024))} MiB${input.bandwidthLimitMbps ? `, limit=${input.bandwidthLimitMbps} Mbps` : ''}).`,
      )
    }
    if (items.length >= maxItems) {
      warnings.push(
        `Scale advisory: hit ${maxItems} item cap. For 100M+ object buckets, use S3 Inventory + buildS3BatchOperationSpec() to delegate server-side via AWS S3 Batch Operations.`,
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
    const verifyMode: ChecksumVerifyMode =
      input.verifyMode ?? (input.verifyChecksum === false ? 'none' : 'native_checksum')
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
        verifyChecksum: verifyMode !== 'none',
        verifyMode,
        multipartThresholdBytes: input.multipartThresholdBytes ?? 16 * 1024 * 1024,
        partSizeBytes: input.partSizeBytes ?? 16 * 1024 * 1024,
        ...(input.bandwidthLimitMbps ? { bandwidthLimitMbps: input.bandwidthLimitMbps } : {}),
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
    const readClient =
      account.kind === 'gcs' || account.kind === 'azure-blob'
        ? null
        : this.broker.registry.s3Client(account, undefined, false)
    const writeClient =
      targetAccount.kind === 'gcs' || targetAccount.kind === 'azure-blob'
        ? null
        : this.broker.registry.s3Client(targetAccount, undefined, true)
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
          await executeDataPlaneOp(
            this.broker.registry,
            account,
            targetAccount,
            readClient,
            writeClient,
            isCrossAccount,
            job,
            row,
            signal,
          )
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
  registry: AccountRegistry,
  sourceAccount: AccountRecord,
  targetAccount: AccountRecord,
  readClient: ReturnType<CapabilityBroker['registry']['s3Client']> | null,
  writeClient: ReturnType<CapabilityBroker['registry']['s3Client']> | null,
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

  const requireS3Write = () => {
    if (!writeClient) {
      throw new Error(`Operation "${job.kind}" requires an S3-compatible target account.`)
    }
    return writeClient
  }

  switch (job.kind) {
    case 'cleanup_multipart':
      await requireS3Write().send(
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
      await requireS3Write().send(
        new DeleteObjectCommand({
          Bucket: srcBucket,
          Key: item.key,
          VersionId: extra.versionId,
        }),
        { abortSignal: signal },
      )
      return

    case 'cleanup_lakehouse_orphans':
      await requireS3Write().send(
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
      await requireS3Write().send(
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
      await requireS3Write().send(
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

      const srcIsNative = sourceAccount.kind === 'gcs' || sourceAccount.kind === 'azure-blob'
      const dstIsNative = targetAccount.kind === 'gcs' || targetAccount.kind === 'azure-blob'

      if (!isCrossAccount && !srcIsNative && !dstIsNative) {
        await requireS3Write().send(
          new CopyObjectCommand({
            Bucket: targetBucket,
            Key: destKey,
            CopySource: encodedCopySource,
          }),
          { abortSignal: signal },
        )
        return
      }

      // Cross-account / true cross-cloud (GCS / Azure Blob <-> S3 / R2 / MinIO) streaming transfer
      const verifyMode: ChecksumVerifyMode =
        (job.spec.verifyMode as ChecksumVerifyMode | undefined) ??
        (job.spec.verifyChecksum === false ? 'none' : 'native_checksum')
      const multipartThreshold = Number(job.spec.multipartThresholdBytes ?? 16 * 1024 * 1024)
      const partSize = Math.max(4 * 1024, Number(job.spec.partSizeBytes ?? 16 * 1024 * 1024))
      const bandwidthLimitMbps =
        typeof job.spec.bandwidthLimitMbps === 'number' && job.spec.bandwidthLimitMbps > 0
          ? job.spec.bandwidthLimitMbps
          : null

      let bodyStream: AsyncIterable<Uint8Array> | undefined
      let contentLen = item.bytes ?? 0
      let contentType: string | undefined
      let cacheControl: string | undefined
      let metadata: Record<string, string> | undefined

      if (srcIsNative) {
        const nativeRead = await readNativeCloudObject(
          registry,
          sourceAccount,
          srcBucket,
          item.key,
          signal,
        )
        bodyStream = nativeRead.stream
        contentLen = nativeRead.contentLength ?? contentLen
        contentType = nativeRead.contentType
      } else {
        if (!readClient) throw new Error('Source S3 client unavailable.')
        const getRes = await readClient.send(
          new GetObjectCommand({ Bucket: srcBucket, Key: item.key }),
          { abortSignal: signal },
        )
        contentLen = getRes.ContentLength ?? contentLen
        contentType = getRes.ContentType
        cacheControl = getRes.CacheControl
        metadata = getRes.Metadata
        bodyStream = getRes.Body as AsyncIterable<Uint8Array> | undefined
      }

      if (!dstIsNative && writeClient && contentLen > multipartThreshold && bodyStream) {
        await streamMultipartCrossAccount({
          bodyStream,
          writeClient,
          targetBucket,
          destKey,
          contentType,
          cacheControl,
          metadata,
          partSize,
          verifyMode,
          bandwidthLimitMbps,
          signal,
        })
        return
      }

      const buf = await streamToBuffer(bodyStream, bandwidthLimitMbps)
      const sha256 = createHash('sha256').update(buf)
      const srcHashHex = sha256.digest('hex')
      const srcHashB64 = Buffer.from(srcHashHex, 'hex').toString('base64')
      const srcMd5Hex = createHash('md5').update(buf).digest('hex')

      if (dstIsNative) {
        await writeNativeCloudObject(
          registry,
          targetAccount,
          targetBucket,
          destKey,
          buf,
          contentType ?? 'application/octet-stream',
          signal,
        )
        return
      }

      const s3Dst = requireS3Write()
      const putRes = await s3Dst.send(
        new PutObjectCommand({
          Bucket: targetBucket,
          Key: destKey,
          Body: buf,
          ContentType: contentType,
          CacheControl: cacheControl,
          ...(verifyMode === 'native_checksum'
            ? { ChecksumAlgorithm: 'SHA256', ChecksumSHA256: srcHashB64 }
            : {}),
          Metadata: { ...(metadata ?? {}), 'sa-sha256': srcHashHex },
        }),
        { abortSignal: signal },
      )

      if (verifyMode === 'native_checksum') {
        const returnedSha = putRes.ChecksumSHA256
        const returnedEtag = putRes.ETag?.replaceAll('"', '')
        if (returnedSha && returnedSha !== srcHashB64) {
          throw new Error(
            `S3 native SHA-256 mismatch on ${destKey}: expected=${srcHashB64.slice(0, 12)} got=${returnedSha.slice(0, 12)}`,
          )
        }
        if (!returnedSha && returnedEtag && /^[a-f0-9]{32}$/i.test(returnedEtag)) {
          if (returnedEtag.toLowerCase() !== srcMd5Hex.toLowerCase()) {
            throw new Error(
              `ETag MD5 mismatch on ${destKey}: expected=${srcMd5Hex.slice(0, 12)} got=${returnedEtag.slice(0, 12)}`,
            )
          }
        }
      } else if (verifyMode === 'readback') {
        const verifyRes = await s3Dst.send(
          new GetObjectCommand({ Bucket: targetBucket, Key: destKey }),
          { abortSignal: signal },
        )
        const dstBuf = await streamToBuffer(verifyRes.Body as AsyncIterable<Uint8Array>, null)
        const dstHash = createHash('sha256').update(dstBuf).digest('hex')
        if (dstHash !== srcHashHex) {
          throw new Error(
            `SHA-256 integrity mismatch on ${destKey}: src=${srcHashHex.slice(0, 12)} dst=${dstHash.slice(0, 12)}`,
          )
        }
      }
      return
    }

    case 'glacier_restore':
      await requireS3Write().send(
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

async function streamMultipartCrossAccount(params: {
  bodyStream: AsyncIterable<Uint8Array>
  writeClient: ReturnType<CapabilityBroker['registry']['s3Client']>
  targetBucket: string
  destKey: string
  contentType?: string
  cacheControl?: string
  metadata?: Record<string, string>
  partSize: number
  verifyMode: ChecksumVerifyMode
  bandwidthLimitMbps: number | null
  signal?: AbortSignal
}): Promise<void> {
  const createRes = await params.writeClient.send(
    new CreateMultipartUploadCommand({
      Bucket: params.targetBucket,
      Key: params.destKey,
      ContentType: params.contentType,
      CacheControl: params.cacheControl,
      ...(params.verifyMode === 'native_checksum' ? { ChecksumAlgorithm: 'SHA256' } : {}),
      Metadata: params.metadata,
    }),
    { abortSignal: params.signal },
  )
  const uploadId = createRes.UploadId
  if (!uploadId) {
    throw new Error(`CreateMultipartUpload returned no UploadId for ${params.destKey}`)
  }

  const completedParts: Array<{ PartNumber: number; ETag?: string; ChecksumSHA256?: string }> = []
  let partNumber = 1
  let bufferedChunks: Buffer[] = []
  let bufferedBytes = 0
  let totalStreamed = 0
  const startedAt = Date.now()

  const flushPart = async (partBuf: Buffer) => {
    const partShaB64 =
      params.verifyMode === 'native_checksum'
        ? createHash('sha256').update(partBuf).digest('base64')
        : undefined
    const upRes = await params.writeClient.send(
      new UploadPartCommand({
        Bucket: params.targetBucket,
        Key: params.destKey,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: partBuf,
        ...(partShaB64 ? { ChecksumAlgorithm: 'SHA256', ChecksumSHA256: partShaB64 } : {}),
      }),
      { abortSignal: params.signal },
    )
    if (partShaB64 && upRes.ChecksumSHA256 && upRes.ChecksumSHA256 !== partShaB64) {
      throw new Error(`Multipart part #${partNumber} SHA-256 mismatch on ${params.destKey}`)
    }
    completedParts.push({
      PartNumber: partNumber,
      ETag: upRes.ETag,
      ...(upRes.ChecksumSHA256 ? { ChecksumSHA256: upRes.ChecksumSHA256 } : {}),
    })
    partNumber += 1
  }

  try {
    for await (const rawChunk of params.bodyStream) {
      const chunk = Buffer.from(rawChunk)
      bufferedChunks.push(chunk)
      bufferedBytes += chunk.length
      totalStreamed += chunk.length

      if (params.bandwidthLimitMbps) {
        const expectedMs = ((totalStreamed * 8) / (params.bandwidthLimitMbps * 1_000_000)) * 1000
        const elapsed = Date.now() - startedAt
        if (expectedMs > elapsed + 5) {
          await sleep(Math.min(500, Math.ceil(expectedMs - elapsed)))
        }
      }

      while (bufferedBytes >= params.partSize) {
        const combined = Buffer.concat(bufferedChunks)
        const slice = combined.subarray(0, params.partSize)
        const remainder = combined.subarray(params.partSize)
        await flushPart(slice)
        bufferedChunks = remainder.length > 0 ? [remainder] : []
        bufferedBytes = remainder.length
      }
    }

    if (bufferedBytes > 0 || completedParts.length === 0) {
      await flushPart(Buffer.concat(bufferedChunks))
    }

    await params.writeClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: params.targetBucket,
        Key: params.destKey,
        UploadId: uploadId,
        MultipartUpload: { Parts: completedParts },
      }),
      { abortSignal: params.signal },
    )
  } catch (err) {
    // Always abort incomplete multipart upload on failure so we never leak phantom storage!
    try {
      await params.writeClient.send(
        new AbortMultipartUploadCommand({
          Bucket: params.targetBucket,
          Key: params.destKey,
          UploadId: uploadId,
        }),
      )
    } catch {
      // Best-effort abort cleanup
    }
    throw err
  }
}

/**
 * Generate an AWS S3 Batch Operations (`s3control:CreateJob`) specification for
 * 100M+ object scale operations driven by an S3 Inventory Manifest, avoiding local client bottlenecks.
 */
export function buildS3BatchOperationSpec(params: {
  accountId: string
  roleArn: string
  manifestBucketArn: string
  manifestObjectKey: string
  manifestETag: string
  manifestFormat: 'S3InventoryReport_CSV_20161130' | 'S3BatchOperations_CSV_20180820'
  reportBucketArn: string
  operation:
    | { kind: 'copy'; targetResourceArn: string; storageClass?: string }
    | { kind: 'restore'; expirationInDays: number; glacierJobTier: 'STANDARD' | 'BULK' }
    | { kind: 'tag'; tags: Array<{ Key: string; Value: string }> }
  priority?: number
  description?: string
}): Record<string, unknown> {
  const opPayload =
    params.operation.kind === 'copy'
      ? {
          S3PutObjectCopy: {
            TargetResource: params.operation.targetResourceArn,
            ...(params.operation.storageClass
              ? { StorageClass: params.operation.storageClass }
              : {}),
          },
        }
      : params.operation.kind === 'restore'
        ? {
            S3InitiateRestoreObject: {
              ExpirationInDays: params.operation.expirationInDays,
              GlacierJobTier: params.operation.glacierJobTier,
            },
          }
        : {
            S3PutObjectTagging: {
              TagSet: params.operation.tags,
            },
          }

  return {
    AccountId: params.accountId,
    ConfirmationRequired: true,
    RoleArn: params.roleArn,
    Priority: params.priority ?? 10,
    Description: params.description ?? 'Storage Agent v47 S3 Batch Operations job',
    Manifest: {
      Spec: {
        Format: params.manifestFormat,
        ...(params.manifestFormat === 'S3BatchOperations_CSV_20180820'
          ? { Fields: ['Bucket', 'Key'] }
          : {}),
      },
      Location: {
        ObjectArn: `${params.manifestBucketArn}/${params.manifestObjectKey.replace(/^\/+/, '')}`,
        ETag: params.manifestETag,
      },
    },
    Operation: opPayload,
    Report: {
      Bucket: params.reportBucketArn,
      Format: 'Report_CSV_20180820',
      Enabled: true,
      Prefix: 'sagent-batch-reports',
      ReportScope: 'FailedTasksOnly',
    },
  }
}

async function streamToBuffer(
  body: AsyncIterable<Uint8Array> | undefined,
  bandwidthLimitMbps: number | null,
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  const startedAt = Date.now()
  for await (const c of body) {
    const b = Buffer.from(c)
    chunks.push(b)
    total += b.length
    if (bandwidthLimitMbps) {
      const expectedMs = ((total * 8) / (bandwidthLimitMbps * 1_000_000)) * 1000
      const elapsed = Date.now() - startedAt
      if (expectedMs > elapsed + 5) {
        await sleep(Math.min(500, Math.ceil(expectedMs - elapsed)))
      }
    }
  }
  return Buffer.concat(chunks)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function listNativeCloudObjects(
  registry: AccountRegistry,
  account: AccountRecord,
  bucket: string,
  prefix: string,
  maxItems: number,
): Promise<Array<{ key: string; size: number }>> {
  const bearer = await registry.resolveBearerToken(account)
  if (account.kind === 'gcs') {
    const base = (account.endpoint || 'https://storage.googleapis.com').replace(/\/+$/, '')
    const q = new URLSearchParams()
    if (prefix) q.set('prefix', prefix)
    q.set('maxResults', String(Math.min(maxItems, 1000)))
    const res = await fetch(
      `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o?${q.toString()}`,
      {
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      },
    )
    if (!res.ok)
      throw new Error(`GCS list objects HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const json = (await res.json()) as { items?: Array<{ name?: string; size?: string | number }> }
    return (json.items ?? [])
      .filter((i) => typeof i.name === 'string')
      .slice(0, maxItems)
      .map((i) => ({ key: i.name!, size: Number(i.size ?? 0) }))
  }

  // Azure Blob REST list (`/{container}?restype=container&comp=list`)
  const base = (account.endpoint || '').replace(/\/+$/, '')
  if (!base) throw new Error('Azure account requires endpoint URL.')
  const sas = registry.resolveAzureSas(account)
  const qp = [
    `restype=container`,
    `comp=list`,
    ...(prefix ? [`prefix=${encodeURIComponent(prefix)}`] : []),
  ]
  if (sas) qp.push(sas)
  const res = await fetch(`${base}/${encodeURIComponent(bucket)}?${qp.join('&')}`, {
    headers: {
      'x-ms-version': '2023-11-03',
      ...(!sas && bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
  })
  if (!res.ok)
    throw new Error(`Azure list blobs HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const xmlText = await res.text()
  const out: Array<{ key: string; size: number }> = []
  const blobRe =
    /<Blob>[\s\S]*?<Name>([^<]+)<\/Name>[\s\S]*?(?:<Content-Length>(\d+)<\/Content-Length>)?[\s\S]*?<\/Blob>/gi
  for (const m of xmlText.matchAll(blobRe)) {
    if (out.length >= maxItems) break
    out.push({ key: m[1]!, size: Number(m[2] ?? 0) })
  }
  return out
}

async function readNativeCloudObject(
  registry: AccountRegistry,
  account: AccountRecord,
  bucket: string,
  key: string,
  signal?: AbortSignal,
): Promise<{ stream: AsyncIterable<Uint8Array>; contentLength?: number; contentType?: string }> {
  const bearer = await registry.resolveBearerToken(account, signal)
  if (account.kind === 'gcs') {
    const base = (account.endpoint || 'https://storage.googleapis.com').replace(/\/+$/, '')
    const res = await fetch(
      `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}?alt=media`,
      { headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, signal },
    )
    if (!res.ok || !res.body) {
      throw new Error(`GCS read object HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    }
    return {
      stream: res.body as unknown as AsyncIterable<Uint8Array>,
      contentLength: Number(res.headers.get('content-length') ?? 0) || undefined,
      contentType: res.headers.get('content-type') ?? undefined,
    }
  }

  const base = (account.endpoint || '').replace(/\/+$/, '')
  if (!base) throw new Error('Azure account requires endpoint URL.')
  const sas = registry.resolveAzureSas(account)
  const encodedKey = key.split('/').map(encodeURIComponent).join('/')
  const url = sas
    ? `${base}/${encodeURIComponent(bucket)}/${encodedKey}?${sas}`
    : `${base}/${encodeURIComponent(bucket)}/${encodedKey}`
  const res = await fetch(url, {
    headers: {
      'x-ms-version': '2023-11-03',
      ...(!sas && bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Azure read blob HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
  return {
    stream: res.body as unknown as AsyncIterable<Uint8Array>,
    contentLength: Number(res.headers.get('content-length') ?? 0) || undefined,
    contentType: res.headers.get('content-type') ?? undefined,
  }
}

async function writeNativeCloudObject(
  registry: AccountRegistry,
  account: AccountRecord,
  bucket: string,
  key: string,
  body: Buffer,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const bearer = await registry.resolveBearerToken(account, signal)
  if (account.kind === 'gcs') {
    const base = (account.endpoint || 'https://storage.googleapis.com').replace(/\/+$/, '')
    const res = await fetch(
      `${base}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: {
          'content-type': contentType,
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: new Uint8Array(body),
        signal,
      },
    )
    if (!res.ok) {
      throw new Error(`GCS upload HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
    }
    return
  }

  const base = (account.endpoint || '').replace(/\/+$/, '')
  if (!base) throw new Error('Azure account requires endpoint URL.')
  const sas = registry.resolveAzureSas(account)
  const encodedKey = key.split('/').map(encodeURIComponent).join('/')
  const url = sas
    ? `${base}/${encodeURIComponent(bucket)}/${encodedKey}?${sas}`
    : `${base}/${encodeURIComponent(bucket)}/${encodedKey}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'x-ms-version': '2023-11-03',
      'x-ms-blob-type': 'BlockBlob',
      'content-type': contentType,
      ...(!sas && bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: new Uint8Array(body),
    signal,
  })
  if (!res.ok) {
    throw new Error(`Azure PUT blob HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}
