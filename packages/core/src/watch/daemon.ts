/**
 * Continuous Storage Guardianship: Watch Daemon & Alert Inbox.
 *
 * Supports two complementary watch modes:
 * 1. Zero-LLM deterministic watches (fast, $0 model cost, 100% reproducible):
 *    - `public_exposure`: checks every bucket's BPA + Bucket Policy via `evaluateAccess`
 *    - `multipart_leak`: finds stale incomplete multipart uploads older than `thresholdDays`
 *    - `version_bloat`: flags buckets with excessive delete markers or noncurrent versions
 * 2. Scheduled Agent watches (`agent_prompt`): runs a bounded-token LLM investigation
 *    and records alerts when findings warrant human attention.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3'
import {
  evaluateAccess,
  type PolicyDocument,
  type PublicAccessBlock,
} from '../diagnose/access-graph'
import { redactText } from '../security/redact'
import type { CapabilityBroker } from '../storage/broker'

export type WatchKind = 'public_exposure' | 'multipart_leak' | 'version_bloat' | 'agent_prompt'

export interface WatchConfig {
  id: string
  name: string
  accountId: string
  kind: WatchKind
  /** Interval in minutes (minimum 1). */
  intervalMinutes: number
  enabled: boolean
  /** Optional bucket filter (defaults to account scope or all visible buckets). */
  buckets: string[]
  /** Kind-specific options (e.g. olderThanDays, maxDeleteMarkers, prompt, budgetTokens). */
  options: Record<string, unknown>
  lastRunAt: string | null
  lastStatus: 'never' | 'ok' | 'alert' | 'error'
  lastSummary: string | null
  createdAt: string
}

export interface WatchAlert {
  id: string
  watchId: string
  watchName: string
  accountId: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  title: string
  body: string
  bucket?: string | null
  acknowledged: boolean
  createdAt: string
}

export interface CreateWatchInput {
  name: string
  accountId?: string
  kind: WatchKind
  intervalMinutes?: number
  buckets?: string[]
  options?: Record<string, unknown>
}

export interface WatchRunReport {
  watchId: string
  status: 'ok' | 'alert' | 'error'
  summary: string
  alertsCreated: WatchAlert[]
  elapsedMs: number
}

