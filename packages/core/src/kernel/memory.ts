/**
 * Persistent SQLite Storage Topology & Policy Exemption Memory.
 *
 * Gives Storage Agent durable cross-session operational memory:
 * - Remembers discovered bucket profiles, regions, lakehouse table paths, and cost baselines
 *   so new sessions do not waste tool calls re-discovering known topology.
 * - Tracks human-approved Compliance Exemptions (e.g. `public_exposure` exempted on a
 *   known static website bucket) respected by WatchDaemon & Fleet Posture Audit.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { redactText } from '../security/redact.js'

export type MemoryCategory = 'bucket_profile' | 'cost_baseline' | 'exemption' | 'note'

export interface TopologyMemoryItem {
  id: string
  accountId: string | null
  bucket: string | null
  category: MemoryCategory
  key: string
  value: string
  reason?: string | null
  updatedAt: string
}

export interface UpsertMemoryInput {
  accountId?: string | null
  bucket?: string | null
  category: MemoryCategory
  key: string
  value: string
  reason?: string | null
}

interface RawMemoryRow {
  id: string
  account_id: string | null
  bucket: string | null
  category: string
  mem_key: string
  mem_value: string
  reason: string | null
  updated_at: string
}

export class TopologyMemoryStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS topology_memory (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        bucket TEXT,
        category TEXT NOT NULL,
        mem_key TEXT NOT NULL,
        mem_value TEXT NOT NULL,
        reason TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_topology_memory_uniq
        ON topology_memory(COALESCE(account_id, ''), COALESCE(bucket, ''), category, mem_key);
    `)
  }

  upsert(input: UpsertMemoryInput): TopologyMemoryItem {
    const accountId = input.accountId?.trim() || null
    const bucket = input.bucket?.trim() || null
    const key = input.key.trim().slice(0, 120)
    const value = redactText(input.value.trim()).slice(0, 2000)
    const reason = input.reason ? redactText(input.reason.trim()).slice(0, 500) : null
    if (!key) throw new Error('Memory key is required.')

    const existing = this.db
      .prepare(
        `SELECT id FROM topology_memory
         WHERE COALESCE(account_id, '') = COALESCE(?, '')
           AND COALESCE(bucket, '') = COALESCE(?, '')
           AND category = ?
           AND mem_key = ?`,
      )
      .get(accountId, bucket, input.category, key) as { id: string } | undefined

    const id = existing?.id ?? randomUUID()
    const now = new Date().toISOString()

    if (existing) {
      this.db
        .prepare(
          `UPDATE topology_memory
           SET mem_value = ?, reason = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(value, reason, now, id)
    } else {
      this.db
        .prepare(
          `INSERT INTO topology_memory (id, account_id, bucket, category, mem_key, mem_value, reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, accountId, bucket, input.category, key, value, reason, now)
    }

    return {
      id,
      accountId,
      bucket,
      category: input.category,
      key,
      value,
      reason,
      updatedAt: now,
    }
  }

  list(filter?: {
    accountId?: string
    bucket?: string
    category?: MemoryCategory
    limit?: number
  }): TopologyMemoryItem[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter?.accountId) {
      clauses.push('account_id = ?')
      params.push(filter.accountId)
    }
    if (filter?.bucket) {
      clauses.push('bucket = ?')
      params.push(filter.bucket)
    }
    if (filter?.category) {
      clauses.push('category = ?')
      params.push(filter.category)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(filter?.limit ?? 100, 500))
    params.push(limit)
    const rows = this.db
      .prepare(`SELECT * FROM topology_memory ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...(params as string[])) as unknown as RawMemoryRow[]
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      bucket: r.bucket,
      category: r.category as MemoryCategory,
      key: r.mem_key,
      value: r.mem_value,
      reason: r.reason,
      updatedAt: r.updated_at,
    }))
  }

  remove(id: string): boolean {
    const res = this.db.prepare('DELETE FROM topology_memory WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  /** Check whether a specific compliance/watch rule is exempted for an account+bucket. */
  isExempted(accountId: string, bucket: string, ruleKey: string): TopologyMemoryItem | null {
    const row = this.db
      .prepare(
        `SELECT * FROM topology_memory
         WHERE category = 'exemption'
           AND (account_id IS NULL OR account_id = ?)
           AND (bucket IS NULL OR bucket = ?)
           AND mem_key = ?
         LIMIT 1`,
      )
      .get(accountId, bucket, ruleKey) as RawMemoryRow | undefined
    if (!row) return null
    return {
      id: row.id,
      accountId: row.account_id,
      bucket: row.bucket,
      category: 'exemption',
      key: row.mem_key,
      value: row.mem_value,
      reason: row.reason,
      updatedAt: row.updated_at,
    }
  }

  /** Compact prompt summary injected into AgentKernel system prompt (bounded). */
  promptSummary(maxItems = 25): string {
    const items = this.list({ limit: maxItems })
    if (items.length === 0) return '(no saved topology notes or exemptions)'
    return items
      .map(
        (m) =>
          `- [${m.category}] ${m.bucket ? `s3://${m.bucket} ` : ''}${m.key}=${m.value}${m.reason ? ` (${m.reason})` : ''}`,
      )
      .join('\n')
  }
}
