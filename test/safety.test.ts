import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChangeView } from '../src/change/kernel.js'
import { CosStorageDriver } from '../src/drivers/cos.js'
import { OssStorageDriver } from '../src/drivers/oss.js'
import { S3StorageDriver } from '../src/drivers/s3.js'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  DeniedError,
  loadDenyRules,
  PermissionGate,
} from '../src/safety/policy.js'
import {
  buildSanitizedChildEnv,
  clearRuntimeSecrets,
  isProtectedCredentialPath,
  redactSecrets,
} from '../src/safety/redact.js'
import {
  assertSafeCosEndpoint,
  assertSafeExternalUrl,
  isMetadataOrLinkLocalHost,
  validateBucketName,
} from '../src/safety/url.js'
import { readUserConfig, updateUserConfig, upsertStorageProfile } from '../src/state/files.js'
import { readLocalFile } from '../src/tools/files.js'

const sagentHome = process.env.SAGENT_HOME!
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

afterEach(() => {
  vi.unstubAllEnvs()
  clearRuntimeSecrets()
})

describe('external addresses', () => {
  it.each([
    '169.254.169.254',
    '169.254.170.2',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.google.internal.',
    'METADATA.goog',
    '::ffff:169.254.169.254',
    '::ffff:100.100.100.200',
    'fe80::1',
    'fe90::1',
    'fd00:ec2::254',
  ])('blocks the metadata or link-local host %s', (host) => {
    expect(isMetadataOrLinkLocalHost(host)).toBe(true)
    const url = `http://${host.includes(':') ? `[${host}]` : host}/latest/meta-data/`
    expect(() => assertSafeExternalUrl(url)).toThrow(/Blocked/)
  })

  it.each(['http://localhost:9000', 'http://127.0.0.1:11434/v1', 'https://s3.example.com'])(
    'allows %s',
    (url) => {
      expect(assertSafeExternalUrl(url).href).toContain(url)
    },
  )

  it.each(['file:///etc/passwd', 'ftp://example.com', 'https://{x}.example.com', 'nonsense'])(
    'refuses %s',
    (url) => {
      expect(() => assertSafeExternalUrl(url)).toThrow()
    },
  )

  it('checks a COS endpoint after its placeholders are filled in', () => {
    const blocked: Array<[string, string, string?]> = [
      ['http://169.254.169.254', 'ap-guangzhou'],
      ['https://metadata.google.internal', 'ap-guangzhou'],
      ['http://{Region}', '169.254.169.254'],
      ['http://{Bucket}', 'ap-guangzhou', '169.254.169.254'],
      ['http://{x}metadata.google.internal', 'ap-guangzhou'],
      ['http://{Bucket}.metadata.google.internal', 'ap-guangzhou'],
    ]
    for (const args of blocked) {
      expect(() => assertSafeCosEndpoint(...args), args.join(' ')).toThrow(/Blocked/)
    }
    expect(assertSafeCosEndpoint('https://{Bucket}.cos.custom.internal', 'r', 'b-1').host).toBe(
      'b-1.cos.custom.internal',
    )
  })

  it('no driver can be built for a metadata endpoint', () => {
    const at = (endpoint: string, region = 'r') => ({
      name: 'x',
      provider: 's3-compatible' as const,
      region,
      endpoint,
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
    })
    expect(() => new S3StorageDriver(at('http://169.254.169.254'))).toThrow(/Blocked/)
    expect(() => new S3StorageDriver(at('http://metadata.google.internal.'))).toThrow(/Blocked/)
    expect(() => new OssStorageDriver(at('http://100.100.100.200'))).toThrow(/Blocked/)
    expect(() => new CosStorageDriver(at('http://[fe90::1]'))).toThrow(/Blocked/)
    expect(() => new CosStorageDriver(at('http://{Region}', '169.254.169.254'))).toThrow(/Blocked/)
  })
})

describe('bucket names', () => {
  it.each([
    '',
    'ab',
    'UpperCase',
    'has_underscore',
    '-starts-hyphen',
    'ends-hyphen-',
    'two..dots',
    'dot.-hyphen',
    '192.168.1.1',
    '../etc/passwd',
    'a'.repeat(64),
    { bad: true },
    null,
  ])('refuses %j', (name) => {
    expect(validateBucketName(name).ok).toBe(false)
  })

  it('accepts a valid name', () => {
    expect(validateBucketName(' prod-datalake.2026 ')).toEqual({
      ok: true,
      name: 'prod-datalake.2026',
    })
  })
})

