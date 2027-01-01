/** Turns an Intent into a frozen ChangeOp by reading everything it touches. Writes nothing. */
import { classifyStorageError, isNotFound } from '../drivers/errors.js'
import type { ListPage, ObjectStat, ObjectVersion, StorageDriver } from '../drivers/types.js'
import { lifecycleImpact } from '../engine/rule-impact.js'
import { judgeLifecycle, publicNow } from '../goals/evaluate.js'
import { remedy } from '../goals/remedy.js'
import { exceptionsFor, goalText, ruleText, versionsClash } from '../goals/scope.js'
import { getGoal, listGoals, storeOf } from '../goals/store.js'
import { resolveStorageProfile } from '../state/files.js'
import { needsRestore } from '../storage/cost.js'
import { publicStatements } from '../storage/policy-eval.js'
import {
  assertStandardAcl,
  canonicalStatement,
  canWriteSection,
  parseSection,
  policyStatements,
  sameJson,
  sectionFrom,
  sectionVersion,
} from './config.js'
import { ChangeError } from './errors.js'
import { eachLimit } from './jobs.js'
import type {
  ConfigSection,
  ConfigValues,
  CopyItem,
  FixId,
  Intent,
  Risk,
  SingleOp,
  StepImpact,
} from './types.js'

export const MAX_ITEMS = 1000
export const MAX_SYNC_OBJECTS = 20_000
const MAX_LISTING = 200_000
const PARALLEL_READS = 12

export interface Resolved {
  title: string
  op: SingleOp
  notes: string[]
  /** Found while reading, on top of what the op itself implies. */
  risks?: Risk[]
  impact?: StepImpact
  /** Versioning of the bucket that is written to. */
  keepsVersions: boolean
}

