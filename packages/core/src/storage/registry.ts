/**
 * SQLite-backed storage account registry with vault-sealed credentials and
 * cached per-service AWS/S3 clients.
 *
 * Credentials are decrypted in memory ONLY inside the broker/client factory
 * and never returned in AccountSummary or serialized to logs/RPC.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AccessAnalyzerClient } from '@aws-sdk/client-accessanalyzer'
import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail'
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch'
import { IAMClient } from '@aws-sdk/client-iam'
import { KMSClient } from '@aws-sdk/client-kms'
import { OrganizationsClient } from '@aws-sdk/client-organizations'
import { S3Client } from '@aws-sdk/client-s3'
import { S3ControlClient } from '@aws-sdk/client-s3-control'
import { STSClient } from '@aws-sdk/client-sts'
import { fromIni } from '@aws-sdk/credential-provider-ini'
import { maskAccessKey } from '../security/redact.js'
import type { Vault } from '../security/vault.js'
import type {
  AccountInput,
  AccountRecord,
  AccountScope,
  AccountSummary,
  CapabilityMatrix,
  EnvironmentTier,
  ProviderKind,
  ResolvedCredentials,
} from '../types.js'
import { defaultCapabilitiesFor, inferProviderKind } from './capabilities.js'

export interface GenericSdkClient {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>
  destroy(): void
}

const GLOBAL_SERVICES = new Set(['iam', 'organizations', 'cloudfront'])

const SERVICE_FACTORIES: Record<string, (opts: Record<string, unknown>) => GenericSdkClient> = {
  s3control: (o) => new S3ControlClient(o) as unknown as GenericSdkClient,
  sts: (o) => new STSClient(o) as unknown as GenericSdkClient,
  iam: (o) => new IAMClient(o) as unknown as GenericSdkClient,
  organizations: (o) => new OrganizationsClient(o) as unknown as GenericSdkClient,
  kms: (o) => new KMSClient(o) as unknown as GenericSdkClient,
  accessanalyzer: (o) => new AccessAnalyzerClient(o) as unknown as GenericSdkClient,
  cloudwatch: (o) => new CloudWatchClient(o) as unknown as GenericSdkClient,
  cloudtrail: (o) => new CloudTrailClient(o) as unknown as GenericSdkClient,
  cloudfront: (o) => new CloudFrontClient(o) as unknown as GenericSdkClient,
}

export class AccountRegistry {
  private readonly s3Clients = new Map<string, S3Client>()
  private readonly serviceClients = new Map<string, GenericSdkClient>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: Vault,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        region TEXT NOT NULL,
        force_path_style INTEGER NOT NULL DEFAULT 0,
        env TEXT NOT NULL DEFAULT 'readonly',
        auth TEXT NOT NULL,
        profile TEXT,
        access_key_id TEXT,
        secret_ref TEXT,
        session_ref TEXT,
        scope_json TEXT NOT NULL,
        allow_cp_changes INTEGER NOT NULL DEFAULT 0,
        allow_dp_jobs INTEGER NOT NULL DEFAULT 0,
        require_dual_approval INTEGER NOT NULL DEFAULT 0,
        write_profile TEXT,
        capabilities_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
    try {
      this.db.exec(
        'ALTER TABLE accounts ADD COLUMN require_dual_approval INTEGER NOT NULL DEFAULT 0',
      )
    } catch {
      // Column already exists
    }
  }

  save(input: AccountInput): AccountSummary {
    const existing = input.id ? this.getRawRow(input.id) : undefined
    const id = existing?.id ?? randomUUID()
    const endpoint = (input.endpoint ?? existing?.endpoint ?? '').trim()
    const kind: ProviderKind =
      input.kind ?? (existing?.kind as ProviderKind | undefined) ?? inferProviderKind(endpoint)
    const region = (
      input.region ??
      existing?.region ??
      (kind === 'r2' ? 'auto' : 'us-east-1')
    ).trim()
    const forcePathStyle =
      input.forcePathStyle ??
      (existing ? existing.force_path_style === 1 : Boolean(endpoint && kind !== 'aws-s3'))
    const env: EnvironmentTier =
      input.env ?? (existing?.env as EnvironmentTier | undefined) ?? 'readonly'

    let profile: string | null = null
    let accessKeyId: string | null = null
    let secretRef: string | null = null
    let sessionRef: string | null = null

    if (input.auth === 'profile') {
      profile = (input.profile ?? existing?.profile ?? '').trim()
      if (!profile) throw new Error('Profile name is required when auth="profile".')
    } else {
      accessKeyId = (input.accessKeyId ?? existing?.access_key_id ?? '').trim()
      if (!accessKeyId) throw new Error('accessKeyId is required when auth="keys".')
      const secret = input.secretAccessKey?.trim()
      secretRef = secret ? this.vault.seal(secret) : (existing?.secret_ref ?? null)
      if (!secretRef) throw new Error('secretAccessKey is required when auth="keys".')
      const token = input.sessionToken?.trim()
      sessionRef = token ? this.vault.seal(token) : (existing?.session_ref ?? null)
    }

    const scope: AccountScope =
      input.scope ?? (existing ? JSON.parse(existing.scope_json) : { buckets: [] })
    const capabilities: CapabilityMatrix = existing
      ? JSON.parse(existing.capabilities_json)
      : defaultCapabilitiesFor(kind)
    const allowCp =
      input.allowControlPlaneChanges !== undefined
        ? input.allowControlPlaneChanges
          ? 1
          : 0
        : (existing?.allow_cp_changes ?? 0)
    const allowDp =
      input.allowDataPlaneJobs !== undefined
        ? input.allowDataPlaneJobs
          ? 1
          : 0
        : (existing?.allow_dp_jobs ?? 0)
    const requireDual =
      input.requireDualApproval !== undefined
        ? input.requireDualApproval
          ? 1
          : 0
        : (existing?.require_dual_approval ?? 0)
    const writeProfile =
      input.writeProfile !== undefined
        ? input.writeProfile?.trim() || null
        : (existing?.write_profile ?? null)
    const createdAt = existing?.created_at ?? new Date().toISOString()

    this.db
      .prepare(
        `INSERT INTO accounts (
          id, name, kind, endpoint, region, force_path_style, env, auth, profile,
          access_key_id, secret_ref, session_ref, scope_json,
          allow_cp_changes, allow_dp_jobs, require_dual_approval, write_profile, capabilities_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, kind=excluded.kind, endpoint=excluded.endpoint,
          region=excluded.region, force_path_style=excluded.force_path_style,
          env=excluded.env, auth=excluded.auth, profile=excluded.profile,
          access_key_id=excluded.access_key_id, secret_ref=excluded.secret_ref,
          session_ref=excluded.session_ref, scope_json=excluded.scope_json,
          allow_cp_changes=excluded.allow_cp_changes, allow_dp_jobs=excluded.allow_dp_jobs,
          require_dual_approval=excluded.require_dual_approval,
          write_profile=excluded.write_profile, capabilities_json=excluded.capabilities_json`,
      )
      .run(
        id,
        input.name.trim() || 'Storage',
        kind,
        endpoint,
        region,
        forcePathStyle ? 1 : 0,
        env,
        input.auth,
        profile,
        accessKeyId,
        secretRef,
        sessionRef,
        JSON.stringify({
          buckets: (scope.buckets ?? []).filter(Boolean),
          ...(scope.prefixes?.length ? { prefixes: scope.prefixes.filter(Boolean) } : {}),
        }),
        allowCp,
        allowDp,
        requireDual,
        writeProfile,
        JSON.stringify(capabilities),
        createdAt,
      )

    this.evictClients(id)
    return this.toSummary(this.getRecord(id)!)
  }

  updateCapabilities(id: string, capabilities: CapabilityMatrix): void {
    this.db
      .prepare('UPDATE accounts SET capabilities_json = ? WHERE id = ?')
      .run(JSON.stringify(capabilities), id)
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
    this.evictClients(id)
  }

  list(): AccountSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY created_at ASC')
      .all() as unknown as RawAccountRow[]
    return rows.map((row) => this.toSummary(this.fromRow(row)))
  }

  resolve(idOrName?: string): AccountRecord {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY created_at ASC')
      .all() as unknown as RawAccountRow[]
    if (idOrName) {
      const found = rows.find((r) => r.id === idOrName || r.name === idOrName)
      if (!found) throw new Error(`Unknown storage account "${idOrName}".`)
      return this.fromRow(found)
    }
    if (rows.length === 0) {
      throw new Error('No storage account configured. Add one with `sagent account add`.')
    }
    if (rows.length === 1) return this.fromRow(rows[0]!)
    throw new Error(
      `Multiple storage accounts configured (${rows.map((r) => r.name).join(', ')}). Specify account_id.`,
    )
  }

  getRecord(id: string): AccountRecord | null {
    const row = this.getRawRow(id)
    return row ? this.fromRow(row) : null
  }

  /** Internal only: resolve credentials in memory for signing SDK or DuckDB httpfs requests. */
  resolveCredentials(account: AccountRecord, forWrite = false): ResolvedCredentials {
    if (forWrite && account.writeProfile) {
      return { kind: 'profile', profile: account.writeProfile }
    }
    if (account.credentials.kind === 'profile') {
      return { kind: 'profile', profile: account.credentials.profile }
    }
    return {
      kind: 'keys',
      accessKeyId: account.credentials.accessKeyId,
      secretAccessKey: this.vault.open(account.credentials.secretRef),
      ...(account.credentials.sessionRef
        ? { sessionToken: this.vault.open(account.credentials.sessionRef) }
        : {}),
    }
  }

  s3Client(account: AccountRecord, region?: string, forWrite = false): S3Client {
    const targetRegion = region || account.region || 'us-east-1'
    const mode = forWrite ? 'write' : 'read'
    const cacheKey = `${account.id}:${mode}:${targetRegion}:${account.forcePathStyle ? 'p' : 'v'}`
    const cached = this.s3Clients.get(cacheKey)
    if (cached) return cached
    const creds = this.resolveCredentials(account, forWrite)
    const client = new S3Client({
      region: targetRegion,
      endpoint: account.endpoint || undefined,
      forcePathStyle: account.forcePathStyle,
      followRegionRedirects: !account.endpoint,
      credentials: this.toSdkCredentials(creds),
      maxAttempts: 3,
    })
    this.s3Clients.set(cacheKey, client)
    return client
  }

  serviceClient(
    account: AccountRecord,
    service: string,
    region?: string,
    forWrite = false,
  ): GenericSdkClient {
    if (service === 's3') {
      return this.s3Client(account, region, forWrite) as unknown as GenericSdkClient
    }
    const factory = SERVICE_FACTORIES[service]
    if (!factory) throw new Error(`Unsupported service "${service}".`)
    const targetRegion =
      !account.endpoint && GLOBAL_SERVICES.has(service)
        ? 'us-east-1'
        : region || account.region || 'us-east-1'
    const mode = forWrite ? 'write' : 'read'
    const cacheKey = `${account.id}:${mode}:${service}:${targetRegion}`
    const cached = this.serviceClients.get(cacheKey)
    if (cached) return cached
    const creds = this.resolveCredentials(account, forWrite)
    const opts: Record<string, unknown> = {
      region: targetRegion,
      credentials: this.toSdkCredentials(creds),
      maxAttempts: 3,
      ...(account.endpoint ? { endpoint: account.endpoint } : {}),
    }
    const client =
      service === 's3control' && account.endpoint
        ? (new S3ControlClient({
            ...opts,
            endpointProvider: () => ({ url: new URL(account.endpoint) }),
          }) as unknown as GenericSdkClient)
        : factory(opts)
    this.serviceClients.set(cacheKey, client)
    return client
  }

  close(): void {
    for (const client of this.s3Clients.values()) client.destroy()
    for (const client of this.serviceClients.values()) client.destroy()
    this.s3Clients.clear()
    this.serviceClients.clear()
  }

  private toSdkCredentials(creds: ResolvedCredentials) {
    return creds.kind === 'profile'
      ? fromIni({ profile: creds.profile })
      : {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
        }
  }

  private evictClients(id: string): void {
    for (const [key, client] of this.s3Clients) {
      if (key.startsWith(`${id}:`)) {
        client.destroy()
        this.s3Clients.delete(key)
      }
    }
    for (const [key, client] of this.serviceClients) {
      if (key.startsWith(`${id}:`)) {
        client.destroy()
        this.serviceClients.delete(key)
      }
    }
  }

  private getRawRow(id: string): RawAccountRow | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as
      | RawAccountRow
      | undefined
  }

  private fromRow(row: RawAccountRow): AccountRecord {
    const scope = JSON.parse(row.scope_json) as AccountScope
    const capabilities = JSON.parse(row.capabilities_json) as CapabilityMatrix
    const credentials =
      row.auth === 'profile'
        ? ({ kind: 'profile', profile: row.profile ?? 'default' } as const)
        : ({
            kind: 'keys',
            accessKeyId: row.access_key_id ?? '',
            secretRef: row.secret_ref ?? '',
            sessionRef: row.session_ref ?? null,
          } as const)
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as ProviderKind,
      endpoint: row.endpoint,
      region: row.region,
      forcePathStyle: row.force_path_style === 1,
      env: row.env as EnvironmentTier,
      auth: row.auth === 'profile' ? 'profile' : 'keys',
      profile: row.profile,
      accessKeyMasked: row.auth === 'profile' ? '' : maskAccessKey(row.access_key_id),
      hasSessionToken: Boolean(row.session_ref),
      scope,
      allowControlPlaneChanges: row.allow_cp_changes === 1,
      allowDataPlaneJobs: row.allow_dp_jobs === 1,
      requireDualApproval: row.require_dual_approval === 1,
      writeProfile: row.write_profile,
      capabilities,
      createdAt: row.created_at,
      credentials,
    }
  }

  private toSummary(record: AccountRecord): AccountSummary {
    const { credentials: _drop, ...summary } = record
    return summary
  }
}

interface RawAccountRow {
  id: string
  name: string
  kind: string
  endpoint: string
  region: string
  force_path_style: number
  env: string
  auth: string
  profile: string | null
  access_key_id: string | null
  secret_ref: string | null
  session_ref: string | null
  scope_json: string
  allow_cp_changes: number
  allow_dp_jobs: number
  require_dual_approval: number
  write_profile: string | null
  capabilities_json: string
  created_at: string
}
