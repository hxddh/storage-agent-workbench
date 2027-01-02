export type CloudProvider =
  'aws' | 'oss' | 'cos' | 'r2' | 'minio' | 'bos' | 's3-compatible' | 'sandbox'

export interface ConnectionSummary {
  id: string
  name: string
  provider: CloudProvider
  region: string
  endpoint?: string
  defaultBucket?: string
  isDefault: boolean
  builtIn: boolean
  /** `aws-env` or `aws:<profile>`: it uses AWS credentials of this computer. */
  credentialsFrom?: string
}

/** AWS credentials on this computer that no connection uses. `/api/connections/import` adds them. */
export interface AmbientConnection {
  suggestedName: string
  /** Name of the AWS profile. Absent for the AWS_* variables. */
  profile?: string
  provider: CloudProvider
  region: string
  endpoint?: string
}

export interface ProviderCatalogItem {
  id: Exclude<CloudProvider, 'sandbox'>
  label: string
  badge: string
  defaultRegion: string
  regions: string[]
  endpointPlaceholder: string
  requiresEndpoint: boolean
}

export interface ModelPreset {
  id: string
  provider: 'anthropic' | 'openai' | 'gemini' | 'compatible'
  label: string
  group: 'global' | 'china' | 'local'
  /** Names for when the provider's own list cannot be read. */
  models: string[]
  baseUrl?: string
  needsKey: boolean
  hint: string
}

export interface BucketInfo {
  name: string
  region?: string
  creationDate?: string
  storageClass?: string
}

export interface ObjectEntry {
  key: string
  name: string
  isFolder: boolean
  size: number
  lastModified?: string
  storageClass?: string
  etag?: string
  versionId?: string
}

export interface ListPage {
  bucket: string
  prefix: string
  folders: ObjectEntry[]
  objects: ObjectEntry[]
  nextCursor?: string
  truncated: boolean
}

export interface ObjectStat {
  key: string
  size: number
  etag?: string
  contentType?: string
  lastModified?: string
  storageClass?: string
  cacheControl?: string
  contentEncoding?: string
  versionId?: string
  metadata: Record<string, string>
  tags: Record<string, string>
  /** The tags could not be read, so an empty `tags` means unknown. */
  tagsUnreadable?: boolean
}

export interface ObjectVersion {
  key: string
  versionId: string
  isLatest: boolean
  isDeleteMarker: boolean
  size: number
  lastModified: string
  etag?: string
  storageClass?: string
}

interface PreviewBase {
  key: string
  size: number
  warnings: string[]
}

interface EditableText {
  /** The exact source, without the byte order mark. */
  text: string
  editable: boolean
  readOnlyReason?: 'truncated' | 'too_large' | 'gzip' | 'not_utf8' | 'mixed_eol'
  etag?: string
  hasBom: boolean
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
}

export type ObjectPreviewResult =
  | (PreviewBase & {
      kind: 'parquet'
      rangeBytesFetched: number
      rowCount: number
      rowGroupCount: number
      schema: Array<{ name: string; type: string; repetition?: string; convertedType?: string }>
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
      /** The rows were too large to read, so `rows` is empty. */
      schemaOnly: boolean
    })
  | (PreviewBase & {
      kind: 'table'
      format: 'csv' | 'tsv' | 'jsonl'
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
      badRows: number
    })
  | (PreviewBase & EditableText & { kind: 'json'; pretty: string; truncated: boolean })
  | (PreviewBase & { kind: 'image'; contentType: string; dataUrl: string; truncated: boolean })
  | (PreviewBase & EditableText & { kind: 'text'; language: string; truncated: boolean })
  | (PreviewBase & { kind: 'binary'; contentType: string; hexPreview: string })

/** `stopped`: the request budget ran out, so the numbers are lower bounds. */
export type ReadState = 'complete' | 'stopped' | 'unreadable'

export interface ClassCost {
  storageClass: string
  bytes: number
  objectCount?: number
  /** Absent when this class has no list price here. */
  monthlyUsd?: number
}

export interface FolderUsage {
  prefix: string
  name: string
  isFolder: boolean
  bytes: number
  objectCount: number
  smallUnder128KiB: number
  monthlyUsd?: number
  state: ReadState
}

