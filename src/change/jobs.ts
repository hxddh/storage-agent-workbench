/** Progress and cancellation for object writes that take time. State is in memory; receipts are on disk. */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

const MAX_RETAINED_JOBS = 200

export type JobStatus = 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'

export interface TransferJob {
  id: string
  kind: 'upload' | 'copy' | 'move' | 'delete' | 'restore' | 'storage-class'
  changeId: string
  title: string
  source?: string
  destination: string
  status: JobStatus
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

export class JobManager extends EventEmitter {
  private readonly jobs = new Map<string, TransferJob>()
  private readonly controllers = new Map<string, AbortController>()

  list(limit = 50): TransferJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
  }

  get(id: string): TransferJob | undefined {
    return this.jobs.get(id)
  }

  start(
    init: Omit<TransferJob, 'id' | 'createdAt' | 'updatedAt' | 'speedBytesPerSec' | 'status'>,
  ): {
    job: TransferJob
    signal: AbortSignal
  } {
    const now = new Date().toISOString()
    const job: TransferJob = {
      ...init,
      id: `job_${randomUUID().slice(0, 12)}`,
      status: 'running',
      speedBytesPerSec: 0,
      createdAt: now,
      updatedAt: now,
    }
    const controller = new AbortController()
    this.jobs.set(job.id, job)
    this.controllers.set(job.id, controller)
    const finished = [...this.jobs.values()].filter((j) => j.status !== 'running')
    for (const old of finished.slice(0, Math.max(0, this.jobs.size - MAX_RETAINED_JOBS))) {
      this.jobs.delete(old.id)
    }
    this.emit('update', job)
    return { job, signal: controller.signal }
  }

  progress(
    job: TransferJob,
    patch: Partial<Pick<TransferJob, 'itemsDone' | 'bytesDone' | 'bytesTotal'>>,
  ): void {
    Object.assign(job, patch)
    const now = Date.now()
    const seconds = Math.max(0.05, (now - Date.parse(job.createdAt)) / 1000)
    job.speedBytesPerSec = Math.round(job.bytesDone / seconds)
    const due = now - Date.parse(job.updatedAt) >= 120 || patch.itemsDone !== undefined
    if (!due) return
    job.updatedAt = new Date(now).toISOString()
    this.emit('update', job)
  }

  finish(job: TransferJob, status: Exclude<JobStatus, 'running'>, error?: string): void {
    Object.assign(job, { status, error, speedBytesPerSec: 0, updatedAt: new Date().toISOString() })
    this.controllers.delete(job.id)
    this.emit('update', job)
  }

  /** Asks the job to stop. It becomes `cancelled` once in-flight writes have actually ended. */
  cancel(id: string): boolean {
    const controller = this.controllers.get(id)
    if (!controller) return false
    controller.abort(new Error('Cancelled by user'))
    return true
  }

  clearFinished(): number {
    let removed = 0
    for (const [id, job] of this.jobs) {
      if (job.status !== 'running') {
        this.jobs.delete(id)
        removed++
      }
    }
    this.emit('cleared', removed)
    return removed
  }
}

export const jobs = new JobManager()

export async function eachLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0
  let failed = false
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        const i = next++
        try {
          await fn(items[i]!, i)
        } catch (err) {
          failed = true
          throw err
        }
      }
    }),
  )
}
