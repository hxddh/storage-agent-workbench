/**
 * Tiered Space & Cost Lens Engine — Streaming O(1) Memory Aggregator,
 * Cloud-Native Bucket Stat (Aliyun OSS getBucketStat), Delimiter-First Stratified
 * Directory Sampling (eliminates lexicographical blind-spots on huge buckets),
 * Bounded Version & Multipart Reads (each says how far it got), AbortSignal Cancellation, and Exact API Cost Telemetry.
 */
import type { CloudProvider, NativeBucketStat, StorageDriver } from '../drivers/types.js'
import { type StorageTier, TIER_PRICING } from '../storage/cost.js'

export interface ProviderPricing {
  currency: 'USD' | 'CNY'
  symbol: '$' | '¥'
  standardPerGbMonth: number
  iaPerGbMonth: number
  archivePerGbMonth: number
  /** Only where we have a published price; other providers fall back to the archive price. */
  deepArchivePerGbMonth?: number
  iaMinBillableBytes: number
}

const price = (tier: StorageTier) => TIER_PRICING[tier].gbMonthUsd
const USD = { currency: 'USD', symbol: '$' } as const

const AWS_PRICING: ProviderPricing = {
  ...USD,
  standardPerGbMonth: price('STANDARD'),
  iaPerGbMonth: price('STANDARD_IA'),
  archivePerGbMonth: price('GLACIER_IR'),
  deepArchivePerGbMonth: price('DEEP_ARCHIVE'),
  iaMinBillableBytes: TIER_PRICING.STANDARD_IA.minBillableBytes,
}

/** Prices come from the one table in cost.ts. Self-hosted storage has no list price: rough guesses. */
const PRICING_TABLE: Record<CloudProvider, ProviderPricing> = {
  aws: AWS_PRICING,
  sandbox: AWS_PRICING,
  r2: {
    ...USD,
    standardPerGbMonth: price('R2_STANDARD'),
    iaPerGbMonth: price('R2_IA'),
    archivePerGbMonth: price('R2_IA'),
    iaMinBillableBytes: 0,
  },
  oss: {
    ...USD,
    standardPerGbMonth: price('OSS_STANDARD'),
    iaPerGbMonth: price('OSS_IA'),
    archivePerGbMonth: price('OSS_ARCHIVE'),
    iaMinBillableBytes: TIER_PRICING.OSS_IA.minBillableBytes,
  },
  cos: {
    ...USD,
    standardPerGbMonth: price('COS_STANDARD'),
    iaPerGbMonth: price('COS_IA'),
    archivePerGbMonth: price('COS_ARCHIVE'),
    iaMinBillableBytes: TIER_PRICING.COS_IA.minBillableBytes,
  },
  minio: {
    ...USD,
    standardPerGbMonth: 0.01,
    iaPerGbMonth: 0.01,
    archivePerGbMonth: 0.01,
    iaMinBillableBytes: 0,
  },
  's3-compatible': {
    ...USD,
    standardPerGbMonth: 0.015,
    iaPerGbMonth: 0.01,
    archivePerGbMonth: 0.004,
    iaMinBillableBytes: 128 * 1024,
  },
}

export function getProviderPricing(provider: CloudProvider): ProviderPricing {
  return PRICING_TABLE[provider] || PRICING_TABLE.aws
}

export function unitPriceForClass(storageClass: string, pricing: ProviderPricing): number {
  const sc = (storageClass || 'STANDARD').toUpperCase()
  if (sc.includes('DEEP') && pricing.deepArchivePerGbMonth !== undefined) {
    return pricing.deepArchivePerGbMonth
  }
  if (sc.includes('GLACIER') || sc.includes('ARCHIVE') || sc.includes('DEEP')) {
    return pricing.archivePerGbMonth
  }
  if (sc.includes('IA') || sc.includes('INFREQUENT')) {
    return pricing.iaPerGbMonth
  }
  return pricing.standardPerGbMonth
}

function isIaClass(storageClass: string): boolean {
  const sc = (storageClass || '').toUpperCase()
  return sc.includes('IA') || sc.includes('INFREQUENT')
}

export type SpaceScanMode = 'quick' | 'standard' | 'deep' | 'inventory'
/**
 * `exact`: objects, old versions and incomplete uploads were all read to the end.
 * `objects-only`: every current object was read, but old versions or uploads were not.
 */
