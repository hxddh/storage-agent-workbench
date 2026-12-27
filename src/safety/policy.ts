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

const WORD_DELIM_RE = /[\s;|&(]/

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
  let atWordStart = true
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
    if (c === '#' && atWordStart) {
      const nl = raw.indexOf('\n', j)
      if (nl === -1) return raw.length
      j = nl + 1
      atWordStart = true
      continue
    }
    if (c === '\\' && j + 1 < raw.length) {
      if (raw[j + 1] !== '\n') atWordStart = false
      j += 2
      continue
    }
    if (c === '`') {
      j = scanBacktick(raw, j)
      atWordStart = false
      continue
    }
    if (c === '$' && raw[j + 1] === '{') {
      j = scanParamExpansion(raw, j + 1, false)
      atWordStart = false
      continue
    }
    if (c === '$' && raw[j + 1] === "'") {
      innerQuote = "$'"
      atWordStart = false
      j += 2
      continue
    }
    if (c === '"' || c === "'") {
      innerQuote = c
      atWordStart = false
      j++
      continue
    }
    if (c === '(') {
      depth++
      atWordStart = true
    } else if (c === ')') {
      depth--
      atWordStart = false
    } else {
      atWordStart = WORD_DELIM_RE.test(c)
    }
    j++
  }
  return j
}

interface PendingHeredoc {
  delimiter: string
  stripTabs: boolean
  quoted: boolean
}

/**
 * Strip heredoc bodies from shell input before line/quote parsing so quotes inside
 * heredoc bodies cannot corrupt subsequent lines, while returning unquoted heredoc
 * bodies for quote-ignoring command-substitution extraction.
 */
