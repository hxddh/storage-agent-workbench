/**
 * The one write contract. Every mutation of cloud storage, by a person, the agent or an MCP client,
 * is an Intent that the kernel resolves into a frozen Change, and nothing else may write.
 */
import type {
  CorsRule,
  EncryptionConfig,
  LifecycleRuleView,
  PublicAccessBlockConfig,
  RefererConfig,
} from '../drivers/types.js'
import type { Goal } from '../goals/types.js'

export type Actor = 'human' | 'agent' | 'mcp'

export interface ConfigValues {
  policy: Record<string, unknown> | null
  cors: CorsRule[]
  lifecycle: { rules: LifecycleRuleView[]; transitionMinSize?: string }
  publicAccessBlock: PublicAccessBlockConfig | null
  encryption: EncryptionConfig | null
  referer: RefererConfig | null
  /** One of the standard ACLs. */
  acl: string
}
export type ConfigSection = keyof ConfigValues
export const CONFIG_SECTIONS = [
  'policy',
  'cors',
  'lifecycle',
  'publicAccessBlock',
  'encryption',
  'referer',
  'acl',
] as const satisfies readonly ConfigSection[]

export const FIX_IDS = [
  'enable_bpa',
  'remove_public_policy',
  'enable_encryption',
  'add_abort_multipart_rule',
  'add_noncurrent_expiration_rule',
  'add_cors_rule',
] as const
export type FixId = (typeof FIX_IDS)[number]

export interface Transfer {
  keys?: string[]
  /** Folders with everything in them, each ending in "/". */
  prefixes?: string[]
  destConnectionId?: string
  destBucket: string
  destPrefix?: string
  /** Start of the keys that the new names do not repeat, usually the folder they are in. */
  base?: string
  /** The complete new key of a single object, instead of a folder for it. */
  destKey?: string
}

/** What a caller asks for. */
export type Intent =
  | {
      type: 'config'
      section: ConfigSection
      value: unknown
      /** Version of the section the caller read. Refused if the section has moved on since. */
      baseVersion: string
    }
  | { type: 'fix'; fix: FixId; corsRule?: CorsRule; days?: number }
  /** Change this bucket so that it meets a goal. Without a section: everything that is needed. */
  | { type: 'goal'; goal: string; section?: ConfigSection }
  /** One setting as the person last saw it, before somebody changed it elsewhere. */
  | { type: 'put_back'; section: ConfigSection }
  /** The rules that a goal left behind when this change loosened or removed it. */
  | { type: 'goal_leftovers'; change: string }
  | {
      type: 'delete'
      items?: Array<{ key: string; versionId?: string }>
      /** Folders with everything in them, each ending in "/". */
      prefixes?: string[]
    }
  | { type: 'undelete'; keys: string[] }
  | { type: 'abort_multiparts'; olderThanHours?: number }
  | ({ type: 'copy'; storageClass?: string } & Transfer)
  /** Copies each object, checks the copy and then deletes the original. Replaces nothing. */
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
  | { type: 'share'; key: string; expiresInSec: number; method?: 'GET' | 'PUT' }
  | {
      type: 'put'
      key: string
      size?: number
      contentType?: string
      storageClass?: string
      /** Editing an existing object: refuse if its ETag moved, and keep its headers, metadata and tags. */
      baseEtag?: string
    }

/** One object write, frozen at proposal time. `destEtag: null` means "must not exist". */
export interface CopyItem {
  key: string
  destKey: string
  size: number
  etag?: string
  lastModified?: string
  destEtag: string | null
  /** Of the object that is replaced. */
  destModified?: string
  destSize?: number
}

/** What will be done, fully resolved. Applying never looks anything up that the approver did not see. */
export type ChangeOp =
  | {
      kind: 'config'
      section: ConfigSection
      before: unknown
      after: unknown
      beforeVersion: string
      afterVersion: string
    }
  | {
      kind: 'delete'
      items: Array<{
        key: string
        versionId?: string
        etag?: string
        size?: number
        lastModified?: string
        /** Removing it only makes an object visible again. */
        marker?: true
      }>
      versioned: boolean
    }
  | { kind: 'undelete'; items: Array<{ key: string; markerVersionIds: string[] }> }
  | {
      kind: 'abort_multiparts'
      uploads: Array<{ key: string; uploadId: string; initiated?: string }>
    }
  | {
      kind: 'copy'
      items: CopyItem[]
      destConnectionId: string
      destBucket: string
      storageClass?: string
      skipped: number
    }
  /** Nothing is at any of the new keys, and nothing is replaced there. */
  | { kind: 'move'; items: CopyItem[]; destConnectionId: string; destBucket: string }
  | {
      kind: 'storage_class'
      items: Array<{ key: string; etag?: string; size: number }>
      storageClass: string
    }
  | {
      kind: 'tags'
      key: string
      before: Record<string, string>
      after: Record<string, string>
    }
  | { kind: 'folder'; prefix: string }
  | { kind: 'create_bucket' }
  | { kind: 'share'; key: string; expiresInSec: number; method: 'GET' | 'PUT' }
  | {
      kind: 'put'
      key: string
      size?: number
      contentType?: string
      storageClass?: string
      destEtag: string | null
      destModified?: string
      destSize?: number
      preserve: boolean
    }
  /** Several changes that serve one goal, approved together and run in order. */
  | {
      kind: 'plan'
      steps: PlanStep[]
      /** The steps do not depend on each other, so one that fails does not stop the rest. */
      independent?: boolean
      /** An undo that a goal would stop: how the goal changes first, so that both are one decision. */
      goals?: Array<{ before: Goal; after: Goal | null }>
    }
  /** Adds, changes or removes a goal. Writes to no cloud. */
  | {
      kind: 'goal'
      before: Goal | null
      after: Goal | null
      /** Buckets where a rule made for the old goal still does more than the new one asks. */
      leftovers?: number
    }

