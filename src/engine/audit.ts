/**
 * The one bucket audit, used by the CLI, the web app, the agent and MCP. It reads only through the
 * StorageDriver interface and needs no AI key.
 *
 * A bucket or section that could not be read is reported as such: "we did not look" must never read
 * as "healthy".
 */
import { createHash } from 'node:crypto'
import type { FixId } from '../change/types.js'
import { SandboxStorageDriver } from '../drivers/sandbox.js'
import type {
  BucketGovernance,
  CloudProvider,
  LifecycleRuleView,
  ObjectEntry,
  ObjectVersion,
  PublicAccessBlockConfig,
  StorageDriver,
} from '../drivers/types.js'
import { APP_VERSION } from '../generated/assets.js'
import { covers, exceptionsFor, ruleText } from '../goals/scope.js'
import { dismissals, listGoals, placeOf } from '../goals/store.js'
import type { GoalRule } from '../goals/types.js'
import { minimumBillableBytes } from '../storage/cost.js'
import { normalizePolicyStatements, publicStatements } from '../storage/policy-eval.js'

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'info'

export interface AuditFinding {
  bucket: string
  severity: FindingSeverity
  category: 'security' | 'cost' | 'lakehouse' | 'reliability'
  code: string
  title: string
  detail: string
  remediation: string
  /** Set only when this driver can write the section the fix changes. */
  fix?: FixId
  /** A goal of this person is about the same thing, so it is judged there. */
  goal?: string
  /** The person does not want to be told again. It is not counted. */
  dismissed?: boolean
  /** Set when it rests on the listed objects, not on a setting. `detail` says on which ones. */
  basis?: 'objects'
}

export interface AuditedBucket {
  bucket: string
  /** `partial`: some sections or samples could not be read. `failed`: nothing could. */
  status: 'scanned' | 'partial' | 'failed'
  error?: string
  /** Governance sections, plus `objects` / `versions` when a sample could not be listed. */
  unreadable: string[]
  /** Settings this provider does not have or does not report. Neither unread nor safe. */
  unsupported: string[]
  /** Objects looked at, in key order from the start of the bucket. Not a random sample. */
  sampledObjects: number
  sampledBytes: number
  smallUnder128KiB: number
  /** The bucket holds more objects than were sampled. */
  sampleTruncated: boolean
  versioning: string
  encryption: string
  ownership: string
  incompleteMultiparts: number
  incompleteMultipartsTruncated: boolean
  lifecycleRulesCount: number
  findings: AuditFinding[]
}

export interface AuditReport {
  generatedAt: string
  version: string
  /** Built-in sample data, not the user's cloud. */
  demo?: boolean
  profile: string
  provider: CloudProvider
  region: string
  bucketsTotal: number
  /** Buckets where at least something could be read. */
  bucketsScanned: number
  /** Buckets that hold more objects than were looked at. Independent of `complete`. */
  bucketsSampled: number
  /** Every setting of every bucket was read. Says nothing about how many objects were looked at. */
  complete: boolean
  incompleteReasons: string[]
  summary: Record<FindingSeverity, number>
  buckets: AuditedBucket[]
}

export interface AuditOptions {
  bucket?: string
  /** No bucket is started after this. The report says how many were not checked. */
  timeLimitMs?: number
  /** Objects sampled per bucket, default 1000. */
  sampleObjects?: number
  signal?: AbortSignal
}

const KIB = 1024
const DAY_MS = 86_400_000
const VERSION_SAMPLE = 500
const CONCURRENCY = 6

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

export function formatBytes(bytes: number): string {
  if (bytes < KIB) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  const i = Math.min(units.length, Math.floor(Math.log(bytes) / Math.log(KIB)))
  return `${(bytes / KIB ** i).toFixed(1)} ${units[i - 1]}`
}

/** True when the rule has no prefix, tag or size filter we know of. */
function coversWholeBucket(rule: LifecycleRuleView): boolean {
  if (rule.prefix || rule.minObjectSizeBytes) return false
  // Tag and maximum-size filters exist only in the provider's own form of the rule.
  return !/"(tags?|and|not|objectsizelessthan)":/i.test(JSON.stringify(rule.raw ?? {}))
}

/** How far the enabled rules with this action reach. */
function ruleCoverage(
  rules: LifecycleRuleView[],
  action: 'abortIncompleteMultipartDays' | 'noncurrentExpirationDays',
): 'all' | 'some' | 'none' {
  const active = rules.filter((r) => r.status === 'Enabled' && r[action])
  return active.some(coversWholeBucket) ? 'all' : active.length ? 'some' : 'none'
}

interface BucketFacts {
  driver: StorageDriver
  gov: BucketGovernance
  /** Not read, so nothing can be said about it. */
  unreadable: Set<string>
  /** The provider has no such setting to read. */
  unsupported: Set<string>
  objects: ObjectEntry[]
  objectsTruncated: boolean
  versions: ObjectVersion[]
  versionsTruncated: boolean
}

type Draft = Omit<AuditFinding, 'bucket'>

