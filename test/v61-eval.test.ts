import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(
  resolve(import.meta.dirname, '..'),
  'skills/s3-403-triage/scripts/eval-access.mjs',
)
const { evaluateAccess } = (await import(SCRIPT)) as {
  evaluateAccess: (
    req: Record<string, unknown>,
    state: Record<string, unknown>,
  ) => { decision: string; decidingLayer: string; unknowns: string[]; rootCause: string }
}

const OWNER = '111111111111'
const OTHER = '222222222222'
const ALL_USERS = { URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }
const user = `arn:aws:iam::${OWNER}:user/u`
const base = { principalArn: user, action: 's3:GetObject', bucket: 'b', key: 'k' }
const allowAll = { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }
const quiet = {
  bucketOwnerAccountId: OWNER,
  identityPolicy: allowAll,
  bucketPolicy: null,
  ownershipControls: 'BucketOwnerEnforced',
  accountBpa: null,
  bucketBpa: null,
  vpcePolicy: null,
}
const statement = (effect: string, extra: Record<string, unknown> = {}) => ({
  Statement: [{ Effect: effect, Principal: '*', Action: 's3:*', Resource: '*', ...extra }],
})
const decide = (req: Record<string, unknown> = {}, state: Record<string, unknown> = {}) =>
  evaluateAccess({ ...base, ...req }, { ...quiet, ...state }).decision
const denyIf = (condition: Record<string, unknown>, req: Record<string, unknown> = {}) =>
  decide(req, { bucketPolicy: statement('Deny', { Condition: condition }) })

const DENY = 'EXPLICIT_DENY'
const OPEN = 'ALLOW'
const UNSURE = 'INDETERMINATE'