/** An op that writes something itself. A plan only holds these. */
export type SingleOp = Exclude<ChangeOp, { kind: 'plan' | 'goal' }>

export type PlanStepStatus =
  | 'pending'
  | 'applying'
  | 'applied'
  | 'partial'
  | 'conflict'
  | 'failed'
  /** The person took it out before approving. */
  | 'dropped'
  /** Not run, because an earlier step did not succeed. */
  | 'skipped'

/** One step, frozen like a change of its own. */
/** What a step means for the data that is there now. Counted with a few requests, so mostly bounds. */
export interface StepImpact {
  /** Objects that are older than a new rule allows, so they go as soon as it runs. */
  removes?: { objects: number; bytes: number; bound: 'exact' | 'atLeast' | 'atMost' }
  /** A new rule deletes objects here, but how many could not be found out. */
  uncounted?: true
  /** A new rule deletes old versions, which are never counted. */
  oldVersions?: true
  /** Folders that a new rule is for and that the bucket does not have. */
  noFolder?: string[]
  /** Anyone can read something in the bucket now. */
  publicNow?: true
}

export interface PlanStep {
  connectionId: string
  provider: string
  bucket: string
  title: string
  op: SingleOp
  targets: ConnectionTarget[]
  notes: string[]
  risks: Risk[]
  diff: string
  terraformHcl?: string
  status: PlanStepStatus
  receipt?: ChangeReceipt
  /** As in `Change`. */
  solves?: string[]
  /** Why it cannot be undone, if that is known before it runs. */
  permanent?: string
  impact?: StepImpact
  /** In an undo: the 0-based step of the original that it takes back. */
  reverses?: number
  /** The change that took this step back. */
  undoneBy?: string
  /** 0-based steps that save a copy of what this one removes. Without them it must not run. */
  needs?: number[]
}

/** What a fresh audit said after the plan ran. `unknown`: it could not be checked. */
export interface GoalCheck {
  connectionId: string
  bucket: string
  code: string
  result: 'solved' | 'open' | 'unknown'
  message: string
}

export type RiskCode =
  /** Data or versions are removed, now or later by a lifecycle rule. */
  | 'data_loss'
  /** Access gets wider than it is today. */
  | 'public_access'
  /** The change may stop you from administering the bucket. */
  | 'lockout'
  /** Existing objects are replaced and the bucket keeps no old versions. */
  | 'overwrite'
  /** It can cost a lot, or make objects slow or expensive to read. */
  | 'cost'
  /** More becomes closed than was asked for, because the setting cannot be limited to a folder. */
  | 'closes_more'
  /** A goal is changed or removed, so what it stopped becomes possible. */
  | 'goal'

export interface Risk {
  code: RiskCode
  message: string
}

export type ChangeStatus =
  | 'pending'
  | 'applying'
  | 'applied'
  /** Some items were written, others were refused or failed; see the receipt. */
  | 'partial'
  /** Nothing was written: the target moved since the proposal. */
  | 'conflict'
  | 'failed'
  | 'rejected'
  | 'expired'
  /** The process died mid-apply. The outcome is unknown until someone looks. */
  | 'interrupted'

export interface ChangeReceipt {
  finishedAt: string
  itemsTotal: number
  itemsDone: number
  /** For config writes: what a fresh read showed afterwards. */
  verified?: 'verified' | 'mismatch' | 'unreadable'
  observed?: unknown
  observedVersion?: string
  problems: Array<{ key: string; reason: 'conflict' | 'error'; message: string }>
  problemsTotal: number
  deleted?: Array<{ key: string; deleteMarkerVersionId?: string }>
  /** New keys of the objects that were moved, and what they held then. */
  moved?: Array<{ key: string; etag?: string }>
  /** Returned to the caller once; never stored, because the link itself grants access. */
  shareUrl?: string
  /** Written, but with something the reader should know, e.g. tags that could not be read. */
  warnings?: string[]
  error?: string
  /** Whether the audit findings it was made for are gone. */
  checks?: GoalCheck[]
}

export interface ConnectionTarget {
  /** Provider and endpoint, which decide what bucket a name means. */
  place: string
  /** Fingerprint of the access key ID. */
  account: string
}

export interface Change {
  id: string
  createdAt: string
  updatedAt: string
  actor: Actor
  connectionId: string
  provider: string
  bucket: string
  title: string
  /** What the proposer wants to achieve, and what they found. Their words, not checked facts. */
  goal?: string
  reason?: string
  /** Audit finding codes of this bucket that were there when it was proposed and that it should clear. */
  solves?: string[]
  op: ChangeOp
  /** The accounts it was prepared for. Not the names: a connection can be edited to point elsewhere. */
  targets: ConnectionTarget[]
  /** Facts the approver must know that are not risks, e.g. "source listing stopped at 20,000 objects". */
  notes: string[]
  risks: Risk[]
  /** True for every agent/MCP change, and for human changes that carry a risk. */
  needsConfirm: boolean
  status: ChangeStatus
  diff: string
  terraformHcl?: string
  impact?: StepImpact
  jobId?: string
  undoOf?: string
  /** The step of `undoOf` it takes back, when that is a plan and this is a single change. */
  reverses?: number
  undoneBy?: string
  receipt?: ChangeReceipt
}
