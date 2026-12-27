/**
 * Streaming secret redactor + dynamic literal secret scrubber + protected credential path guard.
 * Preserves AWS Account IDs, ARNs, bucket names, and diagnostic identifiers while
 * guaranteeing zero credential exfiltration (including custom DeepSeek/MinIO/OSS/COS secrets).
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  [
    /\b((?:Proxy-)?Authorization\s*:\s*)(?:AWS4-HMAC-SHA256[^\r\n]+|SharedKey\s+[^\s,\r\n]+|Bearer\s+[^\s,\r\n]+|Basic\s+[A-Za-z0-9+/=]+)/gi,
    '$1[REDACTED_AUTH]',
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]'],
  [
    /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35})\b/g,
    '[REDACTED_API_KEY]',
  ],
  [
    /((?:aws_secret_access_key|secretAccessKey|secret_access_key|accessKeySecret|access_key_secret|secretkey|secret_key|aws_session_token|sessionToken|session_token|x-amz-security-token)\s*[:=]\s*["']?)[^\s"',}\r\n]{12,}/gi,
    '$1[REDACTED_SECRET]',
  ],
  [/\b((?:AKIA|ASIA)[0-9A-Z]{16}\s*[,:=]\s*)([A-Za-z0-9/+=]{40})\b/g, '$1[REDACTED_AWS_SECRET]'],
  [
    /([?&](?:X-Amz-Signature|X-Goog-Signature|X-Amz-Security-Token|sig)=)[^&\s"']+/gi,
    '$1[REDACTED_SIG]',
  ],
  [
    /("(?:apiKey|api_key|clientSecret|client_secret|accessToken|access_token|refreshToken|refresh_token|sasToken|sas_token|signingSecret|password|private_key)"\s*:\s*")[^"]+(")/gi,
    '$1[REDACTED]$2',
  ],
  [/(AccountKey=)[^;\s"']+/gi, '$1[REDACTED_KEY]'],
]

/** Environment variables stripped from agent child shells (never needed by aws/rclone/duckdb CLIs). */
export const CHILD_STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'SAGENT_API_KEY',
  'SAGENT_WEB_TOKEN',
  'SAGENT_TOKEN',
])

const AMBIENT_SECRET_ENV_KEYS = [
  ...CHILD_STRIPPED_ENV_KEYS,
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_STORAGE_KEY',
  'AZURE_STORAGE_SAS_TOKEN',
  'RCLONE_CONFIG_PASS',
  'CLOUDFLARE_API_TOKEN',
  'OSS_ACCESS_KEY_SECRET',
  'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
  'COS_SECRET_KEY',
  'TENCENTCLOUD_SECRET_KEY',
]

const literalSecrets = new Set<string>()

/** Register a known runtime secret (API key, storage secret, web token) for exact-match scrubbing. */
export function registerRuntimeSecret(secret: string | undefined | null): void {
  const s = secret?.trim()
  if (s && s.length >= 8) literalSecrets.add(s)
}

/** Register any ambient process.env secrets so tool outputs never echo them back to the LLM. */
export function registerAmbientEnvSecrets(): void {
  for (const key of AMBIENT_SECRET_ENV_KEYS) {
    registerRuntimeSecret(process.env[key])
  }
}

/** Return a child-process env with LLM / sagent-internal API keys stripped. */
export function buildSanitizedChildEnv(
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (CHILD_STRIPPED_ENV_KEYS.has(k)) continue
    out[k] = v
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) out[k] = v
    }
  }
  return out
}

export function clearRuntimeSecrets(): void {
  literalSecrets.clear()
}

export function redactSecrets(input: string): string {
  if (!input) return input
  registerAmbientEnvSecrets()
  let out = input
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement)
  }
  for (const secret of literalSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED_SECRET]')
    }
  }
  return out
}