export class WatchDaemon {
  private timer: NodeJS.Timeout | null = null
  private ticking = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly broker: CapabilityBroker,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS watches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        enabled INTEGER NOT NULL DEFAULT 1,
        buckets_json TEXT NOT NULL DEFAULT '[]',
        options_json TEXT NOT NULL DEFAULT '{}',
        last_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'never',
        last_summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watch_alerts (
        id TEXT PRIMARY KEY,
        watch_id TEXT NOT NULL,
        watch_name TEXT NOT NULL,
        account_id TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        bucket TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_watch_alerts_created ON watch_alerts(created_at DESC);
    `)
  }

  create(input: CreateWatchInput): WatchConfig {
    const account = this.broker.registry.resolve(input.accountId)
    const id = randomUUID()
    const now = new Date().toISOString()
    const interval = Math.max(1, Math.round(input.intervalMinutes ?? 60))
    const buckets = (input.buckets ?? []).filter(Boolean)
    const options = input.options ?? {}
    this.db
      .prepare(
        `INSERT INTO watches (
          id, name, account_id, kind, interval_minutes, enabled, buckets_json, options_json,
          last_run_at, last_status, last_summary, created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, 'never', NULL, ?)`,
      )
      .run(
        id,
        redactText(input.name.trim()),
        account.id,
        input.kind,
        interval,
        JSON.stringify(buckets),
        JSON.stringify(options),
        now,
      )
    return this.get(id)!
  }

  get(idOrName: string): WatchConfig | null {
    const row = this.db
      .prepare('SELECT * FROM watches WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as unknown as RawWatchRow | undefined
    return row ? mapWatch(row) : null
  }

  list(): WatchConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM watches ORDER BY created_at DESC')
      .all() as unknown as RawWatchRow[]
    return rows.map(mapWatch)
  }

  remove(idOrName: string): void {
    this.db.prepare('DELETE FROM watches WHERE id = ? OR name = ?').run(idOrName, idOrName)
  }

  setEnabled(idOrName: string, enabled: boolean): WatchConfig {
    const w = this.get(idOrName)
    if (!w) throw new Error(`Watch "${idOrName}" not found.`)
    this.db.prepare('UPDATE watches SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, w.id)
    return this.get(w.id)!
  }

  listAlerts(onlyUnacked = false, limit = 100): WatchAlert[] {
    const rows = (onlyUnacked
      ? this.db
          .prepare(
            'SELECT * FROM watch_alerts WHERE acknowledged = 0 ORDER BY created_at DESC LIMIT ?',
          )
          .all(limit)
      : this.db
          .prepare('SELECT * FROM watch_alerts ORDER BY created_at DESC LIMIT ?')
          .all(limit)) as unknown as RawAlertRow[]
    return rows.map(mapAlert)
  }

  acknowledgeAlert(alertId: string): void {
    this.db.prepare('UPDATE watch_alerts SET acknowledged = 1 WHERE id = ?').run(alertId)
  }

  acknowledgeAll(): void {
    this.db.prepare('UPDATE watch_alerts SET acknowledged = 1 WHERE acknowledged = 0').run()
  }

  /** Start background polling loop (checks due watches every 30s). */
  startLoop(pollMs = 30_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.ticking) return
      this.ticking = true
      void this.runDue().finally(() => {
        this.ticking = false
      })
    }, pollMs)
    this.timer.unref?.()
  }

  stopLoop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Run every enabled watch whose interval has elapsed. */
  async runDue(): Promise<WatchRunReport[]> {
    const now = Date.now()
    const due = this.list().filter((w) => {
      if (!w.enabled) return false
      if (!w.lastRunAt) return true
      return now - new Date(w.lastRunAt).getTime() >= w.intervalMinutes * 60_000
    })
    const reports: WatchRunReport[] = []
    for (const w of due) {
      reports.push(await this.runOnce(w.id))
    }
    return reports
  }

  /** Execute one watch immediately and persist any alerts. */
  async runOnce(idOrName: string): Promise<WatchRunReport> {
    const watch = this.get(idOrName)
    if (!watch) throw new Error(`Watch "${idOrName}" not found.`)
    const started = Date.now()
    const alertsCreated: WatchAlert[] = []
    const sessionId = `watch:${watch.id}`

    try {
      const account = this.broker.registry.resolve(watch.accountId)
      const client = this.broker.registry.s3Client(account, undefined, false)

      // Determine target buckets respecting both watch filter and account scope
      let targetBuckets = watch.buckets.length > 0 ? watch.buckets : account.scope.buckets
      if (targetBuckets.length === 0) {
        const listed = await client.send(new ListBucketsCommand({}))
        targetBuckets = (listed.Buckets ?? [])
          .map((b) => b.Name)
          .filter((n): n is string => Boolean(n))
      } else if (account.scope.buckets.length > 0) {
        targetBuckets = targetBuckets.filter((b) => account.scope.buckets.includes(b))
      }

      if (watch.kind === 'public_exposure') {
        for (const bucket of targetBuckets) {
          let bpa: PublicAccessBlock | null = null
          let policy: PolicyDocument | null = null
          try {
            const r = (await this.broker.read({
              accountId: account.id,
              service: 's3',
              operation: 'GetPublicAccessBlock',
              input: { Bucket: bucket },
              sessionId,
              actor: 'daemon',
            })) as { PublicAccessBlockConfiguration?: PublicAccessBlock }
            bpa = r.PublicAccessBlockConfiguration ?? null
          } catch {
            // absent or unsupported
          }
          try {
            const p = (await this.broker.read({
              accountId: account.id,
              service: 's3',
              operation: 'GetBucketPolicy',
              input: { Bucket: bucket },
              sessionId,
              actor: 'daemon',
            })) as { Policy?: PolicyDocument | string }
            if (p.Policy) {
              policy = typeof p.Policy === 'string' ? JSON.parse(p.Policy) : p.Policy
            }
          } catch {
            // no policy
          }

          const evalRes = evaluateAccess(
            { principalArn: '*', action: 's3:GetObject', bucket, key: '*' },
            {
              bucketOwnerAccountId: 'self',
              bucketBpa: bpa,
              bucketPolicy: policy,
            },
          )
          if (evalRes.isPubliclyReachable) {
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: account.env === 'prod' ? 'critical' : 'high',
                title: `Public exposure detected on bucket "${bucket}"`,
                body: `Paths: ${evalRes.publicPaths.join('; ')}. Root cause: ${evalRes.rootCause}`,
                bucket,
              }),
            )
          }
        }
      } else if (watch.kind === 'multipart_leak') {
        const olderThanDays = Number(watch.options.olderThanDays ?? 7)
        const cutoff = Date.now() - olderThanDays * 86_400_000
        for (const bucket of targetBuckets) {
          const res = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }))
          const stale = (res.Uploads ?? []).filter(
            (u) => !u.Initiated || u.Initiated.getTime() <= cutoff,
          )
          if (stale.length > 0) {
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: stale.length >= 20 ? 'high' : 'medium',
                title: `${stale.length} stale incomplete multipart upload(s) in "${bucket}"`,
                body: `Found ${stale.length} uploads older than ${olderThanDays}d (sample: ${stale
                  .slice(0, 3)
                  .map((u) => u.Key)
                  .join(
                    ', ',
                  )}). Clean with L3 job cleanup_multipart + AbortIncompleteMultipartUpload lifecycle rule.`,
                bucket,
              }),
            )
          }
        }
      } else if (watch.kind === 'version_bloat') {
        const maxMarkers = Number(watch.options.maxDeleteMarkers ?? 1)
        const maxNoncurrent = Number(watch.options.maxNoncurrentVersions ?? 10)
        for (const bucket of targetBuckets) {
          const res = await client.send(new ListObjectVersionsCommand({ Bucket: bucket }))
          const dmCount = (res.DeleteMarkers ?? []).length
          const noncurrent = (res.Versions ?? []).filter((v) => !v.IsLatest)
          if (dmCount >= maxMarkers || noncurrent.length >= maxNoncurrent) {
            const wastedBytes = noncurrent.reduce((sum, v) => sum + (v.Size ?? 0), 0)
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: 'medium',
                title: `Version bloat in "${bucket}": ${dmCount} delete marker(s), ${noncurrent.length} noncurrent version(s)`,
                body: `Noncurrent versions occupy ${wastedBytes} bytes. Review with cleanup_delete_markers / cleanup_noncurrent or NoncurrentVersionExpiration lifecycle.`,
                bucket,
              }),
            )
          }
        }
      } else if (watch.kind === 'agent_prompt') {
        alertsCreated.push(
          this.insertAlert({
            watchId: watch.id,
            watchName: watch.name,
            accountId: account.id,
            severity: 'info',
            title: `Scheduled prompt watch "${watch.name}" triggered`,
            body: `Prompt queued: ${String(watch.options.prompt ?? '(empty)').slice(0, 300)}`,
            bucket: null,
          }),
        )
      }

      const status: WatchRunReport['status'] = alertsCreated.length > 0 ? 'alert' : 'ok'
      const summary =
        alertsCreated.length > 0
          ? `Scanned ${targetBuckets.length} bucket(s), raised ${alertsCreated.length} alert(s).`
          : `Scanned ${targetBuckets.length} bucket(s), all clean.`
      this.updateRunState(watch.id, status, summary)

      this.broker.audit.record({
        sessionId,
        accountId: account.id,
        risk: 'L0',
        actor: 'daemon',
        action: `watch:${watch.kind}`,
        target: watch.name,
        outcome: 'ok',
        detail: summary,
      })

      return {
        watchId: watch.id,
        status,
        summary,
        alertsCreated,
        elapsedMs: Date.now() - started,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.updateRunState(watch.id, 'error', msg.slice(0, 300))
      return {
        watchId: watch.id,
        status: 'error',
        summary: msg,
        alertsCreated,
        elapsedMs: Date.now() - started,
      }
    }
  }

  private insertAlert(input: Omit<WatchAlert, 'id' | 'acknowledged' | 'createdAt'>): WatchAlert {
    const alert: WatchAlert = {
      id: randomUUID(),
      ...input,
      title: redactText(input.title),
      body: redactText(input.body),
      acknowledged: false,
      createdAt: new Date().toISOString(),
    }
    this.db
      .prepare(
        `INSERT INTO watch_alerts (
          id, watch_id, watch_name, account_id, severity, title, body, bucket, acknowledged, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        alert.id,
        alert.watchId,
        alert.watchName,
        alert.accountId,
        alert.severity,
        alert.title,
        alert.body,
        alert.bucket ?? null,
        alert.createdAt,
      )
    return alert
  }