export interface FolderReport {
  prefix: string
  state: ReadState
  reason?: string
  /** Files of a lakehouse table were among the objects. */
  tables?: boolean
  requests: number
  requestBudget: number
  elapsedMs: number
  objectCount: number
  bytes: number
  monthlyUsd?: number
  classes: ClassCost[]
  /** Biggest first; the rest is summed in one "(other)" entry. */
  folders: FolderUsage[]
  sizes: Array<{ label: string; count: number; bytes: number }>
  largest: Array<{ key: string; size: number; storageClass: string; lastModified?: string }>
  smallUnder128KiB: number
  minimumSizeExtraBytes: number
  /** Absent numbers are unknown, not zero. */
  oldVersions: {
    state: ReadState
    count?: number
    bytes?: number
    monthlyUsd?: number
    deleteMarkers?: number
  }
  unfinishedUploads: { state: ReadState; count?: number }
}

/** What the provider's own monitoring says about the whole bucket. */
export interface BucketTotals {
  source: string
  asOf: string
  totalBytes: number
  objectCount?: number
  classes: Array<{ storageClass: string; bytes: number; objectCount?: number }>
  /** One point per day, oldest first. */
  trend: Array<{ date: string; bytes: number; objectCount?: number }>
  notes: string[]
}

/** A bucket inventory file, read as if it were a listing. */
export interface InventoryReport extends Omit<FolderReport, 'requestBudget'> {
  bucket: string
  provider: CloudProvider
  source: {
    manifestKey: string
    format: string
    filesProcessed: number
    totalFiles: number
    rowsProcessed: number
    skippedFiles: Array<{ key: string; reason: string }>
  }
  readAt: string
}

export interface DiscoveredInventoryRef {
  id: string
  bucket: string
  manifestKey: string
  format?: string
  source: 'bucket-config' | 'prefix-probe'
}

export interface SpaceReport {
  bucket: string
  provider: CloudProvider
  totals:
    | { state: 'known'; totals: BucketTotals; classes: ClassCost[]; monthlyUsd?: number }
    | { state: 'unknown'; reason: string }
  folder?: FolderReport
  /** When the storage was read. The server keeps an answer for two minutes. */
  readAt: string
}

export interface LanceIndexSummary {
  name: string
  indexType: string
  columns: string[]
  indexedFragments?: number
  unindexedFragments?: number
  totalFragments: number
  sizeBytes: number
  datasetVersion: number
}

export interface LanceTableStats {
  version: number
  totalVersionsListed: number
  versionsTruncated: boolean
  namingScheme: 'v1' | 'v2'
  writerVersion?: string
  branch?: string
  fragmentCount: number
  physicalRows: number
  deletedRows: number
  logicalRows: number
  deletionRatioPct: number
  smallFragmentsUnder32MiB: number
  vectorColumns: string[]
  blobColumns: string[]
  indices?: LanceIndexSummary[]
  unindexedFragments?: number
  basePaths: string[]
}

export type IncompleteCode =
  | 'listing-truncated'
  | 'unreadable'
  | 'too-large'
  | 'history-gap'
  | 'unsupported'
  | 'ambiguous-latest'
  | 'no-totals'

export interface LakehouseTableReport {
  format: 'delta' | 'iceberg' | 'lance'
  bucket: string
  tablePath: string
  tableName: string
  formatVersion?: string
  metadataComplete: boolean
  incompleteReasons: Array<{ code: IncompleteCode; detail: string }>
  schema: Array<{ name: string; type: string; nullable: boolean }>
  partitions: string[]
  snapshots: Array<{ id: string; timestamp: string; operation: string; summary: string }>
  /** Absent numbers are unknown, not zero. */
  activeDataFiles?: number
  activeBytes?: number
  smallFilesUnder32MiB?: number
  healthStatus: 'healthy' | 'needs-compaction' | 'unknown'
  recommendations: string[]
  safeSqlCommands: string[]
  lanceStats?: LanceTableStats
}

export type FixId =
  | 'enable_bpa'
  | 'remove_public_policy'
  | 'enable_encryption'
  | 'add_abort_multipart_rule'
  | 'add_noncurrent_expiration_rule'
  | 'add_cors_rule'

export interface AuditFinding {
  bucket: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  category: 'security' | 'cost' | 'lakehouse' | 'reliability'
  code: string
  title: string
  detail: string
  remediation: string
  fix?: FixId
  /** The goal that judges the same thing. */
  goal?: string
  dismissed?: boolean
}

export interface AuditReport {
  reportId: string
  generatedAt: string
  bucketsScanned: number
  /** Buckets that hold more objects than were looked at. */
  bucketsSampled: number
  /** Every setting was read. Says nothing about how many objects were looked at. */
  complete: boolean
  incompleteReasons: string[]
  summary: Record<AuditFinding['severity'], number>
  buckets: Array<{
    bucket: string
    status: 'scanned' | 'partial' | 'failed'
    error?: string
    unreadable: string[]
    /** Settings this provider does not have. */
    unsupported: string[]
    findings: AuditFinding[]
  }>
}