function extractHeredocs(raw: string): {
  stripped: string
  unquotedBodies: string[]
  hasUnsafeHeredoc: boolean
} {
  let stripped = ''
  const unquotedBodies: string[] = []
  let hasUnsafeHeredoc = false
  let quote: QuoteState = null
  let atWordStart = true
  const subshellStack: Array<{ outerQuote: QuoteState; parenDepth: number; isArith?: boolean }> = []
  const pending: PendingHeredoc[] = []

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const next = raw[i + 1]

    if (quote === "$'") {
      if (ch === '\\' && next) {
        stripped += ch + next
        i++
        continue
      }
      if (ch === "'") quote = null
      stripped += ch
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      stripped += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && next) {
        stripped += ch + next
        i++
        continue
      }
      if (ch === '`') {
        const end = scanBacktick(raw, i)
        stripped += raw.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '{') {
        const end = scanParamExpansion(raw, i + 1, true)
        stripped += raw.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '(' && raw[i + 2] === '(') {
        subshellStack.push({ outerQuote: '"', parenDepth: 2, isArith: true })
        quote = null
        atWordStart = true
        stripped += '$(('
        i += 2
        continue
      }
      if (ch === '$' && next === '(') {
        subshellStack.push({ outerQuote: '"', parenDepth: 1 })
        quote = null
        atWordStart = true
        stripped += '$('
        i++
        continue
      }
      if (ch === '"') quote = null
      stripped += ch
      continue
    }

    // Outside quotes: only discard `#` comments at a true shell word boundary
    if (ch === '#' && atWordStart) {
      const nl = raw.indexOf('\n', i)
      if (nl === -1) break
      i = nl - 1
      continue
    }

    if (ch === '\\' && next) {
      if (next !== '\n') atWordStart = false
      stripped += ch + next
      i++
      continue
    }
    if (ch === '`') {
      const end = scanBacktick(raw, i)
      stripped += raw.slice(i, end)
      atWordStart = false
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === '{') {
      const end = scanParamExpansion(raw, i + 1, false)
      stripped += raw.slice(i, end)
      atWordStart = false
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === "'") {
      quote = "$'"
      atWordStart = false
      stripped += "$'"
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      atWordStart = false
      stripped += ch
      continue
    }

    // Track arithmetic $((...)) and ((...)) so bit-shift `<<` is never mistaken for a heredoc
    if (ch === '$' && next === '(' && raw[i + 2] === '(') {
      subshellStack.push({ outerQuote: null, parenDepth: 2, isArith: true })
      atWordStart = true
      stripped += '$(('
      i += 2
      continue
    }
    if (ch === '(' && next === '(') {
      subshellStack.push({ outerQuote: null, parenDepth: 2, isArith: true })
      atWordStart = true
      stripped += '(('
      i++
      continue
    }
    if (ch === '$' && next === '(') {
      subshellStack.push({ outerQuote: null, parenDepth: 1 })
      atWordStart = true
      stripped += '$('
      i++
      continue
    }
    if (ch === '(' && subshellStack.length > 0) {
      subshellStack[subshellStack.length - 1]!.parenDepth++
      atWordStart = true
      stripped += ch
      continue
    }
    if (ch === ')' && subshellStack.length > 0) {
      const top = subshellStack[subshellStack.length - 1]!
      top.parenDepth--
      if (top.parenDepth <= 0) {
        subshellStack.pop()
        quote = top.outerQuote
      }
      atWordStart = false
      stripped += ch
      continue
    }

    // Detect heredoc operator `<<` / `<<-` (but not here-string `<<<` or arithmetic bit-shift `<<`)
    if (
      ch === '<' &&
      next === '<' &&
      raw[i + 2] !== '<' &&
      !subshellStack[subshellStack.length - 1]?.isArith
    ) {
      let k = i + 2
      let stripTabs = false
      if (raw[k] === '-') {
        stripTabs = true
        k++
      }
      while (k < raw.length && (raw[k] === ' ' || raw[k] === '\t')) k++
      const tokenStart = k
      while (k < raw.length && !/[\s;&|<>()\n]/.test(raw[k]!)) {
        const c = raw[k]!
        if (c === '\\' && k + 1 < raw.length) {
          k += 2
          continue
        }
        if (c === "'" || c === '"') {
          const q = c
          k++
          while (k < raw.length && raw[k] !== q) {
            if (q === '"' && raw[k] === '\\' && k + 1 < raw.length) {
              k += 2
              continue
            }
            k++
          }
          if (raw[k] === q) k++
          continue
        }
        k++
      }
      const token = raw.slice(tokenStart, k)
      // Only strip heredoc bodies for simple, unambiguous literal delimiters; fail closed on
      // ANSI-C ($'...'), locale ($"..."), escaped, or complex delimiters so Bash escape decoding
      // can never close a heredoc earlier than this parser expects.
      const simplePlain = /^[A-Za-z0-9_.-]+$/.exec(token)
      const simpleSingle = /^'([A-Za-z0-9_.-]+)'$/.exec(token)
      const simpleDouble = /^"([A-Za-z0-9_.-]+)"$/.exec(token)
      const simpleEscaped = /^\\([A-Za-z0-9_.-]+)$/.exec(token)
      if (simplePlain) {
        pending.push({ delimiter: simplePlain[0], stripTabs, quoted: false })
      } else if (simpleSingle) {
        pending.push({ delimiter: simpleSingle[1]!, stripTabs, quoted: true })
      } else if (simpleDouble) {
        pending.push({ delimiter: simpleDouble[1]!, stripTabs, quoted: true })
      } else if (simpleEscaped) {
        pending.push({ delimiter: simpleEscaped[1]!, stripTabs, quoted: true })
      } else {
        hasUnsafeHeredoc = true
      }
      atWordStart = false
      stripped += raw.slice(i, k)
      i = k - 1
      continue
    }

    stripped += ch
    atWordStart = WORD_DELIM_RE.test(ch)
    if (ch === '\n' && pending.length > 0) {
      let pos = i + 1
      for (const hd of pending) {
        const bodyLines: string[] = []
        let closed = false
        while (pos < raw.length) {
          const nl = raw.indexOf('\n', pos)
          const lineEnd = nl === -1 ? raw.length : nl
          const line = raw.slice(pos, lineEnd).replace(/\r$/, '')
          pos = nl === -1 ? raw.length : nl + 1
          const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line
          if (candidate === hd.delimiter) {
            closed = true
            break
          }
          bodyLines.push(line)
        }
        if (!closed) hasUnsafeHeredoc = true
        if (!hd.quoted && bodyLines.length > 0) {
          unquotedBodies.push(bodyLines.join('\n'))
        }
      }
      pending.length = 0
      atWordStart = true
      i = pos - 1
    }
  }

  return { stripped, unquotedBodies, hasUnsafeHeredoc }
}

