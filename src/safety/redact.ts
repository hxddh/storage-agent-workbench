/**
 * Keeps credentials out of model input and saved sessions: scrubs known secrets and secret-looking
 * text, and blocks reading credential files. A guard against accidents, not a sandbox.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { getHomeDir } from '../state/db.js'

// Text may be JSON inside a JSON string, so every quote can have backslashes before it. A pattern must
// not start with an unbounded repeat: on a long run of such characters that takes quadratic time.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,20000}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  [
    /\b((?:Proxy-)?Authorization\s*:\s*)(?:AWS4-HMAC-SHA256[^\r\n]+|SharedKey\s+[^\s,\r\n]+|Bearer\s+[^\s,\r\n]+|Basic\s+[A-Za-z0-9+/=]+)/gi,
    '$1[REDACTED_AUTH]',
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]'],
  [
    /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|xox[baprs]-[A-Za-z0-9-]{10,}|rk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35})\b/g,
    '[REDACTED_API_KEY]',
  ],
  [
    /((?:secret[\s_-]?access[\s_-]?key|access[\s_-]?key[\s_-]?secret|secret[\s_-]?key|session[\s_-]?token|x-amz-security-token)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)[^\s"',}\\]{12,}/gi,
    '$1[REDACTED_SECRET]',
  ],
  // .env style: DB_PASSWORD="..."
  [
    /((?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY)\s*[:=]\s*(?:\\*["'])?)(?:[^\s"'\\]|\\\\|\\(?![nrt"'\\])){6,}/g,
    '$1[REDACTED]',
  ],
  // YAML style, or small letters: api_key: ... Code and prose look like this too, so only a whole
  // setting whose value has letters and digits.
  [
    /(^[ \t]*(?:- |export )?[\w.-]*(?:password|passwd|secret|token|api[_-]?key)[ \t]*[:=][ \t]*["']?)(?=[^\s"']*[a-z])(?=[^\s"']*\d)[^\s"'()[\]{}<>,;]{8,}(?=["']?[ \t]*(?:#.*)?$)/gim,
    '$1[REDACTED]',
  ],
  // In a connection string or an address: Password=...; It never looks past the next "=" in vain, so
  // a long text takes no longer than it should.
  [
    /((?:password|passwd|secret|token|api[_-]?key)=)(?=[^\s"';,&=]*[a-z])(?=[^\s"';,&=]*\d)[^\s"';,&=()[\]{}<>]{8,}(?![\w([{<])(?:=[^\s"';,&]*)?/gi,
    '$1[REDACTED]',
  ],
  [/\b((?:AKIA|ASIA)[0-9A-Z]{16}\s*[,:=]\s*)([A-Za-z0-9/+=]{40})\b/g, '$1[REDACTED_AWS_SECRET]'],
  [
    // Whoever has the signature of a temporary link can use it. Every cloud names it differently.
    /([?&](?:X-(?:Amz|Goog|Oss)-Signature|(?:X-(?:Amz|Oss|Cos|Bce)-)?Security-Token|q-signature|Signature|sig|authorization)=)[^&\s"']+/gi,
    '$1[REDACTED_SIG]',
  ],
  // The password in an address, e.g. of a proxy.
  [/(:\/\/[^\s:@/"']{0,200}:)[^\s@/"']{1,300}@/g, '$1[REDACTED]@'],
  [
    // The value ends at a quote with as many backslashes as the one it began with.
    /((\\{0,8}")(?:apiKey|api_key|clientSecret|client_secret|accessToken|access_token|refreshToken|refresh_token|sasToken|sas_token|signingSecret|password|private_key)\2\s*:\s*\2)(?:[^"\\]|(?!\2)\\+"?)+/gi,
    '$1[REDACTED]',
  ],
  [/(AccountKey=)[^;\s"']+/gi, '$1[REDACTED_KEY]'],
]

/** Never passed to external MCP servers (LLM keys, internal tokens, and cloud storage secrets). */
const CHILD_STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'SAGENT_API_KEY',
  'SAGENT_WEB_TOKEN',
  'SAGENT_TOKEN',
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
  'BCE_SECRET_ACCESS_KEY',
])

const AMBIENT_SECRET_ENV_KEYS = [...CHILD_STRIPPED_ENV_KEYS]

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

/** Return a child-process env with LLM, sagent-internal, and cloud storage credentials stripped. */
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

const encodedOnce = (text: string) => {
  try {
    return encodeURIComponent(text)
  } catch {
    return text
  }
}

const jsonEscaped = (text: string) => JSON.stringify(text).slice(1, -1)

export function redactSecrets(input: string): string {
  if (!input) return input
  registerAmbientEnvSecrets()
  let out = input
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement)
  }
  for (const secret of literalSecrets) {
    // A URL holds it encoded; JSON holds quotes/backslashes escaped.
    for (const form of new Set([secret, encodedOnce(secret), jsonEscaped(secret)])) {
      if (out.includes(form)) out = out.split(form).join('[REDACTED_SECRET]')
    }
  }
  return out
}

