/**
 * Local AES-256-GCM authenticated vault for cloud credentials, webhook secrets, and LLM API keys.
 *
 * - Never writes secrets in plaintext to SQLite, logs, or RPC responses.
 * - Master key backend priority:
 *   1. Explicitly injected 32-byte key (`injected`)
 *   2. Existing `<dataDir>/.vault-key` (`keyfile-0600`) for deterministic headless/CLI compatibility
 *   3. OS Native Keychain (`os-keychain`: macOS `security`, Linux `secret-tool`) when
 *      `SAGENT_USE_KEYCHAIN=1` is enabled, with safe fallback to `0600` keyfile.
 */
import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const PREFIX = 'v2:gcm:'

export type VaultKeyBackend = 'injected' | 'os-keychain' | 'keyfile-0600'

export interface VaultOptions {
  masterKey?: Buffer
  useOsKeychain?: boolean
}

export class Vault {
  private readonly key: Buffer
  readonly keyBackend: VaultKeyBackend

  constructor(dataDir: string, masterKeyOrOpts?: Buffer | VaultOptions) {
    const opts: VaultOptions = Buffer.isBuffer(masterKeyOrOpts)
      ? { masterKey: masterKeyOrOpts }
      : (masterKeyOrOpts ?? {})

    if (opts.masterKey) {
      if (opts.masterKey.length !== 32) {
        throw new Error('Vault master key must be exactly 32 bytes.')
      }
      this.key = Buffer.from(opts.masterKey)
      this.keyBackend = 'injected'
      return
    }

    const wantKeychain = opts.useOsKeychain ?? process.env.SAGENT_USE_KEYCHAIN === '1'
    const keyPath = join(dataDir, '.vault-key')
    const accountTag = `vault-${createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 12)}`

    if (wantKeychain && !existsSync(keyPath)) {
      const existingKc = tryReadOsKeychain(accountTag)
      if (existingKc) {
        this.key = existingKc
        this.keyBackend = 'os-keychain'
        return
      }
      const generated = randomBytes(32)
      if (tryWriteOsKeychain(accountTag, generated)) {
        this.key = generated
        this.keyBackend = 'os-keychain'
        return
      }
    }

    if (existsSync(keyPath)) {
      const hex = readFileSync(keyPath, 'utf8').trim()
      const decoded = Buffer.from(hex, 'hex')
      if (decoded.length !== 32) throw new Error(`Corrupt vault key at ${keyPath}`)
      this.key = decoded
      this.keyBackend = 'keyfile-0600'
    } else {
      mkdirSync(dirname(keyPath), { recursive: true })
      const generated = randomBytes(32)
      writeFileSync(keyPath, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(keyPath, 0o600)
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      this.key = generated
      this.keyBackend = 'keyfile-0600'
    }
  }

  /** Encrypt a secret string into an opaque sealed token suitable for SQLite storage. */
  seal(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${PREFIX}${Buffer.concat([iv, tag, encrypted]).toString('base64')}`
  }

  /** Decrypt a sealed token back to plaintext. Never log or expose the return value. */
  open(sealed: string): string {
    if (!sealed.startsWith(PREFIX)) {
      throw new Error('Invalid vault token format.')
    }
    const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64')
    if (raw.length < 28) throw new Error('Truncated vault token.')
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const ciphertext = raw.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }
}

const KEYCHAIN_SERVICE = 'dev.storageagent.vault'

function tryReadOsKeychain(account: string): Buffer | null {
  try {
    let hex = ''
    if (process.platform === 'darwin') {
      hex = execFileSync(
        'security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      ).trim()
    } else if (process.platform === 'linux') {
      hex = execFileSync(
        'secret-tool',
        ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      ).trim()
    } else {
      return null
    }
    const buf = Buffer.from(hex, 'hex')
    return buf.length === 32 ? buf : null
  } catch {
    return null
  }
}

function tryWriteOsKeychain(account: string, key: Buffer): boolean {
  const hex = key.toString('hex')
  try {
    if (process.platform === 'darwin') {
      execFileSync(
        'security',
        ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w', hex],
        { stdio: ['ignore', 'ignore', 'ignore'], timeout: 3000 },
      )
      return true
    }
    if (process.platform === 'linux') {
      execFileSync(
        'secret-tool',
        [
          'store',
          '--label=Storage Agent Vault Key',
          'service',
          KEYCHAIN_SERVICE,
          'account',
          account,
        ],
        { input: hex, stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000 },
      )
      return true
    }
    return false
  } catch {
    return false
  }
}
