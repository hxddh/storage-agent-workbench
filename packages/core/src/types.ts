/**
 * Core domain types for Storage Agent v2.
 * Shared across the headless core, CLI/TUI, MCP server, RPC API, and future native clients (e.g. NSH).
 */

export type ProviderKind =
  'aws-s3' | 'minio' | 'r2' | 'ceph-rgw' | 'oss' | 'gcs' | 'azure-blob' | 's3-compatible'

export type EnvironmentTier = 'readonly' | 'dev' | 'staging' | 'prod'

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface AccountScope {
  /** Empty means all buckets visible to the credentials. */
  buckets: string[]
  /** Optional prefix restrictions applied to object-level operations. */
  prefixes?: string[]
}

export interface CapabilityMatrix {
  versioning: boolean
  acls: boolean
  blockPublicAccess: boolean
  bucketPolicy: boolean
  policyStatus: boolean
  ownershipControls: boolean
  encryption: boolean
  lifecycle: boolean
  cors: boolean
  logging: boolean
  tagging: boolean
  objectLock: boolean
  inventory: boolean
  s3Control: boolean
  awsCloudContext: boolean
  adminApi: boolean
  probedAt?: string
}

export type AuthKind =
  | 'keys'
  | 'profile'
  | 'default_chain'
  | 'assume_role'
  | 'gcp_adc'
  | 'gcp_service_account'
  | 'azure_sas'
  | 'azure_cli'

export type CredentialsRef =
  | {
      kind: 'keys'
      accessKeyId: string
      secretRef: string
      sessionRef?: string | null
    }
  | {
      kind: 'profile'
      profile: string
    }
  | {
      kind: 'default_chain'
    }
  | {
      kind: 'assume_role'
      roleArn: string
      externalId?: string | null
      sourceProfile?: string | null
    }
  | {
      kind: 'gcp_adc'
      projectId?: string | null
    }
  | {
      kind: 'gcp_service_account'
      projectId?: string | null
      saJsonRef: string
    }
  | {
      kind: 'azure_sas'
      sasRef: string
    }
  | {
      kind: 'azure_cli'
    }

export type ResolvedCredentials =
  | {
      kind: 'keys'
      accessKeyId: string
      secretAccessKey: string
      sessionToken?: string
    }
  | {
      kind: 'profile'
      profile: string
    }
  | {
      kind: 'default_chain'
    }
  | {
      kind: 'assume_role'
      roleArn: string
      externalId?: string
      sourceProfile?: string
    }
  | {
      kind: 'gcp_adc'
      projectId?: string
    }
  | {
      kind: 'gcp_service_account'
      projectId?: string
      saJson: string
    }
  | {
      kind: 'azure_sas'
      sasToken: string
    }
  | {
      kind: 'azure_cli'
    }

/** Safe public view of an account profile (never contains raw secrets). */
export interface AccountSummary {
  id: string
  name: string
  kind: ProviderKind
  endpoint: string
  region: string
  forcePathStyle: boolean
  env: EnvironmentTier
  auth: AuthKind
  profile?: string | null
  roleArn?: string | null
  externalId?: string | null
  accessKeyMasked?: string
  hasSessionToken: boolean
  scope: AccountScope
  allowControlPlaneChanges: boolean
  allowDataPlaneJobs: boolean
  /** When true, L2 plans require two distinct human reviewers before execution. */
  requireDualApproval?: boolean
  writeProfile?: string | null
  capabilities: CapabilityMatrix
  createdAt: string
}

export interface AccountRecord extends AccountSummary {
  credentials: CredentialsRef
}

export interface AccountInput {
  id?: string
  name: string
  kind?: ProviderKind
  endpoint?: string
  region?: string
  forcePathStyle?: boolean
  env?: EnvironmentTier
  auth: AuthKind
  profile?: string
  roleArn?: string
  externalId?: string
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  /** Raw GCP Service Account JSON (sealed in Vault on save). */
  gcpServiceAccountJson?: string
  /** Raw Azure SAS token query string (sealed in Vault on save). */
  sasToken?: string
  scope?: AccountScope
  allowControlPlaneChanges?: boolean
  allowDataPlaneJobs?: boolean
  requireDualApproval?: boolean
  writeProfile?: string | null
}

export interface AuditEntry {
  id: number
  timestamp: string
  sessionId: string
  accountId: string | null
  risk: RiskLevel
  actor: 'agent' | 'user' | 'mcp' | 'daemon'
  action: string
  target: string
  outcome: 'ok' | 'refused' | 'error' | 'stopped'
  detail?: string | null
  prevHash: string
  hash: string
}