describe('secret redaction', () => {
  it('removes credentials but keeps account IDs and ARNs', () => {
    const out = redactSecrets(
      [
        'Account 123456789012 arn:aws:s3:::prod-bucket',
        'Authorization: Basic dXNlcjpwYXNzMTIz',
        'Authorization: Bearer supersecrettoken1234567890',
        'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, Signature=deadbeef1234567890',
        'https://acct.blob.core.windows.net/c/f?sv=2022&sig=SuperSecretSasSig',
        '{"apiKey":"plain-model-key-xyz","clientSecret":"cs-top-secret"}',
        'OSS_ACCESS_KEY_SECRET=my_oss_secret_123456 COS_SECRET_KEY=my_cos_secret_654321',
        'accessKeySecret: abcdef1234567890',
      ].join('\n'),
    )
    expect(out).toContain('123456789012 arn:aws:s3:::prod-bucket')
    for (const secret of [
      'dXNlcjpwYXNzMTIz',
      'supersecrettoken1234567890',
      'deadbeef1234567890',
      'SuperSecretSasSig',
      'plain-model-key-xyz',
      'cs-top-secret',
      'my_oss_secret_123456',
      'my_cos_secret_654321',
      'abcdef1234567890',
    ]) {
      expect(out).not.toContain(secret)
    }
  })

  it('removes saved keys and environment secrets wherever they appear', () => {
    updateUserConfig({ apiKeys: { compatible: 'model-key-0123456789' } })
    upsertStorageProfile({
      name: 'redact',
      provider: 'minio',
      region: 'r',
      accessKeyId: 'AK',
      secretAccessKey: 'storage-key-0123456789',
      sessionToken: 'session-0123456789',
    })
    clearRuntimeSecrets()
    readUserConfig()
    vi.stubEnv('TENCENTCLOUD_SECRET_KEY', 'ambient-0123456789')
    const out = redactSecrets(
      'a model-key-0123456789 b storage-key-0123456789 c session-0123456789 d ambient-0123456789',
    )
    expect(out).toBe(
      'a [REDACTED_SECRET] b [REDACTED_SECRET] c [REDACTED_SECRET] d [REDACTED_SECRET]',
    )
  })

  it('gives child processes no model key or workbench token', () => {
    vi.stubEnv('OPENAI_API_KEY', 'k1')
    vi.stubEnv('SAGENT_WEB_TOKEN', 'k2')
    vi.stubEnv('AWS_PROFILE', 'prod')
    const env = buildSanitizedChildEnv({ EXTRA: 'x' })
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.SAGENT_WEB_TOKEN).toBeUndefined()
    expect(env).toMatchObject({ AWS_PROFILE: 'prod', EXTRA: 'x' })
  })
})

