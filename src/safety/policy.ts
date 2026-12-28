/**
 * Semantic Object-Storage Permission Gate & Compound Shell Analyzer.
 *
 * Parses compound chains (`&&`, `||`, `;`, `|`, `$()`, backticks, redirects) and classifies
 * AWS, GCS, Azure, rclone, MinIO `mc`, DuckDB, Terraform, and OS commands into:
 *   - `read`        : auto-allowed in default mode
 *   - `write`       : prompts human (can be allowed per-category for the session)
 *   - `destructive` : highlighted danger prompt, NEVER auto-approved by session grants
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { referencesProtectedCredentialPath } from './redact.js'

export type RiskLevel = 'read' | 'write' | 'destructive'
export type SafetyMode = 'default' | 'plan' | 'auto-edit' | 'yolo'
export type ApprovalDecision = 'allow-once' | 'allow-session' | 'deny'

export interface PolicyClassification {
  risk: RiskLevel
  reason: string
  category: string
  commandPreview: string
}

export interface PolicyFileConfig {
  allow?: string[]
  ask?: string[]
  deny?: string[]
}

export interface ApprovalRequest {
  id: string
  tool: string
  risk: RiskLevel
  category: string
  reason: string
  preview: string
}

export type ApprovalPrompter = (req: ApprovalRequest) => Promise<ApprovalDecision>

const RISK_RANK: Record<RiskLevel, number> = { read: 0, write: 1, destructive: 2 }

const READ_POSIX = new Set([
  'ls',
  'll',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'jq',
  'yq',
  'cut',
  'sort',
  'uniq',
  'tr',
  'stat',
  'file',
  'du',
  'df',
  'which',
  'type',
  'echo',
  'printf',
  'date',
  'uname',
  'whoami',
  'id',
  'dig',
  'nslookup',
  'host',
  'base64',
  'sha256sum',
  'shasum',
  'md5sum',
  'diff',
  'tree',
  'true',
  'false',
  'test',
])

const mk = (risk: RiskLevel, category: string, reason: string) => ({ risk, category, reason })

type QuoteState = '"' | "'" | "$'" | null

/** Scan legacy backtick substitution starting at opening `` ` ``. Returns index after closing `` ` ``. */
function scanBacktick(raw: string, openTickIdx: number): number {
  let j = openTickIdx + 1
  while (j < raw.length) {
    const c = raw[j]!
    if (c === '\\' && j + 1 < raw.length) {
      j += 2
      continue
    }
    if (c === '`') return j + 1
    j++
  }
  return j
}

