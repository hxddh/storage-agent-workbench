/** The change queue on disk. Every process (workbench, CLI, MCP server) sees and locks the same rows. */
import { randomUUID } from 'node:crypto'
import { getDb, transact } from '../state/db.js'
import { ChangeError } from './errors.js'
import type { Change, ChangeStatus } from './types.js'

const PENDING_TTL_MS = 24 * 3600_000
const INSTANCE = `${process.pid}:${randomUUID()}`
/** Another program can get the pid of one that died, so a running change also shows signs of life. */
const BEAT_MS = 60_000
const BEATS_MISSED = 5
/** What this process is writing now. Its beats stop while the computer sleeps, the work does not end. */
const working = new Set<string>()

function ownerAlive(id: string, owner: string): boolean {
  if (working.has(id) && owner.startsWith(`${INSTANCE}:`)) return true
  const [pidText, instanceId, beat] = owner.split(':')
  const ts = Number(beat)
  if (!Number.isFinite(ts) || Date.now() - ts > BEATS_MISSED * BEAT_MS) return false
  if (`${pidText}:${instanceId}` === INSTANCE) return true
  const pid = Number(pidText)
  // Same pid but another instance: the earlier process died and its pid was reused by us.
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function read(row: Record<string, unknown>): Change {
  const change = { ...(JSON.parse(String(row.body)) as Change), status: row.status as ChangeStatus }
  if (change.status === 'pending' && Date.now() - Date.parse(change.createdAt) > PENDING_TTL_MS) {
    return { ...change, status: 'expired' }
  }
  if (change.status === 'applying' && !ownerAlive(change.id, String(row.owner ?? ''))) {
    return { ...change, status: 'interrupted' }
  }
  return change
}

export function insertChange(change: Change): void {
  getDb()
    .prepare('INSERT INTO change (id, created_at, status, body) VALUES (?, ?, ?, ?)')
    .run(change.id, change.createdAt, change.status, JSON.stringify(change))
}

export function getChange(id: string): Change | null {
  const row = getDb().prepare('SELECT * FROM change WHERE id = ?').get(id)
  return row ? read(row) : null
}

export function listChanges(
  opts: { limit?: number; connectionId?: string; bucket?: string } = {},
): Change[] {
  return getDb()
    .prepare(
      `SELECT * FROM change
       WHERE ((?1 IS NULL OR lower(json_extract(body, '$.connectionId')) = lower(?1))
           AND (?2 IS NULL OR json_extract(body, '$.bucket') = ?2))
         OR EXISTS (SELECT 1 FROM json_each(body, '$.op.steps') s
           WHERE (?1 IS NULL OR lower(json_extract(s.value, '$.connectionId')) = lower(?1))
             AND (?2 IS NULL OR json_extract(s.value, '$.bucket') = ?2))
       ORDER BY created_at DESC, rowid DESC LIMIT ?3`,
    )
    .all(opts.connectionId ?? null, opts.bucket ?? null, opts.limit ?? 100)
    .map(read)
}

/** Changes that wrote after this time, or are writing now. */
export function changesSince(time: string): Change[] {
  return getDb()
    .prepare(
      `SELECT * FROM change WHERE status = 'applying'
         OR (status IN ('applied', 'partial') AND json_extract(body, '$.updatedAt') > ?)`,
    )
    .all(time)
    .map(read)
}

/** Changes since then that added a rule which was to delete something that was counted. */
export function changesRemoving(time: string): Change[] {
  return getDb()
    .prepare(
      `SELECT * FROM change WHERE created_at > ? AND status IN ('applied', 'partial')
         AND body LIKE '%"removes":{%' ORDER BY created_at`,
    )
    .all(time)
    .map(read)
}

/** How many changes this process is writing now. They end half done if it stops. */
export function runningHere(): number {
  const row = getDb()
    .prepare("SELECT count(*) AS n FROM change WHERE status = 'applying' AND owner LIKE ? || ':%'")
    .get(INSTANCE)
  return Number(row?.n ?? 0)
}

/**
 * Atomically take a pending change. Only one caller, in any process, can win. `writes`: each write
 * replaces a whole setting, so two at once would both succeed and one of them be lost.
 */
export function claimChange(
  id: string,
  writes?: { mine: Map<string, string>; of: (c: Change) => Map<string, string> },
): Change {
  return transact((db) => {
    const change = getChange(id)
    if (!change) throw new ChangeError('not_found', `Change "${id}" not found.`)
    if (change.status !== 'pending') {
      const why: Partial<Record<ChangeStatus, string>> = {
        expired: 'was proposed more than 24 hours ago; propose it again against the current state',
        applying: 'is already being applied',
        interrupted: 'was interrupted; check the target, then propose it again',
      }
      throw new ChangeError(
        'state',
        `This change ${why[change.status] ?? `is already ${change.status}`}.`,
      )
    }
    if (writes && writes.mine.size > 0) {
      for (const row of db.prepare("SELECT * FROM change WHERE status = 'applying'").all()) {
        const other = read(row)
        if (other.status !== 'applying') continue
        const taken = [...writes.of(other).keys()].find((k) => writes.mine.has(k))
        if (taken) {
          throw new ChangeError(
            'state',
            `Another change is writing the ${writes.mine.get(taken)} right now: ${other.title}. Nothing was written. Try again when it is finished.`,
          )
        }
      }
    }
    db.prepare("UPDATE change SET status = 'applying', owner = ? WHERE id = ?").run(
      `${INSTANCE}:${Date.now()}`,
      id,
    )
    return { ...change, status: 'applying' }
  })
}

/** Call the result when the change has ended. */
export function keepAlive(id: string): () => void {
  working.add(id)
  const timer = setInterval(() => {
    try {
      getDb()
        .prepare("UPDATE change SET owner = ? WHERE id = ? AND status = 'applying'")
        .run(`${INSTANCE}:${Date.now()}`, id)
    } catch {
      // Busy database: the next beat is soon enough.
    }
  }, BEAT_MS)
  timer.unref()
  return () => {
    clearInterval(timer)
    working.delete(id)
  }
}

export function releasePending(id: string): void {
  transact((db) => {
    db.prepare(
      "UPDATE change SET status = 'pending', owner = NULL WHERE id = ? AND status = 'applying' AND owner LIKE ? || ':%'",
    ).run(id, INSTANCE)
  })
}

export function rejectPending(id: string): Change {
  return transact((db) => {
    const change = getChange(id)
    if (!change) throw new ChangeError('not_found', `Change "${id}" not found.`)
    if (change.status !== 'pending' && change.status !== 'expired') {
      throw new ChangeError('state', `This change is already ${change.status}.`)
    }
    db.prepare("UPDATE change SET status = 'rejected' WHERE id = ?").run(id)
    return { ...change, status: 'rejected' }
  })
}

export function saveChange(change: Change): Change {
  const next = { ...change, updatedAt: new Date().toISOString() }
  // A share link is a credential: it is handed to the caller once and never written down.
  const { shareUrl: _secret, ...receipt } = next.receipt ?? ({} as NonNullable<Change['receipt']>)
  const body = next.receipt ? { ...next, receipt } : next
  getDb()
    .prepare('UPDATE change SET status = ?, body = ? WHERE id = ?')
    .run(next.status, JSON.stringify(body), next.id)
  return next
}

/** Changes when another process (the CLI, an MCP server) writes to the state database. */
export function externalWriteCounter(): number {
  return Number(Object.values(getDb().prepare('PRAGMA data_version').get() ?? {})[0] ?? 0)
}