export interface CorsRule {
  id?: string
  allowedOrigins: string[]
  allowedMethods: string[]
  allowedHeaders?: string[]
  exposeHeaders?: string[]
  maxAgeSeconds?: number
}

export interface PublicAccessBlock {
  blockPublicAcls: boolean
  ignorePublicAcls: boolean
  blockPublicPolicy: boolean
  restrictPublicBuckets: boolean
}

export type ConfigSection =
  'acl' | 'policy' | 'cors' | 'lifecycle' | 'publicAccessBlock' | 'encryption' | 'referer'

export interface LifecycleRule {
  id: string
  status: 'Enabled' | 'Disabled'
  prefix?: string
  minObjectSizeBytes?: number
  transitions?: { days?: number; storageClass: string }[]
  expirationDays?: number
  noncurrentExpirationDays?: number
  abortIncompleteMultipartDays?: number
}

export interface BucketView {
  bucket: string
  provider: CloudProvider
  versioning: string
  encryption: string
  ownership?: string
  acl?: string
  publicAccessBlock?: PublicAccessBlock | null
  /** The same for the whole AWS account. Null: it has none. Absent: it could not be read. */
  accountPublicAccessBlock?: PublicAccessBlock | null
  policy?: Record<string, unknown> | null
  lifecycleRules: LifecycleRule[]
  corsRules: CorsRule[]
  /** Sections that could not be read. Their value above is a placeholder. */
  unreadableSections?: string[]
  /** Settings this storage does not have. */
  unsupportedSections?: string[]
  /** Only sections that were read and can be changed have a version. */
  versions: Partial<Record<ConfigSection, string>>
}

export interface DeletedObject {
  key: string
  deletedAt: string
  /** Absent when no real version is left, so nothing can be restored. */
  previousVersionId?: string
  previousSize?: number
}

export interface CorsProbeResult {
  url: string
  origin: string
  method: string
  mode: 'live-http' | 'rule-simulation'
  status?: number
  allowed: boolean
  responseHeaders: Record<string, string>
  diagnosis: string
  suggestedRule: CorsRule
}

/** Objects and folders, and where they go. */
export interface Transfer {
  keys?: string[]
  prefixes?: string[]
  destConnectionId?: string
  destBucket: string
  destPrefix?: string
  /** What is cut off the front of each key before it is put under `destPrefix`. */
  base?: string
  /** The new name of the only object or folder. */
  destKey?: string
}

export type Intent =
  | { type: 'config'; section: ConfigSection; value: unknown; baseVersion: string }
  | { type: 'fix'; fix: FixId; corsRule?: CorsRule }
  | { type: 'goal'; goal: string }
  /** A setting as the person last saw it. */
  | { type: 'put_back'; section: ConfigSection }
  /** Delete rules that a goal made, which it no longer asks for. */
  | { type: 'goal_leftovers'; change: string }
  | {
      type: 'delete'
      items?: Array<{ key: string; versionId?: string }>
      /** Folders with everything in them, each ending in "/". */
      prefixes?: string[]
    }
  | { type: 'undelete'; keys: string[] }
  | ({ type: 'copy'; storageClass?: string } & Transfer)
  /** Checks each copy before it deletes the original. Replaces nothing. */
  | ({ type: 'move' } & Transfer)
  | {
      type: 'sync'
      prefix: string
      destConnectionId?: string
      destBucket: string
      destPrefix?: string
      storageClass?: string
    }
  | { type: 'storage_class'; keys: string[]; storageClass: string }
  | { type: 'tags'; key: string; tags: Record<string, string>; baseTags?: Record<string, string> }
  | { type: 'folder'; prefix: string }
  | { type: 'create_bucket' }
  | { type: 'share'; key: string; expiresInSec: number }
  | { type: 'put'; key: string; size?: number; contentType?: string; baseEtag?: string }

export type ChangeStatus =
  | 'pending'
  | 'applying'
  | 'applied'
  | 'partial'
  | 'conflict'
  | 'failed'
  | 'rejected'
  | 'expired'
  | 'interrupted'