/** Scan parameter expansion `${...}` starting at opening `{`. Returns index after closing `}`. */
function scanParamExpansion(raw: string, openBraceIdx: number, inDoubleQuote: boolean): number {
  let depth = 1
  let j = openBraceIdx + 1
  let innerQuote: QuoteState = null
  while (j < raw.length && depth > 0) {
    const c = raw[j]!
    if (innerQuote === "$'") {
      if (c === '\\' && j + 1 < raw.length) {
        j += 2
        continue
      }
      if (c === "'") innerQuote = null
      j++
      continue
    }
    if (innerQuote === "'") {
      if (c === "'") innerQuote = null
      j++
      continue
    }
    if (innerQuote === '"') {
      if (c === '\\' && j + 1 < raw.length) {
        j += 2
        continue
      }
      if (c === '`') {
        j = scanBacktick(raw, j)
        continue
      }
      if (c === '$' && raw[j + 1] === '(') {
        j = scanBalancedParen(raw, j + 1)
        continue
      }
      if (c === '$' && raw[j + 1] === '{') {
        j = scanParamExpansion(raw, j + 1, true)
        continue
      }
      if (c === '"') innerQuote = null
      j++
      continue
    }
    if (c === '\\' && j + 1 < raw.length) {
      j += 2
      continue
    }
    if (c === '`') {
      j = scanBacktick(raw, j)
      continue
    }
    if (c === '$' && raw[j + 1] === '(') {
      j = scanBalancedParen(raw, j + 1)
      continue
    }
    if (!inDoubleQuote && c === '$' && raw[j + 1] === "'") {
      innerQuote = "$'"
      j += 2
      continue
    }
    if (c === '"' || (!inDoubleQuote && c === "'")) {
      innerQuote = c
      j++
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    j++
  }
  return j
}

/** Scan balanced $(...), <(...), or >(...) starting at the opening `(` index. Returns index after closing `)`. */
function scanBalancedParen(raw: string, openParenIdx: number): number {
  let depth = 1
  let j = openParenIdx + 1
  let innerQuote: QuoteState = null
  while (j < raw.length && depth > 0) {
    const c = raw[j]!
    if (innerQuote === "$'") {
      if (c === '\\' && j + 1 < raw.length) {
        j += 2
        continue
      }
      if (c === "'") innerQuote = null
      j++
      continue
    }
    if (innerQuote === "'") {
      if (c === "'") innerQuote = null
      j++
      continue
    }
    if (innerQuote === '"') {
      if (c === '\\' && j + 1 < raw.length) {
        j += 2
        continue
      }
      if (c === '`') {
        j = scanBacktick(raw, j)
        continue
      }
      if (c === '$' && raw[j + 1] === '(') {
        j = scanBalancedParen(raw, j + 1)
        continue
      }
      if (c === '$' && raw[j + 1] === '{') {
        j = scanParamExpansion(raw, j + 1, true)
        continue
      }
      if (c === '"') innerQuote = null
      j++
      continue
    }
    if (c === '\\' && j + 1 < raw.length) {
      j += 2
      continue
    }
    if (c === '`') {
      j = scanBacktick(raw, j)
      continue
    }
    if (c === '$' && raw[j + 1] === '{') {
      j = scanParamExpansion(raw, j + 1, false)
      continue
    }
    if (c === '$' && raw[j + 1] === "'") {
      innerQuote = "$'"
      j += 2
      continue
    }
    if (c === '"' || c === "'") {
      innerQuote = c
      j++
      continue
    }
    if (c === '(') depth++
    else if (c === ')') depth--
    j++
  }
  return j
}

/**
 * Conservatively extract ALL $(...), <(...), >(...), and `...` bodies without
 * skipping quotes, heredocs, or comments so shell-quoting edge cases can never
 * hide executable command substitutions.
 */
function extractSubshells(raw: string): string[] {
  const found: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (ch === '`') {
      let j = i + 1
      let body = ''
      while (j < raw.length && raw[j] !== '`') {
        if (raw[j] === '\\' && j + 1 < raw.length) {
          body += raw[j + 1]
          j += 2
          continue
        }
        body += raw[j]
        j++
      }
      if (body.trim()) found.push(body)
      i = j
      continue
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = scanBalancedParen(raw, i + 1)
      const bodyEnd = end > i + 2 && raw[end - 1] === ')' ? end - 1 : end
      const body = raw.slice(i + 2, Math.max(i + 2, bodyEnd))
      if (body.trim()) found.push(body)
      i++ // advance only past `(` so nested/malformed parens still expose inner substitutions
    }
  }
  return found
}

