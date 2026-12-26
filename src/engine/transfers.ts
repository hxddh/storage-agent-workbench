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
import { getDriver } from '../drivers/registry.js'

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
    this.emit('update', job)
    return { job, ac }
  }

  private finishJob(job: TransferJob, status: TransferJobStatus, error?: string): void {
    job.status = status
    job.error = error
    job.speedBytesPerSec = 0
    job.updatedAt = new Date().toISOString()
    this.controllers.delete(job.id)
    this.emit('update', job)
  }

  async enqueueUpload(params: {
    connectionId: string
    bucket: string
    key: string
    data: Buffer
    contentType?: string
    storageClass?: string
  }): Promise<TransferJob> {
    const { job } = this.createJob({
      kind: 'upload',
      title: `Upload ${params.key.split('/').pop() || params.key}`,
      destination: `${params.connectionId}/${params.bucket}/${params.key}`,
      status: 'running',
      itemsTotal: 1,
      itemsDone: 0,
      bytesTotal: params.data.byteLength,
      bytesDone: 0,
    })

    const startedAt = Date.now()
    try {
      const driver = getDriver(params.connectionId)
      await driver.putObject(params.bucket, params.key, params.data, {
        contentType: params.contentType,
        storageClass: params.storageClass,
        onProgress: (loaded) => {
          job.bytesDone = loaded
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
          job.speedBytesPerSec = Math.round(loaded / elapsed)
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        },
      })
      job.itemsDone = 1
      job.bytesDone = params.data.byteLength
      this.finishJob(job, 'completed')
    } catch (err) {
      this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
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

        for (const srcKey of params.sourceKeys) {
          if (ac.signal.aborted) return
          const fileName = srcKey.split('/').pop() || srcKey
          const destKey = destPrefix
            ? `${destPrefix.endsWith('/') ? destPrefix : `${destPrefix}/`}${fileName}`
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
            job.bytesTotal += size
            await dstDriver.putObject(params.destBucket, destKey, stream, {
              contentType,
              storageClass: params.storageClass,
              onProgress: (loaded) => {
                const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
                job.speedBytesPerSec = Math.round((job.bytesDone + loaded) / elapsed)
                job.updatedAt = new Date().toISOString()
                this.emit('update', job)
              },
            })
            job.bytesDone += size
          }
          job.itemsDone++
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
          job.speedBytesPerSec = Math.round(job.bytesDone / elapsed)
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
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
        const srcPage = await srcDriver.listObjects(params.sourceBucket, {
          prefix: params.sourcePrefix,
          delimiter: '',
          maxKeys: Math.min(1000, params.maxObjects ?? 500),
        })
        const dstPage = await dstDriver
          .listObjects(params.destBucket, {
            prefix: params.destPrefix,
            delimiter: '',
            maxKeys: 1000,
          })
          .catch(() => ({ objects: [] }))

        const existingMap = new Map(dstPage.objects.map((o) => [o.key, o.size]))
        const srcItems = srcPage.objects.filter((o) => !o.isFolder)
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
            const { stream, contentType } = await srcDriver.getObjectStream(
              params.sourceBucket,
              item.key,
            )
            await dstDriver.putObject(params.destBucket, destKey, stream, {
              contentType,
              storageClass: params.storageClass,
            })
          }
          job.itemsDone++
          job.bytesDone += item.size
          const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000)
          job.speedBytesPerSec = Math.round(job.bytesDone / elapsed)
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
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
          job.itemsDone++
          job.updatedAt = new Date().toISOString()
          this.emit('update', job)
        }
        this.finishJob(job, 'completed')
      } catch (err) {
        if (!ac.signal.aborted) {
          this.finishJob(job, 'failed', err instanceof Error ? err.message : String(err))
        }
      }
    })()

    return job
  }
}

export const transferManager = new TransferManager()