function securityFindings({ driver, gov, unreadable, unsupported }: BucketFacts): Draft[] {
  const out: Draft[] = []
  const isAws = driver.provider === 'aws' || driver.provider === 'sandbox'
  const readable = (section: string) => !unreadable.has(section) && !unsupported.has(section)
  const bpa = gov.publicAccessBlock
  const account = gov.accountPublicAccessBlock
  const accountNote =
    account === undefined
      ? ' Account-level Block Public Access is not visible to this audit; if it is on, it still protects the bucket.'
      : ''
  /** S3 applies what is on for the bucket or for its account. */
  const on = (flag: keyof PublicAccessBlockConfig) => Boolean(bpa?.[flag] || account?.[flag])

  if (isAws && readable('publicAccessBlock')) {
    // AWS returns "not configured" when all four flags are off.
    const flags = [
      'blockPublicAcls',
      'ignorePublicAcls',
      'blockPublicPolicy',
      'restrictPublicBuckets',
    ] as const
    const off = flags.filter((flag) => !on(flag))
    if (off.length === 0 && flags.some((flag) => !bpa?.[flag])) {
      out.push({
        severity: 'info',
        category: 'security',
        code: 'BPA_FROM_ACCOUNT',
        title: 'Block Public Access of the AWS account protects this bucket',
        detail:
          'The bucket does not have all four protections itself, but those of the account apply to it. It could become public if they are turned off for the account.',
        remediation: 'Nothing to do while the setting of the account stays on.',
      })
    }
    if (off.length > 0) {
      out.push({
        severity: 'critical',
        category: 'security',
        code: bpa ? 'BPA_INCOMPLETE' : 'BPA_MISSING',
        title: bpa
          ? `Block Public Access is partly off (${off.join(', ')})`
          : 'Bucket has no Block Public Access configuration',
        detail: `${off.length} of 4 bucket-level protections are off, so a public ACL or policy can take effect.${accountNote}`,
        remediation: 'Turn on all four flags, unless this bucket is public on purpose.',
        ...(driver.putBucketPublicAccessBlock ? { fix: 'enable_bpa' } : {}),
      })
    }
  }

  const missing = out.find((f) => f.code === 'BPA_MISSING' || f.code === 'BPA_INCOMPLETE')
  if (missing && readable('policy') && readable('acl')) {
    const open =
      (!on('restrictPublicBuckets') && publicStatements(gov.policy).length > 0) ||
      (!on('ignorePublicAcls') &&
        (/public|authenticated-read/i.test(gov.acl ?? '') || gov.acl === 'custom'))
    // Nothing is public now. It only could become so, and a goal says the same of this bucket.
    if (!open) missing.severity = 'medium'
  }

  if (driver.provider === 'r2') {
    out.push({
      severity: 'info',
      category: 'security',
      code: 'PUBLIC_ACCESS_NOT_VISIBLE',
      title: 'Public access of R2 buckets is not visible to this audit',
      detail: 'The R2 S3 API does not report r2.dev access or public custom domains.',
      remediation: "Check the bucket's public access settings in the Cloudflare dashboard.",
    })
  }

  /** Nothing in the bucket is public while this is on, whatever its ACL and policy say. */
  const shut = gov.publicBlocked === true
  if (readable('acl') && gov.acl && /public-read|authenticated-read/i.test(gov.acl)) {
    const ignored = (isAws && on('ignorePublicAcls')) || shut
    out.push(
      ignored
        ? {
            severity: 'info',
            category: 'security',
            code: 'PUBLIC_ACL_IGNORED',
            title: `Bucket ACL is ${gov.acl}, but it has no effect`,
            detail:
              'Block Public Access makes the provider ignore public ACLs. It would work again if that is turned off.',
            remediation: 'Set the bucket ACL to private.',
          }
        : {
            severity: /write/i.test(gov.acl) ? 'critical' : 'high',
            category: 'security',
            code: 'PUBLIC_BUCKET_ACL',
            title: `Bucket ACL is ${gov.acl}`,
            detail: 'The ACL gives access to people outside this account.',
            remediation:
              'Set the bucket ACL to private and share objects through a CDN or signed URLs.',
          },
    )
  }

  if (readable('acl') && gov.acl === 'custom') {
    out.push({
      severity: 'medium',
      category: 'security',
      code: 'CUSTOM_BUCKET_ACL',
      title: 'Bucket ACL grants access to other accounts or groups',
      detail:
        'The ACL holds grants beyond the owner that match none of the standard ACLs. This audit does not list them.',
      remediation:
        'Check who is named in the bucket ACL. Set it to private and use a bucket policy if they still need access.',
    })
  }

  if (readable('policy')) {
    for (const st of publicStatements(gov.policy)) {
      const read = (name: string) => Object.entries(st).find(([k]) => k.toLowerCase() === name)?.[1]
      if (shut || (isAws && on('restrictPublicBuckets'))) {
        out.push({
          severity: 'info',
          category: 'security',
          code: 'PUBLIC_POLICY_BLOCKED',
          title: `Policy statement ${String(read('sid') || '(no Sid)')} allows everyone, but it has no effect`,
          detail:
            'Block Public Access keeps everyone outside this account out. The statement would work again if that is turned off.',
          remediation: 'Remove the statement if nobody outside the account needs it.',
          ...(driver.putBucketPolicy ? { fix: 'remove_public_policy' as const } : {}),
        })
        continue
      }
      out.push({
        severity: 'critical',
        category: 'security',
        code: 'PUBLIC_BUCKET_POLICY',
        title: `Policy statement ${String(read('sid') || '(no Sid)')} allows everyone`,
        detail: `${read('notprincipal') !== undefined ? 'Allow with NotPrincipal' : 'A wildcard principal'} is allowed ${JSON.stringify(read('action') ?? { NotAction: read('notaction') })} and no Condition limits it to a fixed identity, network or narrow IP range.`,
        remediation:
          'Name the principals that need access, or add a Condition with a fixed organization, account, VPC or IP range.',
        ...(driver.putBucketPolicy ? { fix: 'remove_public_policy' } : {}),
      })
    }
  }

  if (readable('encryption') && (!gov.encryption || gov.encryption === 'None')) {
    // The clouds encrypt with keys of their own. A server at home needs somebody to set that up.
    const ownServer = driver.provider === 'minio' || driver.provider === 's3-compatible'
    out.push({
      severity: ownServer ? 'info' : 'high',
      category: 'security',
      code: 'NO_DEFAULT_ENCRYPTION',
      title: 'No default server-side encryption',
      detail: 'The bucket has no default encryption rule.',
      remediation: driver.lacksKms
        ? 'This server said that it has no keys to encrypt with. Set up a KMS for the server first.'
        : 'Turn on default encryption with provider-managed keys or KMS.',
      ...(driver.putBucketEncryption && !driver.lacksKms ? { fix: 'enable_encryption' } : {}),
    })
  }

  // Without OwnershipControls an AWS bucket behaves as ObjectWriter. Other clouds have no such setting.
  if (
    readable('ownership') &&
    (gov.ownership === 'ObjectWriter' || (driver.provider === 'aws' && !gov.ownership))
  ) {
    out.push({
      severity: 'high',
      category: 'security',
      code: 'OBJECT_WRITER_OWNERSHIP',
      title: 'Uploaders keep ownership of their objects (ObjectWriter)',
      detail:
        'Objects uploaded by another account without the bucket-owner-full-control ACL belong to that account, and the bucket policy cannot grant access to them.',
      remediation: 'Switch to BucketOwnerEnforced once nothing depends on ACLs.',
    })
  }

  if (readable('cors')) {
    for (const rule of gov.corsRules) {
      const writes = rule.allowedMethods.filter((m) => /^(PUT|POST|DELETE)$/i.test(m))
      const anySite = rule.allowedOrigins.some((o) => /^(https?:\/\/)?\*$/.test(o.trim()))
      if (!anySite || writes.length === 0) continue
      out.push({
        severity: 'high',
        category: 'security',
        code: 'CORS_WILDCARD_WRITE',
        title: `CORS lets any website send ${writes.join(', ')}`,
        detail:
          'Requests still need valid credentials or a signed URL, but any origin may send them.',
        remediation: 'List your own web origins instead of "*".',
      })
    }
  }

  if (driver.provider === 'oss' && readable('referer') && !gov.referer?.referers.length) {
    out.push({
      severity: 'info',
      category: 'security',
      code: 'OSS_NO_REFERER',
      title: 'No referer allowlist (hotlink protection)',
      detail: 'This only matters when the bucket serves files to web pages directly.',
      remediation: 'Set a referer allowlist if the bucket serves public media.',
    })
  }
  return out
}

