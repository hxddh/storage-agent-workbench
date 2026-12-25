/**
 * Tamper-evident append-only audit log backed by Node's built-in SQLite.
 *
 * Every entry hashes `(prev_hash | timestamp | session | account | risk | actor | action | target | outcome | detail)`
 * with SHA-256, forming a verifiable hash chain.
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AuditEntry, RiskLevel } from '../types.js'
import { redactText } from './redact.js'

const GENESIS_HASH = '0'.repeat(64)

export interface AuditInput {
  sessionId: string
  accountId?: string | null
  risk: RiskLevel
  actor: AuditEntry['actor']
  action: string
  target: string
  outcome: AuditEntry['outcome']
  detail?: string | null
}

function computeHash(
  prevHash: string,
  timestamp: string,
  entry: Omit<AuditEntry, 'id' | 'timestamp' | 'prevHash' | 'hash'>,
): string {
  return createHash('sha256')
    .update(
      [
        prevHash,
        timestamp,
        entry.sessionId,
        entry.accountId ?? '',
        entry.risk,
        entry.actor,
        entry.action,
        entry.target,
        entry.outcome,
        entry.detail ?? '',
      ].join('\u001f'),
    )
    .digest('hex')
}

export class AuditLog {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        session_id TEXT NOT NULL,
        account_id TEXT,
        risk TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail TEXT,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id);
      CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(timestamp);
    `)
  }

  record(input: AuditInput): AuditEntry {
    const timestamp = new Date().toISOString()
    const cleanTarget = redactText(input.target).slice(0, 500)
    const cleanDetail = input.detail ? redactText(input.detail).slice(0, 1000) : null
    const payload = {
      sessionId: input.sessionId,
      accountId: input.accountId ?? null,
      risk: input.risk,
      actor: input.actor,
      action: input.action,
      target: cleanTarget,
      outcome: input.outcome,
      detail: cleanDetail,
    }

    let useSavepoint = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/within a transaction/i.test(msg)) {
        useSavepoint = true
        this.db.exec('SAVEPOINT audit_record_sp')
      } else {
        throw err
      }
    }

    try {
      const last = this.db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as
        | { hash: string }
        | undefined
      const prevHash = last?.hash ?? GENESIS_HASH
      const hash = computeHash(prevHash, timestamp, payload)
      const res = this.db
        .prepare(
          `INSERT INTO audit_log
           (timestamp, session_id, account_id, risk, actor, action, target, outcome, detail, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          timestamp,
          payload.sessionId,
          payload.accountId,
          payload.risk,
          payload.actor,
          payload.action,
          payload.target,
          payload.outcome,
          payload.detail,
          prevHash,
          hash,
        )
      if (useSavepoint) {
        this.db.exec('RELEASE SAVEPOINT audit_record_sp')
      } else {
        this.db.exec('COMMIT')
      }
      return {
        id: Number(res.lastInsertRowid),
        timestamp,
        ...payload,
        prevHash,
        hash,
      }
    } catch (err) {
      try {
        if (useSavepoint) {
          this.db.exec('ROLLBACK TO SAVEPOINT audit_record_sp')
          this.db.exec('RELEASE SAVEPOINT audit_record_sp')
        } else {
          this.db.exec('ROLLBACK')
        }
      } catch {
        // Ignore rollback failure on already-aborted tx
      }
      throw err
    }
  }

  list(limit = 100, sessionId?: string): AuditEntry[] {
    const rows = (
      sessionId
        ? this.db
            .prepare('SELECT * FROM audit_log WHERE session_id = ? ORDER BY id DESC LIMIT ?')
            .all(sessionId, limit)
        : this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit)
    ) as Record<string, unknown>[]
    return rows.map(mapRow)
  }

  /** Verify the entire audit chain has not been tampered with. */
  verifyChain(): { valid: boolean; count: number; brokenAtId?: number } {
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all() as Record<
      string,
      unknown
    >[]
    let expectedPrev = GENESIS_HASH
    for (const raw of rows) {
      const entry = mapRow(raw)
      if (entry.prevHash !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: entry.id }
      }
      const expectedHash = computeHash(entry.prevHash, entry.timestamp, {
        sessionId: entry.sessionId,
        accountId: entry.accountId,
        risk: entry.risk,
        actor: entry.actor,
        action: entry.action,
        target: entry.target,
        outcome: entry.outcome,
        detail: entry.detail ?? null,
      })
      if (entry.hash !== expectedHash) {
        return { valid: false, count: rows.length, brokenAtId: entry.id }
      }
      expectedPrev = entry.hash
    }
    return { valid: true, count: rows.length }
  }
}

function mapRow(row: Record<string, unknown>): AuditEntry {
  return {
    id: Number(row.id),
    timestamp: String(row.timestamp),
    sessionId: String(row.session_id),
    accountId: row.account_id ? String(row.account_id) : null,
    risk: String(row.risk) as RiskLevel,
    actor: String(row.actor) as AuditEntry['actor'],
    action: String(row.action),
    target: String(row.target),
    outcome: String(row.outcome) as AuditEntry['outcome'],
    detail: row.detail ? String(row.detail) : null,
    prevHash: String(row.prev_hash),
    hash: String(row.hash),
  }
}
