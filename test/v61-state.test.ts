import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, findLegacyHome, getDb, getStatePath, transact } from '../src/state/db.js'
import {
  appendSessionMessage,
  createSession,
  getMaxUploadBytes,
  loadSession,
  readUserConfig,
  removeStorageProfile,
  resolveStorageProfile,
  rewriteSession,
  type StorageProfile,
  setDefaultStorageProfile,
  setSessionSummary,
  updateUserConfig,
  upsertStorageProfile,
} from '../src/state/files.js'
import { freshHome } from './helpers/home.js'

let env: ReturnType<typeof freshHome>
beforeEach(() => {
  env = freshHome()
})
afterEach(() => env.cleanup())

const profile = (name: string, extra: Partial<StorageProfile> = {}): StorageProfile => ({
  name,
  provider: 'aws',
  region: 'us-east-1',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret-for-tests',
  ...extra,
})

describe('the state database', () => {
  it.skipIf(process.platform === 'win32')('is readable by the owner only', () => {
    upsertStorageProfile(profile('a'))
    for (const suffix of ['', '-wal', '-shm']) {
      expect(statSync(getStatePath() + suffix).mode & 0o077).toBe(0)
    }
  })

  it('refuses a damaged file and leaves it untouched', () => {
    upsertStorageProfile(profile('a'))
    closeDb()
    const junk = Buffer.from('this is not a database, but it may be somebody’s data'.repeat(40))
    writeFileSync(getStatePath(), junk)
    expect(() => readUserConfig()).toThrow(/left untouched/)
    expect(() => upsertStorageProfile(profile('b'))).toThrow(/left untouched/)
    expect(readFileSync(getStatePath()).equals(junk)).toBe(true)
  })

  it('refuses a file from a newer version', () => {
    const db = new DatabaseSync(getStatePath())
    db.exec('PRAGMA user_version = 9999')
    db.close()
    expect(() => getDb()).toThrow(/newer version/)
  })

  it('undoes everything when a transaction fails', () => {
    upsertStorageProfile(profile('a'))
    expect(() =>
      transact(() => {
        removeStorageProfile('a')
        throw new Error('stop')
      }),
    ).toThrow('stop')
    expect(readUserConfig().storageProfiles).toHaveLength(1)
  })

  it('finds the old home but does not read or change it', () => {
    const home = process.env.HOME
    delete process.env.SAGENT_HOME
    process.env.HOME = env.home
    try {
      expect(findLegacyHome()).toBeUndefined()
      mkdirSync(join(env.home, '.sagent'))
      writeFileSync(
        join(env.home, '.sagent', 'config.json'),
        '{"storageProfiles":[{"name":"old"}]}',
      )
      expect(findLegacyHome()).toBe(join(env.home, '.sagent'))
      expect(readUserConfig().storageProfiles).toEqual([])
      expect(existsSync(join(env.home, '.storage-agent', 'state.db'))).toBe(true)
    } finally {
      closeDb()
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
      process.env.SAGENT_HOME = env.home
    }
  })
})

describe('connections and settings', () => {
  it('matches names without case, replaces in place and keeps a valid default', () => {
    upsertStorageProfile(profile('Prod'))
    upsertStorageProfile(profile('dev'))
    upsertStorageProfile(profile('prod', { region: 'eu-west-1' }))
    expect(readUserConfig().storageProfiles?.map((p) => p.name)).toEqual(['prod', 'dev'])
    expect(resolveStorageProfile('PROD').region).toBe('eu-west-1')
    // Adding a connection does not take the place of the default one. Only a person does that.
    expect(resolveStorageProfile().name).toBe('prod')
    expect(setDefaultStorageProfile('nope')).toBeUndefined()
    expect(setDefaultStorageProfile('DEV')).toBe('dev')
    expect(resolveStorageProfile().name).toBe('dev')
    expect(removeStorageProfile('DEV')).toBe(true)
    expect(resolveStorageProfile().name).toBe('prod')
    expect(removeStorageProfile('nope')).toBe(false)
  })

  it('never falls back to another connection when a named one is missing', () => {
    upsertStorageProfile(profile('prod'))
    expect(() => resolveStorageProfile('prdo')).toThrow(/not found/)
  })

  it('does not send one provider’s base URL to another', () => {
    updateUserConfig({ provider: 'openai', baseUrl: 'https://proxy.example' })
    const cfg = updateUserConfig({ provider: 'anthropic' })
    expect(cfg.baseUrls).toEqual({ openai: 'https://proxy.example' })
  })

  it('reads the upload limit in bytes', () => {
    process.env.SAGENT_MAX_UPLOAD_BYTES = '1000'
    expect(getMaxUploadBytes('x')).toBe(1000)
    process.env.SAGENT_MAX_UPLOAD_BYTES = 'lots'
    expect(getMaxUploadBytes('x')).toBe(512 * 1024 * 1024)
    delete process.env.SAGENT_MAX_UPLOAD_BYTES
  })
})

describe('sessions', () => {
  it('keeps the full transcript next to a summary', () => {
    const s = createSession('/tmp')
    for (let i = 0; i < 4; i++) {
      const m = { role: 'user' as const, content: `m${i}` }
      s.messages.push(m)
      appendSessionMessage(s.meta.id, m)
    }
    setSessionSummary(s, { text: 'so far', upTo: 2 })
    expect(loadSession(s.meta.id)).toMatchObject({
      messages: [{ content: 'm0' }, {}, {}, { content: 'm3' }],
      summary: { text: 'so far', upTo: 2 },
    })
    rewriteSession(s)
    expect(loadSession(s.meta.id)?.summary?.upTo).toBe(2)
  })

  it('loses only the line a crash cut short, not the next one', () => {
    const s = createSession('/tmp')
    const file = join(env.home, 'sessions', `${s.meta.id}.jsonl`)
    appendFileSync(file, '{"type":"msg","message":{"role":"us')
    expect(loadSession(s.meta.id)?.messages).toEqual([])
    appendSessionMessage(s.meta.id, { role: 'user', content: 'after' })
    expect(loadSession(s.meta.id)?.messages).toEqual([{ role: 'user', content: 'after' }])
  })

  it('refuses ids that could leave the folder', () => {
    expect(() => loadSession('../../etc/passwd')).toThrow(/Invalid session/)
  })
})
