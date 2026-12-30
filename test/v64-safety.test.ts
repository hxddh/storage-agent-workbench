/** What leaves this computer, what the agent may read, and who may show the workbench. */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProxyAgent, proxyFor } from '../src/drivers/proxy.js'
import { asBosProfile, S3StorageDriver } from '../src/drivers/s3.js'
import { SandboxStorageDriver } from '../src/drivers/sandbox.js'
import type { StorageDriver } from '../src/drivers/types.js'
import { checkConnection } from '../src/engine/checkup.js'
import { PermissionGate } from '../src/safety/policy.js'
import { isProtectedCredentialPath } from '../src/safety/redact.js'
import { buildCoreTools } from '../src/tools/index.js'
import { startWebServer } from '../src/web/server.js'

describe('a connection check that is passed on', () => {
  const check = (over: Partial<StorageDriver>, bucket?: string) => {
    const driver = new SandboxStorageDriver() as StorageDriver
    return checkConnection(Object.assign(driver, over), bucket)
  }
  const fails = (message: string): Partial<StorageDriver> => ({
    listBuckets: async () => [{ name: 'ops' }, { name: 'payroll-2026' }],
    listObjects: async () =>
      ({
        objects: [{ key: 'hr records/2026 salary (new).parquet', isFolder: false, size: 1 }],
        folders: [],
      }) as never,
    statObject: async () => Promise.reject(new Error(message)),
  })

  it.each([
    ['arn:aws:sts::123456789012:assumed-role/Admin/jane.doe@corp.example', /jane|1234|Admin/],
    ['User jane.doe@corp.example is not allowed', /jane|corp/],
    ['Account 123456789012 or 1234567890123456', /1234/],
    ['GET /ops/hr%20records/2026%20salary%20(new).parquet', /salary|hr/],
    ['GET /ops/hr%20records/2026%20salary%20%28new%29.parquet', /salary|hr/],
    ['GET /ops/hr+records/2026+salary+%28new%29.parquet', /salary|hr/],
    ['Key hr%20records%2F2026%20salary%20(new).parquet', /salary|hr/],
    ['no access to payroll-2026', /payroll/],
    ['key LTAI5tExampleKeyId99', /LTAI/],
    ['uid=0a1b2c3d4e5f60718293a4b5c6d7e8f9', /0a1b/],
    ['connect ECONNREFUSED 192.168.7.20:9000', /192/],
    ['arn:aws:s3:::ops/hr records/2026 salary (new).parquet', /salary|ops|hr/],
    ['acs:ram::1234567890123456:user/jane', /jane|1234/],
  ])('hides what is private in "%s"', async (message, secret) => {
    const { items } = await check(fails(message))
    const said = items.find((i) => i.what === 'Read an object')!.detail
    expect(said).toMatch(/<\w[\w ]*>/)
    expect(said).not.toMatch(secret)
  })

  it('leaves ordinary words alone', async () => {
    const { items } = await check(fails('The server stops. Operation dropped at ops'))
    expect(items.find((i) => i.what === 'Read an object')!.detail).toBe(
      'The server stops. Operation dropped at <bucket>',
    )
  })

  it.each([
    ['r2', `https://${'a1'.repeat(16)}.r2.cloudflarestorage.com`, /^https:\/\/<account>\.r2/],
    ['minio', 'https://minio.corp.internal:9000', /^https:\/\/<own host>$/],
    ['oss', 'https://oss-cn-hangzhou.aliyuncs.com', /^https:\/\/oss-cn-hangzhou\.aliyuncs\.com$/],
  ])('shows the %s address only when it is one of the cloud', async (provider, endpoint, want) => {
    const over = { ...fails(`getaddrinfo ENOTFOUND ${new URL(endpoint).hostname}`), endpoint }
    const report = await check({ ...over, provider: provider as never })
    expect(report.endpoint).toMatch(want)
    expect(JSON.stringify(report)).not.toMatch(/corp|a1a1/)
  })
})