/**
 * Extract $(...) and `...` from an unquoted heredoc body (or double-quoted ${...})
 * where Bash expands substitutions even inside single or double quotes (only `\` escapes `$` / `` ` ``).
 */
function extractUnquotedHeredocSubstitutions(body: string): string[] {
  const found: string[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    const next = body[i + 1]
    if (ch === '\\' && next) {
      i++
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let sub = ''
      while (j < body.length && body[j] !== '`') {
        if (body[j] === '\\' && j + 1 < body.length) {
          sub += body[j + 1]
          j += 2
          continue
        }
        sub += body[j]
        j++
      }
      if (sub.trim()) found.push(sub)
      i = j
      continue
    }
    if (ch === '$' && next === '(') {
      const end = scanBalancedParen(body, i + 1)
      const sub = body.slice(i + 2, Math.max(i + 2, end - 1))
      if (sub.trim()) found.push(sub)
      i = Math.max(i, end - 1)
    }
  }
  return found
}

/** Extract balanced subshell bodies for $(...), <(...), >(...), and `...` outside single quotes. */
function extractSubshells(raw: string): string[] {
  const found: string[] = []
  let quote: QuoteState = null
  let atWordStart = true
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (quote === "$'") {
      if (ch === '\\' && next) {
        i++
        continue
      }
      if (ch === "'") quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (quote === null && ch === '#' && atWordStart) {
      const nl = raw.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      atWordStart = true
      continue
    }
    if (ch === '\\' && next) {
      if (quote === null && next !== '\n') atWordStart = false
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '$' && next === '{') {
        const end = scanParamExpansion(raw, i + 1, true)
        const inner = raw.slice(i + 2, Math.max(i + 2, end - 1))
        found.push(...extractUnquotedHeredocSubstitutions(inner))
        i = Math.max(i, end - 1)
        continue
      }
    } else if (ch === '$' && next === '{') {
      const end = scanParamExpansion(raw, i + 1, false)
      const inner = raw.slice(i + 2, Math.max(i + 2, end - 1))
      found.push(...extractSubshells(inner))
      atWordStart = false
      i = Math.max(i, end - 1)
      continue
    } else if (ch === '$' && next === "'") {
      quote = "$'"
      atWordStart = false
      i++
      continue
    } else if (ch === '"' || ch === "'") {
      quote = ch
      atWordStart = false
      continue
    }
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
      if (quote === null) atWordStart = false
      i = j
      continue
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = scanBalancedParen(raw, i + 1)
      const body = raw.slice(i + 2, Math.max(i + 2, end - 1))
      if (body.trim()) found.push(body)
      if (quote === null) atWordStart = false
      i = Math.max(i, end - 1)
      continue
    }
    if (quote === null) atWordStart = WORD_DELIM_RE.test(ch)
  }
  return found
}

