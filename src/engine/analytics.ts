/**
 * Space & Cost Lens Engine — Prefix Treemap, Size Distribution Histogram,
 * Storage Class Breakdown, Hidden Waste (Versions / Delete Markers / Multiparts),
 * and Provider-Specific Regional Pricing Models (AWS / Aliyun OSS / Tencent COS / R2 / MinIO).
 */
import type { CloudProvider, StorageDriver } from '../drivers/types.js'

export interface ProviderPricing {
  currency: 'USD' | 'CNY'
  symbol: '$' | '¥'
  standardPerGbMonth: number
  iaPerGbMonth: number
  archivePerGbMonth: number
  iaMinBillableBytes: number
}

const PRICING_TABLE: Record<CloudProvider, ProviderPricing> = {
  aws: {
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.023,
    iaPerGbMonth: 0.0125,
    archivePerGbMonth: 0.004,
    iaMinBillableBytes: 128 * 1024,
  },
  sandbox: {
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.023,
    iaPerGbMonth: 0.0125,
    archivePerGbMonth: 0.004,
    iaMinBillableBytes: 128 * 1024,
  },
  r2: {
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.015,
    iaPerGbMonth: 0.01,
    archivePerGbMonth: 0.01,
    iaMinBillableBytes: 0,
  },
  oss: {
    // Aliyun OSS China mainland standard pricing in USD-equivalent (~¥0.12/GB ≈ $0.017/GB)
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.017,
    iaPerGbMonth: 0.011,
    archivePerGbMonth: 0.0045,
    iaMinBillableBytes: 64 * 1024,
  },
  cos: {
    // Tencent COS mainland standard pricing in USD-equivalent (~¥0.118/GB ≈ $0.0165/GB)
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.0165,
    iaPerGbMonth: 0.011,
    archivePerGbMonth: 0.0045,
    iaMinBillableBytes: 64 * 1024,
  },
  minio: {
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.01,
    iaPerGbMonth: 0.01,
    archivePerGbMonth: 0.01,
    iaMinBillableBytes: 0,
  },
  's3-compatible': {
    currency: 'USD',
    symbol: '$',
    standardPerGbMonth: 0.015,
    iaPerGbMonth: 0.01,
    archivePerGbMonth: 0.004,
    iaMinBillableBytes: 128 * 1024,
  },
}

export function getProviderPricing(provider: CloudProvider): ProviderPricing {
  return PRICING_TABLE[provider] || PRICING_TABLE.aws
}