function lifecycleFindings(facts: BucketFacts, now: number): Draft[] {
  const { driver, gov, unreadable, unsupported, versions, versionsTruncated } = facts
  const out: Draft[] = []
  const readable = (section: string) => !unreadable.has(section) && !unsupported.has(section)
  const lifecycleReadable = readable('lifecycle')
  const canFix = lifecycleReadable && Boolean(driver.putBucketLifecycle)
  const rules = lifecycleReadable ? gov.lifecycleRules : []

  // Hint only. By default AWS does not move objects under 128 KiB, and Tencent never moves objects
  // under 64 KiB, so there is nothing to warn about there.
  const awsMovesSmall =
    driver.provider === 'aws' || driver.provider === 'sandbox'
      ? gov.lifecycleTransitionMinSize === 'varies_by_storage_class'
      : false
  for (const r of rules) {
    if (r.status !== 'Enabled') continue
    const min = r.minObjectSizeBytes ?? 0
    // With varies_by_storage_class small objects go only to the two archive classes, unless the
    // rule sets its own size filter.
    const affected = (r.transitions ?? []).filter((t) => {
      if (driver.provider === 'oss') {
        return min < minimumBillableBytes('oss', t.storageClass)
      }
      if (!awsMovesSmall || min >= 128 * KIB) return false
      return (
        /^(GLACIER|DEEP_ARCHIVE)$/i.test(t.storageClass) ||
        (r.minObjectSizeBytes !== undefined && minimumBillableBytes('aws', t.storageClass) > 0)
      )
    })
    if (affected.length === 0) continue
    const classes = affected.map((t) => t.storageClass).join(', ')
    out.push({
      severity: 'info',
      category: 'cost',
      code: 'LIFECYCLE_128KIB_TRAP',
      title: `Lifecycle rule "${r.id}" may move small objects to ${classes}`,
      detail:
        driver.provider === 'oss'
          ? 'OSS bills objects under 64 KiB as 64 KiB in these classes, plus a request fee per transition.'
          : 'Small objects can cost more after the move: 128 KiB minimum billing in IA classes, 40 KiB of added metadata in archive classes, and a request fee per transition.',
      remediation:
        'If the prefix holds many small files, add a separate transition rule with a minimum size. Do not add the size filter to a rule that also expires objects, or small objects will stop expiring.',
    })
  }

  if (readable('multiparts')) {
    const uploads = gov.incompleteMultiparts
    const count = `${uploads.length}${gov.incompleteMultipartsTruncated ? '+' : ''}`
    // An upload without a start time counts as old: we cannot show that it is in progress.
    const old = uploads.filter((u) => !(now - Date.parse(u.initiated ?? '') < DAY_MS))
    const coverage = lifecycleReadable
      ? ruleCoverage(rules, 'abortIncompleteMultipartDays')
      : undefined
    // MinIO aborts them by a setting of the server and refuses a rule for it.
    const serverAborts = driver.provider === 'minio'
    const fix: Pick<Draft, 'fix'> =
      canFix && coverage !== 'all' && !serverAborts ? { fix: 'add_abort_multipart_rule' } : {}
    if (old.length > 0) {
      out.push({
        severity: 'high',
        category: 'cost',
        code: 'INCOMPLETE_MULTIPARTS',
        title: `${old.length} unfinished multipart ${old.length === 1 ? 'upload' : 'uploads'} older than a day`,
        detail: `${count} unfinished uploads were listed. Their parts are billed as storage and do not show in normal listings; their size was not measured.`,
        remediation:
          coverage === 'all'
            ? 'An abort rule exists. Abort what it does not reach yet.'
            : serverAborts
              ? 'Abort old uploads. MinIO aborts them itself after the time in stale_uploads_expiry.'
              : 'Abort old uploads and add a lifecycle rule that aborts them after 7 days.',
        ...fix,
      })
    } else if (!serverAborts && (coverage === 'none' || coverage === 'some')) {
      out.push({
        severity: coverage === 'none' ? 'medium' : 'info',
        category: 'cost',
        code: 'NO_ABORT_MPU_RULE',
        title:
          coverage === 'none'
            ? 'No lifecycle rule aborts unfinished multipart uploads'
            : 'The multipart abort rule covers only part of the bucket',
        detail: 'Parts of failed uploads stay billed until someone aborts them.',
        remediation: 'Add a lifecycle rule that aborts unfinished uploads after 7 days.',
        ...fix,
      })
    }
  }

  if (readable('versioning') && gov.versioning !== 'Disabled') {
    const noncurrent = versions.filter((v) => !v.isLatest && !v.isDeleteMarker)
    const markers = versions.filter((v) => v.isDeleteMarker).length
    const coverage = lifecycleReadable ? ruleCoverage(rules, 'noncurrentExpirationDays') : undefined
    const sample = unreadable.has('versions')
      ? 'Existing versions could not be listed.'
      : `${versionsTruncated ? `The first ${versions.length} entries (not the whole bucket)` : `All ${versions.length} entries`} hold ${plural(noncurrent.length, 'noncurrent version')} (${formatBytes(noncurrent.reduce((s, v) => s + v.size, 0))}) and ${plural(markers, 'delete marker')}.`
    if (
      (coverage === 'none' || coverage === 'some') &&
      (gov.versioning === 'Enabled' || noncurrent.length > 0)
    ) {
      out.push({
        severity: coverage === 'none' ? 'medium' : 'info',
        category: 'cost',
        code: 'VERSIONING_NO_EXPIRE',
        title:
          coverage === 'none'
            ? 'Old object versions are kept forever'
            : 'Old object versions expire in only part of the bucket',
        detail: `Versioning is ${gov.versioning} and every overwritten or deleted version is billed. ${sample}`,
        remediation:
          'If your retention rules allow it, expire noncurrent versions after a period such as 90 days. Expired versions cannot be recovered.',
        ...(canFix ? { fix: 'add_noncurrent_expiration_rule' } : {}),
      })
    } else if (
      noncurrent.length + markers >= 10 &&
      (noncurrent.length + markers) * 2 >= versions.length
    ) {
      out.push({
        severity: 'medium',
        category: 'cost',
        code: 'VERSIONING_NONCURRENT_BLOAT',
        title: 'Most listed entries are old versions or delete markers',
        detail: `They do not show in normal listings. ${sample}`,
        remediation: 'Check that the noncurrent expiration period is as short as you need.',
        basis: 'objects',
      })
    }
  }
  return out
}

