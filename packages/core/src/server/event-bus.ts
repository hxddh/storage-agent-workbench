/**
 * Global In-Process Event Bus powering `GET /v1/events` (SSE).
 *
 * Streams live state mutations across Web Workbench, NSH Desktop, and System Tray:
 * - `watch_alert` (new drift alerts & autonomous triage completion)
 * - `job_progress` (L3 batch job itemsDone/itemsTotal live updates)
 * - `plan_status` (L2 plan drafted, simulated, approved, applied, rolled back)
 * - `mcp_sync` (external MCP server tool refresh)
 * - `vault_rotated` (master key rotation audit notification)
 * - `session_update` (new/forked/cancelled agent sessions)
 */
export type GlobalEventType =
  | 'watch_alert'
  | 'job_progress'
  | 'plan_status'
  | 'mcp_sync'
  | 'vault_rotated'
  | 'session_update'
  | 'connected'

export interface GlobalEventEnvelope {
  id: number
  type: GlobalEventType
  timestamp: string
  payload: Record<string, unknown>
}

export type GlobalEventListener = (event: GlobalEventEnvelope) => void

export class GlobalEventBus {
  private seq = 0
  private readonly listeners = new Set<GlobalEventListener>()
  private readonly recent: GlobalEventEnvelope[] = []
  private readonly maxRecent = 100

  publish(type: GlobalEventType, payload: Record<string, unknown>): GlobalEventEnvelope {
    const evt: GlobalEventEnvelope = {
      id: ++this.seq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    }
    this.recent.push(evt)
    if (this.recent.length > this.maxRecent) {
      this.recent.shift()
    }
    for (const listener of this.listeners) {
      try {
        listener(evt)
      } catch {
        // Isolate misbehaving subscriber
      }
    }
    return evt
  }

  subscribe(listener: GlobalEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getRecent(limit = 25): GlobalEventEnvelope[] {
    return this.recent.slice(-Math.max(1, Math.min(limit, this.maxRecent)))
  }

  get subscriberCount(): number {
    return this.listeners.size
  }
}