function unitPriceForClass(storageClass: string, pricing: ProviderPricing): number {
  const sc = (storageClass || 'STANDARD').toUpperCase()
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
  scannedObjects: number
  truncated: boolean
  totalBytes: number
  totalBillableBytes: number
  estimatedMonthlyUsd: number
  smallObjectCount: number
  smallFileIaPenaltyBytes: number
  smallFileIaWasteUsd: number
  treemap: TreemapNode[]
  sizeHistogram: SizeBucket[]
  storageClasses: StorageClassStat[]
  hiddenWaste: {
    noncurrentVersionCount: number
    noncurrentVersionBytes: number
    deleteMarkerCount: number
    incompleteMultipartCount: number
    estimatedMonthlyWasteUsd: number
  }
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

export async function analyzeBucketSpace(
  driver: StorageDriver,
  bucket: string,
  opts?: { prefix?: string; maxObjects?: number },
): Promise<SpaceAnalyticsReport> {
  const prefix = opts?.prefix ?? ''
  const maxObjects = Math.min(20_000, Math.max(100, opts?.maxObjects ?? 5000))
  const pricing = getProviderPricing(driver.provider)

  const objects: Array<{ key: string; size: number; storageClass: string; lastModified?: string }> =
    []
  let cursor: string | undefined
  let truncated = false

  let pages = 0
  while (objects.length < maxObjects && pages < 50) {
    pages++
    const page = await driver.listObjects(bucket, {
      prefix,
      delimiter: '',
      cursor,
      maxKeys: Math.min(1000, maxObjects - objects.length),
    })
    for (const o of page.objects) {
      if (o.isFolder) continue
      objects.push({
        key: o.key,
        size: o.size,
        storageClass: o.storageClass || 'STANDARD',
        lastModified: o.lastModified,
      })
    }
    if (!page.truncated || !page.nextCursor) break
    cursor = page.nextCursor
    if (objects.length >= maxObjects || pages >= 50) {
      truncated = true
      break
    }
  }

  const [versions, rawMpus] = await Promise.all([
    driver.listObjectVersions(bucket, { prefix, maxKeys: 1000 }).catch(() => []),
    driver.listMultipartUploads(bucket, 200).catch(() => []),
  ])
  const mpus = prefix ? rawMpus.filter((u) => u.key.startsWith(prefix)) : rawMpus

  const GB = 1024 ** 3
  let totalBytes = 0
  let totalBillableBytes = 0
  let totalUsd = 0
  let smallObjectCount = 0
  let smallFileIaPenaltyBytes = 0

  const treemapMap = new Map<
    string,
    {
      prefix: string
      name: string
      isFolder: boolean
      bytes: number
      billableBytes: number
      objectCount: number
      smallUnder128KiB: number
      usd: number
    }
  >()

  const histogram: SizeBucket[] = SIZE_RANGES.map((r) => ({
    label: r.label,
    minBytes: r.min,
    maxBytes: r.max,
    count: 0,
    bytes: 0,
  }))

  const classMap = new Map<
    string,
    { count: number; bytes: number; billableBytes: number; usd: number }
  >()

  for (const obj of objects) {
    const minBillable =
      isIaClass(obj.storageClass) && pricing.iaMinBillableBytes > 0
        ? Math.max(obj.size, pricing.iaMinBillableBytes)
        : obj.size
    const unit = unitPriceForClass(obj.storageClass, pricing)
    const usd = (minBillable / GB) * unit

    totalBytes += obj.size
    totalBillableBytes += minBillable
    totalUsd += usd
    if (obj.size < 128 * 1024) smallObjectCount++
    if (minBillable > obj.size) smallFileIaPenaltyBytes += minBillable - obj.size

    // Histogram
    for (const hb of histogram) {
      if (obj.size >= hb.minBytes && (hb.maxBytes === null || obj.size < hb.maxBytes)) {
        hb.count++
        hb.bytes += obj.size
        break
      }
    }

    // Storage class
    const sc = obj.storageClass || 'STANDARD'
    const cStat = classMap.get(sc) || { count: 0, bytes: 0, billableBytes: 0, usd: 0 }
    cStat.count++
    cStat.bytes += obj.size
    cStat.billableBytes += minBillable
    cStat.usd += usd
    classMap.set(sc, cStat)

    // Group at next child segment relative to `prefix`
    const rel = obj.key.slice(prefix.length)
    const slash = rel.indexOf('/')
    const isFolder = slash >= 0
    const segName = isFolder ? rel.slice(0, slash) : '(root files)'
    const segPrefix = isFolder ? `${prefix}${segName}/` : prefix
    const nodeKey = isFolder ? segPrefix : '__root__'

    const node = treemapMap.get(nodeKey) || {
      prefix: segPrefix,
      name: segName,
      isFolder,
      bytes: 0,
      billableBytes: 0,
      objectCount: 0,
      smallUnder128KiB: 0,
      usd: 0,
    }
    node.bytes += obj.size
    node.billableBytes += minBillable
    node.objectCount++
    if (obj.size < 128 * 1024) node.smallUnder128KiB++
    node.usd += usd
    treemapMap.set(nodeKey, node)
  }

  const treemap: TreemapNode[] = [...treemapMap.values()]
    .sort((a, b) => b.billableBytes - a.billableBytes)
    .slice(0, 24)
    .map((n) => ({
      prefix: n.prefix,
      name: n.name,
      isFolder: n.isFolder,
      bytes: n.bytes,
      billableBytes: n.billableBytes,
      objectCount: n.objectCount,
      smallUnder128KiB: n.smallUnder128KiB,
      estimatedMonthlyUsd: Math.round(n.usd * 10000) / 10000,
      sharePct:
        totalBillableBytes > 0 ? Math.round((n.billableBytes / totalBillableBytes) * 1000) / 10 : 0,
    }))

  const storageClasses: StorageClassStat[] = [...classMap.entries()]
    .map(([storageClass, s]) => ({
      storageClass,
      count: s.count,
      bytes: s.bytes,
      billableBytes: s.billableBytes,
      estimatedMonthlyUsd: Math.round(s.usd * 10000) / 10000,
    }))
    .sort((a, b) => b.billableBytes - a.billableBytes)

  let noncurrentVersionCount = 0
  let noncurrentVersionBytes = 0
  let deleteMarkerCount = 0
  for (const v of versions) {
    if (v.isDeleteMarker) deleteMarkerCount++
    else if (!v.isLatest) {
      noncurrentVersionCount++
      noncurrentVersionBytes += v.size
    }
  }

  const smallFileIaWasteUsd = (smallFileIaPenaltyBytes / GB) * pricing.iaPerGbMonth
  const noncurrentWasteUsd = (noncurrentVersionBytes / GB) * pricing.standardPerGbMonth
  const mpuWasteUsd = mpus.length * 0.5 * pricing.standardPerGbMonth // conservative 500 MiB/stale upload heuristic

  const topLargestObjects = [...objects].sort((a, b) => b.size - a.size).slice(0, 10)

  return {
    bucket,
    prefix,
    provider: driver.provider,
    pricing,
    scannedObjects: objects.length,
    truncated,
    totalBytes,
    totalBillableBytes,
    estimatedMonthlyUsd: Math.round(totalUsd * 10000) / 10000,
    smallObjectCount,
    smallFileIaPenaltyBytes,
    smallFileIaWasteUsd: Math.round(smallFileIaWasteUsd * 10000) / 10000,
    treemap,
    sizeHistogram: histogram,
    storageClasses,
    hiddenWaste: {
      noncurrentVersionCount,
      noncurrentVersionBytes,
      deleteMarkerCount,
      incompleteMultipartCount: mpus.length,
      estimatedMonthlyWasteUsd:
        Math.round((smallFileIaWasteUsd + noncurrentWasteUsd + mpuWasteUsd) * 100) / 100,
    },
    topLargestObjects,
  }
}