function sampleFindings({ driver, objects, objectsTruncated }: BucketFacts): Draft[] {
  const out: Draft[] = []
  const scope = objectsTruncated
    ? `the first ${objects.length} objects by key (a sample, not the whole bucket)`
    : `the whole bucket (${plural(objects.length, 'object')})`

  const small = objects.filter(
    (o) => !o.isFolder && o.size < minimumBillableBytes(driver.provider, o.storageClass),
  )
  if (small.length > 0) {
    const actual = small.reduce((s, o) => s + o.size, 0)
    const billed = small.reduce(
      (s, o) => s + minimumBillableBytes(driver.provider, o.storageClass),
      0,
    )
    out.push({
      severity: 'high',
      category: 'cost',
      code: 'ACTIVE_SMALL_FILES_IN_IA',
      title: `${plural(small.length, 'small object')} billed above actual size in cold storage classes`,
      detail: `In ${scope}, these hold ${formatBytes(actual)} but are billed as ${formatBytes(billed)} because of the minimum billable size.`,
      remediation: 'Keep small files in the standard class, or combine them into larger files.',
      basis: 'objects',
    })
  }

  const formats = new Set<string>()
  for (const { key } of objects) {
    if (key.includes('_delta_log/')) formats.add('Delta Lake')
    if (/(^|\/)metadata\/[^/]*\.metadata\.json$/.test(key)) formats.add('Apache Iceberg')
    if (key.includes('.hoodie/')) formats.add('Apache Hudi')
    if (key.includes('.lance/_versions/')) formats.add('Lance')
  }
  if (formats.size > 0) {
    out.push({
      severity: 'info',
      category: 'lakehouse',
      code: 'LAKEHOUSE_TABLE_DETECTED',
      title: `Table data found (${[...formats].join(', ')})`,
      detail: `Seen in ${scope}. Files under a table prefix may be referenced by table metadata. Deleting them directly can break the table.`,
      remediation: "Clean up with the table engine's own compaction and expiration commands.",
      basis: 'objects',
    })
  }
  return out
}

