/** The change queue on disk. Every process (workbench, CLI, MCP server) sees and locks the same rows. */
import { randomUUID } from 'node:crypto'
import { getDb, transact } from '../state/db.js'
import { ChangeError } from './errors.js'
import type { Change, ChangeStatus } from './types.js'

const PENDING_TTL_MS = 24 * 3600_000
const INSTANCE = `${process.pid}:${randomUUID()}`

function ownerAlive(owner: string): boolean {
  if (owner === INSTANCE) return true
  const pid = Number(owner.split(':')[0])
  // Same pid but another instance: the earlier process died and its pid was reused by us.
  if (!Number.isInteger(pid) || pid === process.pid) return false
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
  if (change.status === 'applying' && !ownerAlive(String(row.owner ?? ''))) {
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
       WHERE (?1 IS NULL OR json_extract(body, '$.connectionId') = ?1)
         AND (?2 IS NULL OR json_extract(body, '$.bucket') = ?2)
       ORDER BY created_at DESC, rowid DESC LIMIT ?3`,
    )
    .all(opts.connectionId ?? null, opts.bucket ?? null, opts.limit ?? 100)
    .map(read)
}

/** Atomically take a pending change. Only one caller, in any process, can win. */
export function claimChange(id: string): Change {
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
    db.prepare("UPDATE change SET status = 'applying', owner = ? WHERE id = ?").run(INSTANCE, id)
    return { ...change, status: 'applying' }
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