export type SpaceCoverage =
  'exact' | 'objects-only' | 'provider-stat' | 'stratified-sample' | 'inventory'

/** How far a listing got: to the end, only partly (counts are a lower bound), or not at all. */
export type ReadState = 'full' | 'partial' | 'unreadable'

export interface HiddenWaste {
  versionsRead: ReadState
  /** Version fields are absent when `versionsRead` is `unreadable`: unknown, not zero. */
  noncurrentVersionCount?: number
  noncurrentVersionBytes?: number
  deleteMarkerCount?: number
  multipartsRead: ReadState
  /** Absent when `multipartsRead` is `unreadable`. Listing uploads does not reveal their size. */
  incompleteMultipartCount?: number
  /** Cost of old versions only. Incomplete uploads also cost money, but their size is unknown. */
  noncurrentMonthlyUsd?: number
}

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

export interface InventorySourceMeta {
  manifestKey: string
  format: string
  filesProcessed: number
  totalFiles: number
  rowsProcessed: number
  truncated: boolean
}

export interface TreemapNode {
  prefix: string
  name: string
  isFolder: boolean
  bytes: number
  billableBytes: number
  objectCount: number
  smallUnder128KiB: number
  estimatedMonthlyUsd: number
  sharePct: number
}

export interface SizeBucket {
  label: string
  minBytes: number
  maxBytes: number | null
  count: number
  bytes: number
}

export interface StorageClassStat {
  storageClass: string
  count: number
  bytes: number
  billableBytes: number
  estimatedMonthlyUsd: number
}

export interface SpaceAnalyticsReport {
  bucket: string
  prefix: string
  provider: CloudProvider
  pricing: ProviderPricing
  coverage: SpaceCoverage
  scanMode: SpaceScanMode
  scannedObjects: number
  truncated: boolean
  sampledFolders?: number
  totalTopLevelFolders?: number
  apiCost: SpaceApiCost
  nativeStat?: NativeBucketStat
  inventorySource?: InventorySourceMeta
  discoveredInventories?: DiscoveredInventoryRef[]
  totalBytes: number
  totalBillableBytes: number
  estimatedMonthlyUsd: number
  smallObjectCount: number
  smallFileIaPenaltyBytes: number
  smallFileIaWasteUsd: number
  treemap: TreemapNode[]
  sizeHistogram: SizeBucket[]
  storageClasses: StorageClassStat[]
  hiddenWaste: HiddenWaste
  topLargestObjects: Array<{
    key: string
    size: number
    storageClass: string
    lastModified?: string
  }>
}

const SIZE_RANGES: Array<{ label: string; min: number; max: number | null }> = [
  { label: '< 16 KiB', min: 0, max: 16 * 1024 },
  { label: '16–128 KiB', min: 16 * 1024, max: 128 * 1024 },
  { label: '128 KiB–1 MiB', min: 128 * 1024, max: 1024 * 1024 },
  { label: '1–64 MiB', min: 1024 * 1024, max: 64 * 1024 * 1024 },
  { label: '64 MiB–1 GiB', min: 64 * 1024 * 1024, max: 1024 * 1024 * 1024 },
  { label: '> 1 GiB', min: 1024 * 1024 * 1024, max: null },
]

const GB = 1024 ** 3

const OTHER_NODE = '(other)'
const MAX_TREEMAP_PREFIXES = 10_000
const TREEMAP_NODES_SHOWN = 24

interface TreemapEntry {
  prefix: string
  name: string
  isFolder: boolean
  bytes: number
  billableBytes: number
  objectCount: number
  smallUnder128KiB: number
  usd: number
}

function mergeTreemapEntry(into: TreemapEntry, from: TreemapEntry): void {
  into.bytes += from.bytes
  into.billableBytes += from.billableBytes
  into.objectCount += from.objectCount
  into.smallUnder128KiB += from.smallUnder128KiB
  into.usd += from.usd
}

export function estimateSpaceApiUsd(listCalls: number, getCalls: number): number {
  const usd = (listCalls * 0.005 + getCalls * 0.0004) / 1000
  return Math.round(usd * 1_000_000) / 1_000_000
}

/**
 * Single-pass streaming O(1)-memory aggregator shared by live Space Lens AND
 * offline Billion-Object Bucket Inventory analytics. Never retains a full objects[] array!
 */