async function sampleObjects(driver: StorageDriver, bucket: string, limit: number) {
  const objects: ObjectEntry[] = []
  let cursor: string | undefined
  do {
    const page = await driver.listObjects(bucket, {
      delimiter: '',
      maxKeys: Math.min(1000, limit - objects.length),
      cursor,
    })
    objects.push(...page.objects)
    cursor = page.truncated ? page.nextCursor : undefined
    if (page.truncated && (!cursor || objects.length >= limit)) return { objects, truncated: true }
  } while (cursor)
  return { objects, truncated: false }
}

function failedBucket(bucket: string, err: unknown): AuditedBucket {
  const error = messageOf(err)
  return {
    bucket,
    status: 'failed',
    error,
    unreadable: [],
    unsupported: [],
    sampledObjects: 0,
    sampledBytes: 0,
    smallUnder128KiB: 0,
    sampleTruncated: false,
    versioning: 'Unknown',
    encryption: 'Unknown',
    ownership: 'Unknown',
    incompleteMultiparts: 0,
    incompleteMultipartsTruncated: false,
    lifecycleRulesCount: 0,
    findings: [
      {
        bucket,
        severity: 'medium',
        category: 'reliability',
        code: 'AUDIT_COVERAGE_INCOMPLETE',
        title: 'Bucket could not be read',
        detail: `Nothing was checked: ${error}`,
        remediation: 'Check the region, endpoint and read permissions, then run the audit again.',
      },
    ],
  }
}

async function auditBucket(
  driver: StorageDriver,
  bucket: string,
  sampleLimit: number,
): Promise<AuditedBucket> {
  const [gov, sampled] = await Promise.all([
    driver.getBucketGovernance(bucket),
    sampleObjects(driver, bucket, sampleLimit).catch(() => undefined),
  ])
  const unreadable = new Set<string>(gov.unreadableSections ?? [])
  const unsupported = new Set<string>(gov.unsupportedSections ?? [])
  if (gov.versioning === 'Unknown') unreadable.add('versioning')
  if (gov.encryption === 'Unknown') unreadable.add('encryption')
  // OSS and COS buckets always have an ACL, so a missing one was not read.
  if ((driver.provider === 'oss' || driver.provider === 'cos') && !gov.acl) unreadable.add('acl')
  if (gov.policy && normalizePolicyStatements(gov.policy).length === 0) unreadable.add('policy')
  for (const section of unsupported) unreadable.delete(section)

  const sample = sampled ?? { objects: [], truncated: false }
  if (!sampled) unreadable.add('objects')

  let versionPage: { versions: ObjectVersion[]; truncated: boolean } = {
    versions: [],
    truncated: false,
  }
  if (gov.versioning === 'Enabled' || gov.versioning === 'Suspended') {
    try {
      versionPage = await driver.listObjectVersions(bucket, { maxKeys: VERSION_SAMPLE })
    } catch {
      unreadable.add('versions')
    }
  }

  const facts: BucketFacts = {
    driver,
    gov,
    unreadable,
    unsupported,
    objects: sample.objects,
    objectsTruncated: sample.truncated,
    versions: versionPage.versions,
    versionsTruncated: versionPage.truncated,
  }
  const drafts = [
    ...securityFindings(facts),
    ...lifecycleFindings(facts, Date.now()),
    ...sampleFindings(facts),
  ]
  if (unreadable.size > 0) {
    drafts.unshift({
      severity: 'medium',
      category: 'reliability',
      code: 'AUDIT_COVERAGE_INCOMPLETE',
      title: `Not checked: ${[...unreadable].join(', ')}`,
      detail: 'These could not be read, so the checks that need them were skipped.',
      remediation:
        'The settings of the bucket show why each one could not be read. If a permission is missing, grant it and run the audit again.',
    })
  }

  const shown = (section: string, value: string) =>
    unsupported.has(section) ? 'Not supported' : unreadable.has(section) ? 'Unknown' : value
  return {
    bucket,
    status: unreadable.size > 0 ? 'partial' : 'scanned',
    unreadable: [...unreadable],
    unsupported: [...unsupported],
    sampledObjects: sample.objects.length,
    sampledBytes: sample.objects.reduce((s, o) => s + o.size, 0),
    smallUnder128KiB: sample.objects.filter((o) => !o.isFolder && o.size < 128 * KIB).length,
    sampleTruncated: sample.truncated,
    versioning: shown('versioning', gov.versioning),
    encryption: shown('encryption', gov.encryption || 'None'),
    ownership: shown('ownership', gov.ownership || gov.acl || 'Not set'),
    incompleteMultiparts: gov.incompleteMultiparts.length,
    incompleteMultipartsTruncated: Boolean(gov.incompleteMultipartsTruncated),
    lifecycleRulesCount: gov.lifecycleRules.length,
    findings: drafts.map((d) => ({ bucket, ...d })),
  }
}

