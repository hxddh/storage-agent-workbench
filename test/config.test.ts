import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { APICallError } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeModelError,
  hasConfiguredModel,
  parseModelSpec,
  resolveLanguageModel,
  verifyModelConnection,
} from '../src/agent/model.js'
import { clearDriverCache, getDriver } from '../src/drivers/registry.js'
import { readAmbientAwsProfile } from '../src/state/ambient.js'
import { closeDb } from '../src/state/db.js'
import {
  getMaxUploadBytes,
  loadMemory,
  probeEnvironment,
  readUserConfig,
  updateUserConfig,
  upsertStorageProfile,
} from '../src/state/files.js'
import {
  checkLatestRelease,
  isNewerSemver,
  resetUpdateCheckCache,
} from '../src/web/update-check.js'

const MIB = 1024 * 1024
const home = homedir()
let runs = 0
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

beforeEach(() => {
  closeDb()
  vi.stubEnv('SAGENT_HOME', join(home, `state-${runs++}`))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  clearDriverCache()
  closeDb()
})

describe('model settings', () => {
  it('has no model until one is set up', () => {
    expect(parseModelSpec()).toBeNull()
    expect(hasConfiguredModel()).toBe(false)
    expect(() => resolveLanguageModel()).toThrow(/No AI model configured/)
  })

  it('keeps saved keys and base URLs of other providers when the model changes', () => {
    updateUserConfig({ provider: 'openai', model: 'openai/some-model', apiKeys: { openai: 'k1' } })
    updateUserConfig({
      provider: 'compatible',
      model: 'compatible/other-model',
      baseUrl: 'https://models.example.com/v1',
      apiKeys: { compatible: 'k2' },
    })
    expect(readUserConfig()).toMatchObject({
      apiKeys: { openai: 'k1', compatible: 'k2' },
      baseUrls: { compatible: 'https://models.example.com/v1' },
    })
    const back = updateUserConfig({ provider: 'openai', model: 'openai/some-model' })
    expect(back.apiKeys).toEqual({ openai: 'k1', compatible: 'k2' })
    expect(back.baseUrls).toEqual({ compatible: 'https://models.example.com/v1' })
    expect(back.baseUrl).toBeUndefined()
  })

  it('keeps the vendor in the model ID of an OpenAI-compatible router', () => {
    updateUserConfig({
      provider: 'compatible',
      model: 'compatible/vendor/some-model',
      baseUrl: 'https://router.example.com/api/v1',
    })
    expect(parseModelSpec()).toEqual({ provider: 'compatible', modelId: 'vendor/some-model' })
    expect(resolveLanguageModel().spec).toBe('compatible/vendor/some-model')
    expect(hasConfiguredModel()).toBe(true)
  })

  it('needs a key for a hosted provider', () => {
    expect(hasConfiguredModel('openai/some-model')).toBe(false)
    expect(() => resolveLanguageModel('openai/some-model')).toThrow(/API key missing/)
    vi.stubEnv('OPENAI_API_KEY', 'k')
    expect(hasConfiguredModel('openai/some-model')).toBe(true)
  })

  it('never sends a key to a metadata address', async () => {
    const fetched = vi.fn()
    vi.stubGlobal('fetch', fetched)
    for (const baseUrl of ['http://169.254.169.254/v1', 'http://metadata.google.internal/v1']) {
      const res = await verifyModelConnection({ provider: 'compatible', apiKey: 'k', baseUrl })
      expect(res.ok).toBe(false)
    }
    expect(fetched).not.toHaveBeenCalled()
  })

  it('turns provider errors into advice', () => {
    const failed = (statusCode?: number, url = 'https://models.example.com') =>
      describeModelError(
        new APICallError({ message: 'details', url, requestBodyValues: {}, statusCode }),
      )
    expect(failed(401)).toMatch(/rejected the API key \(details\)/)
    expect(failed(404)).toMatch(/does not have this model/)
    expect(failed(429)).toMatch(/rate limit or quota/)
    expect(failed(500)).toMatch(/returned an error: details/)
    expect(failed(undefined, 'http://127.0.0.1:11434/v1')).toMatch(/Ollama is not reachable/)
    expect(describeModelError(new Error('disk full'))).toBe('disk full')
  })
})