export class SpaceAggregator {
  readonly pricing: ProviderPricing
  scannedObjects = 0
  totalBytes = 0
  totalBillableBytes = 0
  totalUsd = 0
  smallObjectCount = 0
  smallFileIaPenaltyBytes = 0
  noncurrentVersionCount = 0
  noncurrentVersionBytes = 0
  deleteMarkerCount = 0
  noncurrentVersionUsd = 0

  private readonly treemapMap = new Map<string, TreemapEntry>()
  private readonly otherPrefixes: TreemapEntry
  private readonly histogram: SizeBucket[] = SIZE_RANGES.map((r) => ({
    label: r.label,
    minBytes: r.min,
    maxBytes: r.max,
    count: 0,
    bytes: 0,
  }))
  private readonly classMap = new Map<
    string,
    { count: number; bytes: number; billableBytes: number; usd: number }
  >()
  private readonly topLargest: Array<{
    key: string
    size: number
    storageClass: string
    lastModified?: string
  }> = []

  constructor(
    private readonly bucket: string,
    private readonly prefix: string,
    private readonly provider: CloudProvider,
  ) {
    this.pricing = getProviderPricing(provider)
    this.otherPrefixes = this.newTreemapEntry(prefix, OTHER_NODE, false)
  }

  private newTreemapEntry(prefix: string, name: string, isFolder: boolean): TreemapEntry {
    return {
      prefix,
      name,
      isFolder,
      bytes: 0,
      billableBytes: 0,
      objectCount: 0,
      smallUnder128KiB: 0,
      usd: 0,
    }
  }

  /** Bounds memory on buckets with very many prefixes: the smallest half moves to "(other)". */
  private evictSmallestPrefixes(): void {
    const sorted = [...this.treemapMap.entries()].sort(
      (a, b) => b[1].billableBytes - a[1].billableBytes,
    )
    for (const [key, entry] of sorted.slice(MAX_TREEMAP_PREFIXES)) {
      mergeTreemapEntry(this.otherPrefixes, entry)
      this.treemapMap.delete(key)
    }
  }

  addObject(key: string, rawSize: number, storageClass?: string, lastModified?: string): void {
    const size = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0
    const sc = storageClass || 'STANDARD'
    const minBillable =
      isIaClass(sc) && this.pricing.iaMinBillableBytes > 0
        ? Math.max(size, this.pricing.iaMinBillableBytes)
        : size
    const unit = unitPriceForClass(sc, this.pricing)
    const usd = (minBillable / GB) * unit

    this.scannedObjects++
    this.totalBytes += size
    this.totalBillableBytes += minBillable
    this.totalUsd += usd
    if (size < 128 * 1024) this.smallObjectCount++
    if (minBillable > size) this.smallFileIaPenaltyBytes += minBillable - size

    for (const hb of this.histogram) {
      if (size >= hb.minBytes && (hb.maxBytes === null || size < hb.maxBytes)) {
        hb.count++
        hb.bytes += size
        break
      }
    }

    const cStat = this.classMap.get(sc) || { count: 0, bytes: 0, billableBytes: 0, usd: 0 }
    cStat.count++
    cStat.bytes += size
    cStat.billableBytes += minBillable
    cStat.usd += usd
    this.classMap.set(sc, cStat)

    const rel = key.startsWith(this.prefix) ? key.slice(this.prefix.length) : key
    const slash = rel.indexOf('/')
    const isFolder = slash >= 0
    const segName = isFolder ? rel.slice(0, slash) : '(root files)'
    const segPrefix = isFolder ? `${this.prefix}${segName}/` : this.prefix
    const nodeKey = isFolder ? segPrefix : '__root__'

    let node = this.treemapMap.get(nodeKey)
    if (!node) {
      if (this.treemapMap.size >= 2 * MAX_TREEMAP_PREFIXES) this.evictSmallestPrefixes()
      node = this.newTreemapEntry(segPrefix, segName, isFolder)
      this.treemapMap.set(nodeKey, node)
    }
    node.bytes += size
    node.billableBytes += minBillable
    node.objectCount++
    if (size < 128 * 1024) node.smallUnder128KiB++
    node.usd += usd

    // O(1) fixed-size top-10 largest tracker
    if (this.topLargest.length < 10 || size > this.topLargest[this.topLargest.length - 1]!.size) {
      this.topLargest.push({ key, size, storageClass: sc, lastModified })
      this.topLargest.sort((a, b) => b.size - a.size)
      if (this.topLargest.length > 10) this.topLargest.length = 10
    }
  }