export interface ResolveContext {
  driver: StorageDriver
  bucket: string
  connect: (connectionId: string) => StorageDriver
  signal?: AbortSignal
  /** When undoing a delete: the markers it made. A later delete by someone else is left alone. */
  ownMarkers?: ReadonlyMap<string, string>
  /** What an earlier step of the same plan leaves in this section of this bucket. */
  planned?: (section: ConfigSection) => { value: unknown } | undefined
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export async function statOrNull(
  driver: StorageDriver,
  bucket: string,
  key: string,
): Promise<ObjectStat | null> {
  try {
    return await driver.statObject(bucket, key)
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

function requireKeys(keys: string[]): string[] {
  const unique = [...new Set(keys)]
  if (unique.length === 0 || unique.some((k) => !k)) {
    throw new ChangeError(
      'invalid',
      'At least one object key is required, and keys cannot be empty.',
    )
  }
  if (unique.length > MAX_ITEMS) {
    throw new ChangeError(
      'invalid',
      `${unique.length} objects is more than one change can hold (${MAX_ITEMS}). Split it, or use sync for a whole prefix.`,
    )
  }
  return unique
}

/** Its community edition answers these reads, but refuses the writes. */
function minioNotes(section: ConfigSection, value: unknown): string[] {
  if (section === 'cors') {
    return [
      'The community edition of MinIO has no CORS rules for a bucket and will refuse this. There, CORS is a setting of the whole server.',
    ]
  }
  const rules = section === 'lifecycle' ? (value as ConfigValues['lifecycle']).rules : []
  return rules.some((r) => r.abortIncompleteMultipartDays !== undefined)
    ? [
        'The community edition of MinIO refuses rules that abort unfinished uploads. It aborts them itself.',
      ]
    : []
}

const SAME_PLACE =
  'Source and destination are the same, reached through two connections. Nothing would be copied, and deleting the source afterwards would delete the only copy.'

/**
 * Another connection can reach the same store, sometimes under a host name that does not show it.
 * There every key is found again with its checksum and time of writing. A replica keeps those too,
 * but one that is complete needs no copy, and one that is not lacks a key.
 */
function assertTwoPlaces(
  from: { driver: StorageDriver; bucket: string },
  to: { driver: StorageDriver; bucket: string },
  pairs: Array<[Same, Same | null | undefined]>,
) {
  if (from.driver.id === to.driver.id) return
  const keepsKeys = pairs.some(([a, b]) => b && a.key === b.key)
  const known = from.bucket === to.bucket && storeOf(from.driver.id) === storeOf(to.driver.id)
  const mayBeOne =
    from.bucket === to.bucket || [from.bucket, to.bucket].some((b) => /^arn:|-s3alias$/.test(b))
  const allThere = pairs.every(
    ([a, b]) =>
      b &&
      a.key === b.key &&
      a.etag &&
      a.etag === b.etag &&
      a.lastModified &&
      Date.parse(a.lastModified) === Date.parse(b.lastModified ?? ''),
  )
  if ((known && keepsKeys) || (mayBeOne && allThere)) throw new ChangeError('invalid', SAME_PLACE)
}
type Same = { key: string; etag?: string; lastModified?: string }

async function keepsVersions(driver: StorageDriver, bucket: string): Promise<boolean> {
  return (await driver.getVersioning(bucket)) === 'Enabled'
}

async function statAll(driver: StorageDriver, bucket: string, keys: string[]) {
  const stats = new Map<string, ObjectStat | null>()
  await eachLimit(keys, PARALLEL_READS, async (key) => {
    stats.set(key, await statOrNull(driver, bucket, key))
  })
  return stats
}

async function presentOnly(driver: StorageDriver, bucket: string, keys: string[], notes: string[]) {
  const stats = await statAll(driver, bucket, keys)
  const found = keys.flatMap((k) => stats.get(k) ?? [])
  if (found.length === 0) throw new ChangeError('not_found', 'None of these objects exist.')
  if (found.length < keys.length) {
    const missing = keys.filter((k) => !stats.get(k))
    notes.push(
      `${missing.length} key(s) do not exist and are left out: ${missing.slice(0, 5).join(', ')}`,
    )
  }
  return found
}

export function configOp<S extends ConfigSection>(
  section: S,
  before: ConfigValues[S],
  after: ConfigValues[S],
): Extract<SingleOp, { kind: 'config' }> {
  const beforeVersion = sectionVersion(section, before)
  const afterVersion = sectionVersion(section, after)
  if (beforeVersion === afterVersion) {
    throw new ChangeError('noop', `The ${section} already has exactly these settings.`)
  }
  return { kind: 'config', section, before, after, beforeVersion, afterVersion }
}

const FIX_SECTION: Record<FixId, ConfigSection> = {
  enable_bpa: 'publicAccessBlock',
  remove_public_policy: 'policy',
  enable_encryption: 'encryption',
  add_abort_multipart_rule: 'lifecycle',
  add_noncurrent_expiration_rule: 'lifecycle',
  add_cors_rule: 'cors',
}

function fixValue(
  intent: Extract<Intent, { type: 'fix' }>,
  read: <S extends ConfigSection>(section: S) => ConfigValues[S],
): { title: string; value: ConfigValues[ConfigSection] } {
  const lifecycleWith = (rule: ConfigValues['lifecycle']['rules'][number]) => {
    const cur = read('lifecycle')
    if (cur.rules.some((r) => r.id === rule.id)) {
      throw new ChangeError(
        'conflict',
        `A lifecycle rule "${rule.id}" already exists. Edit it instead.`,
      )
    }
    return { ...cur, rules: [...cur.rules, rule] }
  }
  switch (intent.fix) {
    case 'enable_bpa':
      return {
        title: 'Turn on all four Block Public Access settings',
        value: {
          blockPublicAcls: true,
          ignorePublicAcls: true,
          blockPublicPolicy: true,
          restrictPublicBuckets: true,
        },
      }
    case 'remove_public_policy': {
      const policy = read('policy')
      const open = publicStatements(policy).map((s) => JSON.stringify(canonicalStatement(s)))
      if (!policy || open.length === 0) {
        throw new ChangeError('noop', 'The bucket policy has no public statement to remove.')
      }
      const kept = policyStatements(policy).filter(
        (s) => !open.includes(JSON.stringify(canonicalStatement(s))),
      )
      const field = 'statement' in policy ? 'statement' : 'Statement'
      return {
        title: `Remove ${plural(open.length, 'public policy statement')}`,
        value: kept.length > 0 ? { ...policy, [field]: kept } : null,
      }
    }
    case 'enable_encryption':
      if (read('encryption')) throw new ChangeError('noop', 'Default encryption is already on.')
      return { title: 'Turn on default encryption (AES256)', value: { algorithm: 'AES256' } }
    case 'add_abort_multipart_rule': {
      const days = intent.days ?? 7
      return {
        title: `Discard unfinished multipart uploads after ${days} days`,
        value: lifecycleWith({
          id: `abort-incomplete-multipart-${days}d`,
          status: 'Enabled',
          prefix: '',
          abortIncompleteMultipartDays: days,
        }),
      }
    }
    case 'add_noncurrent_expiration_rule': {
      const days = intent.days ?? 90
      return {
        title: `Delete old object versions after ${days} days`,
        value: lifecycleWith({
          id: `expire-noncurrent-${days}d`,
          status: 'Enabled',
          prefix: '',
          noncurrentExpirationDays: days,
        }),
      }
    }
    case 'add_cors_rule': {
      if (!intent.corsRule)
        throw new ChangeError('invalid', 'corsRule is required for add_cors_rule.')
      const [rule] = parseSection('cors', [intent.corsRule], [])
      return {
        title: `Allow CORS from ${rule!.allowedOrigins.join(', ')}`,
        value: [...read('cors'), rule!],
      }
    }
  }
}

/** So soon after the first, a second marker comes from the same delete. */
const SENT_AGAIN_MS = 60_000

/** All delete markers above the newest real version, or why the key cannot be restored. */
async function markersToRemove(
  driver: StorageDriver,
  bucket: string,
  key: string,
  own?: string,
  signal?: AbortSignal,
): Promise<{ markers: string[] } | { reason: string }> {
  const mine: ObjectVersion[] = []
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await driver.listObjectVersions(bucket, { prefix: key, cursor, maxKeys: 1000 })
    mine.push(...page.versions.filter((v) => v.key === key))
    // The exact key sorts before every longer one, so once those show up we have all of ours.
    if (page.versions.some((v) => v.key !== key)) break
    cursor = page.truncated ? page.nextCursor : undefined
  } while (cursor)
  if (!mine.some((v) => v.isLatest && v.isDeleteMarker)) return { reason: 'is not deleted' }
  const ownAt = mine.find((v) => v.versionId === own)?.lastModified
  // A delete whose answer was lost is sent again, and leaves a second marker right above its own.
  // Times are whole seconds. Unless ours is the latest, what has the same time can be newer too.
  const last = mine.some((v) => v.versionId === own && v.isLatest)
  const since = mine.filter(
    (v) =>
      v.versionId !== own &&
      (v.isLatest || (ownAt && (last ? v.lastModified > ownAt : v.lastModified >= ownAt))),
  )
  const again = (v: ObjectVersion) =>
    v.isDeleteMarker && ownAt && Date.parse(v.lastModified) - Date.parse(ownAt) < SENT_AGAIN_MS
  if (own && !(ownAt && since.every(again))) {
    return { reason: 'was changed and deleted again since' }
  }
  const real = mine.filter((v) => !v.isDeleteMarker)
  if (real.length === 0) return { reason: 'has no older version left to restore' }
  if (own) return { markers: [own, ...since.map((v) => v.versionId)] }
  const newestReal = real.reduce((a, b) => (a.lastModified >= b.lastModified ? a : b)).lastModified
  const markers = mine.filter(
    (v) => v.isDeleteMarker && (v.isLatest || v.lastModified >= newestReal),
  )
  return { markers: markers.map((v) => v.versionId) }
}

async function listAll(
  driver: StorageDriver,
  bucket: string,
  prefix: string,
  cap: number,
  signal?: AbortSignal,
): Promise<{ objects: ListPage['objects']; folders: number; capped: boolean }> {
  const objects: ListPage['objects'] = []
  let folders = 0
  let cursor: string | undefined
  for (;;) {
    signal?.throwIfAborted()
    const page = await driver.listObjects(bucket, { prefix, delimiter: '', cursor, maxKeys: 1000 })
    objects.push(...page.objects.filter((o) => !o.isFolder))
    folders += page.objects.filter((o) => o.isFolder && o.key !== prefix).length
    if (!page.truncated || !page.nextCursor) return { objects, folders, capped: false }
    if (objects.length >= cap) return { objects: objects.slice(0, cap), folders, capped: true }
    cursor = page.nextCursor
  }
}

const isMd5 = (etag?: string) => Boolean(etag && /^[0-9a-f]{32}$/i.test(etag))

/** Same content? Unknown counts as different: copying again is safe, skipping a change is not. */
export function looksIdentical(
  src: { size: number; etag?: string; lastModified?: string },
  dst: { size: number; etag?: string; lastModified?: string },
): boolean {
  if (src.size !== dst.size) return false
  if (src.etag && src.etag.toLowerCase() === dst.etag?.toLowerCase()) return true
  if (isMd5(src.etag) && isMd5(dst.etag)) return false
  // Multipart ETags depend on part sizes; fall back to "destination was written after the source".
  return Boolean(src.lastModified && dst.lastModified && dst.lastModified > src.lastModified)
}

const asDir = (prefix = '') => (prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix)
/** Only for a destination. Dropping the slash from a source would copy other objects. */
const asDestDir = (prefix = '') => asDir(prefix.replace(/^\/+/, ''))

/**
 * A bucket of that name, whoever owns it. Listing buckets is not proof: it can be denied, or limited
 * to the default bucket.
 */
export async function assertNoSuchBucket(driver: StorageDriver, bucket: string): Promise<void> {
  try {
    await driver.listObjects(bucket, { maxKeys: 1 })
  } catch (err) {
    const kind = classifyStorageError(err)
    if (kind === 'bucket_not_found' || kind === 'not_found') return
    if (kind !== 'forbidden') throw err
  }
  throw new ChangeError(
    'conflict',
    `A bucket named "${bucket}" already exists. Bucket names are shared with other accounts, so it may not be yours.`,
  )
}

/** What the copies are stored as, where that is not simply "the same". */
function copyNotes(from: StorageDriver, to: StorageDriver, storageClass?: string): string[] {
  const own = ['aws', 'oss', 'cos'].includes(from.provider)
    ? [
        'Access settings (ACL) that single objects have of their own are not copied. Where they cannot be read, the receipt does not mention it.',
      ]
    : []
  if (storageClass) return [`The copies are stored as ${storageClass}.`, ...own]
  if (from.provider === to.provider) return own
  return [
    "The copies get the destination's default storage class, because providers name them differently.",
    ...own,
  ]
}

/** The person may not know that such objects cannot simply be opened again. */
function archiveRisk(to: StorageDriver, storageClass?: string): Risk[] {
  if (!needsRestore(to.provider, storageClass)) return []
  return [
    {
      code: 'cost',
      message: `Objects in ${storageClass} cannot be read until they are restored, which can take hours and cost money.`,
    },
  ]
}

/** Exact versions that are really there. Deleting an unknown one would be reported as done. */
async function existingVersions(
  driver: StorageDriver,
  bucket: string,
  asked: Array<{ key: string; versionId?: string }>,
  notes: string[],
  signal?: AbortSignal,
): Promise<ObjectVersion[]> {
  if (asked.length === 0) return []
  const found: ObjectVersion[] = []
  await eachLimit([...new Set(asked.map((i) => i.key))], PARALLEL_READS, async (key) => {
    const wanted = new Set(asked.flatMap((i) => (i.key === key ? [i.versionId] : [])))
    let cursor: string | undefined
    do {
      signal?.throwIfAborted()
      const page = await driver.listObjectVersions(bucket, { prefix: key, cursor, maxKeys: 1000 })
      for (const v of page.versions) {
        if (v.key === key && wanted.delete(v.versionId)) found.push(v)
      }
      const past = page.versions.some((v) => v.key !== key)
      cursor = wanted.size > 0 && !past && page.truncated ? page.nextCursor : undefined
    } while (cursor)
  })
  if (found.length === 0) throw new ChangeError('not_found', 'None of these versions exist.')
  if (found.length < asked.length) {
    notes.push(
      `${plural(asked.length - found.length, 'version')} no longer exist and are left out.`,
    )
  }
  const markers = found.filter((v) => v.isDeleteMarker)
  if (markers.length > 0) {
    notes.push(
      `${plural(markers.length, 'of these is a delete marker', 'of these are delete markers')}. Removing the latest one makes the deleted object visible again: ${markers
        .slice(0, 5)
        .map((v) => v.key)
        .join(', ')}`,
    )
  }
  return found
}

export async function resolveIntent(intent: Intent, ctx: ResolveContext): Promise<Resolved> {
  const { driver, bucket } = ctx
  const notes: string[] = []
  const where = `in ${bucket}`

  switch (intent.type) {
    case 'config':
    case 'goal':
    case 'fix': {
      const gov = await driver.getBucketGovernance(bucket)
      const goal = intent.type === 'goal' ? getGoal(intent.goal) : null
      if (intent.type === 'goal' && (!goal || !intent.section)) {
        throw new ChangeError('not_found', `There is no goal "${intent.goal}".`)
      }
      const section = intent.type === 'fix' ? FIX_SECTION[intent.fix] : intent.section!
      if (!canWriteSection(driver, section)) {
        throw new ChangeError(
          'unsupported',
          `${driver.provider} connections cannot change ${section} here.`,
        )
      }
      const before = sectionFrom(gov, section)
      if (intent.type === 'config' && intent.baseVersion !== sectionVersion(section, before)) {
        throw new ChangeError(
          'conflict',
          `The ${section} of "${bucket}" changed after you read it. Reload it and make your change again.`,
        )
      }
      const planned = ctx.planned?.(section)
      if (planned && intent.type === 'config') {
        throw new ChangeError(
          'invalid',
          `An earlier step already changes the ${section} of "${bucket}". Put the complete new ${section} in one step.`,
        )
      }
      const read = <S extends ConfigSection>(s: S) =>
        planned ? (planned.value as ConfigValues[S]) : sectionFrom(gov, s)
      if (section === 'acl') assertStandardAcl(before as string)
      let goalRisks: Risk[] = []
      let reached: StepImpact = {}
      const meet = () => {
        const place = { connection: driver.id, bucket, provider: driver.provider }
        // One part can be impossible because of another goal. The rest is still worth doing.
        const { rule } = goal!
        const uploadsDays = rule.kind === 'cleanup' ? rule.uploadsDays : undefined
        const keeps = uploadsDays
          ? listGoals().find((g) => versionsClash(g, goal!, place))
          : undefined
        const can = keeps ? { ...goal!, rule: { kind: 'cleanup' as const, uploadsDays } } : goal!
        const made = remedy(can, place, section, read(section), gov.versioning !== 'Disabled')
        notes.push(...made.notes)
        if (keeps) {
          notes.push(`No rule for old versions is added, because of the goal "${goalText(keeps)}".`)
        } else if (section === 'lifecycle') {
          const { rules } = made.value as ConfigValues['lifecycle']
          const after = judgeLifecycle(goal!, exceptionsFor(goal!, driver.id, bucket), {
            ...gov,
            lifecycleRules: rules,
          })
          const open = after.problems[0]?.message ?? after.unknown[0]
          if (open) notes.push(`The bucket will still not surely meet this goal. ${open}`)
        }
        goalRisks = made.risks ?? []
        if (rule.kind === 'private') {
          const open = publicNow(goal!, place, gov)
          if (open) reached = { publicNow: true }
          notes.push(
            open
              ? 'Whoever reads this bucket without credentials today loses access, a website too.'
              : 'Nothing that is seen here is public now. Should single objects be public, they no longer are.',
          )
        }
        return { title: ruleText(can.rule), value: made.value }
      }
      const { title, value } =
        intent.type === 'fix'
          ? fixValue(intent, read)
          : intent.type === 'goal'
            ? meet()
            : { title: `Change ${section}`, value: parseSection(section, intent.value, before) }
      if (section === 'lifecycle') {
        try {
          driver.checkLifecycle?.(bucket, (value as ConfigValues['lifecycle']).rules)
        } catch (err) {
          throw new ChangeError('invalid', (err as Error).message)
        }
      }
      if (driver.provider === 'minio') notes.push(...minioNotes(section, value))
      const op = configOp(section, before, value as ConfigValues[typeof section])
      let risks: Risk[] = goalRisks
      if (section === 'lifecycle') {
        const old = (before as ConfigValues['lifecycle']).rules
        const impact = await lifecycleImpact(
          driver,
          bucket,
          (value as ConfigValues['lifecycle']).rules.filter(
            (r) => r.status === 'Enabled' && !old.some((o) => sameJson(o, r)),
          ),
          ctx.signal,
        )
        notes.push(...impact.notes)
        risks = impact.risks
        reached = { ...reached, ...impact.impact }
      }
      return {
        title: `${title} ${where}`,
        op,
        notes,
        risks,
        ...(Object.keys(reached).length > 0 ? { impact: reached } : {}),
        keepsVersions: gov.versioning === 'Enabled',
      }
    }

    case 'delete': {
      const versioned = await keepsVersions(driver, bucket)
      const asked = new Map(
        intent.items.flatMap((i) =>
          i.versionId ? [[`${i.versionId}\0${i.key}`, i] as const] : [],
        ),
      )
      const keys = intent.items.filter((i) => !i.versionId).map((i) => i.key)
      if (asked.size > MAX_ITEMS) throw new ChangeError('invalid', `At most ${MAX_ITEMS} versions.`)
      const exact = await existingVersions(driver, bucket, [...asked.values()], notes, ctx.signal)
      const items: Extract<SingleOp, { kind: 'delete' }>['items'] = exact.map((v) => ({
        key: v.key,
        versionId: v.versionId,
        lastModified: v.lastModified,
        ...(v.isDeleteMarker ? { marker: true as const } : {}),
      }))
      if (keys.length > 0 || asked.size === 0) {
        const found = await presentOnly(driver, bucket, requireKeys(keys), notes)
        items.push(
          ...found.map(({ key, etag, size, lastModified }) => ({ key, etag, size, lastModified })),
        )
      }
      return {
        title: `Delete ${plural(items.length, asked.size > 0 ? 'version' : 'object')} ${where}`,
        op: { kind: 'delete', items, versioned },
        notes,
        keepsVersions: versioned,
      }
    }

    case 'undelete': {
      const keys = requireKeys(intent.keys)
      const items: Array<{ key: string; markerVersionIds: string[] }> = []
      await eachLimit(keys, PARALLEL_READS, async (key) => {
        const own = ctx.ownMarkers?.get(key)
        const found = await markersToRemove(driver, bucket, key, own, ctx.signal)
        if ('markers' in found) items.push({ key, markerVersionIds: found.markers })
        else notes.push(`"${key}" ${found.reason}, so it is left out.`)
      })
      if (items.length === 0) throw new ChangeError('noop', notes[0] ?? 'Nothing to restore.')
      items.sort((a, b) => a.key.localeCompare(b.key))
      return {
        title: `Restore ${plural(items.length, 'deleted object')} ${where}`,
        op: { kind: 'undelete', items },
        notes,
        keepsVersions: true,
      }
    }

    case 'abort_multiparts': {
      const hours = intent.olderThanHours ?? 24
      const cutoff = Date.now() - hours * 3600_000
      const uploads: Array<{ key: string; uploadId: string; initiated?: string }> = []
      let recent = 0
      let cursor: string | undefined
      do {
        const page = await driver.listMultipartUploads(bucket, { cursor })
        for (const u of page.uploads) {
          if (u.initiated && Date.parse(u.initiated) <= cutoff) uploads.push(u)
          else recent++
        }
        cursor = page.truncated ? page.nextCursor : undefined
      } while (cursor && uploads.length < MAX_ITEMS)
      if (recent > 0) {
        notes.push(
          `${plural(recent, 'upload')} started within ${hours} hours (or of unknown age) are kept.`,
        )
      }
      if (cursor) notes.push(`There are more; this change covers the first ${uploads.length}.`)
      if (uploads.length === 0) {
        throw new ChangeError(
          'noop',
          `No unfinished upload is older than ${hours} hours. ${notes.join(' ')}`.trim(),
        )
      }
      return {
        title: `Discard ${plural(uploads.length, 'unfinished upload')} ${where}`,
        op: { kind: 'abort_multiparts', uploads },
        notes,
        keepsVersions: false,
      }
    }

    case 'copy': {
      const destConnectionId = intent.destConnectionId || driver.id
      const dest = ctx.connect(destConnectionId)
      const found = await presentOnly(driver, bucket, requireKeys(intent.keys), notes)
      const pairs = found.map((s) => ({
        src: s,
        destKey: `${asDestDir(intent.destPrefix)}${s.key}`,
      }))
      if (dest.id === driver.id && intent.destBucket === bucket && !asDestDir(intent.destPrefix)) {
        throw new ChangeError('invalid', 'Source and destination are the same.')
      }
      const existing = await statAll(
        dest,
        intent.destBucket,
        pairs.map((p) => p.destKey),
      )
      assertTwoPlaces(
        { driver, bucket },
        { driver: dest, bucket: intent.destBucket },
        pairs.map((p) => [p.src, existing.get(p.destKey)]),
      )
      const items: CopyItem[] = pairs.map(({ src, destKey }) => ({
        key: src.key,
        destKey,
        size: src.size,
        etag: src.etag,
        destEtag: existing.get(destKey) ? (existing.get(destKey)!.etag ?? '') : null,
        destModified: existing.get(destKey)?.lastModified,
        destSize: existing.get(destKey)?.size,
      }))
      return {
        title: `Copy ${plural(items.length, 'object')} from ${bucket} to ${dest.id}/${intent.destBucket}/${asDestDir(intent.destPrefix)}`,
        op: {
          kind: 'copy',
          items,
          destConnectionId: dest.id,
          destBucket: intent.destBucket,
          storageClass: intent.storageClass,
          skipped: 0,
        },
        notes: [...notes, ...copyNotes(driver, dest, intent.storageClass)],
        risks: archiveRisk(dest, intent.storageClass),
        keepsVersions: await keepsVersions(dest, intent.destBucket),
      }
    }

    case 'sync': {
      const dest = ctx.connect(intent.destConnectionId || driver.id)
      const srcPrefix = asDir(intent.prefix)
      const destPrefix = asDestDir(intent.destPrefix)
      const sameBucket =
        intent.destBucket === bucket &&
        (dest.id === driver.id || storeOf(dest.id) === storeOf(driver.id))
      if (sameBucket && (destPrefix.startsWith(srcPrefix) || srcPrefix.startsWith(destPrefix))) {
        throw new ChangeError('invalid', 'Source and destination overlap.')
      }
      const [src, dst] = await Promise.all([
        listAll(driver, bucket, srcPrefix, MAX_LISTING, ctx.signal),
        listAll(dest, intent.destBucket, destPrefix, MAX_LISTING, ctx.signal),
      ])
      if (src.capped || dst.capped) {
        throw new ChangeError(
          'unsupported',
          `The ${src.capped ? 'source' : 'destination'} prefix holds more than ${MAX_LISTING} objects, which is too many to compare. Use a narrower prefix.`,
        )
      }
      if (src.folders > 0) {
        notes.push(`${plural(src.folders, 'empty folder marker')} at the source are not copied.`)
      }
      if (src.objects.length === 0)
        throw new ChangeError('not_found', `No objects under "${srcPrefix}".`)
      const there = new Map(dst.objects.map((o) => [o.key, o]))
      assertTwoPlaces(
        { driver, bucket },
        { driver: dest, bucket: intent.destBucket },
        src.objects.map((o) => [o, there.get(`${destPrefix}${o.key.slice(srcPrefix.length)}`)]),
      )
      const items: CopyItem[] = []
      let skipped = 0
      let assumed = 0
      let more = false
      for (const o of src.objects) {
        const destKey = `${destPrefix}${o.key.slice(srcPrefix.length)}`
        const current = there.get(destKey)
        if (current && looksIdentical(o, current)) {
          skipped++
          if (o.etag?.toLowerCase() !== current.etag?.toLowerCase()) assumed++
        } else if (items.length >= MAX_SYNC_OBJECTS) {
          more = true
          break
        } else {
          items.push({
            key: o.key,
            destKey,
            size: o.size,
            etag: o.etag,
            destEtag: current ? (current.etag ?? '') : null,
            destModified: current?.lastModified,
            destSize: current?.size,
          })
        }
      }
      if (more) {
        notes.push(
          `PARTIAL: this copies the first ${MAX_SYNC_OBJECTS} objects that differ. Run it again afterwards for the rest.`,
        )
      }
      if (assumed > 0) {
        notes.push(
          `${assumed} of the up-to-date objects were compared by size and date only, because their checksums cannot be compared.`,
        )
      }
      if (items.length === 0) {
        throw new ChangeError(
          'noop',
          `All ${skipped} listed objects are already up to date. ${notes.join(' ')}`.trim(),
        )
      }
      const replaced = items.filter((i) => i.destEtag !== null).length
      notes.push(
        `${items.length - replaced} new, ${replaced} replaced, ${skipped} already up to date. Nothing is deleted at the destination.`,
      )
      return {
        title: `Sync ${bucket}/${srcPrefix} to ${dest.id}/${intent.destBucket}/${destPrefix}`,
        op: {
          kind: 'copy',
          items,
          destConnectionId: dest.id,
          destBucket: intent.destBucket,
          storageClass: intent.storageClass,
          skipped,
        },
        notes: [...notes, ...copyNotes(driver, dest, intent.storageClass)],
        risks: archiveRisk(dest, intent.storageClass),
        keepsVersions: await keepsVersions(dest, intent.destBucket),
      }
    }

    case 'storage_class': {
      const storageClass = intent.storageClass.trim()
      if (!storageClass) throw new ChangeError('invalid', 'storageClass is required.')
      const found = await presentOnly(driver, bucket, requireKeys(intent.keys), notes)
      const items = found
        .filter((s) => (s.storageClass || 'STANDARD').toUpperCase() !== storageClass.toUpperCase())
        .map((s) => ({ key: s.key, etag: s.etag, size: s.size }))
      if (items.length === 0)
        throw new ChangeError('noop', `These objects are already ${storageClass}.`)
      const versioned = await keepsVersions(driver, bucket)
      if (versioned)
        notes.push('The bucket keeps versions, so the old copies stay and are billed too.')
      return {
        title: `Move ${plural(items.length, 'object')} to ${storageClass} ${where}`,
        op: { kind: 'storage_class', items, storageClass },
        notes,
        risks: archiveRisk(driver, storageClass),
        keepsVersions: versioned,
      }
    }

    case 'tags': {
      const stat = await driver.statObject(bucket, intent.key)
      if (stat.tagsUnreadable) {
        throw new ChangeError(
          'unreadable',
          `The current tags of "${intent.key}" could not be read, and writing tags replaces all of them.`,
        )
      }
      if (intent.baseTags && !sameJson(intent.baseTags, stat.tags)) {
        throw new ChangeError(
          'conflict',
          `The tags of "${intent.key}" changed after you read them.`,
        )
      }
      if (sameJson(stat.tags, intent.tags))
        throw new ChangeError('noop', 'The tags are already set.')
      return {
        title: `Change tags of ${intent.key} ${where}`,
        op: { kind: 'tags', key: intent.key, before: stat.tags, after: intent.tags },
        notes,
        keepsVersions: false,
      }
    }

    case 'folder': {
      const prefix = intent.prefix
      const segments = prefix.slice(0, -1).split('/')
      const bad =
        !prefix.endsWith('/') ||
        segments.some((s) => !s || s === '.' || s === '..') ||
        /[\\\p{Cc}]/u.test(prefix)
      if (bad) {
        throw new ChangeError(
          'invalid',
          'A folder name must end with "/", and cannot contain empty, "." or ".." parts, backslashes or control characters.',
        )
      }
      if (await statOrNull(driver, bucket, prefix)) {
        throw new ChangeError('noop', `Folder "${prefix}" already exists.`)
      }
      return {
        title: `Create folder ${prefix} ${where}`,
        op: { kind: 'folder', prefix },
        notes,
        keepsVersions: false,
      }
    }

    case 'create_bucket': {
      const valid =
        /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) &&
        !/\.\.|\.-|-\./.test(bucket) &&
        !/^\d{1,3}(\.\d{1,3}){3}$/.test(bucket)
      if (!valid) {
        throw new ChangeError(
          'invalid',
          'A bucket name is 3-63 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit.',
        )
      }
      if (!driver.createBucket) {
        throw new ChangeError(
          'unsupported',
          `${driver.provider} connections cannot create buckets here.`,
        )
      }
      // us-east-1 answers a repeated CreateBucket with success and resets the bucket's ACL.
      await assertNoSuchBucket(driver, bucket)
      return {
        title: `Create bucket ${bucket} on ${driver.id}`,
        op: { kind: 'create_bucket' },
        notes,
        keepsVersions: false,
      }
    }

    case 'share': {
      const method = intent.method ?? 'GET'
      const expiresInSec = Math.trunc(intent.expiresInSec)
      if (!(expiresInSec >= 60 && expiresInSec <= 604_800)) {
        throw new ChangeError('invalid', 'A link can last from 60 seconds to 7 days.')
      }
      if (method === 'GET' && !(await statOrNull(driver, bucket, intent.key))) {
        throw new ChangeError('not_found', `"${intent.key}" does not exist.`)
      }
      notes.push(
        'Anyone who has the link can use it until it expires. It cannot be listed or revoked here.',
      )
      if (driver.id !== 'sandbox' && resolveStorageProfile(driver.id).sessionToken) {
        notes.push(
          'This connection uses temporary credentials. The link stops working when they expire, even if that is sooner.',
        )
      }
      return {
        title: `Create a ${method === 'GET' ? 'download' : 'upload'} link for ${intent.key} ${where}`,
        op: { kind: 'share', key: intent.key, expiresInSec, method },
        notes,
        keepsVersions: false,
      }
    }

    case 'put': {
      if (!intent.key) throw new ChangeError('invalid', 'An object key is required.')
      const stat = await statOrNull(driver, bucket, intent.key)
      const editing = intent.baseEtag !== undefined
      if (editing && (!stat || stat.etag !== intent.baseEtag)) {
        throw new ChangeError(
          'conflict',
          stat
            ? `"${intent.key}" was changed by someone else after you opened it.`
            : `"${intent.key}" was deleted after you opened it.`,
        )
      }
      if (editing && stat?.tagsUnreadable) {
        throw new ChangeError(
          'unreadable',
          `The tags of "${intent.key}" could not be read, so saving would drop them.`,
        )
      }
      return {
        title: `${editing ? 'Save' : 'Upload'} ${intent.key} ${where}`,
        op: {
          kind: 'put',
          key: intent.key,
          size: intent.size,
          contentType: intent.contentType,
          storageClass: intent.storageClass,
          destEtag: stat ? (stat.etag ?? '') : null,
          destModified: stat?.lastModified,
          destSize: stat?.size,
          preserve: editing,
        },
        notes,
        risks: archiveRisk(driver, intent.storageClass),
        keepsVersions: stat ? await keepsVersions(driver, bucket) : false,
      }
    }
  }
}

export function describeError(err: unknown): string {
  const kind = classifyStorageError(err)
  const message = err instanceof Error ? err.message : String(err)
  return kind === 'forbidden' ? `Access denied: ${message}` : message
}
