/**
 * Terraform for one bucket configuration section, for the hashicorp/aws provider only.
 *
 * All or nothing: if any part of the value has no known Terraform equivalent, the result is
 * `undefined`. Other clouds get `undefined` too, because their Terraform mappings were not verified.
 */
import type { ConfigSection, ConfigValues } from '../change/types.js'
import type { CloudProvider, LifecycleRuleView } from '../drivers/types.js'

/** Thrown inside this module only, and turned into `undefined` by renderTerraform. */
class NotRenderable extends Error {}
const refuse = (why: string): never => {
  throw new NotRenderable(why)
}

type Json = Record<string, unknown>
/** A named nested block. Attributes are [name, already rendered expression]. */
interface Block {
  name: string
  attrs?: Array<[string, string]>
  blocks?: Block[]
}

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)

/** HCL has no \b or \f escape and no lone surrogates; `${` and `%{` start templates. */
function hclString(v: unknown): string {
  if (typeof v !== 'string') return refuse('expected a string')
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) {
    return refuse('lone surrogate')
  }
  const escaped = v.replaceAll('${', () => '$${').replaceAll('%{', () => '%%{')
  return JSON.stringify(escaped).replace(/\\(.)/g, (seq, ch) =>
    ch === 'b' ? '\\u0008' : ch === 'f' ? '\\u000c' : seq,
  )
}

function hclInt(v: unknown, min: number): string {
  return Number.isSafeInteger(v) && (v as number) >= min ? String(v) : refuse('expected an integer')
}

function hclBool(v: unknown): string {
  return typeof v === 'boolean' ? String(v) : refuse('expected a boolean')
}

function hclStringList(v: unknown): string {
  if (!Array.isArray(v) || v.length === 0) return refuse('expected a non-empty list')
  return `[${v.map(hclString).join(', ')}]`
}

/** An HCL expression for a JSON value, for use inside jsonencode(). */
function hclValue(v: unknown, pad: string): string {
  if (v === null || typeof v === 'boolean') return String(v)
  if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v)
  if (typeof v === 'string') return hclString(v)
  const inner = `${pad}  `
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]'
    return `[\n${v.map((x) => `${inner}${hclValue(x, inner)}`).join(',\n')}\n${pad}]`
  }
  if (isObject(v)) {
    const entries = Object.entries(v)
    if (entries.length === 0) return '{}'
    return `{\n${entries.map(([k, x]) => `${inner}${hclString(k)} = ${hclValue(x, inner)}`).join('\n')}\n${pad}}`
  }
  return refuse('not a JSON value')
}

function renderBlock(header: string, block: Omit<Block, 'name'>, pad = ''): string {
  const attrs = block.attrs ?? []
  const width = Math.max(0, ...attrs.map(([k]) => k.length))
  const lines = attrs.map(([k, v]) => `${pad}  ${k.padEnd(width)} = ${v}`)
  for (const b of block.blocks ?? []) lines.push(renderBlock(b.name, b, `${pad}  `))
  return lines.length ? `${pad}${header} {\n${lines.join('\n')}\n${pad}}` : `${pad}${header} {}`
}

function resource(type: string, bucket: string, body: Omit<Block, 'name'>): string {
  const cleaned = bucket.replace(/[^a-zA-Z0-9_]/g, '_')
  const name = /^[a-zA-Z_]/.test(cleaned) ? cleaned : `b_${cleaned}`
  return renderBlock(`resource "${type}" "${name}"`, {
    attrs: [['bucket', hclString(bucket)], ...(body.attrs ?? [])],
    blocks: body.blocks,
  })
}

/** Fields that are present; a key outside `known` means we would drop something. */
function fields(obj: unknown, known: string[]): Json {
  if (!isObject(obj)) return refuse('expected an object')
  const out: Json = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue
    if (!known.includes(k)) refuse(`unknown field ${k}`)
    out[k] = v
  }
  return out
}

function list(v: unknown): unknown[] {
  if (v === undefined) return []
  return Array.isArray(v) ? v : refuse('expected a list')
}

const rfc3339 = (v: unknown): string => {
  const d = v instanceof Date ? v : new Date(typeof v === 'string' ? v : Number.NaN)
  return Number.isNaN(d.getTime()) ? refuse('bad date') : hclString(d.toISOString())
}

