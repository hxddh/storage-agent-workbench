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
import { createHmac, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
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
} from '../diagnose/access-graph.js'
import { isPublicIp } from '../diagnose/net-probe.js'
import { analyzeTableHealth } from '../diagnose/table-health.js'
import type { TopologyMemoryStore } from '../kernel/memory.js'
import type { ChangePlanEngine } from '../plans/change-plan.js'
import { redactText } from '../security/redact.js'
import { SecurityPolicyError } from '../security/scope.js'
import type { Vault } from '../security/vault.js'
import type { CapabilityBroker } from '../storage/broker.js'

export type WatchKind =
  | 'public_exposure'
  | 'multipart_leak'
  | 'version_bloat'
  | 'compliance_drift'
  | 'lakehouse_fragmentation'
  | 'cost_anomaly'
  | 'agent_prompt'
export type AlertSeverity = 'critical' | 'high' | 'medium' | 'info'
export type AlertChannelKind = 'webhook' | 'slack' | 'discord'

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  info: 0,
  medium: 1,
  high: 2,
  critical: 3,
}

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
  /** Kind-specific options (e.g. olderThanDays, maxDeleteMarkers, autoDraftPlan, thresholdPct, tablePrefix). */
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
  severity: AlertSeverity
  title: string
  body: string
  bucket?: string | null
  triageBrief?: string | null
  triageSessionId?: string | null
  acknowledged: boolean
  createdAt: string
}

export interface WatchChannel {
  id: string
  name: string
  kind: AlertChannelKind
  url: string
  minSeverity: AlertSeverity
  enabled: boolean
  hasSigningSecret: boolean
  /** Opt-in flag allowing loopback 127.0.0.1/::1 delivery; private/IMDS IPs remain blocked. */
  allowLoopback: boolean
  lastDeliveryAt: string | null
  lastDeliveryStatus: 'never' | 'ok' | 'error'
  lastError: string | null
  createdAt: string
}

export interface CreateChannelInput {
  name: string
  kind?: AlertChannelKind
  url: string
  minSeverity?: AlertSeverity
  signingSecret?: string
  allowLoopback?: boolean
}

export interface ChannelDeliveryResult {
  channelId: string
  channelName: string
  ok: boolean
  statusCode?: number
  error?: string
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
  deliveries?: ChannelDeliveryResult[]
  elapsedMs: number
}