/** The findings that say the same as a goal of this kind. */
function goalKindOf(code: string): (rule: GoalRule) => boolean {
  if (/^(BPA_|PUBLIC_)/.test(code)) return (r) => r.kind === 'private'
  if (code === 'INCOMPLETE_MULTIPARTS' || code === 'NO_ABORT_MPU_RULE') {
    return (r) => r.kind === 'cleanup' && Boolean(r.uploadsDays)
  }
  if (code === 'VERSIONING_NO_EXPIRE') {
    return (r) => r.kind === 'cleanup' && Boolean(r.oldVersionsDays)
  }
  return () => false
}

function markFindings(driver: StorageDriver, buckets: AuditedBucket[]): void {
  const goals = listGoals().filter((g) => g.scope.prefixes.length === 0)
  const hidden = dismissals(placeOf(driver.id))
  for (const b of buckets) {
    for (const f of b.findings) {
      const same = goalKindOf(f.code)
      const goal = goals.find(
        (g) =>
          same(g.rule) &&
          covers(g, driver.id, b.bucket) &&
          !exceptionsFor(g, driver.id, b.bucket).some((e) => !e.prefix),
      )
      if (goal) f.goal = ruleText(goal.rule)
      if (hidden.has(`${b.bucket}\0${f.code}`)) f.dismissed = true
    }
  }
}

export async function runAudit(
  driver: StorageDriver,
  opts: AuditOptions = {},
): Promise<AuditReport> {
  const reasons: string[] = []
  let names: string[]
  if (opts.bucket) {
    names = [opts.bucket]
  } else {
    try {
      names = (await driver.listBuckets()).map((b) => b.name)
    } catch (err) {
      if (!driver.defaultBucket) throw err
      names = [driver.defaultBucket]
      reasons.push(
        `Buckets could not be listed (${messageOf(err)}); only "${driver.defaultBucket}" was checked.`,
      )
    }
    if (names.length === 0)
      reasons.push('The provider returned no buckets, so nothing was checked.')
  }

  const until = Date.now() + (opts.timeLimitMs ?? Infinity)
  const sampleLimit = Math.max(1, opts.sampleObjects ?? 1000)

  const buckets: AuditedBucket[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, names.length) }, async () => {
      while (next < names.length && (next === 0 || Date.now() < until)) {
        opts.signal?.throwIfAborted()
        const i = next++
        const name = names[i]!
        buckets[i] = await auditBucket(driver, name, sampleLimit).catch((err) =>
          failedBucket(name, err),
        )
      }
    }),
  )
  opts.signal?.throwIfAborted()
  if (buckets.length < names.length) {
    reasons.push(
      `Only ${buckets.length} of ${names.length} buckets were checked, because the time ran out.`,
    )
  }

  for (const b of buckets) {
    if (b.status === 'failed') reasons.push(`${b.bucket}: could not be read (${b.error}).`)
    if (b.status === 'partial')
      reasons.push(`${b.bucket}: not checked: ${b.unreadable.join(', ')}.`)
  }

  markFindings(driver, buckets)
  const summary: AuditReport['summary'] = { critical: 0, high: 0, medium: 0, info: 0 }
  for (const f of buckets.flatMap((b) => b.findings)) if (!f.dismissed) summary[f.severity]++
  const complete = reasons.length === 0
  return {
    generatedAt: new Date().toISOString(),
    version: APP_VERSION,
    profile: driver.id,
    provider: driver.provider,
    region: driver.region,
    bucketsTotal: names.length,
    bucketsScanned: buckets.filter((b) => b.status !== 'failed').length,
    bucketsSampled: buckets.filter((b) => b.sampleTruncated).length,
    complete,
    incompleteReasons: reasons,
    summary,
    buckets,
  }
}

/** The audit of the built-in sandbox, for people without credentials. */
export async function runDemoAudit(): Promise<AuditReport> {
  return { ...(await runAudit(new SandboxStorageDriver())), demo: true }
}

export const FAIL_ON_LEVELS = ['critical', 'high', 'medium'] as const
export type FailOnLevel = (typeof FAIL_ON_LEVELS)[number]

/** Throws on anything else, so a typo in `--fail-on` cannot switch the CI gate off. */
export function parseFailOn(value: string): FailOnLevel {
  const level = FAIL_ON_LEVELS.find((l) => l === value.trim().toLowerCase())
  if (!level) throw new Error(`--fail-on must be one of: ${FAIL_ON_LEVELS.join(', ')}`)
  return level
}