/** Builds the S3 API form of a rule that has no `raw`, so both paths render the same way. */
function rawFromView(r: LifecycleRuleView): Json {
  const min = r.minObjectSizeBytes
  return {
    ID: r.id,
    Status: r.status,
    Filter:
      r.prefix && min !== undefined
        ? { And: { Prefix: r.prefix, ObjectSizeGreaterThan: min } }
        : min !== undefined
          ? { ObjectSizeGreaterThan: min }
          : { Prefix: r.prefix ?? '' },
    Transitions: r.transitions?.map((t) => ({ Days: t.days, StorageClass: t.storageClass })),
    Expiration: r.expirationDays === undefined ? undefined : { Days: r.expirationDays },
    NoncurrentVersionExpiration:
      r.noncurrentExpirationDays === undefined
        ? undefined
        : { NoncurrentDays: r.noncurrentExpirationDays },
    AbortIncompleteMultipartUpload:
      r.abortIncompleteMultipartDays === undefined
        ? undefined
        : { DaysAfterInitiation: r.abortIncompleteMultipartDays },
  }
}

function lifecycleFilter(rule: Json): Block {
  const filter = fields(rule.Filter ?? {}, [
    'Prefix',
    'Tag',
    'ObjectSizeGreaterThan',
    'ObjectSizeLessThan',
    'And',
  ])
  if (filter.And && Object.keys(filter).length > 1) refuse('And next to other filters')
  const and = filter.And
    ? fields(filter.And, ['Prefix', 'Tags', 'ObjectSizeGreaterThan', 'ObjectSizeLessThan'])
    : {}
  if (rule.Prefix !== undefined && rule.Filter !== undefined) refuse('Prefix and Filter')
  const prefix = rule.Prefix ?? filter.Prefix ?? and.Prefix
  const tags = [...(filter.Tag ? [filter.Tag] : []), ...list(and.Tags)].map((t) => {
    const tag = fields(t, ['Key', 'Value'])
    return [hclString(tag.Key), hclString(tag.Value ?? '')] as [string, string]
  })
  if (new Set(tags.map(([k]) => k)).size !== tags.length) refuse('duplicate tag key')

  const attrs: Array<[string, string]> = []
  if (prefix !== undefined && prefix !== '') attrs.push(['prefix', hclString(prefix)])
  const min = filter.ObjectSizeGreaterThan ?? and.ObjectSizeGreaterThan
  if (min !== undefined) attrs.push(['object_size_greater_than', hclInt(min, 0)])
  const max = filter.ObjectSizeLessThan ?? and.ObjectSizeLessThan
  if (max !== undefined) attrs.push(['object_size_less_than', hclInt(max, 1)])

  if (attrs.length + tags.length > 1) {
    if (tags.length) {
      attrs.push([
        'tags',
        `{\n${tags.map(([k, v]) => `          ${k} = ${v}`).join('\n')}\n        }`,
      ])
    }
    return { name: 'filter', blocks: [{ name: 'and', attrs }] }
  }
  const [tag] = tags
  if (tag) {
    return {
      name: 'filter',
      blocks: [
        {
          name: 'tag',
          attrs: [
            ['key', tag[0]],
            ['value', tag[1]],
          ],
        },
      ],
    }
  }
  return { name: 'filter', attrs }
}