function isDevNullTarget(after: string): boolean {
  if (after.startsWith('&')) return true
  const m = after.match(/^([^\s;|&<>()]+)/)
  const target = m?.[1]?.replace(/^["']|["']$/g, '')
  return target === '/dev/null'
}

/** Split compound shell command into executable segments while honoring quotes and heredocs. */
export function splitShellSegments(
  raw: string,
  depth = 0,
): { segments: string[]; hasRedirect: boolean } {
  const { stripped, unquotedBodies, hasUnsafeHeredoc } = extractHeredocs(raw)
  const segments: string[] = []
  let cur = ''
  let quote: QuoteState = null
  let atWordStart = true
  let hasRedirect = hasUnsafeHeredoc
  const push = () => {
    if (cur.trim()) segments.push(cur.trim())
    cur = ''
  }

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!
    const prev = stripped[i - 1]
    const next = stripped[i + 1]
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
        const end = scanBacktick(stripped, i)
        cur += stripped.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '{') {
        const end = scanParamExpansion(stripped, i + 1, true)
        cur += stripped.slice(i, end)
        i = Math.max(i, end - 1)
        continue
      }
      if (ch === '$' && next === '(') {
        const end = scanBalancedParen(stripped, i + 1)
        cur += stripped.slice(i, end)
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
    if (ch === '#' && atWordStart) {
      const nl = stripped.indexOf('\n', i)
      if (nl === -1) break
      push()
      atWordStart = true
      i = nl
      continue
    }
    if (ch === '`') {
      const end = scanBacktick(stripped, i)
      cur += stripped.slice(i, end)
      atWordStart = false
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === '{') {
      const end = scanParamExpansion(stripped, i + 1, false)
      cur += stripped.slice(i, end)
      atWordStart = false
      i = Math.max(i, end - 1)
      continue
    }
    if (ch === '$' && next === "'") {
      quote = "$'"
      atWordStart = false
      cur += "$'"
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      atWordStart = false
      cur += ch
      continue
    }
    if (ch === '\\' && next) {
      if (next !== '\n') atWordStart = false
      cur += ch + next
      i++
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      push()
      atWordStart = true
      if (ch === '|' && next === '|') i++
      continue
    }
    if (ch === '&') {
      if (next === '&') {
        push()
        atWordStart = true
        i++
        continue
      }
      if (next === '>') {
        const after = stripped.slice(i + (stripped[i + 2] === '>' ? 3 : 2)).trimStart()
        if (!isDevNullTarget(after)) hasRedirect = true
        atWordStart = false
        cur += ch
        continue
      }
      if (prev !== '>' && prev !== '<') {
        // Standalone background separator `&` starts a new command segment
        push()
        atWordStart = true
        continue
      }
    }
    if (ch === '>' && next !== '(') {
      const skip = next === '>' ? 2 : 1
      const after = stripped.slice(i + skip).trimStart()
      if (!isDevNullTarget(after)) hasRedirect = true
      if (skip === 2) {
        atWordStart = false
        cur += '>>'
        i++
        continue
      }
    }
    atWordStart = WORD_DELIM_RE.test(ch)
    cur += ch
  }
  push()

  if (depth < 6) {
    for (const sub of extractSubshells(stripped)) {
      const nested = splitShellSegments(sub, depth + 1)
      segments.push(...nested.segments)
      if (nested.hasRedirect) hasRedirect = true
    }
    for (const body of unquotedBodies) {
      for (const sub of extractUnquotedHeredocSubstitutions(body)) {
        const nested = splitShellSegments(sub, depth + 1)
        segments.push(...nested.segments)
        if (nested.hasRedirect) hasRedirect = true
      }
    }
    if (hasUnsafeHeredoc) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (!trimmed.includes('<<')) {
          const nested = splitShellSegments(trimmed, depth + 1)
          segments.push(...nested.segments)
        } else {
          segments.push(trimmed)
        }
      }
      for (const sub of extractUnquotedHeredocSubstitutions(raw)) {
        const nested = splitShellSegments(sub, depth + 1)
        segments.push(...nested.segments)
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
  if (bin === 'curl' || bin === 'wget') {
    const mut = tokens.some(
      (t) =>
        /^(POST|PUT|DELETE|PATCH)$/i.test(t) || ['-d', '--data', '-T', '--upload-file'].includes(t),
    )
    return mut
      ? mk('write', 'http', `Mutating HTTP via ${bin}`)
      : mk('read', 'http', `Read-only HTTP via ${bin}`)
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