describe('secret redaction in unusual text', () => {
  const secret = String.raw`ab\cd"SuperSecretRest123`

  it('hides a whole value that has backslashes and quotes in it, also as JSON inside JSON', () => {
    const plain = JSON.stringify({ password: secret, after: 'kept' })
    for (const text of [plain, JSON.stringify(plain), JSON.stringify(JSON.stringify(plain))]) {
      const out = redactSecrets(text)
      expect(out).not.toMatch(/SuperSecret/)
      expect(out).toContain('kept')
    }
    expect(redactSecrets(String.raw`DB_PASSWORD=abcdef\ghiSuperSecret`)).not.toMatch(/SuperSecret/)
    expect(redactSecrets('DB_PASSWORD=abcdef1\nNEXT=kept')).toBe(
      'DB_PASSWORD=[REDACTED]\nNEXT=kept',
    )
  })

  it('takes no quadratic time on long runs of one kind of character', () => {
    const started = performance.now()
    for (const run of [
      'ACGT'.repeat(75_000),
      '\\'.repeat(300_000),
      '-----BEGIN PRIVATE KEY-----'.repeat(2_000),
    ])
      redactSecrets(run)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

describe('reading local files', () => {
  const cwd = mkdtempSync(join(homedir(), 'work-'))

  it.each([
    '~/.aws/credentials',
    '~/.aws/config',
    '~/.aws/sso/cache/a.json',
    '~/.ssh/id_ed25519',
    '~/.netrc',
    '~/.ossutilconfig',
    '~/.cos.yaml',
    '~/.mc/config.json',
    '~/.azure/accessTokens.json',
    '~/.config/rclone/rclone.conf',
    '~/.config/gcloud/application_default_credentials.json',
    join(sagentHome, 'state.db'),
    join(sagentHome, 'mcp.json'),
    join(sagentHome, 'sessions', 'a.jsonl'),
  ])('refuses %s', (path) => {
    write(path.replace('~', homedir()), 'secret')
    expect(isProtectedCredentialPath(path, cwd)).toBe(true)
    expect(() => readLocalFile({ cwd, path })).toThrow(/not readable here/)
  })

  it('refuses a link that leads to credentials', () => {
    write(join(homedir(), '.aws', 'credentials'), 'aws_secret_access_key = x')
    symlinkSync(join(homedir(), '.aws', 'credentials'), join(cwd, 'notes.txt'))
    symlinkSync(join(homedir(), '.aws'), join(cwd, 'docs'))
    expect(() => readLocalFile({ cwd, path: 'notes.txt' })).toThrow(/not readable here/)
    expect(() => readLocalFile({ cwd, path: 'docs/credentials' })).toThrow(/not readable here/)
    expect(() => readLocalFile({ cwd, path: 'docs/not-there-yet/../config' })).toThrow(
      /not readable here/,
    )
  })

  it('reads notes, skills and project files, redacted and in slices', () => {
    write(join(sagentHome, 'MEMORY.md'), 'remember')
    write(join(sagentHome, 'skills', 'a', 'SKILL.md'), 'how to')
    write(join(cwd, 'main.tf'), 'one\nsecret_key = "abcdef1234567890"\nthree\nfour')
    expect(readLocalFile({ cwd, path: join(sagentHome, 'MEMORY.md') })).toContain('remember')
    expect(readLocalFile({ cwd, path: join(sagentHome, 'skills/a/SKILL.md') })).toContain('how to')
    const text = readLocalFile({ cwd, path: 'main.tf', offset: 2, limit: 2 })
    expect(text).toContain('(lines 2-3 of 4)')
    expect(text).toContain('3: three')
    expect(text).not.toMatch(/abcdef1234567890|one|four/)
    expect(readLocalFile({ cwd, path: '.' })).toContain('main.tf')
    expect(() => readLocalFile({ cwd, path: 'missing' })).toThrow(/not found/)
  })
})

describe('permission gate', () => {
  const policy = join(sagentHome, 'policy.json')
  afterEach(() => rmSync(policy, { force: true }))

  const answers = (...decisions: ApprovalDecision[]) => {
    const asked: ApprovalRequest[] = []
    const prompter = async (req: ApprovalRequest) => {
      asked.push(req)
      return decisions[asked.length - 1] ?? 'deny'
    }
    return { asked, prompter }
  }
  const call = (destructive = false) => ({
    tool: 'mcp_x_write',
    input: { path: 'a' },
    reason: 'Run write',
    destructive,
  })
  const change = { title: 'Delete 2 objects', diff: '- a\n- b' } as ChangeView

  it('asks once per session for a write, but every time for a destructive tool', async () => {
    const { asked, prompter } = answers('allow-session', 'allow-session', 'allow-once', 'deny')
    const gate = new PermissionGate('default', prompter)
    await gate.askTool(call())
    await gate.askTool(call())
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ sessionGrant: true, preview: '{\n  "path": "a"\n}' })
    await gate.askTool(call(true))
    await gate.askTool(call(true))
    expect(asked).toHaveLength(3)
    expect(asked[2]!.sessionGrant).toBe(false)
    await expect(gate.askTool(call(true))).rejects.toThrow(DeniedError)
  })

  it('runs no external write in plan mode or when nobody can be asked', async () => {
    const { asked, prompter } = answers('allow-once')
    await expect(new PermissionGate('plan', prompter).askTool(call())).rejects.toThrow(/plan mode/)
    expect(asked).toHaveLength(0)
    await expect(new PermissionGate('default').askTool(call())).rejects.toThrow(/approval/)
  })

  it('never offers to allow cloud changes for the session, and leaves them pending in plan mode', async () => {
    const { asked, prompter } = answers('allow-once', 'deny')
    const gate = new PermissionGate('default', prompter)
    expect(await gate.askChange(change)).toMatchObject({ answer: 'yes' })
    expect(await gate.askChange(change)).toEqual({ answer: 'no' })
    expect(asked[0]).toMatchObject({ sessionGrant: false, preview: change.diff })
    expect(await new PermissionGate('plan', prompter).askChange(change)).toEqual({
      answer: 'later',
    })
    expect(await new PermissionGate('default').askChange(change)).toEqual({ answer: 'later' })
    expect(asked).toHaveLength(2)
  })

  it('blocks what a deny rule matches, including the input', () => {
    expect(loadDenyRules()).toEqual([])
    write(policy, JSON.stringify({ deny: ['prod-secrets', '^mcp_'] }))
    const gate = new PermissionGate('default')
    expect(() => gate.assertAllowed('inspect_storage', { bucket: 'PROD-secrets' })).toThrow(
      DeniedError,
    )
    expect(() => gate.assertAllowed('mcp_x_read', {})).toThrow(DeniedError)
    expect(() => gate.assertAllowed('inspect_storage', { bucket: 'other' })).not.toThrow()
  })

  it.each([
    '{not json',
    '[]',
    'null',
    '{"deny":"prod"}',
    '{"deny":[""]}',
    '{"deny":["("]}',
    '{"deny":[],"allow":["x"]}',
  ])('does not start with a policy it cannot understand: %s', (text) => {
    write(policy, text)
    expect(() => new PermissionGate('default')).toThrow(/is not valid/)
  })
})