describe('storage settings', () => {
  it('caps sandbox uploads even when the general limit is raised', () => {
    expect(getMaxUploadBytes('prod')).toBe(512 * MIB)
    expect(getMaxUploadBytes('sandbox')).toBe(64 * MIB)
    vi.stubEnv('SAGENT_MAX_UPLOAD_BYTES', String(1024 * MIB))
    expect(getMaxUploadBytes('prod')).toBe(1024 * MIB)
    expect(getMaxUploadBytes('sandbox')).toBe(64 * MIB)
    vi.stubEnv('SAGENT_SANDBOX_MAX_UPLOAD_BYTES', String(MIB))
    expect(getMaxUploadBytes('sandbox')).toBe(MIB)
    vi.stubEnv('SAGENT_MAX_UPLOAD_BYTES', 'lots')
    expect(getMaxUploadBytes('prod')).toBe(512 * MIB)
  })

  it('reads an AWS profile under its short and its full name', () => {
    write(
      join(home, '.aws', 'credentials'),
      '[prod]\naws_access_key_id = AK\naws_secret_access_key = SK\n',
    )
    write(
      join(home, '.aws', 'config'),
      '[profile prod]\nregion = eu-west-1\nendpoint_url = http://127.0.0.1:9000\n',
    )
    for (const name of ['prod', 'aws:prod']) {
      expect(readAmbientAwsProfile(name)).toMatchObject({
        name: 'aws:prod',
        provider: 'aws',
        region: 'eu-west-1',
        endpoint: 'http://127.0.0.1:9000',
        accessKeyId: 'AK',
      })
    }
    expect(getDriver('prod').id).toBe('aws:prod')
  })

  it('lists what is configured on this machine without contacting anything', () => {
    write(join(home, '.aws', 'config'), '[default]\n[profile prod]\n')
    write(join(home, '.config', 'rclone', 'rclone.conf'), '[drive]\ntype = drive\n')
    write(join(home, '.mc', 'config.json'), '{"aliases":{"local":{}}}')
    const env = probeEnvironment('/work')
    expect(env).toMatchObject({
      cwd: '/work',
      connections: [],
      awsEnvActive: false,
      rcloneRemotes: ['drive'],
      minioAliases: ['local'],
    })
    expect(env.awsProfiles).toEqual(expect.arrayContaining(['default', 'prod']))
  })

  it('keeps drivers of other connections when one connection changes', () => {
    for (const name of ['a', 'b']) {
      upsertStorageProfile({
        name,
        provider: 'minio',
        region: 'us-east-1',
        endpoint: 'http://127.0.0.1:9000',
        accessKeyId: 'AK',
        secretAccessKey: 'SK',
      })
    }
    const a = getDriver('a') as ReturnType<typeof getDriver> & { destroy(): void }
    const destroy = vi.spyOn(a, 'destroy')
    clearDriverCache('b')
    expect(getDriver('A')).toBe(a)
    clearDriverCache()
    expect(getDriver('a')).not.toBe(a)
    // A transfer may still be using it.
    expect(destroy).not.toHaveBeenCalled()
  })

  it('shows the demo only when nothing is connected, never for a misspelt name', () => {
    vi.stubEnv('AWS_CONFIG_FILE', '/nonexistent')
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', '/nonexistent')
    vi.stubEnv('PATH', '')
    expect(getDriver().provider).toBe('sandbox')
    expect(() => getDriver('typo')).toThrow(/"typo" not found/)
  })

  it('reads the notes of the user and of the project', () => {
    const cwd = join(home, 'project')
    expect(loadMemory(cwd)).toEqual({ globalMemory: '', projectContext: '' })
    write(join(process.env.SAGENT_HOME!, 'MEMORY.md'), 'logs use alias/logs')
    write(join(cwd, 'STORAGE.md'), '# Team rules')
    expect(loadMemory(cwd)).toEqual({
      globalMemory: 'logs use alias/logs',
      projectContext: '# Team rules',
    })
  })
})

describe('update check', () => {
  const release = (tag: string) => {
    const fetched = vi.fn(async () => Response.json({ tag_name: tag }))
    vi.stubGlobal('fetch', fetched)
    return fetched
  }
  beforeEach(resetUpdateCheckCache)

  it('compares versions as numbers', () => {
    expect(isNewerSemver('v58.10.0', '58.9.9')).toBe(true)
    expect(isNewerSemver('58.2.0', '58.10.0')).toBe(false)
    expect(isNewerSemver('58.2.0', '58.2.0')).toBe(false)
  })

  it('contacts nobody unless asked or switched on', async () => {
    const fetched = release('v9999.1.0')
    expect(await checkLatestRelease(false)).toMatchObject({ checked: false, enabled: false })
    expect(fetched).not.toHaveBeenCalled()
    expect(await checkLatestRelease(true)).toMatchObject({
      checked: true,
      updateAvailable: true,
      latestVersion: '9999.1.0',
    })
    updateUserConfig({ autoUpdateCheck: true })
    resetUpdateCheckCache()
    expect(await checkLatestRelease(false)).toMatchObject({ checked: true, enabled: true })
    await checkLatestRelease(false)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('stays off when the environment says so, even for a manual check', async () => {
    const fetched = release('v9999.1.0')
    updateUserConfig({ autoUpdateCheck: true })
    vi.stubEnv('SAGENT_NO_UPDATE_CHECK', '1')
    expect(await checkLatestRelease(true)).toMatchObject({ checked: false, updateAvailable: false })
    expect(fetched).not.toHaveBeenCalled()
  })

  it('ignores an answer that is not a version', async () => {
    release('"><script>')
    expect(await checkLatestRelease(true)).toMatchObject({ checked: false, releaseUrl: null })
  })
})
