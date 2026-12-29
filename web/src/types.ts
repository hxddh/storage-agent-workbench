export type CloudProvider = 'aws' | 'oss' | 'cos' | 'r2' | 'minio' | 's3-compatible' | 'sandbox'

export interface ConnectionSummary {
  id: string
  name: string
  provider: CloudProvider
  region: string
  endpoint?: string
  defaultBucket?: string
  isDefault: boolean
  builtIn: boolean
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
  defaultModel: string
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

export type SpaceScanMode = 'quick' | 'standard' | 'deep' | 'inventory'
export type SpaceCoverage =
  'exact' | 'objects-only' | 'provider-stat' | 'stratified-sample' | 'inventory'
export type ReadState = 'full' | 'partial' | 'unreadable'

export interface SpaceApiCost {
  listCalls: number
  getCalls: number
  elapsedMs: number
  estimatedUsd: number
}

export interface DiscoveredInventoryRef {
  id: string
  bucket: string
  manifestKey: string
  format?: string
  source: 'bucket-config' | 'prefix-probe'
}

export interface SpaceAnalyticsReport {
  bucket: string
  prefix: string
  provider: CloudProvider
  pricing: {
    currency: string
    symbol: string
    standardPerGbMonth: number
    iaPerGbMonth: number
    archivePerGbMonth: number
    iaMinBillableBytes: number
  }
  coverage: SpaceCoverage
  scanMode?: SpaceScanMode
  cached?: boolean
  scannedObjects: number
  truncated: boolean
  sampledFolders?: number
  totalTopLevelFolders?: number
  apiCost?: SpaceApiCost
  inventorySource?: {
    manifestKey: string
    format: string
    filesProcessed: number
    totalFiles: number
    rowsProcessed: number
    truncated: boolean
  }
  discoveredInventories?: DiscoveredInventoryRef[]
  /** Places an inventory could be in that were not readable. */
  inventoryProblems?: string[]
  totalBytes: number
  totalBillableBytes: number
  estimatedMonthlyUsd: number
  smallObjectCount: number
  smallFileIaPenaltyBytes: number
  smallFileIaWasteUsd: number
  treemap: Array<{
    prefix: string
    name: string
    isFolder: boolean
    bytes: number
    billableBytes: number
    objectCount: number
    smallUnder128KiB: number
    estimatedMonthlyUsd: number
    sharePct: number
  }>
  sizeHistogram: Array<{
    label: string
    minBytes: number
    maxBytes: number | null
    count: number
    bytes: number
  }>
  storageClasses: Array<{
    storageClass: string
    count: number
    bytes: number
    billableBytes: number
    estimatedMonthlyUsd: number
  }>
  /** Absent numbers are unknown, not zero. */
  hiddenWaste: {
    versionsRead: ReadState
    noncurrentVersionCount?: number
    noncurrentVersionBytes?: number
    deleteMarkerCount?: number
    multipartsRead: ReadState
    incompleteMultipartCount?: number
    noncurrentMonthlyUsd?: number
  }
  topLargestObjects: Array<{
    key: string
    size: number
    storageClass: string
    lastModified?: string
  }>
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
}

export interface AuditReport {
  reportId: string
  generatedAt: string
  bucketsScanned: number
  complete: boolean
  incompleteReasons: string[]
  summary: Record<AuditFinding['severity'], number>
  /** Null scores mean the audit was incomplete. */
  healthScore: {
    score: number | null
    grade: 'A' | 'B' | 'C' | 'D' | 'F' | '?'
    projectedScore: number | null
  }
  buckets: Array<{
    bucket: string
    status: 'scanned' | 'partial' | 'failed'
    error?: string
    unreadable: string[]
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
  'policy' | 'cors' | 'lifecycle' | 'publicAccessBlock' | 'encryption' | 'referer'

export interface BucketView {
  bucket: string
  provider: CloudProvider
  versioning: string
  encryption: string
  ownership?: string
  acl?: string
  publicAccessBlock?: PublicAccessBlock | null
  policy?: Record<string, unknown> | null
  lifecycleRules: unknown[]
  corsRules: CorsRule[]
  /** Sections that could not be read. Their value above is a placeholder. */
  unreadableSections?: string[]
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

export type Intent =
  | { type: 'config'; section: ConfigSection; value: unknown; baseVersion: string }
  | { type: 'fix'; fix: FixId; corsRule?: CorsRule }
  | { type: 'delete'; items: Array<{ key: string; versionId?: string }> }
  | { type: 'undelete'; keys: string[] }
  | {
      type: 'copy'
      keys: string[]
      destConnectionId?: string
      destBucket: string
      destPrefix?: string
      storageClass?: string
    }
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
    | 'storage_class'
    | 'tags'
    | 'folder'
    | 'create_bucket'
    | 'share'
    | 'put'
  section?: ConfigSection
  key?: string
  prefix?: string
  storageClass?: string
  destBucket?: string
  destConnectionId?: string
  expiresInSec?: number
}

export interface ChangeView {
  id: string
  createdAt: string
  actor: 'human' | 'agent' | 'mcp'
  connectionId: string
  bucket: string
  title: string
  op: ChangeOp
  itemsTotal?: number
  notes: string[]
  risks: Array<{ code: 'data_loss' | 'public_access' | 'lockout' | 'overwrite'; message: string }>
  needsConfirm: boolean
  status: ChangeStatus
  diff: string
  terraformHcl?: string
  jobId?: string
  undoOf?: string
  undoneBy?: string
  undoable: boolean
  undoBlocker?: string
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
  }
}

export interface TransferJob {
  id: string
  kind: 'upload' | 'copy' | 'storage-class'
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
  autoUpdateCheck?: boolean
  updateCheckDisabledByEnv?: boolean
  maxUploadBytes?: number
  sandboxMaxUploadBytes?: number
  connections: ConnectionSummary[]
  /** Folder of an older version's data, which is not read. */
  legacyHome?: string
  providerCatalog: ProviderCatalogItem[]
  modelPresets: ModelPreset[]
  pendingChanges: number
  transfers: TransferJob[]
  mcpServers: string[]
  mcpProblems: string[]
}

export type ActiveTab = 'objects' | 'insights' | 'governance'

export interface FixCard {
  kind: 'fix'
  connectionId: string
  bucket: string
  fix: FixId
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

export type AgentActionCard = { kind: 'change'; changeId: string } | FixCard | SqlCard | InsightCard