function isDevNullTarget(after: string): boolean {
  if (after.startsWith('&')) return true
  const m = after.match(/^([^\s;|&<>()]+)/)
  const target = m?.[1]?.replace(/^["']|["']$/g, '')
  return target === '/dev/null'
}

/** Split compound shell command into executable segments, failing closed on heredocs and comments. */
export function splitShellSegments(
  raw: string,
  depth = 0,
  visited = new Set<string>(),
  seenSegments = new Set<string>(),
): { segments: string[]; hasRedirect: boolean } {
  if (visited.has(raw)) return { segments: [], hasRedirect: false }
  visited.add(raw)

  const segments: string[] = []
  let cur = ''
  let quote: QuoteState = null
  let hasRedirect = false
  let hasHeredoc = false
  let arithDepth = 0
  const push = () => {
    const trimmed = cur.trim()
    if (trimmed && !seenSegments.has(trimmed)) {
      seenSegments.add(trimmed)
      segments.push(trimmed)
    }
    cur = ''
  }

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const prev = raw[i - 1]
    const next = raw[i + 1]
    if (quote === "$'") {
      if (ch === '\\' && next) {
        cur += ch + next
        i++
        continue
      }
      if (ch === "'") quote = null
      cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && next) {
        cur += ch + next
        i++
        continue
      }
      if (ch === '`') {
        const end = scanBacktick(raw, i)
        cur += raw.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '{') {
        const end = scanParamExpansion(raw, i + 1, true)
        cur += raw.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '(') {
        const end = scanBalancedParen(raw, i + 1)
        cur += raw.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '"') quote = null
      cur += ch
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      cur += ch
      continue
    }
    if (ch === '\\' && next) {
      cur += ch + next
      i++
      continue
    }
    if (ch === '`') {
      const end = scanBacktick(raw, i)
      cur += raw.slice(i, end)
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === '{') {
      const end = scanParamExpansion(raw, i + 1, false)
      cur += raw.slice(i, end)
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === "'") {
      quote = "$'"
      cur += "$'"
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '(' && next === '(') {
      arithDepth++
      cur += '(('
      i++
      continue
    }
    if (arithDepth > 0 && ch === ')' && next === ')') {
      arithDepth--
      cur += '))'
      i++
      continue
    }
    if (arithDepth === 0 && ch === '<' && next === '<' && raw[i + 2] !== '<') {
      // Fail closed on all heredocs (never discard/swallow heredoc lines)
      hasHeredoc = true
      hasRedirect = true
      cur += '<<'
      i++
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      push()
      if (ch === '|' && next === '|') i++
      continue
    }
    if (ch === '&') {
      if (next === '&') {
        push()
        i++
        continue
      }
      if (next === '>') {
        const after = raw.slice(i + (raw[i + 2] === '>' ? 3 : 2)).trimStart()
        if (!isDevNullTarget(after)) hasRedirect = true
        cur += ch
        continue
      }
      if (prev !== '>' && prev !== '<') {
        // Standalone background separator `&` starts a new command segment
        push()
        continue
      }
    }
    if (ch === '>' && next !== '(') {
      const skip = next === '>' ? 2 : 1
      const after = raw.slice(i + skip).trimStart()
      if (!isDevNullTarget(after)) hasRedirect = true
      if (skip === 2) {
        cur += '>>'
        i++
        continue
      }
    }
    cur += ch
  }
  push()

  if (quote !== null) hasRedirect = true

  if (depth < 6) {
    for (const sub of extractSubshells(raw)) {
      if (visited.has(sub)) continue
      const nested = splitShellSegments(sub, depth + 1, visited, seenSegments)
      for (const s of nested.segments) segments.push(s)
      if (nested.hasRedirect) hasRedirect = true
    }
    // When multi-line input contains heredocs, `#` comments, or an unclosed quote,
    // also scan each physical line independently so unmatched quotes in comments or
    // heredoc bodies can never swallow commands on subsequent lines.
    if (raw.includes('\n') && (hasHeredoc || quote !== null || raw.includes('#'))) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || visited.has(trimmed)) continue
        const nested = splitShellSegments(trimmed, depth + 1, visited, seenSegments)
        for (const s of nested.segments) segments.push(s)
      }
    }
  }
  return { segments, hasRedirect }
}

