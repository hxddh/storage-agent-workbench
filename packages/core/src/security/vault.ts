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
  private key: Buffer
  readonly keyBackend: VaultKeyBackend
  private readonly keyPath: string
  private readonly accountTag: string

  constructor(dataDir: string, masterKeyOrOpts?: Buffer | VaultOptions) {
    const opts: VaultOptions = Buffer.isBuffer(masterKeyOrOpts)
      ? { masterKey: masterKeyOrOpts }
      : (masterKeyOrOpts ?? {})
    this.keyPath = join(dataDir, '.vault-key')
    this.accountTag = `vault-${createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 12)}`

    if (opts.masterKey) {
      if (opts.masterKey.length !== 32) {
        throw new Error('Vault master key must be exactly 32 bytes.')
      }
      this.key = Buffer.from(opts.masterKey)
      this.keyBackend = 'injected'
      return
    }

    const wantKeychain = opts.useOsKeychain ?? process.env.SAGENT_USE_KEYCHAIN === '1'

    if (wantKeychain && !existsSync(this.keyPath)) {
      const existingKc = tryReadOsKeychain(this.accountTag)
      if (existingKc) {
        this.key = existingKc
        this.keyBackend = 'os-keychain'
        return
      }
      const generated = randomBytes(32)
      if (tryWriteOsKeychain(this.accountTag, generated)) {
        this.key = generated
        this.keyBackend = 'os-keychain'
        return
      }
    }

    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, 'utf8').trim()
      const decoded = Buffer.from(hex, 'hex')
      if (decoded.length !== 32) throw new Error(`Corrupt vault key at ${this.keyPath}`)
      this.key = decoded
      this.keyBackend = 'keyfile-0600'
    } else {
      mkdirSync(dirname(this.keyPath), { recursive: true })
      const generated = randomBytes(32)
      writeFileSync(this.keyPath, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(this.keyPath, 0o600)
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      this.key = generated
      this.keyBackend = 'keyfile-0600'
    }
  }

  /** Encrypt a secret string into an opaque sealed token suitable for SQLite storage. */
  seal(plaintext: string): string {
    return sealWithKey(this.key, plaintext)
  }

  /** Decrypt a sealed token back to plaintext. Never log or expose the return value. */
  open(sealed: string): string {
    return openWithKey(this.key, sealed)
  }

  /**
   * Rotate the Vault master key and re-encrypt all sealed secrets atomically.
   * Calls `onReencrypt(reencryptToken)` while both old & new keys are held in memory;
   * only persists the new master key after `onReencrypt` succeeds cleanly.
   */
  rotateKey(onReencrypt: (reencrypt: (sealed: string) => string) => number): {
    rotatedAt: string
    backend: VaultKeyBackend
    reencryptedCount: number
    keyFingerprint: string
  } {
    const oldKey = this.key
    const nextKey = randomBytes(32)
    const reencrypt = (sealed: string): string => {
      if (!sealed.startsWith(PREFIX)) return sealed
      const plaintext = openWithKey(oldKey, sealed)
      return sealWithKey(nextKey, plaintext)
    }

    const reencryptedCount = onReencrypt(reencrypt)

    if (this.keyBackend === 'os-keychain') {
      if (!tryWriteOsKeychain(this.accountTag, nextKey)) {
        throw new Error('Failed to persist rotated master key to OS keychain.')
      }
    } else if (this.keyBackend === 'keyfile-0600') {
      mkdirSync(dirname(this.keyPath), { recursive: true })
      writeFileSync(this.keyPath, nextKey.toString('hex'), { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(this.keyPath, 0o600)
      } catch {
        // Best-effort on non-POSIX filesystems
      }
    }
    this.key = nextKey
    return {
      rotatedAt: new Date().toISOString(),
      backend: this.keyBackend,
      reencryptedCount,
      keyFingerprint: createHash('sha256').update(nextKey).digest('hex').slice(0, 12),
    }
  }
}

function sealWithKey(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${PREFIX}${Buffer.concat([iv, tag, encrypted]).toString('base64')}`
}

function openWithKey(key: Buffer, sealed: string): string {
  if (!sealed.startsWith(PREFIX)) {
    throw new Error('Invalid vault token format.')
  }
  const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64')
  if (raw.length < 28) throw new Error('Truncated vault token.')
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ciphertext = raw.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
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
    } else if (process.platform === 'win32') {
      // Windows DPAPI CurrentUser-scoped encrypted blob under %LOCALAPPDATA%\sagent\dpapi-<account>.bin
      const ps = [
        '$p = Join-Path $env:LOCALAPPDATA ("sagent\\dpapi-" + $env:SAGENT_KC_ACCT + ".bin")',
        'if (-not (Test-Path $p)) { exit 1 }',
        '$b = [IO.File]::ReadAllBytes($p)',
        '$u = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Text.Encoding]::UTF8.GetString($u)',
      ].join('; ')
      hex = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
        env: { ...process.env, SAGENT_KC_ACCT: account },
      }).trim()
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
    if (process.platform === 'win32') {
      const ps = [
        '$dir = Join-Path $env:LOCALAPPDATA "sagent"',
        'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
        '$p = Join-Path $dir ("dpapi-" + $env:SAGENT_KC_ACCT + ".bin")',
        '$raw = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd().Trim())',
        '$enc = [Security.Cryptography.ProtectedData]::Protect($raw, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[IO.File]::WriteAllBytes($p, $enc)',
      ].join('; ')
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        input: hex,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 4000,
        env: { ...process.env, SAGENT_KC_ACCT: account },
      })
      return true
    }
    return false
  } catch {
    return false
  }
}