/**
 * Exit status for `--fail-on`: 2 = findings at or above the level, 3 = some settings were not read,
 * 0 = every setting was read and passed. 0 does not mean that every object was looked at.
 */
export function auditExitCode(report: AuditReport, failOn: FailOnLevel): 0 | 2 | 3 {
  const counted = FAIL_ON_LEVELS.slice(0, FAIL_ON_LEVELS.indexOf(failOn) + 1)
  // The coverage finding itself is not a reason to say "findings"; it is reported as incomplete.
  const hit = report.buckets
    .flatMap((b) => b.findings)
    .some(
      (f) =>
        !f.dismissed &&
        counted.some((l) => l === f.severity) &&
        f.code !== 'AUDIT_COVERAGE_INCOMPLETE',
    )
  return hit ? 2 : report.complete ? 0 : 3
}

function sampleText(b: AuditedBucket): string {
  if (b.unreadable.includes('objects')) return 'objects not listed'
  return b.sampleTruncated
    ? `first ${b.sampledObjects} objects sampled, ${formatBytes(b.sampledBytes)}`
    : `${plural(b.sampledObjects, 'object')}, ${formatBytes(b.sampledBytes)}`
}

const passText = (b: AuditedBucket) =>
  b.sampleTruncated
    ? `No issues found in its settings or in the first ${b.sampledObjects} objects.`
    : 'No issues found by these checks.'

const unsupportedText = (b: AuditedBucket) =>
  b.unsupported.length > 0 ? `Not supported by this provider: ${b.unsupported.join(', ')}` : ''

const sampleNote = (report: AuditReport) =>
  report.bucketsSampled > 0
    ? `Settings and objects are separate: in ${plural(report.bucketsSampled, 'bucket')} only the first objects in key order were looked at, not all of them.`
    : ''
const DEMO_NOTE = 'Demo: built-in sample data, not your storage.'

