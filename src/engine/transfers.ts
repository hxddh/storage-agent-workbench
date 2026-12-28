/**
 * Industrial Background Transfer & Cross-Cloud Streaming Sync Engine.
 *
 * - Supports Upload, Cross-Bucket / Cross-Cloud Streaming Copy (OSS <-> S3 <-> R2 <-> MinIO),
 *   Prefix Sync (incremental by size), Bulk StorageClass change, and Bulk Delete.
 * - Streams objects directly between drivers without buffering full files in memory.
 * - Broadcasts live speed (bytes/sec), progress %, and status updates to Web SSE clients.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable, Transform } from 'node:stream'
import { getDriver } from '../drivers/registry.js'
import { readUserConfig } from '../state/files.js'

export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024 // 512 MiB
export const DEFAULT_SANDBOX_MAX_UPLOAD_BYTES = 64 * 1024 * 1024 // 64 MiB (in-memory driver cap)
const MAX_RETAINED_JOBS = 200

export class UploadTooLargeError extends Error {
  readonly code = 'UPLOAD_TOO_LARGE'
  readonly statusCode = 413
  constructor(
    readonly limitBytes: number,
    readonly receivedBytes: number,
  ) {
    const mb = (limitBytes / (1024 * 1024)).toFixed(limitBytes >= 1024 * 1024 ? 0 : 2)
    super(`Upload exceeds maximum allowed size (${mb} MiB / ${limitBytes} bytes).`)
    this.name = 'UploadTooLargeError'
  }
}

export function getMaxUploadBytes(connectionId?: string): number {
  const envRaw = process.env.SAGENT_MAX_UPLOAD_BYTES?.trim()
  const envVal = envRaw && /^\d+$/.test(envRaw) ? Number(envRaw) : Number.NaN
  const cfgVal = readUserConfig().maxUploadBytes
  const globalMax =
    Number.isSafeInteger(envVal) && envVal > 0
      ? envVal
      : typeof cfgVal === 'number' && Number.isSafeInteger(cfgVal) && cfgVal > 0
        ? cfgVal
        : DEFAULT_MAX_UPLOAD_BYTES
  if ((connectionId || '').trim().toLowerCase() === 'sandbox') {
    const sbRaw = process.env.SAGENT_SANDBOX_MAX_UPLOAD_BYTES?.trim()
    const sbVal = sbRaw && /^\d+$/.test(sbRaw) ? Number(sbRaw) : Number.NaN
    const sbCap =
      Number.isSafeInteger(sbVal) && sbVal > 0 ? sbVal : DEFAULT_SANDBOX_MAX_UPLOAD_BYTES
    return Math.min(globalMax, sbCap)
  }
  return globalMax
}

export type TransferJobKind = 'upload' | 'copy' | 'sync' | 'storage-class' | 'delete'
export type TransferJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface TransferJob {
  id: string
  kind: TransferJobKind
  title: string
  source?: string
  destination?: string
  status: TransferJobStatus
  itemsTotal: number
  itemsDone: number
  bytesTotal: number
  bytesDone: number
  speedBytesPerSec: number
  createdAt: string
  updatedAt: string
  error?: string
  errorCode?: string
  skipped?: number
}

export class TransferManager extends EventEmitter {
  private readonly jobs = new Map<string, TransferJob>()
  private readonly controllers = new Map<string, AbortController>()

  listJobs(limit = 50): TransferJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
  }

  getJob(id: string): TransferJob | undefined {
    return this.jobs.get(id)
  }

  cancelJob(id: string): boolean {
    const job = this.jobs.get(id)
    const ac = this.controllers.get(id)
    if (!job || (job.status !== 'running' && job.status !== 'queued')) return false
    ac?.abort('Cancelled by user')
    job.status = 'cancelled'
    job.updatedAt = new Date().toISOString()
    this.emit('update', job)
    return true
  }

  clearFinished(): number {
    let removed = 0
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        this.jobs.delete(id)
        removed++
      }
    }
    this.emit('cleared', removed)
    return removed
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return
    const finished = [...this.jobs.values()]
      .filter((j) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    const excess = this.jobs.size - MAX_RETAINED_JOBS
    for (let i = 0; i < Math.min(excess, finished.length); i++) {
      this.jobs.delete(finished[i]!.id)
    }
  }

  private createJob(
    init: Omit<TransferJob, 'id' | 'createdAt' | 'updatedAt' | 'speedBytesPerSec'>,
  ): {
    job: TransferJob
    ac: AbortController
  } {
    const now = new Date().toISOString()
    const job: TransferJob = {
      ...init,
      id: `tx_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      speedBytesPerSec: 0,
      createdAt: now,
      updatedAt: now,
    }
    const ac = new AbortController()
    this.jobs.set(job.id, job)
    this.controllers.set(job.id, ac)
    this.pruneOldJobs()
    this.emit('update', job)
    return { job, ac }
  }

  private finishJob(
    job: TransferJob,
    status: TransferJobStatus,
    error?: string,
    errorCode?: string,
  ): void {
    job.status = status
    job.error = error
    job.errorCode = errorCode
    job.speedBytesPerSec = 0
    job.updatedAt = new Date().toISOString()
    this.controllers.delete(job.id)
    this.emit('update', job)
  }

  async enqueueUpload(params: {
    connectionId: string
    bucket: string
    key: string
    data: Buffer | Readable
    contentLength?: number
    contentType?: string
    storageClass?: string
    maxBytes?: number
  }): Promise<TransferJob> {
    const isStream = params.data instanceof Readable
    const knownLength =
      params.data instanceof Readable
        ? params.contentLength
        : (params.contentLength ?? params.data.byteLength)
    const maxBytes = params.maxBytes ?? getMaxUploadBytes(params.connectionId)

    const { job, ac } = this.createJob({
      kind: 'upload',
      title: `Upload ${params.key.split('/').pop() || params.key}`,
      destination: `${params.connectionId}/${params.bucket}/${params.key}`,
      status: 'running',
      itemsTotal: 1,
      itemsDone: 0,
      bytesTotal: knownLength ?? 0,
      bytesDone: 0,
    })

    const startedAt = Date.now()
    let lastEmit = 0
    let streamedBytes = 0
    const emitProgress = (loaded: number, force = false) => {
      const now = Date.now()
      job.bytesDone = loaded
      if (loaded > job.bytesTotal) job.bytesTotal = loaded
      if (!force && now - lastEmit < 120) return
      lastEmit = now
      const elapsed = Math.max(0.05, (now - startedAt) / 1000)
      job.speedBytesPerSec = Math.round(loaded / elapsed)
      job.updatedAt = new Date().toISOString()
      this.emit('update', job)
    }

    let cleanupStream: (() => void) | null = null
    try {
      if (knownLength !== undefined && knownLength > maxBytes) {
        throw new UploadTooLargeError(maxBytes, knownLength)
      }
      if (!isStream && Buffer.isBuffer(params.data) && params.data.byteLength > maxBytes) {
        throw new UploadTooLargeError(maxBytes, params.data.byteLength)
      }
      const driver = getDriver(params.connectionId)
      let body: Buffer | Readable = params.data
      if (isStream) {
        const src = params.data as Readable
        const counter = new Transform({
          transform(chunk: Buffer | Uint8Array, _enc, cb) {
            streamedBytes += chunk.byteLength
            if (streamedBytes > maxBytes) {
              src.unpipe(counter)
              src.pause()
              cb(new UploadTooLargeError(maxBytes, streamedBytes))
              return
            }
            emitProgress(streamedBytes)
            cb(null, chunk)
          },
        })
        // Guard against unhandled 'error' events if driver rejects before consuming `counter`
        counter.on('error', () => {})
        const onAbort = () => {
          src.unpipe(counter)
          src.destroy()
          counter.destroy(new Error('Cancelled by user'))
        }
        const onSrcError = (err: Error) => {
          counter.destroy(err)
        }
        const onSrcAborted = () => {
          counter.destroy(new Error('Upload aborted by client'))
        }
        ac.signal.addEventListener('abort', onAbort, { once: true })
        src.on('error', onSrcError)
        src.on('aborted', onSrcAborted)
        src.pipe(counter)
        cleanupStream = () => {
          ac.signal.removeEventListener('abort', onAbort)
          src.off('error', onSrcError)
          src.off('aborted', onSrcAborted)
          src.unpipe(counter)
          if (!counter.destroyed) counter.destroy()
        }
        body = counter
      }

      await driver.putObject(params.bucket, params.key, body, {
        contentType: params.contentType,
        contentLength: knownLength,
        storageClass: params.storageClass,
        onProgress: (loaded) => {
          emitProgress(Math.max(loaded, streamedBytes))
        },
      })
      if (ac.signal.aborted) return job
      const finalBytes = Math.max(knownLength ?? 0, streamedBytes, job.bytesDone)
      job.itemsDone = 1
      job.bytesTotal = finalBytes
      job.bytesDone = finalBytes
      this.finishJob(job, 'completed')
    } catch (err) {
      if (!ac.signal.aborted) {
        const errCode = err instanceof UploadTooLargeError ? err.code : undefined
        this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err), errCode)
      }
    } finally {
      cleanupStream?.()
      this.controllers.delete(job.id)
    }
    return job
  }

  startCrossCloudCopy(params: {
    sourceConnectionId: string
    sourceBucket: string
    sourceKeys: string[]
    destConnectionId: string
    destBucket: string
    destPrefix?: string
    storageClass?: string
  }): TransferJob {
    const sameConn = params.sourceConnectionId === params.destConnectionId
    const { job, ac } = this.createJob({
      kind: 'copy',
      title: sameConn
        ? `Copy ${params.sourceKeys.length} object(s) -> ${params.destBucket}`
        : `Cross-Cloud Copy (${params.sourceConnectionId} -> ${params.destConnectionId})`,
      source: `${params.sourceConnectionId}/${params.sourceBucket}`,
      destination: `${params.destConnectionId}/${params.destBucket}/${params.destPrefix || ''}`,
      status: 'running',
      itemsTotal: params.sourceKeys.length,
      itemsDone: 0,
      bytesTotal: 0,
      bytesDone: 0,
    })

    void (async () => {
      const startedAt = Date.now()
      try {
        const srcDriver = getDriver(params.sourceConnectionId)
        const dstDriver = getDriver(params.destConnectionId)
        const destPrefix = (params.destPrefix || '').replace(/^\/+/, '')

        // Compute common directory prefix so keys from distinct folders never overwrite each other
        const dirs = params.sourceKeys.map((k) => {
          const idx = k.lastIndexOf('/')
          return idx >= 0 ? k.slice(0, idx + 1) : ''
        })
        let commonDir = dirs[0] || ''
        for (const d of dirs.slice(1)) {
          while (commonDir && !d.startsWith(commonDir)) {
            const cut = commonDir.slice(0, -1).lastIndexOf('/')
            commonDir = cut >= 0 ? commonDir.slice(0, cut + 1) : ''
          }
        }

        for (const srcKey of params.sourceKeys) {
          if (ac.signal.aborted) return
          const relPath =
            commonDir && srcKey.startsWith(commonDir)
              ? srcKey.slice(commonDir.length)
              : params.sourceKeys.length === 1
                ? srcKey.split('/').pop() || srcKey
                : srcKey.replace(/^\/+/, '')
          const destKey = destPrefix
            ? `${destPrefix.endsWith('/') ? destPrefix : `${destPrefix}/`}${relPath}`
            : srcKey

          if (sameConn) {
            const st = await srcDriver.statObject(params.sourceBucket, srcKey).catch(() => null)
            const sz = st?.size ?? 0
            job.bytesTotal += sz
            await srcDriver.copyObject(params.sourceBucket, srcKey, params.destBucket, destKey, {
              storageClass: params.storageClass,
            })
            job.bytesDone += sz
          } else {
            const { stream, size, contentType } = await srcDriver.getObjectStream(
              params.sourceBucket,
              srcKey,
            )
            stream.on('error', () => {})
            if (ac.signal.aborted) {
              stream.destroy()
              return
            }
            const onAbort = () => stream.destroy(new Error('Transfer cancelled'))
            ac.signal.addEventListener('abort', onAbort, { once: true })
            job.bytesTotal += size
            let lastCopyEmit = 0
            try {
              await dstDriver.putObject(params.destBucket, destKey, stream, {
                contentType,
                contentLength: size,
                storageClass: params.storageClass,
                onProgress: (loaded) => {
                  const now = Date.now()
                  if (now - lastCopyEmit < 120) return
                  lastCopyEmit = now
                  const elapsed = Math.max(0.05, (now - startedAt) / 1000)
                  job.speedBytesPerSec = Math.round((job.bytesDone + loaded) / elapsed)
                  job.updatedAt = new Date().toISOString()
                  this.emit('update', job)
                },
              })
            } catch (err) {
              stream.destroy()
              throw err
            } finally {
              ac.signal.removeEventListener('abort', onAbort)
            }
            job.bytesDone += size
          }
          if (ac.signal.aborted) return
          job.itemsDone++
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
          job.speedBytesPerSec = Math.round(job.bytesDone / elapsed)
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        if (!ac.signal.aborted) this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
      } finally {
        this.controllers.delete(job.id)
      }
    })()

    return job
  }

  startPrefixSync(params: {
    sourceConnectionId: string
    sourceBucket: string
    sourcePrefix: string
    destConnectionId: string
    destBucket: string
    destPrefix: string
    storageClass?: string
    maxObjects?: number
  }): TransferJob {
    const { job, ac } = this.createJob({
      kind: 'sync',
      title: `Sync ${params.sourceBucket}/${params.sourcePrefix || '*'} -> ${params.destBucket}/${params.destPrefix || ''}`,
      source: `${params.sourceConnectionId}/${params.sourceBucket}/${params.sourcePrefix}`,
      destination: `${params.destConnectionId}/${params.destBucket}/${params.destPrefix}`,
      status: 'running',
      itemsTotal: 0,
      itemsDone: 0,
      bytesTotal: 0,
      bytesDone: 0,
      skipped: 0,
    })

    void (async () => {
      const startedAt = Date.now()
      try {
        const srcDriver = getDriver(params.sourceConnectionId)
        const dstDriver = getDriver(params.destConnectionId)
        const maxItems = Math.min(10_000, Math.max(1, params.maxObjects ?? 5000))

        const listAll = async (
          drv: ReturnType<typeof getDriver>,
          bucket: string,
          prefix: string,
          cap: number,
        ) => {
          const out: Array<{ key: string; size: number; isFolder: boolean }> = []
          let cursor: string | undefined
          for (let pageIdx = 0; pageIdx < 30 && out.length < cap; pageIdx++) {
            if (ac.signal.aborted) break
            const page = await drv.listObjects(bucket, {
              prefix,
              delimiter: '',
              cursor,
              maxKeys: Math.min(1000, cap - out.length),
            })
            out.push(...page.objects)
            if (!page.truncated || !page.nextCursor) break
            cursor = page.nextCursor
          }
          return out
        }

        const [srcAll, dstAll] = await Promise.all([
          listAll(srcDriver, params.sourceBucket, params.sourcePrefix, maxItems),
          listAll(dstDriver, params.destBucket, params.destPrefix, maxItems * 2).catch(() => []),
        ])
        if (ac.signal.aborted) return

        const existingMap = new Map(dstAll.map((o) => [o.key, o.size]))
        const srcItems = srcAll.filter((o) => !o.isFolder)
        job.itemsTotal = srcItems.length
        job.bytesTotal = srcItems.reduce((s, o) => s + o.size, 0)
        this.emit('update', job)

        const sameConn = params.sourceConnectionId === params.destConnectionId
        for (const item of srcItems) {
          if (ac.signal.aborted) return
          const rel = item.key.slice(params.sourcePrefix.length).replace(/^\/+/, '')
          const destKey = params.destPrefix
            ? `${params.destPrefix.endsWith('/') ? params.destPrefix : `${params.destPrefix}/`}${rel}`
            : rel

          if (existingMap.get(destKey) === item.size) {
            job.skipped = (job.skipped ?? 0) + 1
            job.itemsDone++
            job.bytesDone += item.size
            this.emit('update', job)
            continue
          }

          if (sameConn) {
            await srcDriver.copyObject(params.sourceBucket, item.key, params.destBucket, destKey, {
              storageClass: params.storageClass,
            })
          } else {
            const { stream, size, contentType } = await srcDriver.getObjectStream(
              params.sourceBucket,
              item.key,
            )
            stream.on('error', () => {})
            if (ac.signal.aborted) {
              stream.destroy()
              return
            }
            const onAbort = () => stream.destroy(new Error('Transfer cancelled'))
            ac.signal.addEventListener('abort', onAbort, { once: true })
            try {
              await dstDriver.putObject(params.destBucket, destKey, stream, {
                contentType,
                contentLength: size,
                storageClass: params.storageClass,
              })
            } catch (err) {
              stream.destroy()
              throw err
            } finally {
              ac.signal.removeEventListener('abort', onAbort)
            }
          }
          if (ac.signal.aborted) return
          job.itemsDone++
          job.bytesDone += item.size
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
          job.speedBytesPerSec = Math.round(job.bytesDone / elapsed)
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        if (!ac.signal.aborted) this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
      } finally {
        this.controllers.delete(job.id)
      }
    })()

    return job
  }

  startBatchStorageClass(params: {
    connectionId: string
    bucket: string
    keys: string[]
    storageClass: string
  }): TransferJob {
    const { job, ac } = this.createJob({
      kind: 'storage-class',
      title: `Change StorageClass (${params.keys.length} obj) -> ${params.storageClass}`,
      destination: `${params.connectionId}/${params.bucket}`,
      status: 'running',
      itemsTotal: params.keys.length,
      itemsDone: 0,
      bytesTotal: 0,
      bytesDone: 0,
    })

    void (async () => {
      try {
        const driver = getDriver(params.connectionId)
        for (const key of params.keys) {
          if (ac.signal.aborted) return
          await driver.copyObject(params.bucket, key, params.bucket, key, {
            storageClass: params.storageClass,
          })
          if (ac.signal.aborted) return
          job.itemsDone++
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        if (!ac.signal.aborted) this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
      } finally {
        this.controllers.delete(job.id)
      }
    })()

    return job
  }
}

export const transferManager = new TransferManager()