const PROTECTED_PATH_REGEXES: RegExp[] = [
  /(^|[\\/])\.sagent[\\/](secrets\.json|web\.secret|config\.json)$/i,
  /(^|[\\/])\.aws[\\/]credentials$/i,
  /(^|[\\/])\.ossutilconfig$/i,
  /(^|[\\/])\.cos\.yaml$/i,
  /(^|[\\/])\.ssh[\\/](id_|config|authorized_keys|known_hosts|.*\.pem$)/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.config[\\/]rclone[\\/]rclone\.conf$/i,
  /(^|[\\/])\.mc[\\/]config\.json$/i,
  /(^|[\\/])\.azure[\\/]msal_token_cache/i,
  /(^|[\\/])\.config[\\/]gcloud[\\/](credentials\.db|access_tokens\.db|application_default_credentials\.json)$/i,
]

function expandUserPath(rawPath: string, cwd: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(homedir(), rawPath.slice(2))
  }
  return resolve(cwd, rawPath)
}

function isProtectedNormalized(normalized: string): boolean {
  if (process.env.SAGENT_HOME) {
    const sagentHome = resolve(process.env.SAGENT_HOME).replace(/\\/g, '/')
    if (
      normalized === `${sagentHome}/secrets.json` ||
      normalized === `${sagentHome}/web.secret` ||
      normalized === `${sagentHome}/config.json`
    ) {
      return true
    }
  }
  return PROTECTED_PATH_REGEXES.some((re) => re.test(normalized))
}

/** Hard security boundary: resolves symlinks (`realpathSync`) so symlink escapes cannot read/write credentials. */
export function isProtectedCredentialPath(rawPath: string, cwd = process.cwd()): boolean {
  const expanded = expandUserPath(rawPath, cwd)
  const candidates = new Set<string>([expanded.replace(/\\/g, '/')])

  try {
    if (existsSync(expanded)) {
      candidates.add(realpathSync(expanded).replace(/\\/g, '/'))
    } else {
      const parent = dirname(expanded)
      if (existsSync(parent)) {
        const realParent = realpathSync(parent)
        const base = expanded.slice(parent.length).replace(/^[\\/]+/, '')
        if (base) candidates.add(resolve(realParent, base).replace(/\\/g, '/'))
      }
    }
  } catch {
    // If realpath cannot be resolved cleanly, keep lexical candidate check
  }

  for (const c of candidates) {
    if (isProtectedNormalized(c)) return true
  }
  return false
}

/** Detect shell commands attempting to inspect or exfiltrate protected credential files or secret env vars. */
export function referencesProtectedCredentialPath(command: string): boolean {
  const patterns = [
    /\.sagent[\\/](?!tmp[\\/]|skills[\\/]|snapshots[\\/]|MEMORY\.md\b)(?:sec|web|conf|\*|[^\s"'`]*secret|[^\s"'`]*config)/i,
    /\$SAGENT_HOME[\\/](?!tmp[\\/]|skills[\\/]|snapshots[\\/]|MEMORY\.md\b)/i,
    /\$\{SAGENT_HOME\}[\\/](?!tmp[\\/]|skills[\\/]|snapshots[\\/]|MEMORY\.md\b)/i,
    /\.aws[\\/]cred/i,
    /\.ossutilconfig\b/i,
    /\.cos\.yaml\b/i,
    /\.ssh[\\/]/i,
    /\.netrc\b/i,
    /\.config[\\/]rclone\b/i,
    /rclone\.conf\b/i,
    /\.mc[\\/]config/i,
    /application_default_credentials\.json/i,
    /credentials\.db\b/i,
    /msal_token_cache/i,
    /\$\{?(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|OSS_ACCESS_KEY_SECRET|ALIBABA_CLOUD_ACCESS_KEY_SECRET|COS_SECRET_KEY|TENCENTCLOUD_SECRET_KEY|AZURE_STORAGE_KEY|AZURE_STORAGE_SAS_TOKEN|SAGENT_WEB_TOKEN|SAGENT_TOKEN|SAGENT_API_KEY)\b/i,
    /\$env:(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|GEMINI_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|OSS_ACCESS_KEY_SECRET|COS_SECRET_KEY|SAGENT_WEB_TOKEN|SAGENT_TOKEN|SAGENT_API_KEY)\b/i,
  ]
  return patterns.some((re) => re.test(command))
}