export type ChangePlanStatus =
  | 'draft'
  | 'pending_approval'
  | 'awaiting_second_approval'
  | 'approved'
  | 'applying'
  | 'applied'
  | 'partially_failed'
  | 'rejected'
  | 'rolled_back'

export interface ChangeStep {
  index: number
  service: string
  operation: string
  input: Record<string, unknown>
  reason: string
  reversible: boolean
  snapshot: Record<string, unknown> | null
  inverse: { service: string; operation: string; input: Record<string, unknown> } | null
  status: 'pending' | 'applied' | 'failed' | 'rolled_back' | 'skipped'
  result?: unknown
  error?: string
}

export interface ChangePlan {
  id: string
  sessionId: string
  accountId: string
  accountName: string
  title: string
  summary: string
  risk: 'L2'
  status: ChangePlanStatus
  requireDualApproval?: boolean
  firstApprovedBy?: string | null
  secondApprovedBy?: string | null
  preflightNotes: string[]
  steps: ChangeStep[]
  createdAt: string
  decidedAt?: string | null
  appliedAt?: string | null
}

export type BatchJobKind =
  | 'copy'
  | 'sync'
  | 'patch_metadata'
  | 're_tier'
  | 'glacier_restore'
  | 'cleanup_multipart'
  | 'cleanup_delete_markers'
  | 'cleanup_noncurrent'
  | 'cleanup_lakehouse_orphans'

export type BatchJobStatus =
  'dry_run' | 'pending_approval' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'

export interface DryRunManifest {
  objectCount: number
  totalBytes: number
  sampleKeys: string[]
  estimatedRequests: number
  estimatedApiCostUsd: number
  irreversible: boolean
  warnings: string[]
}

export interface BatchJob {
  id: string
  sessionId: string
  accountId: string
  kind: BatchJobKind
  title: string
  risk: 'L3'
  status: BatchJobStatus
  spec: Record<string, unknown>
  manifest: DryRunManifest
  canarySize: number
  concurrency: number
  processed: number
  succeeded: number
  failed: number
  bytesTransferred: number
  createdAt: string
  updatedAt: string
}

export interface EvidenceRecord {
  id: string
  sessionId: string
  tool: string
  target: string
  bytes: number
  createdAt: string
  path: string
}

export interface InvestigationStep {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'confirmed' | 'ruled_out' | 'done'
  evidenceId?: string
  note?: string
}

export type AgentEvent =
  | { type: 'turn_start'; sessionId: string; prompt: string }
  | { type: 'thought'; sessionId: string; text: string }
  | { type: 'text_delta'; sessionId: string; delta: string }
  | { type: 'plan_progress'; sessionId: string; steps: InvestigationStep[] }
  | { type: 'tool_start'; sessionId: string; callId: string; tool: string; target: string }
  | {
      type: 'tool_end'
      sessionId: string
      callId: string
      tool: string
      status: 'ok' | 'refused' | 'error'
      evidenceId?: string
      ms: number
      summary: string
    }
  | {
      type: 'subagent_start'
      sessionId: string
      parentCallId: string
      role: string
      title: string
      task: string
    }
  | {
      type: 'subagent_event'
      sessionId: string
      parentCallId: string
      role: string
      event: AgentEvent
    }
  | {
      type: 'subagent_end'
      sessionId: string
      parentCallId: string
      role: string
      status: 'ok' | 'error'
      toolCalls: number
      ms: number
      summary: string
    }
  | { type: 'steer_applied'; sessionId: string; note: string }
  | {
      type: 'cost_update'
      sessionId: string
      modelId: string
      usage: TokenUsage
      estimatedCostUsd: number
      cacheHitRatioPct: number
    }
  | { type: 'plan_proposed'; sessionId: string; planId: string; title: string; stepCount: number }
  | {
      type: 'job_proposed'
      sessionId: string
      jobId: string
      title: string
      manifest: DryRunManifest
    }
  | { type: 'ask'; sessionId: string; question: string; options: string[] }
  | { type: 'ui_view'; sessionId: string; view: GenerativeViewSpec }
  | { type: 'turn_cancelled'; sessionId: string; reason: string }
  | {
      type: 'turn_end'
      sessionId: string
      answer: string
      usage: TokenUsage
      estimatedCostUsd?: number
    }
  | { type: 'error'; sessionId: string; message: string }

export interface GenerativeViewSpec {
  id: string
  kind: 'metrics' | 'table' | 'bar_chart' | 'diff' | 'access_graph' | 'timeline'
  title: string
  subtitle?: string
  data: Record<string, unknown>
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}
