/**
 * SQLite-backed storage account registry with vault-sealed credentials and
 * cached per-service AWS/S3/GCS/Azure clients.
 *
 * Supports 7 authentication modes (prioritizing keyless enterprise auth):
 * - `default_chain`: AWS SDK v3 default chain (env, AWS SSO, EKS IRSA, ECS, EC2 IMDS)
 * - `profile`: AWS shared config / SSO profile (`fromIni`)
 * - `assume_role`: AWS STS `AssumeRole` (+ optional `ExternalId`) with auto-refresh cache
 * - `gcp_adc`: Google Cloud Application Default Credentials / `gcloud auth print-access-token`
 * - `gcp_service_account`: Vault-sealed GCP Service Account JSON -> RS256 JWT OAuth2 token exchange
 * - `azure_sas`: Vault-sealed Azure Blob SAS token
 * - `keys`: Vault-sealed static/temporary AK/SK (+ optional session token)
 *
 * Credentials are decrypted in memory ONLY inside the broker/client factory
 * and never returned in AccountSummary or serialized to logs/RPC.
 */
import { execFile } from 'node:child_process'
import { createSign, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { AccessAnalyzerClient } from '@aws-sdk/client-accessanalyzer'
import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail'
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch'
import { IAMClient } from '@aws-sdk/client-iam'
import { KMSClient } from '@aws-sdk/client-kms'
import { OrganizationsClient } from '@aws-sdk/client-organizations'
import { S3Client } from '@aws-sdk/client-s3'
import { S3ControlClient } from '@aws-sdk/client-s3-control'
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts'
import { fromIni } from '@aws-sdk/credential-provider-ini'
import { maskAccessKey } from '../security/redact.js'
import type { Vault } from '../security/vault.js'
import type {
  AccountInput,
  AccountRecord,
  AccountScope,
  AccountSummary,
  AuthKind,
  CredentialsRef,
  EnvironmentTier,
  ProviderKind,
  ResolvedCredentials,
} from '../types.js'

const execFileAsync = promisify(execFile)

/** Infer provider kind from endpoint URL when user does not specify it explicitly. */
export function inferProviderKind(endpoint?: string): ProviderKind {
  if (!endpoint?.trim()) return 'aws-s3'
  const lower = endpoint.toLowerCase()
  if (lower.includes('r2.cloudflarestorage.com')) return 'r2'
  if (lower.includes('storage.googleapis.com')) return 'gcs'
  if (lower.includes('.blob.core.windows.net')) return 'azure-blob'
  if (lower.includes('aliyuncs.com')) return 'oss'
  if (lower.includes('minio') || lower.includes(':9000')) return 'minio'
  if (lower.includes('ceph') || lower.includes('rgw')) return 'ceph-rgw'
  if (lower.includes('amazonaws.com')) return 'aws-s3'
  return 's3-compatible'
}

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

interface CachedAwsTempCreds {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiresAtMs: number
}

interface CachedBearerToken {
  token: string
  expiresAtMs: number
}

export class AccountRegistry {
  private readonly s3Clients = new Map<string, S3Client>()
  private readonly serviceClients = new Map<string, GenericSdkClient>()
  private readonly assumeRoleCache = new Map<string, CachedAwsTempCreds>()
  private readonly gcpTokenCache = new Map<string, CachedBearerToken>()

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
        role_arn TEXT,
        external_id TEXT,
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
    for (const ddl of [
      'ALTER TABLE accounts ADD COLUMN require_dual_approval INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE accounts ADD COLUMN role_arn TEXT',
      'ALTER TABLE accounts ADD COLUMN external_id TEXT',
    ]) {
      try {
        this.db.exec(ddl)
      } catch {
        // Column already exists
      }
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
    let roleArn: string | null = null
    let externalId: string | null = null
    let accessKeyId: string | null = null
    let secretRef: string | null = null
    let sessionRef: string | null = null

    switch (input.auth) {
      case 'profile': {
        profile = (input.profile ?? existing?.profile ?? '').trim()
        if (!profile) throw new Error('Profile name is required when auth="profile".')
        break
      }
      case 'default_chain': {
        // Uses AWS SDK v3 default credential chain (env/SSO/IRSA/IMDS)
        break
      }
      case 'assume_role': {
        roleArn = (input.roleArn ?? existing?.role_arn ?? '').trim()
        if (!roleArn) throw new Error('roleArn is required when auth="assume_role".')
        externalId = (input.externalId ?? existing?.external_id ?? '').trim() || null
        profile = (input.profile ?? existing?.profile ?? '').trim() || null
        break
      }
      case 'gcp_adc': {
        // Store optional GCP project ID in access_key_id metadata slot (non-secret)
        accessKeyId = (input.accessKeyId ?? existing?.access_key_id ?? '').trim() || null
        break
      }
      case 'gcp_service_account': {
        const rawSa = input.gcpServiceAccountJson?.trim()
        if (rawSa) {
          const parsed = JSON.parse(rawSa) as {
            client_email?: string
            private_key?: string
            project_id?: string
          }
          if (!parsed.client_email || !parsed.private_key) {
            throw new Error(
              'gcpServiceAccountJson must contain client_email and private_key fields.',
            )
          }
          accessKeyId = (input.accessKeyId ?? parsed.project_id ?? '').trim() || null
          secretRef = this.vault.seal(rawSa)
        } else {
          accessKeyId = (input.accessKeyId ?? existing?.access_key_id ?? '').trim() || null
          secretRef = existing?.secret_ref ?? null
          if (!secretRef) {
            throw new Error('gcpServiceAccountJson is required when auth="gcp_service_account".')
          }
        }
        break
      }
      case 'azure_sas': {
        const rawSas = input.sasToken?.trim()
        secretRef = rawSas
          ? this.vault.seal(rawSas.replace(/^\?/, ''))
          : (existing?.secret_ref ?? null)
        if (!secretRef) throw new Error('sasToken is required when auth="azure_sas".')
        break
      }
      case 'azure_cli': {
        // Uses Azure CLI Entra ID (`az account get-access-token --resource https://storage.azure.com/`)
        break
      }
      default: {
        accessKeyId = (input.accessKeyId ?? existing?.access_key_id ?? '').trim()
        if (!accessKeyId) throw new Error('accessKeyId is required when auth="keys".')
        const secret = input.secretAccessKey?.trim()
        secretRef = secret ? this.vault.seal(secret) : (existing?.secret_ref ?? null)
        if (!secretRef) throw new Error('secretAccessKey is required when auth="keys".')
        const token = input.sessionToken?.trim()
        sessionRef = token ? this.vault.seal(token) : (existing?.session_ref ?? null)
        break
      }
    }

    const scope: AccountScope =
      input.scope ?? (existing ? JSON.parse(existing.scope_json) : { buckets: [] })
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
          role_arn, external_id, access_key_id, secret_ref, session_ref, scope_json,
          allow_cp_changes, allow_dp_jobs, require_dual_approval, write_profile, capabilities_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, kind=excluded.kind, endpoint=excluded.endpoint,
          region=excluded.region, force_path_style=excluded.force_path_style,
          env=excluded.env, auth=excluded.auth, profile=excluded.profile,
          role_arn=excluded.role_arn, external_id=excluded.external_id,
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
        roleArn,
        externalId,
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
        '{}',
        createdAt,
      )

    this.evictClients(id)
    return this.toSummary(this.getRecord(id)!)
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

  /** Internal only: resolve credentials in memory for signing SDK or native admin requests. */
  resolveCredentials(account: AccountRecord, forWrite = false): ResolvedCredentials {
    if (forWrite && account.writeProfile) {
      return { kind: 'profile', profile: account.writeProfile }
    }
    switch (account.credentials.kind) {
      case 'profile':
        return { kind: 'profile', profile: account.credentials.profile }
      case 'default_chain':
        return { kind: 'default_chain' }
      case 'assume_role':
        return {
          kind: 'assume_role',
          roleArn: account.credentials.roleArn,
          ...(account.credentials.externalId ? { externalId: account.credentials.externalId } : {}),
          ...(account.credentials.sourceProfile
            ? { sourceProfile: account.credentials.sourceProfile }
            : {}),
        }
      case 'gcp_adc':
        return {
          kind: 'gcp_adc',
          ...(account.credentials.projectId ? { projectId: account.credentials.projectId } : {}),
        }
      case 'gcp_service_account':
        return {
          kind: 'gcp_service_account',
          ...(account.credentials.projectId ? { projectId: account.credentials.projectId } : {}),
          saJson: this.vault.open(account.credentials.saJsonRef),
        }
      case 'azure_sas':
        return {
          kind: 'azure_sas',
          sasToken: this.vault.open(account.credentials.sasRef),
        }
      case 'azure_cli':
        return { kind: 'azure_cli' }
      case 'keys':
        return {
          kind: 'keys',
          accessKeyId: account.credentials.accessKeyId,
          secretAccessKey: this.vault.open(account.credentials.secretRef),
          ...(account.credentials.sessionRef
            ? { sessionToken: this.vault.open(account.credentials.sessionRef) }
            : {}),
        }
    }
  }

  /**
   * Resolve concrete temporary or static S3 credentials (including AWS INI / SSO / Default Chain
   * / STS AssumeRole) for consumers like DuckDB httpfs `CREATE TEMP SECRET`. Never log or expose.
   */
  async resolveEffectiveKeys(
    account: AccountRecord,
    forWrite = false,
  ): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | null> {
    const creds = this.resolveCredentials(account, forWrite)
    if (creds.kind === 'keys') {
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      }
    }
    if (creds.kind === 'profile') {
      const resolved = await fromIni({ profile: creds.profile })()
      return {
        accessKeyId: resolved.accessKeyId,
        secretAccessKey: resolved.secretAccessKey,
        ...(resolved.sessionToken ? { sessionToken: resolved.sessionToken } : {}),
      }
    }
    if (creds.kind === 'assume_role') {
      return this.resolveAssumedRole(account.id, account.region, creds)
    }
    if (creds.kind === 'default_chain') {
      const client = this.s3Client(account, undefined, forWrite)
      const resolved = await client.config.credentials()
      return {
        accessKeyId: resolved.accessKeyId,
        secretAccessKey: resolved.secretAccessKey,
        ...(resolved.sessionToken ? { sessionToken: resolved.sessionToken } : {}),
      }
    }
    return null
  }

  /** Resolve a live Bearer token for GCS (`gcp_adc` / `gcp_service_account` / `keys`) or R2/Azure (`azure_cli`). */
  async resolveBearerToken(
    account: AccountRecord,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const creds = this.resolveCredentials(account, false)
    if (creds.kind === 'keys') {
      return creds.sessionToken || creds.secretAccessKey
    }
    if (creds.kind === 'gcp_service_account') {
      return this.exchangeGcpServiceAccountToken(account.id, creds.saJson, signal)
    }
    if (creds.kind === 'gcp_adc') {
      return this.resolveGcpAdcToken(account.id, signal)
    }
    if (creds.kind === 'azure_cli') {
      return this.resolveAzureCliToken(account.id, signal)
    }
    return undefined
  }

  private async resolveAzureCliToken(accountId: string, signal?: AbortSignal): Promise<string> {
    const cacheKey = `az:${accountId}`
    const cached = this.gcpTokenCache.get(cacheKey)
    if (cached && cached.expiresAtMs > Date.now() + 60_000) return cached.token
    const { stdout } = await execFileAsync(
      'az',
      [
        'account',
        'get-access-token',
        '--resource',
        'https://storage.azure.com/',
        '--query',
        'accessToken',
        '-o',
        'tsv',
      ],
      { encoding: 'utf8', timeout: 8000, signal },
    )
    const out = stdout.trim()
    if (!out) throw new Error('Azure CLI returned an empty Entra ID storage token. Run `az login`.')
    this.gcpTokenCache.set(cacheKey, { token: out, expiresAtMs: Date.now() + 25 * 60_000 })
    return out
  }

  /** Resolve an Azure Blob SAS query string when `auth === 'azure_sas'`. */
  resolveAzureSas(account: AccountRecord): string | undefined {
    const creds = this.resolveCredentials(account, false)
    return creds.kind === 'azure_sas' ? creds.sasToken : undefined
  }

  s3Client(account: AccountRecord, region?: string, forWrite = false): S3Client {
    const targetRegion = region || account.region || 'us-east-1'
    const mode = forWrite ? 'write' : 'read'
    const cacheKey = `${account.id}:${mode}:${targetRegion}:${account.forcePathStyle ? 'p' : 'v'}`
    const cached = this.s3Clients.get(cacheKey)
    if (cached) return cached
    const creds = this.resolveCredentials(account, forWrite)
    const sdkCreds = this.toSdkCredentials(account.id, targetRegion, creds)
    const client = new S3Client({
      region: targetRegion,
      endpoint: account.endpoint || undefined,
      forcePathStyle: account.forcePathStyle,
      followRegionRedirects: !account.endpoint,
      ...(sdkCreds ? { credentials: sdkCreds } : {}),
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
    const sdkCreds = this.toSdkCredentials(account.id, targetRegion, creds)
    const opts: Record<string, unknown> = {
      region: targetRegion,
      ...(sdkCreds ? { credentials: sdkCreds } : {}),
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
    this.assumeRoleCache.clear()
    this.gcpTokenCache.clear()
  }

  private async resolveAssumedRole(
    accountId: string,
    region: string,
    creds: Extract<ResolvedCredentials, { kind: 'assume_role' }>,
  ): Promise<CachedAwsTempCreds> {
    const cacheKey = `${accountId}:${creds.roleArn}`
    const cached = this.assumeRoleCache.get(cacheKey)
    if (cached && cached.expiresAtMs > Date.now() + 5 * 60_000) {
      return cached
    }
    const sts = new STSClient({
      region: region || 'us-east-1',
      ...(creds.sourceProfile ? { credentials: fromIni({ profile: creds.sourceProfile }) } : {}),
    })
    try {
      const res = await sts.send(
        new AssumeRoleCommand({
          RoleArn: creds.roleArn,
          RoleSessionName: `storage-agent-${Date.now()}`,
          ...(creds.externalId ? { ExternalId: creds.externalId } : {}),
          DurationSeconds: 3600,
        }),
      )
      const c = res.Credentials
      if (!c?.AccessKeyId || !c.SecretAccessKey) {
        throw new Error(`STS AssumeRole(${creds.roleArn}) returned empty credentials.`)
      }
      const entry: CachedAwsTempCreds = {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
        expiresAtMs: c.Expiration ? c.Expiration.getTime() : Date.now() + 55 * 60_000,
      }
      this.assumeRoleCache.set(cacheKey, entry)
      return entry
    } finally {
      sts.destroy()
    }
  }

  private async exchangeGcpServiceAccountToken(
    accountId: string,
    saJson: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.gcpTokenCache.get(accountId)
    if (cached && cached.expiresAtMs > Date.now() + 3 * 60_000) {
      return cached.token
    }
    const sa = JSON.parse(saJson) as {
      client_email: string
      private_key: string
      token_uri?: string
    }
    const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token'
    const parsedTokenUri = new URL(tokenUri)
    if (
      parsedTokenUri.protocol !== 'https:' ||
      (parsedTokenUri.hostname !== 'oauth2.googleapis.com' &&
        parsedTokenUri.hostname !== 'www.googleapis.com')
    ) {
      throw new Error(`Disallowed GCP OAuth2 token_uri host "${parsedTokenUri.hostname}".`)
    }
    const nowSec = Math.floor(Date.now() / 1000)
    const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const header = b64url({ alg: 'RS256', typ: 'JWT' })
    const claim = b64url({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/devstorage.full_control',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
    const signer = createSign('RSA-SHA256')
    signer.update(`${header}.${claim}`)
    const sig = signer.sign(sa.private_key, 'base64url')
    const jwt = `${header}.${claim}.${sig}`

    const res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
      signal,
    })
    if (!res.ok) {
      throw new Error(
        `GCP OAuth2 token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
      )
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!data.access_token) throw new Error('GCP OAuth2 response missing access_token.')
    this.gcpTokenCache.set(accountId, {
      token: data.access_token,
      expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
    })
    return data.access_token
  }

  private async resolveGcpAdcToken(accountId: string, signal?: AbortSignal): Promise<string> {
    const cached = this.gcpTokenCache.get(accountId)
    if (cached && cached.expiresAtMs > Date.now() + 3 * 60_000) {
      return cached.token
    }
    const adcPath = process.env.GOOGLE_APPLICATION_CREDENTIALS
    if (adcPath) {
      const raw = await readFile(adcPath, 'utf8')
      const parsed = JSON.parse(raw) as { type?: string; private_key?: string }
      if (parsed.type === 'service_account' && parsed.private_key) {
        return this.exchangeGcpServiceAccountToken(accountId, raw, signal)
      }
    }
    // Fallback to gcloud CLI access token if installed and authenticated
    const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      timeout: 5000,
      signal,
    })
    const tok = stdout.trim()
    if (!tok)
      throw new Error(
        'Unable to resolve GCP ADC token via GOOGLE_APPLICATION_CREDENTIALS or gcloud.',
      )
    this.gcpTokenCache.set(accountId, { token: tok, expiresAtMs: Date.now() + 30 * 60_000 })
    return tok
  }

  private toSdkCredentials(accountId: string, region: string, creds: ResolvedCredentials) {
    if (creds.kind === 'default_chain') return undefined
    if (creds.kind === 'profile') return fromIni({ profile: creds.profile })
    if (creds.kind === 'assume_role') {
      return async () => {
        const tmp = await this.resolveAssumedRole(accountId, region, creds)
        return {
          accessKeyId: tmp.accessKeyId,
          secretAccessKey: tmp.secretAccessKey,
          ...(tmp.sessionToken ? { sessionToken: tmp.sessionToken } : {}),
          expiration: new Date(tmp.expiresAtMs),
        }
      }
    }
    if (creds.kind === 'keys') {
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      }
    }
    return undefined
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
    for (const key of this.assumeRoleCache.keys()) {
      if (key.startsWith(`${id}:`)) this.assumeRoleCache.delete(key)
    }
    this.gcpTokenCache.delete(id)
    this.gcpTokenCache.delete(`az:${id}`)
  }

  private getRawRow(id: string): RawAccountRow | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as
      | RawAccountRow
      | undefined
  }

  private fromRow(row: RawAccountRow): AccountRecord {
    const scope = JSON.parse(row.scope_json) as AccountScope
    const auth = row.auth as AuthKind
    let credentials: CredentialsRef
    if (auth === 'profile') {
      credentials = { kind: 'profile', profile: row.profile ?? 'default' }
    } else if (auth === 'default_chain') {
      credentials = { kind: 'default_chain' }
    } else if (auth === 'assume_role') {
      credentials = {
        kind: 'assume_role',
        roleArn: row.role_arn ?? '',
        externalId: row.external_id,
        sourceProfile: row.profile,
      }
    } else if (auth === 'gcp_adc') {
      credentials = { kind: 'gcp_adc', projectId: row.access_key_id }
    } else if (auth === 'gcp_service_account') {
      credentials = {
        kind: 'gcp_service_account',
        projectId: row.access_key_id,
        saJsonRef: row.secret_ref ?? '',
      }
    } else if (auth === 'azure_sas') {
      credentials = { kind: 'azure_sas', sasRef: row.secret_ref ?? '' }
    } else if (auth === 'azure_cli') {
      credentials = { kind: 'azure_cli' }
    } else {
      credentials = {
        kind: 'keys',
        accessKeyId: row.access_key_id ?? '',
        secretRef: row.secret_ref ?? '',
        sessionRef: row.session_ref ?? null,
      }
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as ProviderKind,
      endpoint: row.endpoint,
      region: row.region,
      forcePathStyle: row.force_path_style === 1,
      env: row.env as EnvironmentTier,
      auth,
      profile: row.profile,
      roleArn: row.role_arn,
      externalId: row.external_id,
      accessKeyMasked:
        auth === 'keys' ? maskAccessKey(row.access_key_id) : (row.access_key_id ?? ''),
      hasSessionToken: Boolean(row.session_ref),
      scope,
      allowControlPlaneChanges: row.allow_cp_changes === 1,
      allowDataPlaneJobs: row.allow_dp_jobs === 1,
      requireDualApproval: row.require_dual_approval === 1,
      writeProfile: row.write_profile,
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
  role_arn: string | null
  external_id: string | null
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