/** The name of a field or table column that holds a secret, e.g. "Secret access key". */
const SECRET_NAME =
  /(?:secret(?:access)?key|accesskeysecret|clientsecret|signingsecret|password|passwd|apikey|(?:access|refresh|session|security|sas|auth)token|privatekey|accountkey)$/

/** The same value with secrets removed from every string in it, and from fields named like one. */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([name, v]) => {
      const secret =
        ((typeof v === 'string' && v !== '') || typeof v === 'number') &&
        SECRET_NAME.test(name.toLowerCase().replace(/[^a-z]/g, ''))
      return [name, secret ? '[REDACTED_SECRET]' : redactValue(v)]
    }),
  )
}

const PROTECTED_PATH_REGEXES: RegExp[] = [
  // /proc/<pid>/environ and friends hold the keys this process was started with.
  /^\/proc\//,
  /(^|[\\/])\.sagent[\\/](secrets\.json|web\.secret|config\.json|mcp\.json)$/i,
  /(^|[\\/])\.storage-agent[\\/](state\.db.*|mcp\.json|policy\.json)$/i,
  /(^|[\\/])\.aws[\\/](credentials$|config$|(sso|cli|login)[\\/])/i,
  /(^|[\\/])\.ossutilconfig$/i,
  /(^|[\\/])\.cos\.(yaml|conf)$/i,
  /(^|[\\/])\.(?:go-bcecli|bce)[\\/]/i,
  /(^|[\\/])\.ssh[\\/]/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])rclone\.conf$/i,
  /(^|[\\/])\.(mc|mcli|docker|config[\\/]containers)[\\/](config|auth)\.json/i,
  /(^|[\\/])\.azure[\\/]/i,
  /(^|[\\/])gcloud[\\/](credentials|access_tokens|legacy_credentials|application_default_credentials)/i,
  /(^|[\\/])\.(kube|aliyun|tccli|gnupg|password-store|oci|terraform\.d|huggingface)([\\/]|$)/i,
  /(^|[\\/])\.config[\\/](gh|glab-cli|hub|doctl|op)([\\/]|$)/i,
  /(^|[\\/])\.?(git-credentials|npmrc|yarnrc(\.yml)?|pypirc|pgpass|my\.cnf|s3cfg|boto|vault-token|terraformrc|passwd-s3fs|htpasswd)$/i,
  /(^|[\\/])\.(cargo[\\/]credentials|claude[\\/]\.credentials|codex[\\/]*auth\.json)/i,
  /(^|[\\/])\.(m2[\\/]settings|gradle[\\/]gradle)[\w-]*\.(xml|properties)$/i,
  /(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)(?![^\\/]*\.pub$)[^\\/]*|[^\\/]+\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/i,
  /(^|[\\/])Library[\\/](Keychains|Cookies)([\\/]|$)/i,
  /(^|[\\/])\.env(?:\.(?!example$|sample$|template$)[^\\/]+)?$/i,
  /(^|[\\/])(?:terraform\.tfvars(?:\.json)?|[^\\/]+\.tfstate(?:\.backup)?)$/i,
]

/** Where the links in a path lead. What does not exist is where its folder is. */
export function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPath(parent), basename(path))
  }
}

export function expandUserPath(rawPath: string, cwd: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return resolve(homedir(), rawPath.slice(2))
  }
  return resolve(cwd, rawPath)
}

function isProtectedNormalized(path: string): boolean {
  // Our own directory holds the state database and MCP credentials; only skills and notes are readable.
  let homes = [getHomeDir()]
  try {
    homes = [...homes, realpathSync(getHomeDir())]
  } catch {
    // The directory does not exist yet.
  }
  for (const raw of homes) {
    // macOS and Windows find a file under any spelling of its letters.
    const home = resolve(raw).replace(/\\/g, '/').toLowerCase()
    const at = path.toLowerCase()
    if (at === home || at.startsWith(`${home}/`)) {
      return !at.startsWith(`${home}/skills/`) && at !== `${home}/memory.md`
    }
  }
  return PROTECTED_PATH_REGEXES.some((re) => re.test(path))
}

/**
 * A file a project supplies for the model to read. The project may be someone else's, so a link must
 * not reach outside it or to anything but Markdown.
 */
export function readProjectMarkdown(cwd: string, path: string): string | null {
  try {
    const root = realpathSync(cwd)
    const real = realpathSync(path)
    if (!real.startsWith(root.endsWith(sep) ? root : root + sep) || !/\.md$/i.test(real))
      return null
    if (isProtectedCredentialPath(real)) return null
    return redactSecrets(readFileSync(real, 'utf8'))
  } catch {
    return null
  }
}

/** Resolves symlinks (`realPath`) recursively so symlink escapes cannot read/write credentials. */
export function isProtectedCredentialPath(rawPath: string, cwd = process.cwd()): boolean {
  const expanded = expandUserPath(rawPath, cwd)
  const candidates = new Set<string>([expanded.replace(/\\/g, '/')])

  try {
    candidates.add(realPath(expanded).replace(/\\/g, '/'))
  } catch {
    // Keep lexical candidate check if realPath fails
  }

  for (const c of candidates) {
    if (isProtectedNormalized(c)) return true
  }
  return false
}
