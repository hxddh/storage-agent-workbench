import { describe, expect, it } from 'vitest'
import type { ConfigValues } from '../src/change/types.js'
import { renderTerraform } from '../src/engine/hcl.js'

const aws = { provider: 'aws', bucket: 'my.bucket-1' } as const
const lifecycle = (value: ConfigValues['lifecycle']) =>
  renderTerraform({ ...aws, section: 'lifecycle', value })

describe('renderTerraform', () => {
  it('gives other clouds nothing instead of an AWS resource', () => {
    const value: ConfigValues['lifecycle'] = {
      rules: [{ id: 'a', status: 'Enabled', transitions: [{ days: 30, storageClass: 'IA' }] }],
    }
    for (const provider of ['oss', 'cos', 'r2', 'minio', 's3-compatible'] as const) {
      expect(
        renderTerraform({ provider, bucket: 'b', section: 'lifecycle', value }),
      ).toBeUndefined()
    }
  })

  it('renders lifecycle rules with every field and the transition minimum', () => {
    const hcl = lifecycle({
      transitionMinSize: 'varies_by_storage_class',
      rules: [
        {
          id: 'all',
          status: 'Enabled',
          prefix: 'logs/',
          minObjectSizeBytes: 131072,
          transitions: [{ days: 30, storageClass: 'STANDARD_IA' }],
          noncurrentExpirationDays: 90,
          abortIncompleteMultipartDays: undefined,
          raw: {
            ID: 'all',
            Status: 'Enabled',
            Filter: {
              And: {
                Prefix: 'logs/',
                ObjectSizeGreaterThan: 131072,
                Tags: [{ Key: 'team', Value: '${x}' }],
              },
            },
            Transitions: [{ Days: 30, StorageClass: 'STANDARD_IA' }],
            NoncurrentVersionExpiration: { NoncurrentDays: 90, NewerNoncurrentVersions: 3 },
          },
        },
        { id: 'mpu', status: 'Disabled', abortIncompleteMultipartDays: 7 },
      ],
    })
    expect(hcl).toContain('transition_default_minimum_object_size = "varies_by_storage_class"')
    expect(hcl).toMatch(/and \{\n\s+prefix\s+= "logs\/"\n\s+object_size_greater_than = 131072/)
    expect(hcl).toContain('"team" = "$${x}"')
    expect(hcl).toContain('newer_noncurrent_versions = 3')
    expect(hcl).toContain('filter {}')
    expect(hcl).toContain('days_after_initiation = 7')
  })

  it('refuses a lifecycle it cannot express completely', () => {
    const base = { id: 'r', status: 'Enabled' as const, prefix: '', expirationDays: 30 }
    const raw = { ID: 'r', Status: 'Enabled', Filter: { Prefix: '' }, Expiration: { Days: 30 } }
    expect(lifecycle({ rules: [{ ...base, raw }] })).toContain('days = 30')
    const bad: ConfigValues['lifecycle'][] = [
      { rules: [] },
      { rules: [{ ...base, raw: { ...raw, SomethingNew: { Days: 1 } } }] },
      { rules: [{ ...base, raw: { ...raw, Expiration: { Days: 30, Hours: 1 } } }] },
      // The fields and `raw` disagree: we do not know which one will be written.
      { rules: [{ ...base, expirationDays: 5, raw }] },
      { rules: [{ ...base, prefix: 'x/', raw }] },
      { rules: [{ id: 'r', status: 'Enabled' }] },
      { rules: [{ id: 'r', status: 'Enabled', transitions: [{ storageClass: 'GLACIER' }] }] },
      { rules: [base], transitionMinSize: 'tomorrow' },
    ]
    for (const value of bad) expect(lifecycle(value)).toBeUndefined()
  })

  it('renders KMS key and bucket key, and refuses a key without KMS', () => {
    const enc = (value: ConfigValues['encryption']) =>
      renderTerraform({ ...aws, section: 'encryption', value })
    const hcl = enc({ algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:k', bucketKeyEnabled: false })
    expect(hcl).toContain('kms_master_key_id = "arn:aws:kms:k"')
    expect(hcl).toContain('bucket_key_enabled = false')
    expect(enc({ algorithm: 'AES256' })).not.toContain('bucket_key_enabled')
    expect(enc({ algorithm: 'AES256', kmsKeyId: 'k' })).toBeUndefined()
    expect(enc(null)).toBeUndefined()
  })

  it('escapes policy text for HCL', () => {
    const hcl = renderTerraform({
      ...aws,
      section: 'policy',
      value: { Resource: 'arn:aws:s3:::b/${aws:username}/*', Sid: 'a"\b\\b', L: [] },
    })
    expect(hcl).toContain('"Resource" = "arn:aws:s3:::b/$${aws:username}/*"')
    expect(hcl).toContain('"Sid" = "a\\"\\u0008\\\\b"')
    expect(hcl).toContain('resource "aws_s3_bucket_policy" "my_bucket_1"')
  })

  it('never renders a removed or half-filled section', () => {
    expect(renderTerraform({ ...aws, section: 'policy', value: null })).toBeUndefined()
    expect(renderTerraform({ ...aws, section: 'cors', value: [] })).toBeUndefined()
    expect(renderTerraform({ ...aws, section: 'publicAccessBlock', value: null })).toBeUndefined()
    expect(
      renderTerraform({
        ...aws,
        section: 'publicAccessBlock',
        value: { blockPublicAcls: true } as ConfigValues['publicAccessBlock'],
      }),
    ).toBeUndefined()
    expect(
      renderTerraform({ ...aws, section: 'referer', value: { allowEmpty: true, referers: [] } }),
    ).toBeUndefined()
  })
})