describe('eval-access condition semantics', () => {
  it('starts from an allowed baseline', () => {
    expect(decide()).toBe(OPEN)
  })

  it.each([
    [
      'negated operator with a missing key matches',
      { StringNotEquals: { 'aws:SourceVpce': 'vpce-1' } },
      {},
      DENY,
    ],
    [
      'negated operator with an equal key does not',
      { StringNotEquals: { 'aws:SourceVpce': 'vpce-1' } },
      { sourceVpce: 'vpce-1' },
      OPEN,
    ],
    [
      'negated IfExists with a missing key matches',
      { StringNotEqualsIfExists: { 'aws:SourceVpce': 'vpce-1' } },
      {},
      DENY,
    ],
    [
      'positive operator with a missing key does not',
      { StringEquals: { 'aws:SourceVpce': 'vpce-1' } },
      {},
      OPEN,
    ],
    [
      'missing encryption header',
      { StringNotEquals: { 's3:x-amz-server-side-encryption': 'aws:kms' } },
      { action: 's3:PutObject' },
      DENY,
    ],
    ['Null true, key absent', { Null: { 's3:x-amz-acl': 'true' } }, {}, DENY],
    ['Null false, key absent', { Null: { 's3:x-amz-acl': 'false' } }, {}, OPEN],
    [
      'ArnNotEquals honours wildcards',
      { ArnNotEquals: { 'aws:PrincipalArn': `arn:aws:iam::${OWNER}:user/*` } },
      {},
      OPEN,
    ],
    [
      'ARN wildcards stay inside a component',
      { ArnLike: { 'aws:PrincipalArn': 'arn:aws:*:user/u' } },
      {},
      UNSURE,
    ],
    [
      'ForAnyValue match',
      { 'ForAnyValue:StringEquals': { 'aws:PrincipalOrgID': ['o-1', 'o-2'] } },
      { principalOrgId: 'o-1' },
      DENY,
    ],
    [
      'ForAnyValue, key absent',
      { 'ForAnyValue:StringNotEquals': { 'x:k': 'a' } },
      { context: { 'x:k': null } },
      OPEN,
    ],
    [
      'ForAnyValue negated needs one value outside the list',
      { 'ForAnyValue:StringNotEquals': { 'x:k': 'a' } },
      { context: { 'x:k': ['a', 'b'] } },
      DENY,
    ],
    [
      'ForAllValues, key absent',
      { 'ForAllValues:StringEquals': { 'x:k': 'a' } },
      { context: { 'x:k': null } },
      DENY,
    ],
    [
      'ForAllValues, one value outside',
      { 'ForAllValues:StringEquals': { 'x:k': 'a' } },
      { context: { 'x:k': ['a', 'b'] } },
      OPEN,
    ],
    [
      'several values without a set operator',
      { StringEquals: { 'x:k': 'a' } },
      { context: { 'x:k': ['a', 'b'] } },
      UNSURE,
    ],
    [
      'DateLessThan',
      { DateLessThan: { 'aws:CurrentTime': '2099-01-01T00:00:00Z' } },
      { context: { 'aws:CurrentTime': '2026-01-01T00:00:00Z' } },
      DENY,
    ],
    [
      'DateGreaterThan with epoch seconds',
      { DateGreaterThan: { 'aws:EpochTime': '1700000000' } },
      { context: { 'aws:EpochTime': '1600000000' } },
      OPEN,
    ],
    [
      'NumericNotEquals',
      { NumericNotEquals: { 's3:max-keys': '10' } },
      { context: { 's3:max-keys': 11 } },
      DENY,
    ],
    [
      'NumericGreaterThan',
      { NumericGreaterThan: { 's3:max-keys': '10' } },
      { context: { 's3:max-keys': 9 } },
      OPEN,
    ],
    ['Bool', { Bool: { 'aws:SecureTransport': false } }, { secureTransport: false }, DENY],
    ['IpAddress', { IpAddress: { 'aws:SourceIp': '10.0.0.0/8' } }, { sourceIp: '10.1.2.3' }, DENY],
    [
      'NotIpAddress inside',
      { NotIpAddress: { 'aws:SourceIp': '10.0.0.0/8' } },
      { sourceIp: '10.1.2.3' },
      OPEN,
    ],
    [
      'NotIpAddress through a VPC endpoint, where the key is absent',
      { NotIpAddress: { 'aws:SourceIp': '10.0.0.0/8' } },
      { sourceVpce: 'vpce-1' },
      DENY,
    ],
    ['unknown operator', { FutureOp: { 'aws:PrincipalArn': '*' } }, {}, UNSURE],
    [
      'unknown operator next to a condition that fails',
      { FutureOp: { 'x:k': '1' }, StringEquals: { 'aws:SourceVpce': 'vpce-1' } },
      {},
      OPEN,
    ],
    ['source IP not supplied', { IpAddress: { 'aws:SourceIp': '10.0.0.0/8' } }, {}, UNSURE],
    [
      'policy variable',
      {
        StringEquals: {
          'aws:PrincipalArn': 'arn:aws:iam::$'.concat('{aws:PrincipalAccount}:user/u'),
        },
      },
      {},
      DENY,
    ],
  ])('%s', (_name, condition, req, expected) => {
    expect(denyIf(condition, req)).toBe(expected)
  })

  it('an unknown operator in an Allow is not proof of a denial', () => {
    const condition = { FutureOp: { 'x:k': '1' } }
    const identityPolicy = {
      Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*', Condition: condition }],
    }
    expect(decide({}, { identityPolicy })).toBe(UNSURE)
  })
})