describe('local files', () => {
  const cwd = mkdtempSync(join(homedir(), 'project-'))
  const other = mkdtempSync(join(tmpdir(), 'other-'))
  writeFileSync(join(cwd, 'a.txt'), 'inside')
  writeFileSync(join(other, 'b.txt'), 'outside')
  writeFileSync(join(other, 'c.txt'), 'outside too')

  const read = (gate: PermissionGate, path: string, dir = cwd): Promise<string> =>
    (buildCoreTools({ cwd: dir, gate }).read_file as any).execute({ path }, {})

  it('are read without asking only inside the project', async () => {
    const asked: string[] = []
    const gate = new PermissionGate('default', async (req) => {
      asked.push(req.preview)
      return asked.length === 1 ? 'deny' : 'allow-session'
    })
    expect(await read(gate, 'a.txt')).toContain('inside')
    expect(asked).toEqual([])
    await expect(read(gate, join(other, 'b.txt'))).rejects.toThrow(/declined/)
    expect(await read(gate, join(other, 'b.txt'))).toContain('outside')
    expect(await read(gate, join(other, 'c.txt'))).toContain('outside too')
    expect(asked).toHaveLength(2)
    await read(gate, tmpdir())
    expect(asked).toHaveLength(3)
  })
  it('stay unread when nobody can be asked', async () => {
    await expect(read(new PermissionGate('default'), join(other, 'b.txt'))).rejects.toThrow(
      /nobody can be asked/,
    )
  })
  it('a home folder as project is no limit', async () => {
    writeFileSync(join(homedir(), 'diary.txt'), 'dear')
    const gate = new PermissionGate('default')
    await expect(read(gate, 'diary.txt', homedir())).rejects.toThrow(/nobody can be asked/)
    await expect(read(gate, join(homedir(), 'diary.txt'), '/')).rejects.toThrow(/nobody/)
  })
  it.each([
    '~/.kube/config',
    '~/.docker/config.json',
    '~/.aliyun/config.json',
    '~/.tccli/default.credential',
    '~/.config/gh/hosts.yml',
    '~/.git-credentials',
    '~/.npmrc',
    '~/.gnupg/private-keys-v1.d/a.key',
    '~/.pypirc',
    '~/.ssh/config',
    'server.pem',
    'deploy/id_rsa',
  ])('%s is never read', (path) => {
    expect(isProtectedCredentialPath(path, cwd)).toBe(true)
  })
  it.each(['main.tf', 'notes/keys.md', 'docker/compose.yml', '.github/workflows/ci.yml'])(
    '%s can be read',
    (path) => {
      expect(isProtectedCredentialPath(path, cwd)).toBe(false)
    },
  )
  it('finds the own folder under any spelling', () => {
    const home = process.env.SAGENT_HOME!
    mkdirSync(home, { recursive: true })
    expect(isProtectedCredentialPath(join(home.toUpperCase(), 'state.db'))).toBe(true)
  })
})

describe('the workbench page', () => {
  it('cannot be framed and runs only its own scripts', async () => {
    const srv = await startWebServer({ cwd: tmpdir(), mode: 'default', port: 0 })
    try {
      const page = await fetch(srv.url)
      const policy = page.headers.get('content-security-policy')!
      expect(page.headers.get('x-frame-options')).toBe('DENY')
      expect(policy).toContain("frame-ancestors 'none'")
      expect(policy).toMatch(/script-src 'self' 'sha256-[\w+/=]+'/)
      expect(policy).not.toMatch(/script-src[^;]*unsafe/)
      const api = await fetch(`${srv.url}/api/health`)
      expect(api.headers.get('x-content-type-options')).toBe('nosniff')
      const cookie = { cookie: `sagent_auth_${new URL(srv.url).port}=${srv.token}` }
      await fetch(`${srv.url}/api/audit?demo=1`, { headers: cookie })
    } finally {
      await srv.close()
    }
  })
})

describe('a proxy', () => {
  const env = { HTTPS_PROXY: 'http://user:p%40ss@proxy.corp:3128', NO_PROXY: '.aliyuncs.com,x.y' }
  it.each([
    ['s3.amazonaws.com', true],
    ['oss-cn-hangzhou.aliyuncs.com', false],
    ['aliyuncs.com', false],
    ['notaliyuncs.com', true],
    ['x.y', false],
    ['localhost', false],
    ['127.0.0.1', false],
    ['192.168.1.4', false],
    ['8.8.8.8', true],
  ])('%s: %s', (host, used) => {
    expect(Boolean(proxyFor(host, env))).toBe(used)
    expect(proxyFor(host, {})).toBeUndefined()
    expect(proxyFor(host, { ...env, NO_PROXY: '*' })).toBeUndefined()
  })

  it('carries S3 requests, and its refusal is told', async () => {
    const seen: Array<[string | undefined, string | undefined]> = []
    const proxy = createServer()
    proxy.on('connect', (req, socket) => {
      seen.push([req.url, req.headers['proxy-authorization']])
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    })
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
    const { port } = proxy.address() as AddressInfo
    const saved = { ...process.env }
    for (const k of Object.keys(process.env))
      if (/^(no|https?|all)_proxy$/i.test(k)) delete process.env[k]
    process.env.HTTPS_PROXY = `http://user:p%40ss@127.0.0.1:${port}`
    try {
      const driver = new S3StorageDriver({
        name: 'p',
        provider: 'aws',
        region: 'us-east-1',
        accessKeyId: 'a',
        secretAccessKey: 'b',
      })
      await expect(driver.listBuckets()).rejects.toThrow(/proxy .* refused .*407/i)
      expect(seen[0]).toEqual([
        's3.us-east-1.amazonaws.com:443',
        `Basic ${Buffer.from('user:p@ss').toString('base64')}`,
      ])
      expect(new ProxyAgent()).toBeInstanceOf(ProxyAgent)
    } finally {
      process.env = saved
      proxy.close()
    }
  })
})

describe('BOS addresses', () => {
  const at = (endpoint: string) =>
    asBosProfile({ name: 'b', provider: 's3-compatible', region: '', endpoint } as never).endpoint
  it('uses http where BOS has nothing else', () => {
    expect(at('https://fwh.bcebos.com')).toBe('http://s3.fwh.bcebos.com')
    expect(at('https://s3.hkg.bcebos.com')).toBe('http://s3.hkg.bcebos.com')
    expect(at('https://bj.bcebos.com')).toBe('https://s3.bj.bcebos.com')
    expect(at('http://bj.bcebos.com')).toBe('http://s3.bj.bcebos.com')
  })
})