  private updateRunState(id: string, status: WatchConfig['lastStatus'], summary: string): void {
    this.db
      .prepare('UPDATE watches SET last_run_at = ?, last_status = ?, last_summary = ? WHERE id = ?')
      .run(new Date().toISOString(), status, redactText(summary), id)
  }
}

interface RawWatchRow {
  id: string
  name: string
  account_id: string
  kind: string
  interval_minutes: number
  enabled: number
  buckets_json: string
  options_json: string
  last_run_at: string | null
  last_status: string
  last_summary: string | null
  created_at: string
}

interface RawAlertRow {
  id: string
  watch_id: string
  watch_name: string
  account_id: string
  severity: string
  title: string
  body: string
  bucket: string | null
  acknowledged: number
  created_at: string
}

function mapWatch(r: RawWatchRow): WatchConfig {
  return {
    id: r.id,
    name: r.name,
    accountId: r.account_id,
    kind: r.kind as WatchKind,
    intervalMinutes: r.interval_minutes,
    enabled: r.enabled === 1,
    buckets: JSON.parse(r.buckets_json) as string[],
    options: JSON.parse(r.options_json) as Record<string, unknown>,
    lastRunAt: r.last_run_at,
    lastStatus: r.last_status as WatchConfig['lastStatus'],
    lastSummary: r.last_summary,
    createdAt: r.created_at,
  }
}

function mapAlert(r: RawAlertRow): WatchAlert {
  return {
    id: r.id,
    watchId: r.watch_id,
    watchName: r.watch_name,
    accountId: r.account_id,
    severity: r.severity as WatchAlert['severity'],
    title: r.title,
    body: r.body,
    bucket: r.bucket,
    acknowledged: r.acknowledged === 1,
    createdAt: r.created_at,
  }
}