function tokenizeSegment(segment: string): string[] {
  const raw = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  let i = 0
  while (i < raw.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i]!)) i++
  return raw.slice(i).map((t) => t.replace(/^["']|["']$/g, ''))
}

const CURL_MUTATING_LONG_FLAGS = new Set([
  '--output',
  '--output-dir',
  '--remote-name',
  '--remote-name-all',
  '--remote-header-name',
  '--cookie-jar',
  '--dump-header',
  '--trace',
  '--trace-ascii',
  '--stderr',
  '--etag-save',
  '--hsts',
  '--alt-svc',
  '--libcurl',
  '--quote',
  '--config',
  '--upload-file',
  '--data',
  '--data-ascii',
  '--data-binary',
  '--data-raw',
  '--data-urlencode',
  '--json',
  '--form',
  '--form-string',
  '--form-escape',
  '--mail-from',
  '--mail-rcpt',
  '--ftp-create-dirs',
  '--append',
  '--create-dirs',
  '--next',
])

const CURL_READONLY_VALUE_LONG_FLAGS = new Set([
  '--header',
  '--user-agent',
  '--referer',
  '--user',
  '--cookie',
  '--max-time',
  '--connect-timeout',
  '--range',
  '--resolve',
  '--proxy',
  '--cacert',
  '--cert',
  '--key',
  '--write-out',
  '--url',
])

const CURL_READONLY_VALUE_SHORT_FLAGS = new Set([
  'H',
  'A',
  'e',
  'u',
  'b',
  'm',
  'r',
  'w',
  'x',
  'E',
  'U',
  'C',
  'y',
  'Y',
  'z',
])

function isReadOnlyCurl(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!
    if (tok === '--') break
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const flag = eq >= 0 ? tok.slice(0, eq) : tok
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined
      if (CURL_MUTATING_LONG_FLAGS.has(flag)) return false
      if (flag === '--request') {
        const method = inlineVal !== undefined ? inlineVal : args[++i]
        if (!method || !/^(GET|HEAD)$/i.test(method)) return false
        continue
      }
      if (CURL_READONLY_VALUE_LONG_FLAGS.has(flag) && inlineVal === undefined) {
        i++
      }
      continue
    }
    if (tok.startsWith('-') && tok.length > 1) {
      const cluster = tok.slice(1)
      for (let j = 0; j < cluster.length; j++) {
        const ch = cluster[j]!
        if ('oOJcDdTFKaQ'.includes(ch)) return false
        if (ch === 'X') {
          const rest = cluster.slice(j + 1).replace(/^=/, '')
          const method = rest || args[++i]
          if (!method || !/^(GET|HEAD)$/i.test(method)) return false
          break
        }
        if (CURL_READONLY_VALUE_SHORT_FLAGS.has(ch)) {
          if (j === cluster.length - 1) i++
          break
        }
      }
    }
  }
  return true
}

const WGET_READONLY_BOOL_LONG_FLAGS = new Set([
  '--quiet',
  '--no-verbose',
  '--verbose',
  '--server-response',
  '--no-check-certificate',
  '--no-clobber',
  '--no-cache',
  '--no-cookies',
  '--no-dns-cache',
  '--inet4-only',
  '--inet6-only',
  '--https-only',
])

const WGET_READONLY_VALUE_LONG_FLAGS = new Set([
  '--header',
  '--user-agent',
  '--referer',
  '--timeout',
  '--dns-timeout',
  '--connect-timeout',
  '--read-timeout',
  '--tries',
  '--wait',
  '--max-redirect',
  '--user',
  '--password',
  '--http-user',
  '--http-password',
])

const WGET_READONLY_BOOL_SHORT_FLAGS = new Set(['q', 'v', 'S', '4', '6'])
const WGET_READONLY_VALUE_SHORT_FLAGS = new Set(['U', 't', 'T', 'w'])

/**
 * Fail-closed read-only allowlist for `wget` (which writes to disk by default).
 * Unknown flags (such as `-e`/`--execute`, `--hsts-file`, `--post-data`, `-P`)
 * immediately return `false`, and value-taking flags consume their argument so
 * option-argument smuggling (`wget -U -O- url`) cannot spoof stdout-only mode.
 */
function isReadOnlyWget(args: string[]): boolean {
  let noFileWrite = false
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!
    if (tok === '--') break
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const flag = eq >= 0 ? tok.slice(0, eq) : tok
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined
      if (flag === '--spider') {
        noFileWrite = true
        continue
      }
      if (flag === '--method') {
        const method = inlineVal !== undefined ? inlineVal : args[++i]
        if (!method || !/^(GET|HEAD)$/i.test(method)) return false
        continue
      }
      if (flag === '--output-document') {
        const dest = inlineVal !== undefined ? inlineVal : args[++i]
        if (dest === '-') {
          noFileWrite = true
          continue
        }
        return false
      }
      if (WGET_READONLY_BOOL_LONG_FLAGS.has(flag)) continue
      if (WGET_READONLY_VALUE_LONG_FLAGS.has(flag)) {
        if (inlineVal === undefined) i++
        continue
      }
      return false
    }
    if (tok.startsWith('-') && tok.length > 1) {
      if (tok === '-nv') continue
      const cluster = tok.slice(1)
      for (let j = 0; j < cluster.length; j++) {
        const ch = cluster[j]!
        if (ch === 'O') {
          const rest = cluster.slice(j + 1).replace(/^=/, '')
          const dest = rest || args[++i]
          if (dest === '-') {
            noFileWrite = true
            break
          }
          return false
        }
        if (WGET_READONLY_BOOL_SHORT_FLAGS.has(ch)) continue
        if (WGET_READONLY_VALUE_SHORT_FLAGS.has(ch)) {
          if (j === cluster.length - 1) i++
          break
        }
        return false
      }
    }
  }
  return noFileWrite
}