export type ChangeOp = {
  kind:
    | 'config'
    | 'delete'
    | 'undelete'
    | 'abort_multiparts'
    | 'copy'
    | 'move'
    | 'storage_class'
    | 'tags'
    | 'folder'
    | 'create_bucket'
    | 'share'
    | 'put'
    | 'plan'
    | 'goal'
  steps?: PlanStep[]
  /** One step that fails does not stop the others. */
  independent?: boolean
  /** An undo that also edits goals: its steps are one decision. */
  goals?: unknown[]
  /** How many buckets keep a delete rule that the goal no longer asks for. */
  leftovers?: number
  section?: ConfigSection
  key?: string
  prefix?: string
  storageClass?: string
  destBucket?: string
  destConnectionId?: string
  expiresInSec?: number
}

export type RiskCode =
  'data_loss' | 'public_access' | 'lockout' | 'overwrite' | 'cost' | 'goal' | 'closes_more'

/** What a step does to the data that is there now. */
export interface StepImpact {
  /** `atMost`: only a total is known, not how old the objects are. */
  removes?: { objects: number; bytes: number; bound: 'exact' | 'atLeast' | 'atMost' }
  /** A new rule deletes objects here, but how many could not be found out. */
  uncounted?: true
  /** A new rule deletes old versions, which are never counted. */
  oldVersions?: true
  /** The folders it is about, when the bucket has none of them. */
  noFolder?: string[]
  /** Anyone can read something in this bucket at the moment. */
  publicNow?: true
}

export interface PlanStep {
  connectionId: string
  bucket: string
  title: string
  op: ChangeOp
  itemsTotal?: number
  notes: string[]
  risks: Array<{ code: RiskCode; message: string }>
  diff: string
  terraformHcl?: string
  status:
    | 'pending'
    | 'applying'
    | 'applied'
    | 'partial'
    | 'conflict'
    | 'failed'
    | 'dropped'
    | 'skipped'
  receipt?: ChangeView['receipt']
  solves?: string[]
  /** Why it cannot be undone, if known before it runs. */
  permanent?: string
  impact?: StepImpact
  /** The change that took back this step alone. */
  undoneBy?: string
  /** 0-based steps that save a copy of what this one removes. */
  needs?: number[]
}

export interface ChangeView {
  id: string
  createdAt: string
  actor: 'human' | 'agent' | 'mcp'
  connectionId: string
  bucket: string
  title: string
  /** The proposer's words. */
  goal?: string
  reason?: string
  op: ChangeOp
  itemsTotal?: number
  notes: string[]
  risks: Array<{ code: RiskCode; message: string }>
  needsConfirm: boolean
  status: ChangeStatus
  diff: string
  terraformHcl?: string
  jobId?: string
  undoOf?: string
  undoneBy?: string
  undoable: boolean
  undoBlocker?: string
  /** Goals that stand in the way of an undo: the bucket becomes an exception, or they go too. */
  behind?: Array<{ id: string; text: string }>
  impact?: StepImpact
  /** Two measurements of the buckets whose lifecycle rules it changed. Only with a single change. */
  sizes?: Array<{
    connection: string
    bucket: string
    before: { date: string; bytes: number }
    now: { date: string; bytes: number }
    /** What a new rule was to delete at once. */
    expected?: { bytes: number; objects: number; bound: 'exact' | 'atLeast' | 'atMost' }
    result?: 'seen' | 'unseen' | 'waiting'
  }>
  receipt?: {
    finishedAt: string
    itemsTotal: number
    itemsDone: number
    verified?: 'verified' | 'mismatch' | 'unreadable'
    problems: Array<{ key: string; reason: 'conflict' | 'error'; message: string }>
    problemsTotal: number
    shareUrl?: string
    warnings?: string[]
    error?: string
    checks?: Array<{
      connectionId: string
      bucket: string
      code: string
      result: 'solved' | 'open' | 'unknown'
      message: string
    }>
  }
}

export interface TransferJob {
  id: string
  kind: 'upload' | 'copy' | 'move' | 'delete' | 'restore' | 'storage-class'
  changeId: string
  title: string
  source?: string
  destination: string
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'
  itemsTotal: number
  itemsDone: number
  bytesTotal: number
  bytesDone: number
  speedBytesPerSec: number
  createdAt: string
  updatedAt: string
  error?: string
  skipped?: number
}

