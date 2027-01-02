/** Shares and briefly remembers expensive bucket scans. A scan stops when nobody is waiting for it. */
import type { ServerResponse } from 'node:http'

const TTL_MS = 120_000
const MAX_ENTRIES = 64

interface Running {
  promise: Promise<unknown>
  abort: AbortController
  waiters: number
}

export class ScanCache {
  private epoch = 0
  private readonly done = new Map<string, { at: number; value: unknown }>()
  private readonly running = new Map<string, Running>()

  /** Results may describe storage that has just been written to. */
  clear(): void {
    this.epoch++
    this.done.clear()
    for (const r of this.running.values()) r.abort.abort(new Error('Storage changed; scan cleared'))
    this.running.clear()
  }

  close(): void {
    for (const r of this.running.values()) r.abort.abort(new Error('Shutting down'))
    this.running.clear()
  }

  async get<T>(
    key: string,
    opts: { force: boolean; res: ServerResponse },
    scan: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ value: T; readAt: string }> {
    if (opts.res.writableEnded || opts.res.destroyed) {
      throw new Error('Client disconnected before scan started')
    }
    const hit = this.done.get(key)
    if (!opts.force && hit && hit.at + TTL_MS > Date.now()) {
      return { value: hit.value as T, readAt: new Date(hit.at).toISOString() }
    }
    const existing = opts.force ? undefined : this.running.get(key)
    const entry = existing ?? this.start(key, scan)
    entry.waiters++
    const leave = () => {
      if (opts.res.writableEnded) return
      entry.waiters--
      if (entry.waiters > 0) return
      if (this.running.get(key) === entry) this.running.delete(key)
      entry.abort.abort(new Error('Nobody is waiting for this scan'))
    }
    opts.res.once('close', leave)
    try {
      const value = (await entry.promise) as T
      return { value, readAt: new Date().toISOString() }
    } finally {
      opts.res.off('close', leave)
    }
  }

  private start<T>(key: string, scan: (signal: AbortSignal) => Promise<T>): Running {
    const abort = new AbortController()
    const epoch = this.epoch
    const promise = scan(abort.signal)
    const entry: Running = { promise, abort, waiters: 0 }
    this.running.set(key, entry)
    promise
      .then((value) => {
        if (this.epoch !== epoch) return
        this.done.delete(key)
        this.done.set(key, { at: Date.now(), value })
        const oldest = this.done.keys().next().value
        if (this.done.size > MAX_ENTRIES && oldest !== undefined) this.done.delete(oldest)
      })
      .catch(() => {})
      .finally(() => {
        if (this.running.get(key) === entry) this.running.delete(key)
      })
    return entry
  }
}