function classifySingleSegment(segment: string) {
  const tokens = tokenizeSegment(segment)
  if (tokens.length === 0) return mk('read', 'noop', 'Empty segment')
  const bin = tokens[0]!.split('/').pop()!
  const [, sub1 = '', sub2 = '', sub3 = ''] = tokens
  const joined = tokens.join(' ')

  if (bin === 'aws') {
    const pos: string[] = []
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i]!
      if (t.startsWith('--')) {
        if (!t.includes('=') && tokens[i + 1] && !tokens[i + 1]!.startsWith('-')) i++
        continue
      }
      if (!t.startsWith('-')) pos.push(t)
    }
    const [svc = '', op = ''] = pos
    if (svc === 's3') {
      if (op === 'ls' || op === 'presign') return mk('read', 'aws-s3', `Read-only aws s3 ${op}`)
      if (op === 'rm' || op === 'rb') return mk('destructive', 'aws-s3', `Destructive aws s3 ${op}`)
      if (op === 'sync' && tokens.includes('--delete'))
        return mk('destructive', 'aws-s3', 'aws s3 sync --delete removes target objects')
      if ((op === 'cp' || op === 'sync') && tokens.includes('--dryrun'))
        return mk('read', 'aws-s3', `Dry-run aws s3 ${op}`)
      return mk('write', 'aws-s3', `Mutating aws s3 ${op || 'command'}`)
    }
    if (/^(get|list|head|describe|lookup|simulate|validate|test)-/i.test(op))
      return mk('read', `aws-${svc}`, `Read-only aws ${svc} ${op}`)
    if (
      /^(delete|remove|purge|terminate|destroy|abort|revoke)-/i.test(op) ||
      /object-lock/i.test(op)
    ) {
      return mk('destructive', `aws-${svc}`, `Destructive aws ${svc} ${op}`)
    }
    return mk('write', `aws-${svc || 'cli'}`, `Mutating aws ${svc} ${op}`)
  }

  if (bin === 'gcloud' && sub1 === 'storage') {
    if (
      ['ls', 'cat', 'du', 'hash'].includes(sub2) ||
      ['describe', 'list', 'get-iam-policy'].includes(sub3)
    ) {
      return mk('read', 'gcs', `Read-only gcloud storage ${sub2} ${sub3}`.trim())
    }
    if (
      sub2 === 'rm' ||
      sub3 === 'delete' ||
      tokens.includes('--delete-unmatched-destination-objects')
    ) {
      return mk('destructive', 'gcs', `Destructive gcloud storage ${sub2} ${sub3}`.trim())
    }
    return mk('write', 'gcs', `Mutating gcloud storage ${sub2} ${sub3}`.trim())
  }

  if (bin === 'gsutil') {
    if (['ls', 'cat', 'stat', 'du', 'hash'].includes(sub1) || sub2 === 'get')
      return mk('read', 'gcs', `Read-only gsutil ${sub1}`)
    if (sub1 === 'rm' || sub1 === 'rb')
      return mk('destructive', 'gcs', `Destructive gsutil ${sub1}`)
    return mk('write', 'gcs', `Mutating gsutil ${sub1}`)
  }

  if (bin === 'az' && sub1 === 'storage') {
    const verb = tokens.find((t) =>
      /^(list|show|exists|download|delete|remove|upload|copy|sync|set|create|update)$/i.test(t),
    )
    if (verb && /^(list|show|exists|download)$/i.test(verb))
      return mk('read', 'azure-blob', `Read-only az storage ${verb}`)
    if (verb && /^(delete|remove)$/i.test(verb))
      return mk('destructive', 'azure-blob', `Destructive az storage ${verb}`)
    return mk('write', 'azure-blob', 'Mutating az storage command')
  }

  if (bin === 'rclone') {
    if (sub1 === 'config' && ['show', 'dump'].includes(sub2)) {
      return mk('destructive', 'security', `rclone config ${sub2} exposes plaintext credentials`)
    }
    if (
      [
        'ls',
        'lsf',
        'lsl',
        'lsd',
        'lsjson',
        'size',
        'check',
        'cryptcheck',
        'tree',
        'cat',
        'about',
        'listremotes',
        'version',
      ].includes(sub1) ||
      (sub1 === 'config' && sub2 === 'file')
    ) {
      return mk('read', 'rclone', `Read-only rclone ${sub1}`)
    }
    if (tokens.includes('--dry-run')) return mk('read', 'rclone', `Dry-run rclone ${sub1}`)
    if (['delete', 'deletefile', 'purge', 'rmdir', 'rmdirs', 'sync'].includes(sub1)) {
      return mk('destructive', 'rclone', `Destructive rclone ${sub1}`)
    }
    return mk('write', 'rclone', `Mutating rclone ${sub1}`)
  }

  if (bin === 'mc') {
    if (
      ['ls', 'stat', 'cat', 'head', 'du', 'find', 'version'].includes(sub1) ||
      ['list', 'ls', 'get', 'info', 'export'].includes(sub2)
    ) {
      return mk('read', 'minio', `Read-only mc ${sub1} ${sub2}`.trim())
    }
    if (sub1 === 'rm' || sub1 === 'rb' || (sub1 === 'mirror' && tokens.includes('--remove'))) {
      return mk('destructive', 'minio', `Destructive mc ${sub1}`)
    }
    return mk('write', 'minio', `Mutating mc ${sub1}`)
  }

  if (bin === 'terraform' || bin === 'tofu') {
    if (
      ['plan', 'show', 'validate', 'fmt', 'output', 'providers', 'version', 'graph'].includes(sub1)
    )
      return mk('read', 'iac', `Read-only ${bin} ${sub1}`)
    if (sub1 === 'destroy') return mk('destructive', 'iac', `Destructive ${bin} destroy`)
    return mk('write', 'iac', `Mutating ${bin} ${sub1}`)
  }

  if (bin === 'duckdb') {
    return /\b(COPY|ATTACH|DETACH|EXPORT|IMPORT|CREATE|DROP|ALTER|INSERT|UPDATE|DELETE)\b/i.test(
      joined,
    )
      ? mk('write', 'duckdb', 'DuckDB write/DDL statement')
      : mk('read', 'duckdb', 'Read-only DuckDB query')
  }

  if (
    (bin === 'node' &&
      (joined.includes('eval-access.mjs') || joined.includes('inspect-table.mjs'))) ||
    (bin === 'sagent' &&
      [
        'eval-access',
        'inspect-table',
        's3',
        'audit',
        'explain-url',
        'cost',
        'snapshots',
        'env',
        'doctor',
        'skills',
        '--version',
        '-v',
      ].includes(sub1))
  ) {
    return mk('read', 'skill-script', 'Bundled read-only diagnostic command')
  }
  if (['env', 'printenv', 'export'].includes(bin))
    return mk('destructive', 'security', `Environment inspection (${bin}) may expose secrets`)
  if (['rm', 'rmdir', 'shred', 'dd', 'mkfs'].includes(bin))
    return mk('destructive', 'filesystem', `Destructive OS command: ${bin}`)
  if (bin === 'find') {
    return tokens.some((t) => t === '-delete' || t === '-exec' || t === '-execdir')
      ? mk('destructive', 'filesystem', 'find with -delete/-exec')
      : mk('read', 'filesystem', 'Read-only find')
  }
  if (bin === 'sed') {
    return tokens.some((t) => t === '-i' || t.startsWith('-i'))
      ? mk('write', 'filesystem', 'In-place sed -i edit')
      : mk('read', 'filesystem', 'Read-only sed')
  }
  if (bin === 'git') {
    return ['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files'].includes(sub1)
      ? mk('read', 'git', `Read-only git ${sub1}`)
      : mk('write', 'git', `Mutating git ${sub1}`)
  }
  if (bin === 'curl') {
    return isReadOnlyCurl(tokens.slice(1))
      ? mk('read', 'http', 'Read-only HTTP via curl')
      : mk('write', 'http', 'Mutating or file-writing HTTP via curl')
  }
  if (bin === 'wget') {
    return isReadOnlyWget(tokens.slice(1))
      ? mk('read', 'http', 'Read-only HTTP via wget')
      : mk('write', 'http', 'Mutating or file-writing HTTP via wget')
  }
  if (READ_POSIX.has(bin)) return mk('read', 'shell', `Read-only shell utility: ${bin}`)
  return mk('write', bin, `Command "${bin}" may modify local or cloud state`)
}

