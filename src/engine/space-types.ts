/** What the Insights page, the agent and MCP get about the size and cost of a bucket or folder. */
import type { BucketTotals, CloudProvider } from '../drivers/types.js'

/** `complete`: read to the end. `stopped`: the budget ran out, so numbers are lower bounds. */
export type ReadState = 'complete' | 'stopped' | 'unreadable'

export interface ClassCost {
  storageClass: string
  bytes: number
  objectCount?: number
  /** List price estimate. Absent when this class has no price here. */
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

/** Exact numbers for one folder, read by listing it within a fixed request budget. */
export interface FolderReport {
  prefix: string
  state: ReadState
  /** Why it stopped or could not be read. */
  reason?: string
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
  /** Files of a Delta, Iceberg or Lance table were among the objects. */
  tables?: boolean
  smallUnder128KiB: number
  /** Bytes billed only because small objects have a minimum size in their class. */
  minimumSizeExtraBytes: number
  oldVersions: {
    state: ReadState
    count?: number
    bytes?: number
    monthlyUsd?: number
    deleteMarkers?: number
  }
  unfinishedUploads: { state: ReadState; count?: number }
}

/** `unknown`: never guessed or sampled. `reason` says what is missing, e.g. a permission. */
export type TotalsReport =
  | { state: 'known'; totals: BucketTotals; classes: ClassCost[]; monthlyUsd?: number }
  | { state: 'unknown'; reason: string }

export interface SpaceReport {
  bucket: string
  provider: CloudProvider
  totals: TotalsReport
  /** Only when a folder read was asked for. */
  folder?: FolderReport
}