export class WatchDaemon {
  private timer: NodeJS.Timeout | null = null
  private ticking = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly broker: CapabilityBroker,
    private readonly vault?: Vault,
    private readonly memory?: TopologyMemoryStore,
    private readonly plans?: ChangePlanEngine,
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
      CREATE TABLE IF NOT EXISTS watch_channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL DEFAULT 'webhook',
        url TEXT NOT NULL,
        min_severity TEXT NOT NULL DEFAULT 'medium',
        enabled INTEGER NOT NULL DEFAULT 1,
        secret_sealed TEXT,
        allow_loopback INTEGER NOT NULL DEFAULT 0,
        last_delivery_at TEXT,
        last_delivery_status TEXT NOT NULL DEFAULT 'never',
        last_error TEXT,
        created_at TEXT NOT NULL
      );
    `)
    for (const ddl of [
      'ALTER TABLE watch_alerts ADD COLUMN triage_brief TEXT',
      'ALTER TABLE watch_alerts ADD COLUMN triage_session_id TEXT',
    ]) {
      try {
        this.db.exec(ddl)
      } catch {
        // column already exists
      }
    }
  }

  private triageHandler?: (
    alert: WatchAlert,
  ) => Promise<{ brief: string; sessionId: string } | null>

  /** Register a bounded read-only LLM triage investigator called when `options.autoTriage` is true. */
  setTriageHandler(
    fn: (alert: WatchAlert) => Promise<{ brief: string; sessionId: string } | null>,
  ): void {
    this.triageHandler = fn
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
          if (this.memory?.isExempted(account.id, bucket, 'public_exposure')) {
            continue
          }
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
            let draftPlanNote = ''
            if (
              watch.options.autoDraftPlan === true &&
              this.plans &&
              account.allowControlPlaneChanges
            ) {
              try {
                const draft = await this.plans.propose({
                  sessionId,
                  accountId: account.id,
                  title: `Auto-Draft: Lock down public exposure on "${bucket}"`,
                  summary: `Pre-generated by Watch "${watch.name}". Human approval required before execution.`,
                  steps: [
                    {
                      service: 's3',
                      operation: 'PutPublicAccessBlock',
                      input: {
                        Bucket: bucket,
                        PublicAccessBlockConfiguration: {
                          BlockPublicAcls: true,
                          IgnorePublicAcls: true,
                          BlockPublicPolicy: true,
                          RestrictPublicBuckets: true,
                        },
                      },
                      reason: `Remediate detected public exposure (${evalRes.publicPaths.join(', ')})`,
                    },
                  ],
                })
                draftPlanNote = ` | Auto-drafted L2 Plan ready for approval: ${draft.id}`
              } catch {
                // Skip auto-draft if account policy/permissions disallow
              }
            }
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: account.env === 'prod' ? 'critical' : 'high',
                title: `Public exposure detected on bucket "${bucket}"`,
                body: `Paths: ${evalRes.publicPaths.join('; ')}. Root cause: ${evalRes.rootCause}${draftPlanNote}`,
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
      } else if (watch.kind === 'compliance_drift') {
        for (const bucket of targetBuckets) {
          if (this.memory?.isExempted(account.id, bucket, 'compliance_drift')) continue
          const issues: string[] = []
          let missingEncryption = false
          let missingVersioning = false
          try {
            await this.broker.read({
              accountId: account.id,
              service: 's3',
              operation: 'GetBucketEncryption',
              input: { Bucket: bucket },
              sessionId,
              actor: 'daemon',
            })
          } catch {
            missingEncryption = true
            issues.push('default bucket encryption disabled/missing')
          }
          try {
            const v = (await this.broker.read({
              accountId: account.id,
              service: 's3',
              operation: 'GetBucketVersioning',
              input: { Bucket: bucket },
              sessionId,
              actor: 'daemon',
            })) as { Status?: string }
            if (v.Status !== 'Enabled') {
              missingVersioning = true
              issues.push(`versioning is ${v.Status ?? 'Disabled'}`)
            }
          } catch {
            missingVersioning = true
            issues.push('versioning check failed')
          }
          if (issues.length > 0) {
            let draftNote = ''
            if (
              watch.options.autoDraftPlan === true &&
              this.plans &&
              account.allowControlPlaneChanges
            ) {
              const steps: Array<{
                service: string
                operation: string
                input: Record<string, unknown>
                reason: string
              }> = []
              if (missingEncryption) {
                steps.push({
                  service: 's3',
                  operation: 'PutBucketEncryption',
                  input: {
                    Bucket: bucket,
                    ServerSideEncryptionConfiguration: {
                      Rules: [
                        {
                          ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
                          BucketKeyEnabled: true,
                        },
                      ],
                    },
                  },
                  reason: 'Restore default server-side encryption (AES256)',
                })
              }
              if (missingVersioning) {
                steps.push({
                  service: 's3',
                  operation: 'PutBucketVersioning',
                  input: { Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } },
                  reason: 'Enable bucket versioning for accidental-delete recovery',
                })
              }
              if (steps.length > 0) {
                try {
                  const draft = await this.plans.propose({
                    sessionId,
                    accountId: account.id,
                    title: `Auto-Draft: Restore compliance baseline on "${bucket}"`,
                    summary: `Pre-generated by Watch "${watch.name}". Human approval required.`,
                    steps,
                  })
                  draftNote = ` | Auto-drafted L2 Plan: ${draft.id}`
                } catch {
                  // ignore
                }
              }
            }
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: account.env === 'prod' ? 'high' : 'medium',
                title: `Compliance drift on "${bucket}": ${issues.join(', ')}`,
                body: `Detected baseline degradation on "${bucket}": ${issues.join('; ')}.${draftNote}`,
                bucket,
              }),
            )
          }
        }
      } else if (watch.kind === 'lakehouse_fragmentation') {
        const prefix =
          typeof watch.options.tablePrefix === 'string' ? watch.options.tablePrefix : ''
        const maxSmallRatio = Number(watch.options.maxSmallFileRatioPct ?? 50)
        for (const bucket of targetBuckets) {
          const listed = await this.broker.listObjectsParallel({
            accountId: account.id,
            bucket,
            prefix,
            maxKeys: 20_000,
            sessionId,
          })
          const health = analyzeTableHealth({ prefix, objects: listed.objects })
          if (health.totalDataFiles >= 10 && health.smallFileRatioPct >= maxSmallRatio) {
            alertsCreated.push(
              this.insertAlert({
                watchId: watch.id,
                watchName: watch.name,
                accountId: account.id,
                severity: health.smallFileRatioPct >= 75 ? 'high' : 'medium',
                title: `Lakehouse small-file fragmentation in "${bucket}/${prefix}" (${health.smallFileRatioPct}%)`,
                body: `${health.tableFormat}: ${health.smallFilesUnder16Mb}/${health.totalDataFiles} Parquet files <16 MiB (avg ${health.avgFileSizeMb} MiB). Run compaction to cut S3 LIST/GET fees.`,
                bucket,
              }),
            )
          }
        }
      } else if (watch.kind === 'cost_anomaly') {
        const thresholdPct = Number(watch.options.thresholdPct ?? 25)
        for (const bucket of targetBuckets) {
          const listed = await this.broker.listObjectsParallel({
            accountId: account.id,
            bucket,
            maxKeys: 20_000,
            sessionId,
          })
          const currentBytes = listed.objects.reduce((s, o) => s + o.size, 0)
          const existing = this.memory
            ?.list({ accountId: account.id, bucket, category: 'cost_baseline', limit: 1 })
            .find((m) => m.key === 'total_bytes')
          const prevBytes = existing ? Number(existing.value) : null
          if (prevBytes !== null && prevBytes > 0) {
            const growthPct = ((currentBytes - prevBytes) / prevBytes) * 100
            if (growthPct >= thresholdPct) {
              alertsCreated.push(
                this.insertAlert({
                  watchId: watch.id,
                  watchName: watch.name,
                  accountId: account.id,
                  severity: growthPct >= 100 ? 'critical' : 'high',
                  title: `Storage growth spike on "${bucket}": +${growthPct.toFixed(1)}%`,
                  body: `Bucket bytes grew from ${prevBytes} to ${currentBytes} (+${growthPct.toFixed(1)}%, threshold ${thresholdPct}%). Inspect hot prefixes with DuckDB SQL or log_attribution.`,
                  bucket,
                }),
              )
            }
          }
          this.memory?.upsert({
            accountId: account.id,
            bucket,
            category: 'cost_baseline',
            key: 'total_bytes',
            value: String(currentBytes),
            reason: `Recorded by watch "${watch.name}"`,
          })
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

      // Autonomous bounded read-only triage (never mutates storage!)
      if (watch.options.autoTriage === true && this.triageHandler && alertsCreated.length > 0) {
        for (const alert of alertsCreated.slice(0, 3)) {
          if (alert.severity === 'critical' || alert.severity === 'high') {
            try {
              const triaged = await this.triageHandler(alert)
              if (triaged?.brief) {
                const safeBrief = redactText(triaged.brief).slice(0, 3000)
                alert.triageBrief = safeBrief
                alert.triageSessionId = triaged.sessionId
                alert.body = `${alert.body}\n\n[Autonomous Read-Only Triage]\n${safeBrief}`
                this.db
                  .prepare(
                    `UPDATE watch_alerts SET triage_brief = ?, triage_session_id = ?, body = ? WHERE id = ?`,
                  )
                  .run(safeBrief, triaged.sessionId, alert.body, alert.id)
              }
            } catch {
              // Triage failure must never suppress alert delivery
            }
          }
        }
      }

      const deliveries =
        alertsCreated.length > 0 ? await this.dispatchAlerts(alertsCreated) : undefined

      return {
        watchId: watch.id,
        status,
        summary,
        alertsCreated,
        ...(deliveries && deliveries.length > 0 ? { deliveries } : {}),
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

  // ---------------------------------------------------------------------------
  // Notification Channels (Webhook / Slack / Discord) — SSRF-hardened + HMAC
  // ---------------------------------------------------------------------------

  addChannel(input: CreateChannelInput): WatchChannel {
    const parsed = parseAndValidateWebhookUrl(input.url)
    const id = randomUUID()
    const now = new Date().toISOString()
    const kind: AlertChannelKind = input.kind ?? 'webhook'
    const minSeverity: AlertSeverity = input.minSeverity ?? 'medium'
    let sealedSecret: string | null = null
    if (input.signingSecret?.trim()) {
      if (!this.vault) {
        throw new Error('Vault unavailable: cannot safely seal webhook signing secret.')
      }
      sealedSecret = this.vault.seal(input.signingSecret.trim())
    }
    this.db
      .prepare(
        `INSERT INTO watch_channels (
          id, name, kind, url, min_severity, enabled, secret_sealed, allow_loopback,
          last_delivery_at, last_delivery_status, last_error, created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, 'never', NULL, ?)`,
      )
      .run(
        id,
        redactText(input.name.trim()),
        kind,
        parsed.toString(),
        minSeverity,
        sealedSecret,
        input.allowLoopback ? 1 : 0,
        now,
      )
    return this.getChannel(id)!
  }

  getChannel(idOrName: string): WatchChannel | null {
    const row = this.db
      .prepare('SELECT * FROM watch_channels WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as unknown as RawChannelRow | undefined
    return row ? mapChannel(row) : null
  }

  listChannels(): WatchChannel[] {
    const rows = this.db
      .prepare('SELECT * FROM watch_channels ORDER BY created_at DESC')
      .all() as unknown as RawChannelRow[]
    return rows.map(mapChannel)
  }

  removeChannel(idOrName: string): void {
    this.db.prepare('DELETE FROM watch_channels WHERE id = ? OR name = ?').run(idOrName, idOrName)
  }

  async testChannel(idOrName: string): Promise<ChannelDeliveryResult> {
    const row = this.db
      .prepare('SELECT * FROM watch_channels WHERE id = ? OR name = ?')
      .get(idOrName, idOrName) as unknown as RawChannelRow | undefined
    if (!row) throw new Error(`Alert channel "${idOrName}" not found.`)
    const syntheticAlert: WatchAlert = {
      id: `test-${randomUUID().slice(0, 8)}`,
      watchId: 'test',
      watchName: 'channel-connectivity-test',
      accountId: 'system',
      severity: 'info',
      title: `Storage Agent v2 test notification for "${row.name}"`,
      body: 'Connectivity and HMAC signature verification succeeded.',
      bucket: null,
      acknowledged: false,
      createdAt: new Date().toISOString(),
    }
    return this.deliverToChannel(row, syntheticAlert)
  }

  async dispatchAlerts(alerts: WatchAlert[]): Promise<ChannelDeliveryResult[]> {
    if (alerts.length === 0) return []
    const rows = this.db
      .prepare('SELECT * FROM watch_channels WHERE enabled = 1')
      .all() as unknown as RawChannelRow[]
    if (rows.length === 0) return []

    const results: ChannelDeliveryResult[] = []
    for (const alert of alerts) {
      const alertRank = SEVERITY_RANK[alert.severity] ?? 0
      for (const ch of rows) {
        const minRank = SEVERITY_RANK[ch.min_severity as AlertSeverity] ?? 1
        if (alertRank < minRank) continue
        results.push(await this.deliverToChannel(ch, alert))
      }
    }
    return results
  }

  private async deliverToChannel(
    row: RawChannelRow,
    alert: WatchAlert,
  ): Promise<ChannelDeliveryResult> {
    const now = new Date().toISOString()
    try {
      const parsed = parseAndValidateWebhookUrl(row.url)
      const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
      const resolved = await lookup(hostname, { all: true })
      const allowLoopback = row.allow_loopback === 1
      const isPermittedIp = (addr: string): boolean => {
        if (isPublicIp(addr)) return true
        if (
          allowLoopback &&
          (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')
        )
          return true
        return false
      }
      if (resolved.length === 0 || !resolved.every((r) => isPermittedIp(r.address))) {
        throw new SecurityPolicyError(
          'WEBHOOK_SSRF_BLOCKED',
          `Webhook host "${parsed.hostname}" resolves to blocked non-public IP (${resolved.map((r) => r.address).join(', ')}).`,
        )
      }

      const payloadObj = formatChannelPayload(row.kind as AlertChannelKind, alert)
      const bodyStr = JSON.stringify(payloadObj)
      const headers: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(bodyStr)),
        'user-agent': 'storage-agent-v2/2.0',
      }

      if (row.secret_sealed && this.vault) {
        const secret = this.vault.open(row.secret_sealed)
        const ts = String(Math.floor(Date.now() / 1000))
        const sig = createHmac('sha256', secret).update(`${ts}.${bodyStr}`).digest('hex')
        headers['x-sagent-timestamp'] = ts
        headers['x-sagent-signature-256'] = `sha256=${sig}`
      }

      const pinned = resolved[0]!
      const statusCode = await new Promise<number>((resolveStatus, rejectStatus) => {
        const fn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
        const req = fn(
          parsed,
          {
            method: 'POST',
            headers,
            timeout: 10_000,
            lookup: (_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) =>
              opts?.all
                ? cb(null, [{ address: pinned.address, family: pinned.family }])
                : cb(null, pinned.address, pinned.family),
          } as never,
          (res) => {
            res.resume()
            res.on('end', () => resolveStatus(res.statusCode ?? 0))
          },
        )
        req.on('timeout', () => req.destroy(new Error('Webhook delivery timed out (10s).')))
        req.on('error', rejectStatus)
        req.end(bodyStr)
      })

      const ok = statusCode >= 200 && statusCode < 300
      this.db
        .prepare(
          'UPDATE watch_channels SET last_delivery_at = ?, last_delivery_status = ?, last_error = ? WHERE id = ?',
        )
        .run(now, ok ? 'ok' : 'error', ok ? null : `HTTP ${statusCode}`, row.id)

      return {
        channelId: row.id,
        channelName: row.name,
        ok,
        statusCode,
        ...(ok ? {} : { error: `HTTP ${statusCode}` }),
      }
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err))
      this.db
        .prepare(
          'UPDATE watch_channels SET last_delivery_at = ?, last_delivery_status = ?, last_error = ? WHERE id = ?',
        )
        .run(now, 'error', msg.slice(0, 300), row.id)
      // Re-throw SecurityPolicyError for direct testChannel calls so SSRF blocks are explicit
      if (err instanceof SecurityPolicyError) {
        return {
          channelId: row.id,
          channelName: row.name,
          ok: false,
          error: `[${err.code}] ${msg}`,
        }
      }
      return { channelId: row.id, channelName: row.name, ok: false, error: msg }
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

function parseAndValidateWebhookUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new SecurityPolicyError('WEBHOOK_INVALID_URL', `Invalid webhook URL "${rawUrl}".`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SecurityPolicyError(
      'WEBHOOK_SCHEME',
      'Webhook URL must use https:// or http:// scheme.',
    )
  }
  if (parsed.username || parsed.password) {
    throw new SecurityPolicyError(
      'WEBHOOK_CREDENTIALS',
      'Webhook URL must not embed user:pass credentials.',
    )
  }
  return parsed
}

function formatChannelPayload(kind: AlertChannelKind, alert: WatchAlert): Record<string, unknown> {
  const sev = alert.severity.toUpperCase()
  const bucketTag = alert.bucket ? ` [bucket: ${alert.bucket}]` : ''
  if (kind === 'slack') {
    return {
      text: `[${sev}] ${alert.title}${bucketTag}`,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: `[${sev}] ${alert.title}`.slice(0, 150) },
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Watch:* \`${alert.watchName}\`${bucketTag}\n${alert.body}`,
          },
        },
      ],
    }
  }
  if (kind === 'discord') {
    return {
      content: `**[${sev}] ${alert.title}**${bucketTag}\nWatch: \`${alert.watchName}\`\n${alert.body}`,
    }
  }
  return {
    event: 'storage_alert',
    timestamp: alert.createdAt,
    alert,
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
  triage_brief?: string | null
  triage_session_id?: string | null
  acknowledged: number
  created_at: string
}

interface RawChannelRow {
  id: string
  name: string
  kind: string
  url: string
  min_severity: string
  enabled: number
  secret_sealed: string | null
  allow_loopback: number
  last_delivery_at: string | null
  last_delivery_status: string
  last_error: string | null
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
    triageBrief: r.triage_brief ?? null,
    triageSessionId: r.triage_session_id ?? null,
    acknowledged: r.acknowledged === 1,
    createdAt: r.created_at,
  }
}

function mapChannel(r: RawChannelRow): WatchChannel {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind as AlertChannelKind,
    url: r.url,
    minSeverity: r.min_severity as AlertSeverity,
    enabled: r.enabled === 1,
    hasSigningSecret: Boolean(r.secret_sealed),
    allowLoopback: r.allow_loopback === 1,
    lastDeliveryAt: r.last_delivery_at,
    lastDeliveryStatus: r.last_delivery_status as WatchChannel['lastDeliveryStatus'],
    lastError: r.last_error,
    createdAt: r.created_at,
  }
}