  addNoncurrentVersion(size: number, storageClass?: string): void {
    this.noncurrentVersionCount++
    if (!Number.isFinite(size) || size <= 0) return
    this.noncurrentVersionBytes += size
    this.noncurrentVersionUsd +=
      (size / GB) * unitPriceForClass(storageClass || 'STANDARD', this.pricing)
  }

  addDeleteMarker(): void {
    this.deleteMarkerCount++
  }

  finalize(meta: {
    coverage: SpaceCoverage
    scanMode: SpaceScanMode
    truncated: boolean
    versionsRead: ReadState
    multiparts: { read: ReadState; count: number }
    apiCost: SpaceApiCost
    sampledFolders?: number
    totalTopLevelFolders?: number
    nativeStat?: NativeBucketStat
    inventorySource?: InventorySourceMeta
    discoveredInventories?: DiscoveredInventoryRef[]
  }): SpaceAnalyticsReport {
    // Whatever is not shown by name goes to "(other)", so the nodes always add up to the total.
    const ranked = [...this.treemapMap.values()].sort((a, b) => b.billableBytes - a.billableBytes)
    const other = { ...this.otherPrefixes }
    for (const entry of ranked.slice(TREEMAP_NODES_SHOWN)) mergeTreemapEntry(other, entry)
    const shown = ranked.slice(0, TREEMAP_NODES_SHOWN)
    if (other.objectCount > 0) shown.push(other)
    const treemap: TreemapNode[] = shown.map(({ usd, ...n }) => ({
      ...n,
      estimatedMonthlyUsd: Math.round(usd * 10000) / 10000,
      sharePct:
        this.totalBillableBytes > 0
          ? Math.round((n.billableBytes / this.totalBillableBytes) * 1000) / 10
          : 0,
    }))

    let storageClasses: StorageClassStat[] = [...this.classMap.entries()]
      .map(([storageClass, s]) => ({
        storageClass,
        count: s.count,
        bytes: s.bytes,
        billableBytes: s.billableBytes,
        estimatedMonthlyUsd: Math.round(s.usd * 10000) / 10000,
      }))
      .sort((a, b) => b.billableBytes - a.billableBytes)

    let totalBytes = this.totalBytes
    let totalBillableBytes = this.totalBillableBytes
    let totalUsd = this.totalUsd
    let smallFileIaPenaltyBytes = this.smallFileIaPenaltyBytes
    let { read: multipartsRead, count: incompleteMultipartCount } = meta.multiparts

    // Overlay O(1) cloud-native bucket statistics (e.g. Aliyun OSS getBucketStat) when available at root
    if (meta.nativeStat && meta.coverage === 'provider-stat') {
      totalBytes = meta.nativeStat.totalBytes
      totalBillableBytes = meta.nativeStat.totalBillableBytes
      if (meta.nativeStat.multipartUploadCount > incompleteMultipartCount) {
        incompleteMultipartCount = meta.nativeStat.multipartUploadCount
        // The provider's own count, but it is refreshed with a delay.
        multipartsRead = 'partial'
      }
      if (meta.nativeStat.storageClasses.length > 0) {
        storageClasses = meta.nativeStat.storageClasses
          .map((c) => {
            const usd = (c.billableBytes / GB) * unitPriceForClass(c.storageClass, this.pricing)
            return {
              storageClass: c.storageClass,
              count: c.count,
              bytes: c.bytes,
              billableBytes: c.billableBytes,
              estimatedMonthlyUsd: Math.round(usd * 10000) / 10000,
            }
          })
          .sort((a, b) => b.billableBytes - a.billableBytes)
        totalUsd = storageClasses.reduce((s, c) => s + c.estimatedMonthlyUsd, 0)
        const nativeIaPenalty = meta.nativeStat.storageClasses
          .filter((c) => isIaClass(c.storageClass))
          .reduce((s, c) => s + Math.max(0, c.billableBytes - c.bytes), 0)
        if (nativeIaPenalty > smallFileIaPenaltyBytes) {
          smallFileIaPenaltyBytes = nativeIaPenalty
        }
      } else {
        totalUsd = (totalBillableBytes / GB) * this.pricing.standardPerGbMonth
      }
    }

    const smallFileIaWasteUsd = (smallFileIaPenaltyBytes / GB) * this.pricing.iaPerGbMonth

    return {
      bucket: this.bucket,
      prefix: this.prefix,
      provider: this.provider,
      pricing: this.pricing,
      coverage: meta.coverage,
      scanMode: meta.scanMode,
      scannedObjects:
        meta.nativeStat && meta.coverage === 'provider-stat'
          ? meta.nativeStat.objectCount
          : this.scannedObjects,
      truncated: meta.truncated,
      ...(meta.sampledFolders !== undefined ? { sampledFolders: meta.sampledFolders } : {}),
      ...(meta.totalTopLevelFolders !== undefined
        ? { totalTopLevelFolders: meta.totalTopLevelFolders }
        : {}),
      apiCost: meta.apiCost,
      ...(meta.nativeStat ? { nativeStat: meta.nativeStat } : {}),
      ...(meta.inventorySource ? { inventorySource: meta.inventorySource } : {}),
      ...(meta.discoveredInventories?.length
        ? { discoveredInventories: meta.discoveredInventories }
        : {}),
      totalBytes,
      totalBillableBytes,
      estimatedMonthlyUsd: Math.round(totalUsd * 10000) / 10000,
      smallObjectCount: this.smallObjectCount,
      smallFileIaPenaltyBytes,
      smallFileIaWasteUsd: Math.round(smallFileIaWasteUsd * 10000) / 10000,
      treemap,
      sizeHistogram: this.histogram,
      storageClasses,
      hiddenWaste: {
        versionsRead: meta.versionsRead,
        ...(meta.versionsRead === 'unreadable'
          ? {}
          : {
              noncurrentVersionCount: this.noncurrentVersionCount,
              noncurrentVersionBytes: this.noncurrentVersionBytes,
              deleteMarkerCount: this.deleteMarkerCount,
              noncurrentMonthlyUsd: Math.round(this.noncurrentVersionUsd * 10000) / 10000,
            }),
        multipartsRead,
        ...(multipartsRead === 'unreadable' ? {} : { incompleteMultipartCount }),
      },
      topLargestObjects: this.topLargest,
    }
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (signal?.aborted) throw new Error('Scan aborted')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve, reject) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
        timer.unref?.()
        if (signal) {
          onAbort = () => reject(new Error('Scan aborted'))
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Reads pages until the end, the page budget, the deadline or an error, and says which it was.
 * Never throws for a failed read (only for an abort): the caller reports the state instead.
 */
async function readPages<T extends { truncated: boolean; nextCursor?: string }>(
  fetchPage: (cursor?: string) => Promise<T>,
  onPage: (page: T) => void,
  limits: { maxPages: number; deadline: number },
  signal?: AbortSignal,
): Promise<ReadState> {
  let cursor: string | undefined
  for (let pages = 0; pages < limits.maxPages; pages++) {
    const stoppedEarly: ReadState = pages === 0 ? 'unreadable' : 'partial'
    try {
      const res = await withTimeout(
        fetchPage(cursor),
        Math.max(1, limits.deadline - Date.now()),
        signal,
      )
      if (res.timedOut) return stoppedEarly
      onPage(res.value)
      if (!res.value.truncated) return 'full'
      if (!res.value.nextCursor) return 'partial'
      cursor = res.value.nextCursor
    } catch {
      if (signal?.aborted) throw new Error('Scan aborted')
      return stoppedEarly
    }
  }
  return 'partial'
}

export interface AnalyzeSpaceOptions {
  prefix?: string
  maxObjects?: number
  mode?: 'quick' | 'standard' | 'deep'
  signal?: AbortSignal
  versionsTimeoutMs?: number
}

export async function analyzeBucketSpace(
  driver: StorageDriver,
  bucket: string,
  opts?: AnalyzeSpaceOptions,
): Promise<SpaceAnalyticsReport> {
  const startedAt = Date.now()
  const prefix = opts?.prefix ?? ''
  const mode: 'quick' | 'standard' | 'deep' = opts?.mode ?? 'quick'
  const signal = opts?.signal
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Scan aborted')
  }

  const tierBudget =
    mode === 'deep'
      ? {
          maxFolders: 40,
          perFolderMax: 2000,
          defaultMaxObjects: 40_000,
          hiddenPages: 40,
          hiddenMs: 30_000,
        }
      : mode === 'standard'
        ? {
            maxFolders: 24,
            perFolderMax: 1000,
            defaultMaxObjects: 15_000,
            hiddenPages: 15,
            hiddenMs: 12_000,
          }
        : {
            maxFolders: 12,
            perFolderMax: 500,
            defaultMaxObjects: 5_000,
            hiddenPages: 5,
            hiddenMs: 4_000,
          }

  const rawMaxObjects = opts?.maxObjects
  const parsedMaxObjects =
    typeof rawMaxObjects === 'number' && Number.isFinite(rawMaxObjects)
      ? Math.trunc(rawMaxObjects)
      : 0
  const maxObjects = Math.min(
    50_000,
    Math.max(1, parsedMaxObjects >= 1 ? parsedMaxObjects : tierBudget.defaultMaxObjects),
  )
  const agg = new SpaceAggregator(bucket, prefix, driver.provider)
  const counter = { listCalls: 0, getCalls: 0 }
  let truncated = false

  // Phase 1: Parallel top-level delimiter discovery + O(1) native bucket stat + bounded version/MPU reads
  checkAbort()
  const rawVersionsTimeoutMs = opts?.versionsTimeoutMs
  const versionsTimeoutMs =
    typeof rawVersionsTimeoutMs === 'number' &&
    Number.isFinite(rawVersionsTimeoutMs) &&
    rawVersionsTimeoutMs > 0
      ? Math.min(60_000, Math.trunc(rawVersionsTimeoutMs))
      : tierBudget.hiddenMs

  counter.listCalls++ // top-level list
  let nativeStatPromise: Promise<import('../drivers/types.js').NativeBucketStat | null> =
    Promise.resolve(null)
  if (!prefix && typeof driver.getBucketStat === 'function') {
    counter.getCalls++
    nativeStatPromise = driver.getBucketStat(bucket).catch(() => null)
  }

  const limits = {
    maxPages: tierBudget.hiddenPages,
    deadline: Date.now() + versionsTimeoutMs,
  }
  let incompleteMultipartCount = 0
  const [firstPage, nativeStat, versionsRead, multipartsRead] = await Promise.all([
    driver.listObjects(bucket, { prefix, delimiter: '/', maxKeys: Math.min(1000, maxObjects) }),
    nativeStatPromise,
    readPages(
      (cursor) => {
        counter.listCalls++
        return driver.listObjectVersions(bucket, { prefix, cursor, maxKeys: 1000 })
      },
      (page) => {
        for (const v of page.versions) {
          if (v.isDeleteMarker) agg.addDeleteMarker()
          else if (!v.isLatest) agg.addNoncurrentVersion(v.size, v.storageClass)
        }
      },
      limits,
      signal,
    ),
    readPages(
      (cursor) => {
        counter.listCalls++
        return driver.listMultipartUploads(bucket, { cursor, maxUploads: 1000 })
      },
      (page) => {
        incompleteMultipartCount += page.uploads.filter((u) => u.key.startsWith(prefix)).length
      },
      limits,
      signal,
    ),
  ])
  checkAbort()

  // Feed direct root-level objects from page 1 (bounded by maxObjects)
  let hitObjectCap = false
  for (const o of firstPage.objects) {
    if (o.isFolder) continue
    if (agg.scannedObjects >= maxObjects) {
      hitObjectCap = true
      truncated = true
      break
    }
    agg.addObject(o.key, o.size, o.storageClass, o.lastModified)
  }

  const seenFolders = new Set<string>()
  const folders: string[] = []
  const collectFolders = (rawFolders: Array<{ key: string }>) => {
    for (const f of rawFolders) {
      const fk = f.key.endsWith('/') ? f.key : `${f.key}/`
      if (fk.length > prefix.length && !seenFolders.has(fk)) {
        seenFolders.add(fk)
        folders.push(fk)
      }
    }
  }
  collectFolders(firstPage.folders)
  if (firstPage.truncated) truncated = true

  // Continue root delimiter pages when page 1 is truncated (even if page 1 already had folders),
  // bounded by maxObjects, tierBudget.maxFolders, and 50 pages so large buckets stay cheap & complete.
  if (
    firstPage.truncated &&
    firstPage.nextCursor &&
    agg.scannedObjects < maxObjects &&
    folders.length < tierBudget.maxFolders
  ) {
    let cursor: string | undefined = firstPage.nextCursor
    let pages = 1
    while (
      agg.scannedObjects < maxObjects &&
      folders.length < tierBudget.maxFolders &&
      pages < 50 &&
      cursor
    ) {
      checkAbort()
      pages++
      counter.listCalls++
      const page = await driver.listObjects(bucket, {
        prefix,
        delimiter: '/',
        cursor,
        maxKeys: Math.min(1000, maxObjects - agg.scannedObjects),
      })
      for (const o of page.objects) {
        if (o.isFolder) continue
        if (agg.scannedObjects >= maxObjects) {
          hitObjectCap = true
          truncated = true
          break
        }
        agg.addObject(o.key, o.size, o.storageClass, o.lastModified)
      }
      collectFolders(page.folders)
      if (!page.truncated) {
        if (!hitObjectCap) truncated = false
        break
      }
      if (
        !page.nextCursor ||
        agg.scannedObjects >= maxObjects ||
        folders.length >= tierBudget.maxFolders ||
        pages >= 50
      ) {
        truncated = true
        break
      }
      cursor = page.nextCursor
    }
  }

  const totalTopLevelFolders = folders.length
  let sampledFolders = 0

  // Phase 2: Stratified directory sampling across all discovered top-level folders (concurrency 4)
  if (folders.length > 0) {
    const remainingBudget = Math.max(0, maxObjects - agg.scannedObjects)
    if (remainingBudget === 0) {
      truncated = true
    } else {
      const folderCapCount = Math.min(tierBudget.maxFolders, remainingBudget)
      const foldersToSample = folders.slice(0, folderCapCount)
      if (folders.length > foldersToSample.length) truncated = true
      sampledFolders = foldersToSample.length
      const baseCap = Math.floor(remainingBudget / Math.max(1, foldersToSample.length))
      const extraSlots = remainingBudget % Math.max(1, foldersToSample.length)

      let nextIdx = 0
      const workers = Array.from({ length: Math.min(4, foldersToSample.length) }, async () => {
        while (true) {
          checkAbort()
          const i = nextIdx++
          if (i >= foldersToSample.length) return
          if (agg.scannedObjects >= maxObjects) {
            truncated = true
            return
          }
          const folderPrefix = foldersToSample[i]!
          const folderTargetCap = Math.min(
            tierBudget.perFolderMax,
            Math.max(1, baseCap + (i < extraSlots ? 1 : 0)),
          )
          let cursor: string | undefined
          let folderCount = 0
          let folderPages = 0
          while (
            folderCount < folderTargetCap &&
            folderPages < 5 &&
            agg.scannedObjects < maxObjects
          ) {
            checkAbort()
            folderPages++
            counter.listCalls++
            const want = Math.min(
              1000,
              folderTargetCap - folderCount,
              Math.max(1, maxObjects - agg.scannedObjects),
            )
            const page = await driver.listObjects(bucket, {
              prefix: folderPrefix,
              delimiter: '',
              cursor,
              maxKeys: want,
            })
            let hitCapInPage = false
            for (const o of page.objects) {
              if (o.isFolder) continue
              if (agg.scannedObjects >= maxObjects || folderCount >= folderTargetCap) {
                hitCapInPage = true
                truncated = true
                break
              }
              agg.addObject(o.key, o.size, o.storageClass, o.lastModified)
              folderCount++
            }
            if (hitCapInPage) break
            if (!page.truncated) break
            if (
              !page.nextCursor ||
              folderCount >= folderTargetCap ||
              folderPages >= 5 ||
              agg.scannedObjects >= maxObjects
            ) {
              truncated = true
              break
            }
            cursor = page.nextCursor
          }
        }
      })
      await Promise.all(workers)
    }
  }

  const coverage: SpaceCoverage = nativeStat
    ? 'provider-stat'
    : truncated
      ? 'stratified-sample'
      : versionsRead === 'full' && multipartsRead === 'full'
        ? 'exact'
        : 'objects-only'

  return agg.finalize({
    coverage,
    scanMode: mode,
    truncated,
    sampledFolders: totalTopLevelFolders > 0 ? sampledFolders : undefined,
    totalTopLevelFolders: totalTopLevelFolders > 0 ? totalTopLevelFolders : undefined,
    versionsRead,
    multiparts: { read: multipartsRead, count: incompleteMultipartCount },
    nativeStat: nativeStat || undefined,
    apiCost: {
      listCalls: counter.listCalls,
      getCalls: counter.getCalls,
      elapsedMs: Date.now() - startedAt,
      estimatedUsd: estimateSpaceApiUsd(counter.listCalls, counter.getCalls),
    },
  })
}
