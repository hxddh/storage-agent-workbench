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

export type ObjectPreviewResult =
  | {
      kind: 'parquet'
      key: string
      size: number
      rangeBytesFetched: number
      rowCount: number
      rowGroupCount: number
      schema: Array<{ name: string; type: string; repetition?: string; convertedType?: string }>
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
    }
  | {
      kind: 'table'
      format: 'csv' | 'tsv' | 'jsonl'
      key: string
      size: number
      columns: string[]
      rows: Array<Record<string, unknown>>
      truncated: boolean
    }
  | { kind: 'json'; key: string; size: number; text: string; truncated: boolean }
  | { kind: 'image'; key: string; size: number; contentType: string; dataUrl: string }
  | { kind: 'text'; key: string; size: number; language: string; text: string; truncated: boolean }
  | { kind: 'binary'; key: string; size: number; contentType: string; hexPreview: string }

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

export interface ActionableAuditFinding {
  bucket: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  category: 'security' | 'cost' | 'lakehouse' | 'reliability'
  code: string
  title: string
  detail: string
  estimatedMonthlyWasteUsd?: number
  remediation: string
  fixActionId?: string
  fixLabel?: string
}

export interface DriverAuditReport {
  generatedAt: string
  version: string
  profile: string
  provider: string
  region: string
  bucketsScanned: number
  summary: {
    critical: number
    high: number
    medium: number
    info: number
    estimatedMonthlyWasteUsd: number
  }
  healthScore: {
    score: number
    grade: 'A' | 'B' | 'C' | 'D' | 'F' | '?'
    projectedScore: number
    incomplete?: boolean
  }
  incompleteAudit?: boolean
  unreadableSectionsByBucket?: Record<string, string[]>
  actionableFindings?: ActionableAuditFinding[]
  buckets: Array<{
    bucket: string
    sampledObjects: number
    truncated: boolean
    sampledBytes: number
    smallUnder128KiB: number
    versioning: string
    encryption: string
    ownership: string
    incompleteMultiparts: number
    lifecycleRulesCount: number
    findings: ActionableAuditFinding[]
  }>
}

export interface OpsSnapshot {
  id: string
  createdAt: string
  connectionId: string
  bucket: string
  actionId: string
  title: string
  diff: string
  terraformHcl: string
  applied: boolean
  rolledBackAt?: string
  source?: 'ops' | 'legacy'
}

export interface DeletedObjectCandidate {
  key: string
  deleteMarkerVersionId: string
  deletedAt: string
  previousVersionId?: string
  previousSize: number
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
  suggestedRule: {
    id?: string
    allowedOrigins: string[]
    allowedMethods: string[]
    allowedHeaders?: string[]
    exposeHeaders?: string[]
    maxAgeSeconds?: number
  }
}

export interface TransferJob {
  id: string
  kind: 'upload' | 'copy' | 'sync' | 'storage-class' | 'delete'
  title: string
  source?: string
  destination?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  itemsTotal: number
  itemsDone: number
  bytesTotal: number
  bytesDone: number
  speedBytesPerSec: number
  createdAt: string
  updatedAt: string
  error?: string
  errorCode?: string
  skipped?: number
}

export interface WorkbenchState {
  version: string
  cwd: string
  mode: 'default' | 'plan' | 'auto-edit' | 'yolo'
  model: string | null
  configured: boolean
  autoUpdateCheck?: boolean
  updateCheckDisabledByEnv?: boolean
  maxUploadBytes?: number
  sandboxMaxUploadBytes?: number
  connections: ConnectionSummary[]
  providerCatalog: ProviderCatalogItem[]
  modelPresets: ModelPreset[]
  snapshotsCount: number
  transfers: TransferJob[]
}

export type ActiveTab = 'objects' | 'insights' | 'governance'

export interface SafeFixActionCard {
  kind: 'safe_fix'
  id: string
  connectionId: string
  bucket: string
  actionId?: string
  snapshotId?: string
  title: string
  severity?: 'critical' | 'high' | 'medium' | 'info'
  summary: string
  applied?: boolean
  rollback?: boolean
  diff?: string
  terraformHcl?: string
}

export interface SqlResultActionCard {
  kind: 'sql_result'
  id: string
  connectionId: string
  bucket: string
  key: string
  sql: string
  columns: string[]
  rows: Record<string, unknown>[]
  totalMatched: number
  scannedRows: number
  sourceTruncated?: boolean
}

export interface InsightSummaryActionCard {
  kind: 'insight_summary'
  id: string
  connectionId: string
  bucket: string
  prefix: string
  subtype: 'space' | 'lakehouse' | 'inventory'
  title: string
  metrics: Array<{ label: string; value: string; tone?: 'default' | 'warn' | 'good' }>
  hasInventoryOption?: boolean
  inventoryManifestKey?: string
  inventoryBucket?: string
}

export interface TransferJobActionCard {
  kind: 'transfer_job'
  id: string
  jobId: string
  jobKind: string
  title: string
  source?: string
  destination: string
  status: string
  itemsTotal: number
}

export type AgentActionCard =
  SafeFixActionCard | SqlResultActionCard | InsightSummaryActionCard | TransferJobActionCard

export interface AgentUiEffect {
  kind: 'refresh_views'
  connectionId?: string
  bucket?: string
  reason: string
}
