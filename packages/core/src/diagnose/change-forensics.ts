/**
 * CloudTrail "Who-Did-What" Change Forensics Engine.
 *
 * Answers the #1 follow-up question after every 403, public-exposure alert, or
 * unexpected deletion: "WHO changed this bucket policy / BPA / KMS key / object,
 * WHEN, from WHICH IP/tool (Console, Terraform, CLI, CI), and WHAT changed?"
 */
import { redactText } from '../security/redact.js'
import type { CapabilityBroker } from '../storage/broker.js'

export interface RawCloudTrailEvent {
  EventId?: string
  EventName?: string
  EventTime?: string | Date
  Username?: string
  EventSource?: string
  CloudTrailEvent?: string | Record<string, unknown>
  Resources?: Array<{ ResourceType?: string; ResourceName?: string }>
}

export interface ChangeForensicEntry {
  eventId: string
  eventTime: string
  eventName: string
  eventSource: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  actorArn: string
  actorType: string
  sourceIp: string
  clientOrigin: 'terraform' | 'aws-console' | 'aws-cli' | 'sdk-or-ci' | 'unknown'
  userAgent: string
  bucket: string | null
  targetResource: string | null
  errorCode: string | null
  summary: string
}

export interface ChangeForensicsReport {
  bucket?: string
  lookbackHours: number
  totalEventsScanned: number
  matchingEvents: number
  criticalChanges: number
  timeline: ChangeForensicEntry[]
  topActors: Array<{ actorArn: string; events: number; lastSeen: string }>
  findings: string[]
}

const CRITICAL_EVENTS = new Set([
  'DeleteBucketPublicAccessBlock',
  'PutBucketPublicAccessBlock',
  'PutAccountPublicAccessBlock',
  'PutBucketPolicy',
  'DeleteBucketPolicy',
  'PutBucketAcl',
  'PutKeyPolicy',
  'ScheduleKeyDeletion',
  'DisableKey',
  'DeleteBucket',
])

const HIGH_EVENTS = new Set([
  'PutBucketEncryption',
  'DeleteBucketEncryption',
  'PutBucketVersioning',
  'PutBucketLifecycle',
  'PutBucketLifecycleConfiguration',
  'DeleteBucketLifecycle',
  'PutBucketOwnershipControls',
  'DeleteBucketOwnershipControls',
  'PutBucketReplication',
  'DeleteBucketReplication',
  'DeleteObject',
  'DeleteObjects',
])