describe('eval-access layers', () => {
  const anon = { principalArn: '*' }
  const acl = (permission: string) => ({
    Owner: { ID: 'o' },
    Grants: [{ Grantee: ALL_USERS, Permission: permission }],
  })
  const none = { Owner: { ID: 'o' }, Grants: [] }
  const acls = { ownershipControls: 'ObjectWriter', bucketAcl: none, objectAcl: none }

  it('maps each ACL permission to the actions it grants', () => {
    const objectRead = { ...acls, objectAcl: acl('READ') }
    expect(decide(anon, objectRead)).toBe(OPEN)
    expect(decide({ ...anon, action: 's3:PutObject' }, objectRead)).toBe('IMPLICIT_DENY')
    const bucketRead = { ...acls, bucketAcl: acl('READ') }
    expect(decide(anon, bucketRead)).toBe('IMPLICIT_DENY')
    expect(decide({ ...anon, action: 's3:ListBucket', key: undefined }, bucketRead)).toBe(OPEN)
    const bucketWrite = { ...acls, bucketAcl: acl('WRITE') }
    expect(decide({ ...anon, action: 's3:PutObject' }, bucketWrite)).toBe(OPEN)
    expect(decide({ ...anon, action: 's3:DeleteObject' }, bucketWrite)).toBe('IMPLICIT_DENY')
    expect(decide(anon, { ...objectRead, bucketBpa: { IgnorePublicAcls: true } })).toBe(
      'IMPLICIT_DENY',
    )
    expect(decide(anon, { ...objectRead, ownershipControls: 'BucketOwnerEnforced' })).toBe(
      'IMPLICIT_DENY',
    )
  })

  it('needs Block Public Access to call something public', () => {
    const bucketPolicy = statement('Allow')
    expect(decide(anon, { bucketPolicy })).toBe(OPEN)
    expect(decide(anon, { bucketPolicy, accountBpa: undefined })).toBe(UNSURE)
    expect(decide(anon, { bucketPolicy, accountBpa: { error: 'AccessDenied' } })).toBe(UNSURE)
    expect(decide(anon, { bucketPolicy, bucketBpa: { RestrictPublicBuckets: true } })).toBe(
      'IMPLICIT_DENY',
    )
  })

  it.each(['bucketPolicy', 'identityPolicy', 'ownershipControls', 'bucketOwnerAccountId'])(
    'never says ALLOW without state.%s',
    (field) => {
      const res = evaluateAccess(base, { ...quiet, [field]: undefined })
      expect(res.decision).toBe(UNSURE)
      expect(res.unknowns.join(' ')).toContain(field)
    },
  )

  it('keeps a certain denial certain when other inputs are missing', () => {
    expect(
      evaluateAccess(base, { bucketOwnerAccountId: OWNER, bucketPolicy: statement('Deny') })
        .decision,
    ).toBe(DENY)
  })

  it('reads policies as the AWS CLI prints them and rejects unreadable ones', () => {
    const deny = JSON.stringify(statement('Deny'))
    expect(decide({}, { bucketPolicy: { Policy: deny } })).toBe(DENY)
    expect(decide({}, { bucketPolicy: deny })).toBe(DENY)
    expect(decide({}, { bucketPolicy: { error: 'AccessDenied' } })).toBe(UNSURE)
  })

  it('treats an account principal as delegation, and an exact user as a grant', () => {
    const identityPolicy = { Statement: [] }
    const grant = (AWS: string) => statement('Allow', { Principal: { AWS } })
    expect(decide({}, { identityPolicy, bucketPolicy: grant(`arn:aws:iam::${OWNER}:root`) })).toBe(
      'IMPLICIT_DENY',
    )
    expect(decide({}, { identityPolicy, bucketPolicy: grant(user) })).toBe(OPEN)
    expect(decide({}, { identityPolicy: null, bucketPolicy: grant(user) })).toBe(OPEN)
  })

  it('needs both sides across accounts', () => {
    const principalArn = `arn:aws:iam::${OTHER}:user/x`
    const bucketPolicy = statement('Allow', { Principal: { AWS: principalArn } })
    expect(decide({ principalArn }, { bucketPolicy })).toBe(OPEN)
    expect(decide({ principalArn })).toBe('IMPLICIT_DENY')
    expect(decide({ principalArn }, { bucketPolicy, identityPolicy: null })).toBe('IMPLICIT_DENY')
  })

  it('blocks objects another account owns even when IAM allows them', () => {
    const foreign = {
      ownershipControls: 'ObjectWriter',
      bucketAcl: { Owner: { ID: 'me' }, Grants: [] },
      objectAcl: { Owner: { ID: 'partner' }, Grants: [] as unknown[] },
    }
    expect(decide({}, foreign)).toBe('IMPLICIT_DENY')
    foreign.objectAcl.Grants.push({ Grantee: { ID: 'me' }, Permission: 'FULL_CONTROL' })
    expect(decide({}, foreign)).toBe(OPEN)
  })

  it('needs the KMS key policy once a key is involved', () => {
    const kmsKeyArn = `arn:aws:kms:us-east-1:${OWNER}:key/abc`
    expect(decide({ kmsKeyArn })).toBe(UNSURE)
    const kmsKeyPolicy = statement('Allow', {
      Principal: { AWS: `arn:aws:iam::${OWNER}:root` },
      Action: 'kms:*',
    })
    expect(decide({ kmsKeyArn }, { kmsKeyPolicy })).toBe(OPEN)
    const s3Only = { Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }] }
    const res = evaluateAccess(
      { ...base, kmsKeyArn },
      { ...quiet, kmsKeyPolicy, identityPolicy: s3Only },
    )
    expect(res.decision).toBe('IMPLICIT_DENY')
    expect(res.decidingLayer).toBe('KMS (IAM Identity Policy)')
  })

  it('works as a command line tool', () => {
    const out = execFileSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ request: { ...base, action: 's3:HeadObject' }, state: quiet }),
      encoding: 'utf8',
      env: {},
    })
    expect(JSON.parse(out).decision).toBe('ALLOW')
  })
})