export function classifyBashCommand(command: string): PolicyClassification {
  if (referencesProtectedCredentialPath(command)) {
    return {
      risk: 'destructive',
      category: 'security',
      reason: 'Command references protected local credential files',
      commandPreview: command.trim().slice(0, 400),
    }
  }
  const { segments, hasRedirect } = splitShellSegments(command)
  let worst = mk('read', 'shell', 'Read-only command')
  for (const seg of segments) {
    const res = classifySingleSegment(seg)
    if (RISK_RANK[res.risk] > RISK_RANK[worst.risk]) worst = res
  }
  if (hasRedirect && worst.risk === 'read') {
    worst = mk('write', 'filesystem', 'Shell output redirection writes to disk')
  }
  return { ...worst, commandPreview: command.trim().slice(0, 400) }
}

function matchesAny(text: string, patterns?: string[]): boolean {
  return Boolean(
    patterns?.some((p) => {
      try {
        return new RegExp(p, 'i').test(text)
      } catch {
        return text.includes(p)
      }
    }),
  )
}

export function loadPolicyFile(cwd: string): PolicyFileConfig {
  const merged: PolicyFileConfig = { allow: [], ask: [], deny: [] }
  for (const p of [
    join(homedir(), '.sagent', 'policy.json'),
    join(cwd, '.sagent', 'policy.json'),
  ]) {
    if (!existsSync(p)) continue
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as PolicyFileConfig
      if (Array.isArray(parsed.allow)) merged.allow!.push(...parsed.allow)
      if (Array.isArray(parsed.ask)) merged.ask!.push(...parsed.ask)
      if (Array.isArray(parsed.deny)) merged.deny!.push(...parsed.deny)
    } catch {
      /* ignore invalid policy file */
    }
  }
  return merged
}

