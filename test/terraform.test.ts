import { describe, expect, it } from 'vitest'
import type { LifecycleRuleView } from '../src/drivers/types.js'
import { renderTerraform } from '../src/engine/hcl.js'

const bucket = '123-prod.logs'
/** One rule as read from S3: `raw` plus the matching view fields. */
const rule = (raw: Record<string, unknown>, view: Partial<LifecycleRuleView> = {}) =>
  renderTerraform({
    provider: 'aws',
    bucket,
    section: 'lifecycle',
    value: {
      rules: [
        {
          id: 'r',
          status: 'Enabled',
          expirationDays: 1,
          ...view,
          raw: { ID: 'r', Status: 'Enabled', Expiration: { Days: 1 }, ...raw },
        },
      ],
    },
  })

describe('Terraform lifecycle filters', () => {
  it('renders a tag filter, never a rule for the whole bucket', () => {
    const hcl = rule({ Filter: { Tag: { Key: ' env ', Value: ' dev ' } } })
    expect(hcl).toMatch(/filter \{\n\s+tag \{\n\s+key\s+= " env "\n\s+value = " dev "/)
  })

  it('keeps a prefix of one space', () => {
    expect(rule({ Filter: { Prefix: ' ' } }, { prefix: ' ' })).toMatch(/filter \{\n\s+prefix = " "/)
  })

  it('keeps a minimum size of 0, which spares empty objects', () => {
    expect(rule({ Filter: { ObjectSizeGreaterThan: 0 } }, { minObjectSizeBytes: 0 })).toContain(
      'object_size_greater_than = 0',
    )
  })

  it('combines prefix, sizes and tags', () => {
    const And = {
      Prefix: 'tmp/',
      ObjectSizeGreaterThan: 131072,
      ObjectSizeLessThan: 655360,
      Tags: [{ Key: 'env', Value: 'dev' }],
    }
    const hcl = rule({ Filter: { And } }, { prefix: 'tmp/', minObjectSizeBytes: 131072 })
    expect(hcl).toMatch(/and \{\n\s+prefix\s+= "tmp\/"/)
    expect(hcl).toMatch(/object_size_less_than\s+= 655360/)
    expect(hcl).toContain('"env" = "dev"')
  })

  it('renders nothing for a filter or action it does not know', () => {
    expect(rule({ Filter: { CustomPredicate: 'cold' } })).toBeUndefined()
    expect(
      rule(
        { NoncurrentVersionExpiration: { NoncurrentDays: 30, CustomGuard: 5 } },
        { noncurrentExpirationDays: 30 },
      ),
    ).toBeUndefined()
  })
})

describe('Terraform output', () => {
  it('keeps version transitions, dates and delete marker cleanup', () => {
    const hcl = rule(
      {
        Expiration: { ExpiredObjectDeleteMarker: true },
        Transitions: [{ Date: new Date('2027-01-01T00:00:00Z'), StorageClass: 'DEEP_ARCHIVE' }],
        NoncurrentVersionTransitions: [
          { NoncurrentDays: 7, NewerNoncurrentVersions: 3, StorageClass: 'GLACIER' },
        ],
      },
      { expirationDays: undefined, transitions: [{ storageClass: 'DEEP_ARCHIVE' }] },
    )
    expect(hcl).toContain('expired_object_delete_marker = true')
    expect(hcl).toMatch(/date\s+= "2027-01-01T00:00:00.000Z"/)
    expect(hcl).toMatch(
      /noncurrent_version_transition \{\n\s+noncurrent_days\s+= 7\n\s+newer_noncurrent_versions = 3\n\s+storage_class\s+= "GLACIER"/,
    )
  })

  it('gives a bucket whose name starts with a digit a valid resource name', () => {
    expect(rule({})).toContain('resource "aws_s3_bucket_lifecycle_configuration" "b_123_prod_logs"')
  })

  it('writes exactly the CORS settings that exist', () => {
    const hcl = renderTerraform({
      provider: 'aws',
      bucket,
      section: 'cors',
      value: [
        {
          allowedOrigins: ['https://a.example.com'],
          allowedMethods: ['GET'],
          exposeHeaders: ['ETag', 'x-id'],
        },
      ],
    })
    expect(hcl).toMatch(/expose_headers\s+= \["ETag", "x-id"\]/)
    expect(hcl).not.toMatch(/allowed_headers|max_age_seconds/)
  })

  it('keeps the key of dual-layer KMS encryption', () => {
    const hcl = renderTerraform({
      provider: 'aws',
      bucket,
      section: 'encryption',
      value: { algorithm: 'aws:kms:dsse', kmsKeyId: 'arn:aws:kms:us-east-1:1:key/k' },
    })
    expect(hcl).toMatch(/sse_algorithm\s+= "aws:kms:dsse"/)
    expect(hcl).toContain('kms_master_key_id = "arn:aws:kms:us-east-1:1:key/k"')
  })
})