export interface WorkbenchState {
  version: string
  cwd: string
  mode: 'default' | 'plan'
  model: string | null
  configured: boolean
  /** What is in effect, so the form starts from it. Never the key itself. */
  modelSettings?: {
    provider: ModelPreset['provider']
    model: string
    /** Empty: the standard address of the provider. */
    baseUrl: string
    keySource: 'env' | 'saved' | null
  } | null
  /** `<provider>` or `<provider> <origin>` for every saved key. */
  savedKeys?: string[]
  autoUpdateCheck?: boolean
  updateCheckDisabledByEnv?: boolean
  maxUploadBytes?: number
  sandboxMaxUploadBytes?: number
  connections: ConnectionSummary[]
  ambient?: AmbientConnection
  /** Folder of an older version's data, which is not read. */
  legacyHome?: string
  providerCatalog: ProviderCatalogItem[]
  modelPresets: ModelPreset[]
  pendingChanges: number
  transfers: TransferJob[]
  mcpServers: string[]
  mcpProblems: string[]
}

export type ActiveTab = 'home' | 'objects' | 'insights' | 'governance'

export interface FixCard {
  kind: 'fix'
  connectionId: string
  bucket: string
  fix: FixId
  /** The audit finding it clears. */
  code: string
  title: string
  severity: string
}

export interface SqlCard {
  kind: 'sql'
  connectionId: string
  bucket: string
  key: string
  sql: string
  columns: string[]
  rows: Record<string, unknown>[]
  partial: boolean
}

export interface InsightCard {
  kind: 'insight'
  view: 'space' | 'lakehouse' | 'inventory'
  connectionId: string
  bucket: string
  prefix: string
  manifestKey?: string
  inventoryBucket?: string
}

/** An answer about the storage, with the query to read all of it. */
export interface TableCard {
  kind: 'table'
  title: string
  sql: string
  columns: string[]
  rows: unknown[][]
  total?: number
  /** There are more rows. Without `total`, nobody counted them. */
  more?: true
}

export interface AgentTask {
  goal: string
  steps: Array<{ what: string; state: 'todo' | 'doing' | 'done' | 'blocked' }>
  result?: string
}

export type AgentActionCard =
  { kind: 'change'; changeId: string } | FixCard | SqlCard | InsightCard | TableCard

export interface GoalInput {
  kind: 'private' | 'retention' | 'tiering' | 'cleanup' | 'capacity'
  deleteAfterDays?: number
  keepDays?: number
  afterDays?: number
  to?: 'infrequent' | 'archive'
  uploadsDays?: number
  oldVersionsDays?: number
  maxBytes?: number
  maxGrowthBytes?: number
  /** Empty lists mean all. */
  connections?: string[]
  buckets?: string[]
  prefixes?: string[]
  exceptions?: Array<{ connection?: string; bucket: string; prefix?: string; reason: string }>
}

export type GoalStatus = 'met' | 'unmet' | 'unknown' | 'exempt'

export interface GoalBucket {
  connection: string
  bucket: string
  status: GoalStatus
  /** What is wrong, or why it is not known. */
  why: string[]
  notes: string[]
  /** Anyone can read something in it at the moment. */
  publicNow?: true
  /** Of the exception. */
  reason?: string
  checkedAt?: string
}

export interface GoalReport {
  id: string
  text: string
  input: GoalInput
  counts: Record<GoalStatus, number>
  buckets: GoalBucket[]
}

export interface BucketRow {
  connection: string
  provider: CloudProvider
  bucket: string
  region?: string
  bytes?: number
  objects?: number
  asOf?: string
  source?: string
  growth?: { bytes: number; days: number }
  monthlyUsd?: number
  /** The price was not checked against the provider's price list. */
  roughCost?: true
  /** Why the size is missing, or not the newest. */
  sizeError?: string
}

export interface UnmanagedFolder {
  connection: string
  bucket: string
  prefix: string
  since: string
  until?: string
  mixed?: boolean
}
export interface Unmanaged {
  running: boolean
  done: number
  total: number
  readAt?: string
  folders: UnmanagedFolder[]
  undated: number
  partly: number
  notRead: Array<{ connection: string; bucket: string; error: string }>
  never: number
}

/** What happened to a bucket since the person last looked. */
export interface BucketNews {
  id: string
  connection: string
  bucket: string
  since?: string
  urgent: boolean
  publicNow?: true
  items: Array<{
    kind: 'setting' | 'new' | 'gone' | 'size' | 'effect'
    text: string
    urgent?: true
    section?: ConfigSection
    change?: string
  }>
  back: ConfigSection[]
}

export interface Overview {
  news: BucketNews[]
  unmanaged: Unmanaged
  /** The oldest reading behind what is shown. */
  readAt?: string
  progress: {
    running: boolean
    startedAt?: string
    finishedAt?: string
    done: number
    total: number
  }
  goals: GoalReport[]
  buckets: BucketRow[]
  failures: Array<{ connection: string; error: string }>
  read: boolean
  demo: boolean
}
