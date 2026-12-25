/**
 * Local AES-256-GCM authenticated vault for cloud credentials and model API keys.
 *
 * - Never writes secrets in plaintext to SQLite, logs, or RPC responses.
 * - Uses a 256-bit master key stored at `<dataDir>/.vault-key` with mode 0600,
 *   or an injected key (e.g. from OS keyring / KMS wrapper) in host environments.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PREFIX = 'v2:gcm:'

export class Vault {
  private readonly key: Buffer

  constructor(dataDir: string, masterKey?: Buffer) {
    if (masterKey) {
      if (masterKey.length !== 32) throw new Error('Vault master key must be exactly 32 bytes.')
      this.key = Buffer.from(masterKey)
      return
    }
    const keyPath = join(dataDir, '.vault-key')
    if (existsSync(keyPath)) {
      const hex = readFileSync(keyPath, 'utf8').trim()
      const decoded = Buffer.from(hex, 'hex')
      if (decoded.length !== 32) throw new Error(`Corrupt vault key at ${keyPath}`)
      this.key = decoded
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