export function formatAuditTerminal(report: AuditReport): string {
  const paint = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`
  const [bold, dim, red, green, yellow, cyan] = [1, 2, 31, 32, 33, 36].map(paint) as [
    (s: string) => string,
    (s: string) => string,
    (s: string) => string,
    (s: string) => string,
    (s: string) => string,
    (s: string) => string,
  ]
  // Bucket names and policy text come from the cloud; keep them from driving the terminal.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const severityColor = { critical: red, high: yellow, medium: cyan, info: dim }

  const lines = [
    '',
    bold('Storage Agent audit'),
    ...(report.demo ? [dim(DEMO_NOTE)] : []),
    dim(
      `${clean(report.profile)} (${report.provider}, ${clean(report.region)}). Buckets read: ${report.bucketsScanned} of ${report.bucketsTotal}`,
    ),
    `${red(`${report.summary.critical} critical`)}, ${yellow(`${report.summary.high} high`)}, ${cyan(`${report.summary.medium} medium`)}, ${dim(`${report.summary.info} info`)}`,
    ...report.incompleteReasons.map((r) => yellow(`! ${clean(r)}`)),
    '',
  ]
  for (const b of report.buckets) {
    lines.push(
      b.status === 'failed'
        ? bold(clean(b.bucket))
        : `${bold(clean(b.bucket))}  ${dim(`${sampleText(b)}, encryption ${clean(b.encryption)}, versioning ${b.versioning}`)}`,
    )
    if (b.unsupported.length > 0) lines.push(`  ${dim(clean(unsupportedText(b)))}`)
    if (b.findings.length === 0) lines.push(`  ${green(passText(b))}`)
    for (const f of b.findings.filter((x) => !x.dismissed)) {
      lines.push(
        `  ${severityColor[f.severity](f.severity.toUpperCase().padEnd(8))} ${bold(clean(f.title))}`,
      )
      lines.push(`           ${dim(clean(f.detail))}`)
      lines.push(`           ${clean(f.remediation)}`)
    }
    lines.push('')
  }
  if (report.bucketsSampled > 0) lines.push(dim(sampleNote(report)))
  return lines.join('\n')
}

const REPORT_CSS = `
  body { margin:0; padding:32px; font:14px/1.6 system-ui,-apple-system,Segoe UI,sans-serif; background:#090d16; color:#e6edf7; }
  .wrap { max-width:1120px; margin:0 auto; }
  .top { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; flex-wrap:wrap; margin-bottom:20px; }
  h1 { margin:0 0 4px; font-size:24px; }
  .sub { font-size:12.5px; color:#8fa0bd; margin-top:3px; }
  .box { background:#101726; border:1px solid #24314a; border-radius:10px; padding:14px 16px; }
  .warn { border-color:#fbbf24; margin-bottom:18px; }
  .warn ul { margin:6px 0 0; padding-left:20px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:18px; }
  .kpi .v { font-size:26px; font-weight:700; }
  .toolbar { display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:14px; }
  button, input { background:#101726; color:#e6edf7; border:1px solid #24314a; border-radius:8px; padding:6px 12px; font:13px system-ui,sans-serif; }
  button { cursor:pointer; }
  button.active, button:hover { border-color:#38bdf8; color:#38bdf8; }
  table { width:100%; border-collapse:collapse; background:#101726; border:1px solid #24314a; }
  th, td { padding:11px 14px; border-bottom:1px solid #1e2a40; text-align:left; vertical-align:top; overflow-wrap:anywhere; }
  th { background:#162033; font-size:12px; }
  code { font:12.5px ui-monospace,Menlo,monospace; color:#7dd3fc; }
  .sev { font:700 11px ui-monospace,Menlo,monospace; white-space:nowrap; }
  .critical { color:#f87171; } .high, .unread { color:#fbbf24; } .medium { color:#38bdf8; } .info { color:#9fb0cc; } .pass { color:#34d399; }
  @media print {
    body { background:#fff; color:#111827; padding:16px; }
    .toolbar { display:none; }
    .box, table { background:#fff; border-color:#d1d5db; }
    th { background:#f3f4f6; }
    td, th { border-bottom-color:#e5e7eb; }
    .sub { color:#4b5563; } code { color:#0369a1; }
    .critical { color:#b91c1c; } .high, .unread { color:#b45309; } .medium { color:#0369a1; } .pass { color:#047857; }
  }`

const REPORT_JS = `
  const rows = [...document.querySelectorAll('#rows tr')];
  const query = document.getElementById('q');
  const buttons = [...document.querySelectorAll('button[data-f]')];
  let level = 'all';
  const apply = () => {
    const q = query.value.trim().toLowerCase();
    for (const tr of rows) {
      tr.hidden = !((level === 'all' || tr.dataset.sev === level) && tr.textContent.toLowerCase().includes(q));
    }
  };
  for (const b of buttons) b.onclick = () => {
    level = b.dataset.f;
    for (const x of buttons) x.classList.toggle('active', x === b);
    apply();
  };
  query.oninput = apply;
  document.getElementById('print').onclick = () => window.print();`

/** Static CSP hash for the single inline script emitted by renderAuditHtml. */
export const AUDIT_REPORT_SCRIPT_HASH = `'sha256-${createHash('sha256').update(`${REPORT_JS}\n`).digest('base64')}'`

/** One self-contained HTML file: no external assets. */
export function renderAuditHtml(report: AuditReport): string {
  const esc = (s: unknown) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
    )
  const rows = report.buckets
    .flatMap((b) => {
      const name = `<td><code>${esc(b.bucket)}</code><div class="sub">${esc(b.status === 'failed' ? 'not read' : sampleText(b))}</div>${b.unsupported.length > 0 ? `<div class="sub">${esc(unsupportedText(b))}</div>` : ''}</td>`
      const visible = b.findings.filter((x) => !x.dismissed)
      if (visible.length === 0) {
        return [
          `<tr data-sev="pass">${name}<td class="sev pass">PASS</td><td>${esc(passText(b))}</td><td></td></tr>`,
        ]
      }
      return visible.map((f) => {
        const unread = f.code === 'AUDIT_COVERAGE_INCOMPLETE'
        const sev = unread ? 'unread' : f.severity
        return `<tr data-sev="${sev}">${name}<td class="sev ${sev}">${unread ? 'NOT READ' : f.severity.toUpperCase()}</td><td><strong>${esc(f.title)}</strong><div class="sub">${esc(f.detail)}</div><div class="sub">${esc(f.code)}</div></td><td>${esc(f.remediation)}</td></tr>`
      })
    })
    .join('\n')

  const kpis: Array<[string | number, string, string]> = [
    [`${report.bucketsScanned} / ${report.bucketsTotal}`, 'Buckets read', ''],
    [report.summary.critical, 'Critical', 'critical'],
    [report.summary.high, 'High', 'high'],
    [report.summary.medium, 'Medium', 'medium'],
  ]
  const filters = ['all', 'critical', 'high', 'medium', 'info', 'pass', 'unread']

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Storage Agent Audit Report: ${esc(report.profile)}</title>
<style>${REPORT_CSS}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h1>Storage Agent Audit Report</h1>
      <div class="sub">${report.demo ? `<strong>${esc(DEMO_NOTE)}</strong> ` : ''}<code>${esc(report.profile)}</code> (${esc(report.provider)}, ${esc(report.region)}). Generated ${esc(report.generatedAt)} by sagent v${esc(report.version)}</div>
    </div>
  </div>
  ${
    report.complete
      ? ''
      : `<div class="box warn"><strong>This audit is incomplete.</strong><ul>${report.incompleteReasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>`
  }
  <div class="kpis">${kpis.map(([v, label, cls]) => `<div class="box kpi"><div class="v ${cls}">${esc(v)}</div><div class="sub">${label}</div></div>`).join('')}</div>
  <div class="toolbar">
    <div>${filters.map((f) => `<button data-f="${f}"${f === 'all' ? ' class="active"' : ''}>${f === 'unread' ? 'Not read' : f[0]!.toUpperCase() + f.slice(1)}</button>`).join(' ')}</div>
    <div><input id="q" placeholder="Filter by bucket or rule" aria-label="Filter by bucket or rule" /> <button id="print">Print / Save PDF</button></div>
  </div>
  <table>
    <thead><tr><th>Bucket</th><th>Severity</th><th>Finding</th><th>What to do</th></tr></thead>
    <tbody id="rows">${rows}</tbody>
  </table>
  <p class="sub">${esc(sampleNote(report))} This file was generated locally and contains no credentials.</p>
</div>
<script>${REPORT_JS}
</script>
</body>
</html>`
}