function lifecycleRule(view: LifecycleRuleView): Block {
  const rule = fields(isObject(view.raw) ? view.raw : rawFromView(view), [
    'ID',
    'Status',
    'Prefix',
    'Filter',
    'Transitions',
    'Expiration',
    'NoncurrentVersionExpiration',
    'NoncurrentVersionTransitions',
    'AbortIncompleteMultipartUpload',
  ])
  if (rule.Status !== 'Enabled' && rule.Status !== 'Disabled') refuse('bad status')
  const blocks: Block[] = [lifecycleFilter(rule)]

  for (const t of list(rule.Transitions)) {
    const tr = fields(t, ['Days', 'Date', 'StorageClass'])
    // S3 needs exactly one of the two; Terraform would silently assume 0 days.
    if ((tr.Days === undefined) === (tr.Date === undefined))
      refuse('transition without one trigger')
    blocks.push({
      name: 'transition',
      attrs: [
        tr.Days !== undefined ? ['days', hclInt(tr.Days, 0)] : ['date', rfc3339(tr.Date)],
        ['storage_class', hclString(tr.StorageClass)],
      ],
    })
  }
  if (rule.Expiration !== undefined) {
    const exp = fields(rule.Expiration, ['Days', 'Date', 'ExpiredObjectDeleteMarker'])
    // The provider rejects a mix of these three.
    if (Object.keys(exp).length !== 1) refuse('expiration needs exactly one field')
    blocks.push({
      name: 'expiration',
      attrs: [
        exp.Days !== undefined
          ? ['days', hclInt(exp.Days, 1)]
          : exp.Date !== undefined
            ? ['date', rfc3339(exp.Date)]
            : ['expired_object_delete_marker', hclBool(exp.ExpiredObjectDeleteMarker)],
      ],
    })
  }
  const noncurrent = (n: Json): Array<[string, string]> => [
    ['noncurrent_days', hclInt(n.NoncurrentDays, 1)],
    ...(n.NewerNoncurrentVersions !== undefined
      ? [['newer_noncurrent_versions', hclInt(n.NewerNoncurrentVersions, 1)] as [string, string]]
      : []),
  ]
  if (rule.NoncurrentVersionExpiration !== undefined) {
    const n = fields(rule.NoncurrentVersionExpiration, [
      'NoncurrentDays',
      'NewerNoncurrentVersions',
    ])
    blocks.push({ name: 'noncurrent_version_expiration', attrs: noncurrent(n) })
  }
  for (const t of list(rule.NoncurrentVersionTransitions)) {
    const n = fields(t, ['NoncurrentDays', 'NewerNoncurrentVersions', 'StorageClass'])
    blocks.push({
      name: 'noncurrent_version_transition',
      attrs: [...noncurrent(n), ['storage_class', hclString(n.StorageClass)]],
    })
  }
  if (rule.AbortIncompleteMultipartUpload !== undefined) {
    const a = fields(rule.AbortIncompleteMultipartUpload, ['DaysAfterInitiation'])
    blocks.push({
      name: 'abort_incomplete_multipart_upload',
      attrs: [['days_after_initiation', hclInt(a.DaysAfterInitiation, 1)]],
    })
  }
  if (blocks.length === 1) refuse('rule has no action')
  if (isObject(view.raw)) assertViewMatchesRaw(view, rule)
  return {
    name: 'rule',
    attrs: [
      ['id', hclString(view.id)],
      ['status', hclString(view.status)],
    ],
    blocks,
  }
}

/** `raw` carries what the view cannot. If someone edited one and not the other, neither is the truth. */
function assertViewMatchesRaw(view: LifecycleRuleView, rule: Json): void {
  const at = (obj: unknown, key: string) =>
    (isObject(obj) ? (obj[key] ?? undefined) : undefined) as unknown
  const filter = rule.Filter
  const pairs: Array<[unknown, unknown]> = [
    [view.id, rule.ID ?? view.id],
    [view.status, rule.Status],
    [
      view.prefix || '',
      rule.Prefix ?? at(filter, 'Prefix') ?? at(at(filter, 'And'), 'Prefix') ?? '',
    ],
    [
      view.minObjectSizeBytes ?? undefined,
      at(filter, 'ObjectSizeGreaterThan') ?? at(at(filter, 'And'), 'ObjectSizeGreaterThan'),
    ],
    [view.expirationDays ?? undefined, at(rule.Expiration, 'Days')],
    [
      view.noncurrentExpirationDays ?? undefined,
      at(rule.NoncurrentVersionExpiration, 'NoncurrentDays'),
    ],
    [
      view.abortIncompleteMultipartDays ?? undefined,
      at(rule.AbortIncompleteMultipartUpload, 'DaysAfterInitiation'),
    ],
    [
      JSON.stringify((view.transitions ?? []).map((t) => [t.days ?? null, t.storageClass])),
      JSON.stringify(
        list(rule.Transitions).map((t) => [at(t, 'Days') ?? null, at(t, 'StorageClass')]),
      ),
    ],
  ]
  if (pairs.some(([a, b]) => a !== b)) refuse('rule fields disagree with its raw form')
}

