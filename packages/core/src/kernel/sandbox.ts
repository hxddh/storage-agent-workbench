/**
 * OS-Isolated, Zero-Credential, Zero-Network JavaScript Analysis Sandbox (`sandbox_run`).
 *
 * Security Invariants (Defense-in-Depth):
 * 1. OS Process Isolation: executes user/agent JS inside a fresh child `node --permission`
 *    process with `env: {}` (ZERO cloud/LLM/Vault env vars) and ZERO fs/child_process/worker
 *    permissions (`ERR_ACCESS_DENIED` enforced by Node 22 C++ permission model).
 * 2. VM Isolation inside child: `vm.runInNewContext` with `codeGeneration: { strings: false,
 *    wasm: false }` + `Object.setPrototypeOf(fn, null)` on every stdlib helper so even
 *    `fn['const'+'ructor']['const'+'ructor'](...)` escapes are doubly impossible.
 * 3. Hard OS-level CPU timeout (`execFileSync` SIGKILL, default 3,000 ms, max 5,000 ms).
 * 4. Host-side workspace jail & secret redaction: pending writes return as JSON and are
 *    written strictly through `ArtifactWorkspace.write` after `redactText`.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditLog } from '../security/audit.js'
import { redactText, redactValue } from '../security/redact.js'
import type { ArtifactWorkspace } from './artifacts.js'

export interface SandboxDeps {
  artifacts: ArtifactWorkspace
  audit: AuditLog
}

export interface SandboxRunInput {
  code: string
  sessionId: string
  actor?: 'agent' | 'mcp' | 'daemon'
  timeoutMs?: number
  allowWorkspaceWrite?: boolean
  signal?: AbortSignal
}

export interface SandboxRunResult {
  ok: boolean
  result: unknown
  logs: string[]
  elapsedMs: number
  error?: string
}

const SANDBOX_WORKER_SCRIPT = String.raw`
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

// Remove network globals inside the isolated worker before executing untrusted code
try { delete globalThis.fetch; } catch {}

const rawInput = fs.readFileSync(0, 'utf8');
const payload = JSON.parse(rawInput);

const S3_PRICING = {
  STANDARD: { gbMonth: 0.023, minBillBytes: 0, minDays: 0, transPer1k: 0, metaStandardBytes: 0, metaTierBytes: 0, monitoringPer1k: 0 },
  INTELLIGENT_TIERING: { gbMonth: 0.023, infrequentGbMonth: 0.0125, archiveInstantGbMonth: 0.004, minBillBytes: 0, minDays: 0, transPer1k: 0, metaStandardBytes: 0, metaTierBytes: 0, monitoringPer1k: 0.0025, monitoringMinBytes: 131072 },
  STANDARD_IA: { gbMonth: 0.0125, minBillBytes: 131072, minDays: 30, transPer1k: 0.01, metaStandardBytes: 0, metaTierBytes: 0, monitoringPer1k: 0 },
  ONEZONE_IA: { gbMonth: 0.01, minBillBytes: 131072, minDays: 30, transPer1k: 0.01, metaStandardBytes: 0, metaTierBytes: 0, monitoringPer1k: 0 },
  GLACIER_IR: { gbMonth: 0.004, minBillBytes: 131072, minDays: 90, transPer1k: 0.02, metaStandardBytes: 0, metaTierBytes: 0, monitoringPer1k: 0 },
  GLACIER: { gbMonth: 0.0036, minBillBytes: 0, minDays: 90, transPer1k: 0.03, metaStandardBytes: 8192, metaTierBytes: 32768, monitoringPer1k: 0 },
  DEEP_ARCHIVE: { gbMonth: 0.00099, minBillBytes: 0, minDays: 180, transPer1k: 0.05, metaStandardBytes: 8192, metaTierBytes: 32768, monitoringPer1k: 0 },
};

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function storageCost(input) {
  const targetKey = String((input && input.targetClass) || 'STANDARD_IA').toUpperCase();
  const tier = S3_PRICING[targetKey] || S3_PRICING.STANDARD_IA;
  const count = Math.max(0, Number((input && input.objectCount) || 0));
  const avgBytes = Math.max(0, Number((input && input.avgObjectBytes) || 0));
  const retentionDays = Math.max(1, Number((input && input.retentionDays) || 90));
  const filterBytes = Math.max(0, Number((input && input.minSizeFilterBytes) || 0));
  const warnings = [];
  const eligible = filterBytes > 0 && avgBytes < filterBytes ? 0 : count;
  const rawGb = (count * avgBytes) / (1024 ** 3);
  const standardMonthlyUsd = Number((rawGb * S3_PRICING.STANDARD.gbMonth).toFixed(4));
  const smallObjectTrap = eligible > 0 && tier.minBillBytes > 0 && avgBytes < tier.minBillBytes;
  if (smallObjectTrap) {
    warnings.push('128 KiB trap: avg object (' + avgBytes + ' B) is smaller than ' + tier.minBillBytes + ' B minimum billable size for ' + targetKey + '; add ObjectSizeGreaterThan=' + tier.minBillBytes + '.');
  }

  let targetStorageMonthly = standardMonthlyUsd;
  let monitoringMonthlyUsd = 0;
  let metadataOverheadMonthlyUsd = 0;
  if (eligible > 0) {
    if (targetKey === 'INTELLIGENT_TIERING') {
      // Since Sept 2021, objects < 128 KiB in Intelligent-Tiering are exempt from monitoring fees & never auto-tier
      if (avgBytes < tier.monitoringMinBytes) {
        targetStorageMonthly = ((eligible * avgBytes) / (1024 ** 3)) * tier.gbMonth;
        warnings.push('Objects < 128 KiB in INTELLIGENT_TIERING stay in Frequent Access ($0.023/GB-mo) with $0 monitoring fee (never tiered).');
      } else {
        // Model conservative blended tier rate based on retention window (30d Frequent -> 60d Infrequent -> Archive Instant)
        const freqDays = Math.min(retentionDays, 30);
        const infreqDays = Math.max(0, Math.min(retentionDays - 30, 60));
        const archDays = Math.max(0, retentionDays - 90);
        const blendedRate = (freqDays * tier.gbMonth + infreqDays * tier.infrequentGbMonth + archDays * tier.archiveInstantGbMonth) / retentionDays;
        targetStorageMonthly = ((eligible * avgBytes) / (1024 ** 3)) * blendedRate;
        monitoringMonthlyUsd = Number(((eligible / 1000) * tier.monitoringPer1k).toFixed(4));
      }
    } else if (tier.metaStandardBytes > 0 || tier.metaTierBytes > 0) {
      // GLACIER & DEEP_ARCHIVE bill additive per-object metadata: +8 KiB at S3 Standard + 32 KiB at Glacier/DA
      const dataMonthly = ((eligible * avgBytes) / (1024 ** 3)) * tier.gbMonth;
      const metaStd = ((eligible * tier.metaStandardBytes) / (1024 ** 3)) * S3_PRICING.STANDARD.gbMonth;
      const metaTier = ((eligible * tier.metaTierBytes) / (1024 ** 3)) * tier.gbMonth;
      metadataOverheadMonthlyUsd = Number((metaStd + metaTier).toFixed(4));
      targetStorageMonthly = dataMonthly + metaStd + metaTier;
      if (avgBytes < 40960) {
        warnings.push(targetKey + ' adds 40 KiB/object metadata overhead (8 KiB @ Standard + 32 KiB @ ' + targetKey + '), adding ~$' + metadataOverheadMonthlyUsd + '/mo for ' + eligible + ' small objects.');
      }
    } else {
      const billableBytesPerObj = Math.max(avgBytes, tier.minBillBytes);
      targetStorageMonthly = ((eligible * billableBytesPerObj) / (1024 ** 3)) * tier.gbMonth;
    }
  }

  const transitionFeeUsd = Number(((eligible / 1000) * tier.transPer1k).toFixed(4));
  const amortizedTransitionMonthly = transitionFeeUsd * (30 / Math.max(30, retentionDays));
  let earlyDeletePenaltyUsd = 0;
  if (eligible > 0 && retentionDays < tier.minDays) {
    const shortfallMonths = (tier.minDays - retentionDays) / 30;
    earlyDeletePenaltyUsd = Number((targetStorageMonthly * shortfallMonths).toFixed(4));
    warnings.push('Early-delete penalty: retention (' + retentionDays + 'd) < minimum (' + tier.minDays + 'd) adds ~$' + earlyDeletePenaltyUsd + ' per cycle.');
  }
  const amortizedEarlyDeleteMonthly = earlyDeletePenaltyUsd * (30 / Math.max(1, retentionDays));
  const targetMonthlyUsd = Number((targetStorageMonthly + monitoringMonthlyUsd + amortizedEarlyDeleteMonthly + amortizedTransitionMonthly).toFixed(4));
  const monthlySavingsUsd = Number((standardMonthlyUsd - targetMonthlyUsd).toFixed(4));
  return {
    eligibleObjects: eligible,
    standardMonthlyUsd,
    targetMonthlyUsd,
    transitionFeeUsd,
    monitoringMonthlyUsd,
    metadataOverheadMonthlyUsd,
    earlyDeletePenaltyUsd,
    monthlySavingsUsd,
    smallObjectTrap,
    warnings,
  };
}

function parsePresignedUrl(rawUrl) {
  const u = new URL(String(rawUrl || ''));
  const qp = u.searchParams;
  const issues = [];

  // GCS V4 Signed URL
  if (qp.has('X-Goog-Algorithm') || qp.has('X-Goog-Signature')) {
    const cred = qp.get('X-Goog-Credential') || '';
    const googDate = qp.get('X-Goog-Date') || '';
    const expiresSec = Number(qp.get('X-Goog-Expires') || 0);
    const signedHeaders = (qp.get('X-Goog-SignedHeaders') || '').split(';').filter(Boolean);
    const credParts = cred.split('/');
    let signedAt = null, expiresAt = null, isExpired = false;
    if (/^\d{8}T\d{6}Z$/.test(googDate)) {
      const iso = googDate.slice(0,4)+'-'+googDate.slice(4,6)+'-'+googDate.slice(6,8)+'T'+googDate.slice(9,11)+':'+googDate.slice(11,13)+':'+googDate.slice(13,15)+'Z';
      const d = new Date(iso);
      if (!Number.isNaN(d.getTime())) {
        signedAt = d.toISOString();
        const exp = new Date(d.getTime() + expiresSec * 1000);
        expiresAt = exp.toISOString();
        isExpired = Date.now() > exp.getTime();
      }
    }
    if (isExpired) issues.push('GCS V4 signed URL is expired (expired at ' + expiresAt + ').');
    if (expiresSec > 604800) issues.push('X-Goog-Expires exceeds GCS V4 7-day maximum (604800s).');
    return { scheme: 'gcs-v4', host: u.hostname, region: credParts[2] || 'auto', service: credParts[3] || 'storage', signedAt, expiresAt, expiresSec, isExpired, signedHeaders, issues };
  }

  // Azure Blob SAS URL
  if (qp.has('sig') && (qp.has('se') || qp.has('sp') || qp.has('sv'))) {
    const signedAt = qp.get('st') || null;
    const expiresAt = qp.get('se') || null;
    const perms = qp.get('sp') || '';
    const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const isExpired = Number.isFinite(expMs) ? Date.now() > expMs : false;
    const startMs = signedAt ? Date.parse(signedAt) : NaN;
    if (Number.isFinite(startMs) && Date.now() < startMs) issues.push('Azure SAS token is not yet valid (st=' + signedAt + ').');
    if (isExpired) issues.push('Azure SAS token is expired (se=' + expiresAt + ').');
    if (qp.get('spr') === 'https' && u.protocol !== 'https:') issues.push('Azure SAS enforces HTTPS (spr=https) but URL uses ' + u.protocol);
    return { scheme: 'azure-sas', host: u.hostname, region: '', service: qp.get('sr') || 'blob', signedAt, expiresAt, expiresSec: Number.isFinite(expMs) && Number.isFinite(startMs) ? Math.round((expMs - startMs) / 1000) : 0, isExpired, permissions: perms, signedHeaders: [], issues };
  }

  // AWS S3 / S3-compatible SigV4
  const alg = qp.get('X-Amz-Algorithm') || '';
  const cred = qp.get('X-Amz-Credential') || '';
  const amzDate = qp.get('X-Amz-Date') || '';
  const expiresSec = Number(qp.get('X-Amz-Expires') || 0);
  const signedHeaders = (qp.get('X-Amz-SignedHeaders') || '').split(';').filter(Boolean);
  const hasSecToken = qp.has('X-Amz-Security-Token');
  const credParts = cred.split('/');
  const accessKeyId = credParts[0] || '';
  const region = credParts[2] || '';
  const service = credParts[3] || '';
  let signedAt = null;
  let expiresAt = null;
  let isExpired = false;
  if (/^\d{8}T\d{6}Z$/.test(amzDate)) {
    const iso = amzDate.slice(0,4)+'-'+amzDate.slice(4,6)+'-'+amzDate.slice(6,8)+'T'+amzDate.slice(9,11)+':'+amzDate.slice(11,13)+':'+amzDate.slice(13,15)+'Z';
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      signedAt = d.toISOString();
      const exp = new Date(d.getTime() + expiresSec * 1000);
      expiresAt = exp.toISOString();
      isExpired = Date.now() > exp.getTime();
    }
  }
  if (isExpired) issues.push('Presigned URL is expired (expired at ' + expiresAt + ').');
  if (accessKeyId.startsWith('ASIA') && !hasSecToken) issues.push('Temporary STS credential (ASIA...) is missing X-Amz-Security-Token.');
  if (expiresSec > 604800) issues.push('X-Amz-Expires exceeds AWS SigV4 7-day maximum (604800s).');
  return { scheme: alg ? 'sigv4' : 'unknown', host: u.hostname, region, service, signedAt, expiresAt, expiresSec, isExpired, signedHeaders, issues };
}

function summarizeCloudTrail(inputEvents) {
  const CRITICAL = new Set(['DeleteBucketPublicAccessBlock','PutBucketPublicAccessBlock','PutBucketPolicy','DeleteBucketPolicy','PutKeyPolicy','PutBucketAcl','PutBucketEncryption','DeleteBucketEncryption','DeleteBucket','PutObjectLockConfiguration']);
  const list = Array.isArray(inputEvents)
    ? inputEvents
    : inputEvents && Array.isArray(inputEvents.Records)
      ? inputEvents.Records
      : inputEvents && Array.isArray(inputEvents.Events)
        ? inputEvents.Events
        : [];
  const changes = [];
  for (const raw of list) {
    let parsed = raw && typeof raw === 'object' ? raw : {};
    if (raw && typeof raw.CloudTrailEvent === 'string') {
      try { parsed = JSON.parse(raw.CloudTrailEvent); } catch {}
    }
    const eventName = String(parsed.eventName || (raw && raw.EventName) || 'Unknown');
    const ua = String(parsed.userAgent || '').toLowerCase();
    const channel = ua.includes('console') ? 'aws-console' : ua.includes('terraform') ? 'terraform' : ua.includes('aws-cli') ? 'aws-cli' : 'sdk';
    const identity = parsed.userIdentity || {};
    const actor = String(identity.arn || identity.principalId || (raw && raw.Username) || 'unknown');
    const risk = CRITICAL.has(eventName) ? 'critical' : eventName.startsWith('Delete') ? 'high' : 'medium';
    const reqParams = parsed.requestParameters || {};
    const bucketName = String(reqParams.bucketName || reqParams.bucket || '');
    changes.push({
      time: String(parsed.eventTime || (raw && raw.EventTime) || ''),
      eventName,
      actor,
      channel,
      risk,
      ...(bucketName ? { bucketName } : {}),
      ...(parsed.sourceIPAddress ? { sourceIPAddress: String(parsed.sourceIPAddress) } : {}),
      ...(parsed.errorCode ? { errorCode: String(parsed.errorCode) } : {}),
    });
  }
  return { total: changes.length, criticalChanges: changes.filter((c) => c.risk === 'critical').length, changes };
}

const evidenceMap = Object.assign(Object.create(null), payload.evidence || {});
const workspaceMap = Object.assign(Object.create(null), payload.workspace || {});
const allowWrite = Boolean(payload.allowWorkspaceWrite);
const timeoutMs = Number(payload.timeoutMs || 3000);
const logs = [];
const pendingWrites = [];
let pendingWriteBytes = 0;

function sealFn(fn) {
  Object.setPrototypeOf(fn, null);
  return Object.freeze(fn);
}

const sandbox = Object.create(null);
const ctx = vm.createContext(sandbox, { name: 'storage-agent-isolated', codeGeneration: { strings: false, wasm: false } });
const vmJsonParse = vm.runInContext('(s) => JSON.parse(s)', ctx);
const vmThrow = vm.runInContext('(m) => { throw new Error(String(m)); }', ctx);

function bridge(fn) {
  return sealFn((...args) => {
    let val;
    try {
      val = fn(...args);
    } catch (e) {
      vmThrow(e && e.message ? e.message : String(e));
    }
    if (val === null || val === undefined || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      return val;
    }
    const ser = JSON.stringify(val);
    return ser === undefined ? undefined : vmJsonParse(ser);
  });
}

sandbox.listEvidence = bridge(() => Object.keys(evidenceMap));
sandbox.readEvidence = bridge((callId, maxChars) => {
  const clean = String(callId || '').replace(/^(evidence:|#?ev-)/, '');
  if (!Object.hasOwn(evidenceMap, clean)) throw new Error('Evidence "' + clean + '" not found in session.');
  const txt = String(evidenceMap[clean]);
  if (maxChars === undefined || maxChars === null) return txt.slice(0, 512000);
  const n = Math.max(0, Math.min(Math.trunc(Number(maxChars) || 0), 512000));
  return txt.slice(0, n);
});
sandbox.readEvidenceJson = bridge((callId) => {
  const clean = String(callId || '').replace(/^(evidence:|#?ev-)/, '');
  if (!Object.hasOwn(evidenceMap, clean)) throw new Error('Evidence "' + clean + '" not found in session.');
  return JSON.parse(String(evidenceMap[clean]));
});
sandbox.readWorkspace = bridge((relPath) => {
  const key = String(relPath || '').replace(/^\/+/, '');
  if (!Object.hasOwn(workspaceMap, key)) throw new Error('Workspace file "' + key + '" not found.');
  return String(workspaceMap[key]);
});
sandbox.listWorkspace = bridge(() => Object.keys(workspaceMap));
sandbox.writeWorkspace = bridge((relPath, content) => {
  if (!allowWrite) throw new Error('Workspace writes are disabled in read-only sandbox mode.');
  const cleanPath = String(relPath || '').replace(/^\/+/, '');
  if (!cleanPath || cleanPath.includes('..')) throw new Error('Invalid workspace path: ' + cleanPath);
  const str = String(content);
  if (pendingWrites.length >= 20 || pendingWriteBytes + str.length > 1024 * 1024) {
    throw new Error('Sandbox workspace write quota exceeded (max 20 files / 1 MiB).');
  }
  pendingWriteBytes += str.length;
  workspaceMap[cleanPath] = str;
  pendingWrites.push({ path: cleanPath, content: str });
  return cleanPath;
});
sandbox.parseCsv = bridge((raw) => {
  const lines = String(raw || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]);
  const out = [];
  for (let i = 1; i < Math.min(lines.length, 50000); i++) {
    const cols = splitCsvLine(lines[i]);
    const row = {};
    for (let j = 0; j < headers.length; j++) row[headers[j]] = cols[j] ?? '';
    out.push(row);
  }
  return out;
});
sandbox.sha256 = bridge((text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'));
sandbox.bytesToHuman = bridge((bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let v = Math.abs(n);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return (n < 0 ? '-' : '') + v.toFixed(u === 0 ? 0 : 2) + ' ' + units[u];
});
sandbox.storageCost = bridge(storageCost);
sandbox.parsePresignedUrl = bridge(parsePresignedUrl);
sandbox.summarizeCloudTrail = bridge(summarizeCloudTrail);
sandbox.console = Object.freeze(Object.assign(Object.create(null), {
  log: bridge((...args) => {
    if (logs.length < 100) logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 1000));
  }),
  warn: bridge((...args) => {
    if (logs.length < 100) logs.push('[warn] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 1000));
  }),
  error: bridge((...args) => {
    if (logs.length < 100) logs.push('[error] ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 1000));
  }),
}));

try {
  delete process.getBuiltinModule;
  const wrapped = '"use strict"; (function() {\n' + payload.code + '\n})()';
  const result = vm.runInContext(wrapped, ctx, { timeout: timeoutMs, displayErrors: true });
  const serialized = result === undefined ? undefined : JSON.stringify(result);
  const safeResult = serialized === undefined ? null : JSON.parse(serialized);
  process.stdout.write(JSON.stringify({ ok: true, result: safeResult, logs, pendingWrites }));
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, result: null, logs, pendingWrites: [], error: err && err.message ? err.message : String(err) }));
}
`

function snapshotEvidence(artifacts: ArtifactWorkspace, sessionId: string): Record<string, string> {
  const out: Record<string, string> = {}
  const cleanSession = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '_')
  if (!cleanSession) return out
  const dir = join(artifacts.sessionsDir, cleanSession, 'evidence')
  if (!existsSync(dir)) return out
  let totalBytes = 0
  const maxTotal = 6 * 1024 * 1024
  // Load newest evidence first so long investigations never drop the most recent tool outputs
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith('.txt'))
    .map((name) => {
      const full = join(dir, name)
      const st = statSync(full)
      return { name, full, size: st.size, mtimeMs: st.mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  for (const e of entries) {
    if (totalBytes + e.size > maxTotal) continue
    totalBytes += e.size
    out[e.name.slice(0, -4)] = readFileSync(e.full, 'utf8')
  }
  return out
}

function snapshotWorkspace(artifacts: ArtifactWorkspace): Record<string, string> {
  const out: Record<string, string> = {}
  let totalBytes = 0
  const maxTotal = 4 * 1024 * 1024
  for (const entry of artifacts.list()) {
    if (entry.kind !== 'file' || entry.bytes > 1024 * 1024 || totalBytes + entry.bytes > maxTotal) {
      continue
    }
    try {
      const part = artifacts.read(entry.path, 0, 512_000)
      totalBytes += part.text.length
      out[entry.path] = part.text
    } catch {
      // skip unreadable/binary entries
    }
  }
  return out
}

export async function runIsolatedSandbox(
  deps: SandboxDeps,
  input: SandboxRunInput,
): Promise<SandboxRunResult> {
  const started = Date.now()
  const actor = input.actor ?? 'agent'
  const timeoutMs = Math.max(200, Math.min(input.timeoutMs ?? 3_000, 5_000))
  const code = String(input.code ?? '').trim()

  if (input.signal?.aborted) {
    return {
      ok: false,
      result: null,
      logs: [],
      elapsedMs: 0,
      error: 'Sandbox execution cancelled.',
    }
  }
  if (!code) {
    return { ok: false, result: null, logs: [], elapsedMs: 0, error: 'Empty sandbox code.' }
  }
  if (code.length > 32_768) {
    return {
      ok: false,
      result: null,
      logs: [],
      elapsedMs: 0,
      error: 'Sandbox code exceeds 32 KiB limit.',
    }
  }

  const workerInput = JSON.stringify({
    code,
    timeoutMs,
    allowWorkspaceWrite: Boolean(input.allowWorkspaceWrite),
    evidence: snapshotEvidence(deps.artifacts, input.sessionId),
    workspace: snapshotWorkspace(deps.artifacts),
  })

  const childEnv: NodeJS.ProcessEnv =
    process.platform === 'win32'
      ? {
          SystemRoot: process.env.SystemRoot ?? '',
          WINDIR: process.env.WINDIR ?? '',
        }
      : {}

  try {
    const rawOut = await new Promise<string>((resolveOut, rejectOut) => {
      const child = execFile(
        process.execPath,
        ['--permission', '--max-old-space-size=128', '-e', SANDBOX_WORKER_SCRIPT],
        {
          env: childEnv,
          encoding: 'utf8',
          timeout: timeoutMs + 500,
          killSignal: 'SIGKILL',
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, stdout) => {
          cleanupAbort()
          if (err) return rejectOut(err)
          resolveOut(stdout)
        },
      )
      const onAbort = () => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
      const cleanupAbort = () => {
        input.signal?.removeEventListener('abort', onAbort)
      }
      if (input.signal) {
        if (input.signal.aborted) onAbort()
        else input.signal.addEventListener('abort', onAbort, { once: true })
      }
      child.stdin?.end(workerInput, 'utf8')
    })

    const parsed = JSON.parse(rawOut) as {
      ok: boolean
      result: unknown
      logs: string[]
      pendingWrites?: Array<{ path: string; content: string }>
      error?: string
    }

    if (parsed.ok && input.allowWorkspaceWrite && Array.isArray(parsed.pendingWrites)) {
      for (const w of parsed.pendingWrites.slice(0, 20)) {
        deps.artifacts.write(w.path, redactText(w.content))
      }
    }

    const safeResult = redactValue(parsed.result ?? null)
    const safeLogs = (parsed.logs ?? []).map((l) => redactText(String(l)))
    const elapsedMs = Date.now() - started

    deps.audit.record({
      sessionId: input.sessionId,
      accountId: null,
      risk: 'L0',
      actor,
      action: 'sandbox:run',
      target: parsed.ok ? 'os-isolated-ok' : 'os-isolated-error',
      outcome: parsed.ok ? 'ok' : 'error',
      detail: parsed.ok
        ? `Executed ${code.length} chars in ${elapsedMs}ms (${safeLogs.length} log lines)`
        : String(parsed.error ?? 'error').slice(0, 200),
    })

    return {
      ok: Boolean(parsed.ok),
      result: safeResult,
      logs: safeLogs,
      elapsedMs,
      ...(parsed.ok ? {} : { error: redactText(String(parsed.error ?? 'Sandbox error')) }),
    }
  } catch (err) {
    const errObj = err as { killed?: boolean; signal?: string; message?: string }
    const msg = input.signal?.aborted
      ? 'Sandbox execution cancelled by operator.'
      : errObj.killed || errObj.signal === 'SIGKILL' || errObj.signal === 'SIGTERM'
        ? `Sandbox timed out after ${timeoutMs}ms (OS process killed).`
        : redactText(err instanceof Error ? err.message : String(err))
    deps.audit.record({
      sessionId: input.sessionId,
      accountId: null,
      risk: 'L0',
      actor,
      action: 'sandbox:run',
      target: 'os-isolated-error',
      outcome: 'error',
      detail: msg.slice(0, 200),
    })
    return {
      ok: false,
      result: null,
      logs: [],
      elapsedMs: Date.now() - started,
      error: msg,
    }
  }
}