export class PermissionGate {
  private readonly sessionAllowed = new Set<string>()
  private readonly filePolicy: PolicyFileConfig

  constructor(
    readonly mode: SafetyMode,
    cwd: string,
    private readonly prompter?: ApprovalPrompter,
  ) {
    this.filePolicy = loadPolicyFile(cwd)
  }

  async check(params: {
    tool: string
    risk: RiskLevel
    category: string
    reason: string
    preview: string
  }): Promise<void> {
    const target = `${params.tool}:${params.preview}`
    if (matchesAny(target, this.filePolicy.deny)) {
      throw new Error(`Blocked by .sagent/policy.json deny rule: ${params.preview.slice(0, 120)}`)
    }
    if (this.mode === 'plan' && params.risk !== 'read') {
      throw new Error(`Blocked in plan-only (read-only) mode [${params.risk}]: ${params.reason}`)
    }
    if (params.risk === 'read' && !matchesAny(target, this.filePolicy.ask)) return
    if (this.mode === 'yolo') return
    if (
      this.mode === 'auto-edit' &&
      params.risk === 'write' &&
      (params.tool === 'write_file' || params.tool === 'edit_file')
    )
      return
    if (params.risk !== 'destructive' && matchesAny(target, this.filePolicy.allow)) return
    if (params.risk === 'write' && this.sessionAllowed.has(`${params.tool}:${params.category}`))
      return

    if (!this.prompter) {
      throw new Error(
        `Approval required [${params.risk.toUpperCase()} / ${params.category}]: ${params.reason}. Command: ${params.preview.slice(0, 160)}`,
      )
    }
    const decision = await this.prompter({
      id: `perm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ...params,
    })
    if (decision === 'deny')
      throw new Error(`User denied [${params.risk}] ${params.tool}: ${params.reason}`)
    if (decision === 'allow-session' && params.risk !== 'destructive') {
      this.sessionAllowed.add(`${params.tool}:${params.category}`)
    }
  }
}