function renderSection(bucket: string, section: ConfigSection, value: unknown): string {
  switch (section) {
    case 'publicAccessBlock': {
      const v = fields(value, [
        'blockPublicAcls',
        'ignorePublicAcls',
        'blockPublicPolicy',
        'restrictPublicBuckets',
      ])
      return resource('aws_s3_bucket_public_access_block', bucket, {
        attrs: [
          ['block_public_acls', hclBool(v.blockPublicAcls)],
          ['ignore_public_acls', hclBool(v.ignorePublicAcls)],
          ['block_public_policy', hclBool(v.blockPublicPolicy)],
          ['restrict_public_buckets', hclBool(v.restrictPublicBuckets)],
        ],
      })
    }
    case 'policy':
      if (!isObject(value)) return refuse('expected a policy document')
      return resource('aws_s3_bucket_policy', bucket, {
        attrs: [['policy', `jsonencode(${hclValue(value, '  ')})`]],
      })
    case 'encryption': {
      const v = fields(value, ['algorithm', 'kmsKeyId', 'bucketKeyEnabled'])
      if (!['AES256', 'aws:kms', 'aws:kms:dsse'].includes(String(v.algorithm))) refuse('algorithm')
      if (v.kmsKeyId !== undefined && v.algorithm === 'AES256') refuse('KMS key without KMS')
      return resource('aws_s3_bucket_server_side_encryption_configuration', bucket, {
        blocks: [
          {
            name: 'rule',
            attrs:
              v.bucketKeyEnabled !== undefined
                ? [['bucket_key_enabled', hclBool(v.bucketKeyEnabled)]]
                : [],
            blocks: [
              {
                name: 'apply_server_side_encryption_by_default',
                attrs: [
                  ['sse_algorithm', hclString(v.algorithm)],
                  ...(v.kmsKeyId !== undefined
                    ? [['kms_master_key_id', hclString(v.kmsKeyId)] as [string, string]]
                    : []),
                ],
              },
            ],
          },
        ],
      })
    }
    case 'cors': {
      const rules = list(value)
      if (rules.length === 0) return refuse('no rules')
      return resource('aws_s3_bucket_cors_configuration', bucket, {
        blocks: rules.map((rule) => {
          const r = fields(rule, [
            'id',
            'allowedOrigins',
            'allowedMethods',
            'allowedHeaders',
            'exposeHeaders',
            'maxAgeSeconds',
          ])
          const attrs: Array<[string, string]> = []
          if (r.id !== undefined) attrs.push(['id', hclString(r.id)])
          attrs.push(['allowed_origins', hclStringList(r.allowedOrigins)])
          attrs.push(['allowed_methods', hclStringList(r.allowedMethods)])
          if (list(r.allowedHeaders).length) {
            attrs.push(['allowed_headers', hclStringList(r.allowedHeaders)])
          }
          if (list(r.exposeHeaders).length) {
            attrs.push(['expose_headers', hclStringList(r.exposeHeaders)])
          }
          if (r.maxAgeSeconds !== undefined) {
            attrs.push(['max_age_seconds', hclInt(r.maxAgeSeconds, 0)])
          }
          return { name: 'cors_rule', attrs }
        }),
      })
    }
    case 'lifecycle': {
      const v = fields(value, ['rules', 'transitionMinSize'])
      const rules = list(v.rules) as LifecycleRuleView[]
      if (rules.length === 0) return refuse('no rules')
      const min = v.transitionMinSize
      if (
        min !== undefined &&
        min !== 'all_storage_classes_128K' &&
        min !== 'varies_by_storage_class'
      ) {
        refuse('unknown transition minimum')
      }
      return resource('aws_s3_bucket_lifecycle_configuration', bucket, {
        attrs:
          min !== undefined ? [['transition_default_minimum_object_size', hclString(min)]] : [],
        blocks: rules.map(lifecycleRule),
      })
    }
    case 'referer':
      return refuse('AWS has no referer section')
    case 'acl': {
      const acl = String(value ?? '')
      if (!/^(?:private|public-read|public-read-write|authenticated-read)$/.test(acl)) {
        return refuse(`unsupported canned ACL "${acl}"`)
      }
      return resource('aws_s3_bucket_acl', bucket, {
        attrs: [['acl', hclString(acl)]],
      })
    }
  }
}

/**
 * HCL for one section, or `undefined` when it cannot be shown faithfully: another cloud, a removed
 * configuration (there is no resource to render), or a field without a Terraform equivalent.
 */
export function renderTerraform<S extends ConfigSection>(args: {
  provider: CloudProvider
  bucket: string
  section: S
  value: ConfigValues[S]
}): string | undefined {
  if (args.provider !== 'aws' && args.provider !== 'sandbox') return undefined
  try {
    return renderSection(args.bucket, args.section, args.value)
  } catch (err) {
    if (err instanceof NotRenderable) return undefined
    throw err
  }
}
