/**
 * Goals: what must stay true about the buckets, in words a person confirmed. There are five kinds,
 * and each can be judged from settings and monitoring alone, without listing objects.
 */
export type GoalRule =
  /** Nothing can be read without credentials. */
  | { kind: 'private' }
  /** Objects go after some days, are kept for at least some days, or both. */
  | { kind: 'retention'; deleteAfterDays?: number; keepDays?: number }
  | { kind: 'tiering'; afterDays: number; to: 'infrequent' | 'archive' }
  /** What is billed but not seen in a listing. */
  | { kind: 'cleanup'; uploadsDays?: number; oldVersionsDays?: number }
  /** Growth is measured over 30 days. */
  | { kind: 'capacity'; maxBytes?: number; maxGrowthBytes?: number }
export type GoalKind = GoalRule['kind']

/** An empty list means all of them. */
export interface GoalScope {
  connections: string[]
  /** Names, with `*` for any text. */
  buckets: string[]
  /** Folders, each ending in "/" or a longer start of keys. */
  prefixes: string[]
}

export interface GoalException {
  connection?: string
  bucket: string
  /** Only for `private` and `keepDays`: a lifecycle rule cannot leave out one folder. */
  prefix?: string
  reason: string
}

export interface GoalSpec {
  rule: GoalRule
  scope: GoalScope
  exceptions: GoalException[]
  /**
   * Which store each connection name above meant, by lower-case name. Buckets stay where they are
   * when a connection is renamed or replaced, and so do the goals about them.
   */
  stores?: Record<string, string>
  /** And the account that it showed, under which its buckets are known. */
  accounts?: Record<string, string>
}

export interface Goal extends GoalSpec {
  id: string
  createdAt: string
}

/** Something that does not meet the goal. */
export interface Problem {
  /** The same problem has the same key before and after a change. */
  key: string
  /** Larger is worse, for problems with the same key. */
  size?: number
  /** What the key is about, as starts of keys with a final `*`. A narrower reach is no new problem. */
  reach?: string[]
  message: string
}

/**
 * `met` is about the settings: a rule that deletes after 30 days is met on its first day, although
 * the old objects go only when the provider runs it. `unknown` is never shown as met.
 */
export type GoalStatus = 'met' | 'unmet' | 'unknown' | 'exempt'

export interface Verdict {
  status: GoalStatus
  problems: Problem[]
  /** Why it cannot be judged. */
  unknown: string[]
  notes: string[]
  /** The exception that applies to the whole bucket. */
  reason?: string
}
