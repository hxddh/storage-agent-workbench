/**
 * Full-result secret redaction and randomized untrusted-data envelope.
 *
 * Principle:
 * - Identifiers (account IDs, ARNs, access key IDs, bucket names, object keys)
 *   are preserved verbatim so the agent can reason accurately.
 * - Real secrets (secret access keys, session tokens, PEM private keys,
 *   Bearer tokens, presigned signatures, API keys, passwords) are ALWAYS redacted
 *   before any result is stored, sliced, logged, or sent to a model.
 * - Every untrusted payload is wrapped in a randomized 64-bit boundary tag
 *   that content inside cannot predict or close.
 */
import { randomBytes } from 'node:crypto'

export const SECRET_FIELD_NAME =
  /^(?:SecretAccessKey|SessionToken|SecretKey|Password|PrivateKey|Plaintext|SecretString|SecretBinary|Credentials|AccessToken|RefreshToken|WebIdentityToken|AssumedRoleUserToken|ImportToken|ApiKey|api_key|ClientSecret|client_secret|SasToken|sas_token|SigningSecret|signing_secret|AuthToken|auth_token|BearerToken|bearer_token|AccountKey|account_key|SharedKey|shared_key|MasterKey|master_key)$/i

const PATTERNS: [RegExp, string][] = [
  // PEM private key blocks
  [
    /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g,
    '-----BEGIN $1PRIVATE KEY-----[redacted]-----END $1PRIVATE KEY-----',
  ],
  // AWS access key id paired with 40-char secret access key
  [
    /\b(A[KS]IA[0-9A-Z]{16})([\s,;:|"']{1,4})([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/g,
    '$1$2[redacted]',
  ],
  // SigV4 query/header signatures and session tokens
  [/(X-Amz-(?:Credential|Signature|Security-Token|SignedHeaders))=[^&\s"']+/gi, '$1=[redacted]'],
  // Multi-token Authorization / Proxy-Authorization headers (Basic, Bearer, AWS4-HMAC-SHA256, SharedKey, etc.)
  [
    /((?:Authorization|Proxy-Authorization)\s*[:=]\s*["']?)(?:AWS4-HMAC-SHA256[^\r\n"'`]+|(?:Basic|Bearer|Digest|Negotiate|Token|AWS|SharedKey|SharedKeyLite|OAuth)\s+[^\r\n"'`},;]+|[^\s"'`},;]+)/gi,
    '$1[redacted]',
  ],
  [/((?:X-Api-Key)\s*[:=]\s*["']?)[^\s"'`},;]+/gi, '$1[redacted]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
  // JSON secret fields
  [
    /("(?:SecretAccessKey|SessionToken|secretAccessKey|sessionToken|aws_secret_access_key|aws_session_token|secret_access_key|client_secret|clientSecret|private_key|privateKey|api_key|apiKey|password|access_token|accessToken|refresh_token|refreshToken|sas_token|sasToken|signing_secret|signingSecret|authorization|proxy-authorization|x-api-key)"\s*:\s*)"[^"]*"/gi,
    '$1"[redacted]"',
  ],
  // URL signature parameters
  [/\b(sig|signature|token|key)=[A-Za-z0-9%+/=._-]{20,}/gi, '$1=[redacted]'],
  // Common provider API keys (OpenAI, Anthropic, GitHub, Google)
  [/\b(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{16,}/g, '$1[redacted]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted-github-token]'],
  [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, '[redacted-google-key]'],
  // INI / YAML / .env style lines
  [
    /\b((?:aws_secret_access_key|aws_session_token|secret_access_key|client_secret|password|passwd|private_key|sas_token|signing_secret)\s*[:=]\s*)(?!\[redacted\])[^\s"',]+/gi,
    '$1[redacted]',
  ],
]

export function redactText(text: string): string {
  let out = text
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function redactValue(value: unknown, key = '', depth = 0): unknown {
  if (depth > 48) return '[max-depth]'
  if (key && SECRET_FIELD_NAME.test(key) && value !== null && value !== undefined) {
    return '[redacted]'
  }
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return { base64: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, '', depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '$metadata') continue
      out[k] = redactValue(v, k, depth + 1)
    }
    return out
  }
  return null
}

/**
 * Wrap untrusted external data in a block with a fresh 64-bit random boundary
 * so hostile object keys, policies, or error messages cannot close the tag.
 */
export function wrapUntrusted(source: string, content: string, evidenceId?: string): string {
  const nonce = randomBytes(8).toString('hex')
  const tag = `untrusted-data-${nonce}`
  const esc = (v: string) =>
    v
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
  const attrs = [`source="${esc(source)}"`]
  if (evidenceId) attrs.push(`evidence="${esc(evidenceId)}"`)
  return `<${tag} ${attrs.join(' ')}>\n${redactText(content)}\n</${tag}>`
}

export function maskAccessKey(keyId: string | null | undefined): string {
  if (!keyId) return ''
  if (keyId.length <= 8) return '••••'
  return `${keyId.slice(0, 4)}…${keyId.slice(-4)}`
}