function classifyOrigin(ua: string): ChangeForensicEntry['clientOrigin'] {
  if (/terraform|opentofu/i.test(ua)) return 'terraform'
  if (/console\.amazonaws\.com|S3Console|signin\.amazonaws/i.test(ua)) return 'aws-console'
  if (/aws-cli\//i.test(ua)) return 'aws-cli'
  if (/aws-sdk|boto3|botocore|github|gitlab|jenkins/i.test(ua)) return 'sdk-or-ci'
  return 'unknown'
}

function classifySeverity(eventName: string): ChangeForensicEntry['severity'] {
  if (CRITICAL_EVENTS.has(eventName)) return 'critical'
  if (HIGH_EVENTS.has(eventName)) return 'high'
  if (/^(Put|Delete|Create|Update|Modify|Revoke)/i.test(eventName)) return 'medium'
  return 'info'
}

/** Deterministic offline/online CloudTrail event timeline & actor attribution analyzer. */
export function analyzeCloudTrailEvents(
  rawEvents: RawCloudTrailEvent[],
  options: { bucket?: string; lookbackHours?: number; onlySecurityChanges?: boolean } = {},
): ChangeForensicsReport {
  const entries: ChangeForensicEntry[] = []

  for (const ev of rawEvents) {
    let detail: Record<string, unknown> = {}
    if (typeof ev.CloudTrailEvent === 'string') {
      try {
        detail = JSON.parse(ev.CloudTrailEvent) as Record<string, unknown>
      } catch {
        detail = {}
      }
    } else if (ev.CloudTrailEvent && typeof ev.CloudTrailEvent === 'object') {
      detail = ev.CloudTrailEvent
    }

    const eventName = String(ev.EventName ?? detail.eventName ?? 'UnknownEvent')
    const eventSource = String(ev.EventSource ?? detail.eventSource ?? 'unknown')
    const eventTime =
      ev.EventTime instanceof Date
        ? ev.EventTime.toISOString()
        : String(ev.EventTime ?? detail.eventTime ?? '')

    const reqParams = (detail.requestParameters ?? {}) as Record<string, unknown>
    const bucketFromParams =
      typeof reqParams.bucketName === 'string'
        ? reqParams.bucketName
        : typeof reqParams.Bucket === 'string'
          ? reqParams.Bucket
          : null
    const bucketFromResources =
      ev.Resources?.find((r) => /Bucket/i.test(r.ResourceType ?? ''))?.ResourceName ?? null
    const bucket = bucketFromParams ?? bucketFromResources

    if (options.bucket && bucket && bucket !== options.bucket) {
      continue
    }

    const severity = classifySeverity(eventName)
    if (options.onlySecurityChanges && severity === 'info') {
      continue
    }

    const userId = (detail.userIdentity ?? {}) as {
      arn?: string
      type?: string
      principalId?: string
      userName?: string
      sessionContext?: { sessionIssuer?: { arn?: string } }
    }
    const actorArn =
      userId.arn ??
      userId.sessionContext?.sessionIssuer?.arn ??
      ev.Username ??
      userId.principalId ??
      'unknown-principal'
    const actorType = userId.type ?? 'Unknown'
    const sourceIp = String(detail.sourceIPAddress ?? 'unknown')
    const userAgent = String(detail.userAgent ?? 'unknown')
    const errorCode = typeof detail.errorCode === 'string' ? detail.errorCode : null
    const keyParam = typeof reqParams.key === 'string' ? reqParams.key : null
    const targetResource = bucket
      ? keyParam
        ? `s3://${bucket}/${keyParam}`
        : `s3://${bucket}`
      : null

    const clientOrigin = classifyOrigin(userAgent)
    const summary = redactText(
      `${eventName} on ${targetResource ?? eventSource} by ${actorArn} via ${clientOrigin} (${sourceIp})${errorCode ? ` [FAILED: ${errorCode}]` : ''}`,
    )

    entries.push({
      eventId: String(ev.EventId ?? detail.eventID ?? `${eventTime}-${eventName}`),
      eventTime,
      eventName,
      eventSource,
      severity,
      actorArn,
      actorType,
      sourceIp,
      clientOrigin,
      userAgent: redactText(userAgent.slice(0, 140)),
      bucket,
      targetResource,
      errorCode,
      summary,
    })
  }

  entries.sort((a, b) => b.eventTime.localeCompare(a.eventTime))

  const actorMap = new Map<string, { events: number; lastSeen: string }>()
  for (const e of entries) {
    const cur = actorMap.get(e.actorArn) ?? { events: 0, lastSeen: e.eventTime }
    cur.events += 1
    if (e.eventTime > cur.lastSeen) cur.lastSeen = e.eventTime
    actorMap.set(e.actorArn, cur)
  }
  const topActors = [...actorMap.entries()]
    .map(([actorArn, info]) => ({ actorArn, ...info }))
    .sort((a, b) => b.events - a.events)
    .slice(0, 10)

  const criticalChanges = entries.filter((e) => e.severity === 'critical').length
  const findings: string[] = []

  const consoleMut = entries.filter(
    (e) => e.clientOrigin === 'aws-console' && (e.severity === 'critical' || e.severity === 'high'),
  )
  if (consoleMut.length > 0) {
    findings.push(
      `Detected ${consoleMut.length} manual AWS Console ClickOps security change(s) (latest: ${consoleMut[0]!.eventName} by ${consoleMut[0]!.actorArn} at ${consoleMut[0]!.eventTime}) — likely Terraform/IaC drift source.`,
    )
  }
  const bpaDeletes = entries.filter((e) => e.eventName === 'DeleteBucketPublicAccessBlock')
  if (bpaDeletes.length > 0) {
    findings.push(
      `CRITICAL: Block Public Access was DELETED by ${bpaDeletes[0]!.actorArn} (${bpaDeletes[0]!.sourceIp}) at ${bpaDeletes[0]!.eventTime}.`,
    )
  }
  const kmsChanges = entries.filter(
    (e) =>
      e.eventName === 'PutKeyPolicy' ||
      e.eventName === 'ScheduleKeyDeletion' ||
      e.eventName === 'DisableKey',
  )
  if (kmsChanges.length > 0) {
    findings.push(
      `KMS key policy/state mutation (${kmsChanges[0]!.eventName}) by ${kmsChanges[0]!.actorArn} at ${kmsChanges[0]!.eventTime} may explain sudden SSE-KMS 403 errors.`,
    )
  }

  return {
    bucket: options.bucket,
    lookbackHours: options.lookbackHours ?? 24,
    totalEventsScanned: rawEvents.length,
    matchingEvents: entries.length,
    criticalChanges,
    timeline: entries.slice(0, 100),
    topActors,
    findings,
  }
}

/** Live CloudTrail lookup via CapabilityBroker for a bucket or KMS key. */
export async function runLiveChangeForensics(
  broker: CapabilityBroker,
  params: {
    accountId?: string
    bucket?: string
    lookbackHours?: number
    maxResults?: number
    sessionId: string
    actor?: 'agent' | 'user' | 'mcp' | 'daemon'
    signal?: AbortSignal
  },
): Promise<ChangeForensicsReport> {
  const lookbackHours = Math.max(1, Math.min(params.lookbackHours ?? 24, 24 * 30))
  const startTime = new Date(Date.now() - lookbackHours * 3_600_000)
  const lookupInput: Record<string, unknown> = {
    StartTime: startTime,
    MaxResults: Math.min(params.maxResults ?? 50, 50),
  }
  if (params.bucket) {
    lookupInput.LookupAttributes = [{ AttributeKey: 'ResourceName', AttributeValue: params.bucket }]
  }
  const res = (await broker.read({
    accountId: params.accountId,
    service: 'cloudtrail',
    operation: 'LookupEvents',
    input: lookupInput,
    sessionId: params.sessionId,
    actor: params.actor ?? 'agent',
    signal: params.signal,
  })) as { Events?: RawCloudTrailEvent[] }

  return analyzeCloudTrailEvents(res.Events ?? [], {
    bucket: params.bucket,
    lookbackHours,
    onlySecurityChanges: false,
  })
}
