/**
 * Zero-Dependency Cloud Object SQL Query Engine (`src/engine/sql.ts`).
 *
 * Lets users run interactive analytical SQL directly on cloud Parquet, CSV, TSV, JSONL,
 * and Gzipped log files without needing DuckDB installed:
 *   SELECT bucket, operation, COUNT(*) AS reqs, AVG(latency_ms) AS avg_ms
 *   FROM data
 *   WHERE http_status >= 400 AND bucket LIKE '%prod%'
 *   GROUP BY bucket, operation
 *   ORDER BY reqs DESC
 *   LIMIT 50
 */
import type { StorageDriver } from '../drivers/types.js'
import { previewObject } from './preview.js'

export interface SqlQueryResult {
  sql: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  totalMatched: number
  scannedRows: number
  truncatedSource: boolean
  elapsedMs: number
  engine: 'builtin-sql'
}

type Row = Record<string, unknown>

interface SelectExpr {
  raw: string
  alias: string
  agg?: 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'
  field: string
}

function scanSqlStringEnd(input: string, start: number): number {
  const quote = input[start]!
  for (let i = start + 1; i < input.length; i++) {
    if (input[i] === quote) {
      if (input[i + 1] === quote) {
        i++
        continue
      }
      return i
    }
  }
  return -1
}

function splitTopLevel(input: string, sep: string, opts?: { allowEmpty?: boolean }): string[] {
  const out: string[] = []
  let cur = ''
  let depth = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (ch === "'" || ch === '"') {
      const end = scanSqlStringEnd(input, i)
      if (end === -1) {
        throw new Error(`Unterminated string literal in SQL expression: "${input}"`)
      }
      cur += input.slice(i, end + 1)
      i = end
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth < 0) throw new Error('Invalid SQL syntax: unbalanced closing parenthesis.')
    }
    if (depth === 0 && input.slice(i, i + sep.length) === sep) {
      const trimmed = cur.trim()
      if (!trimmed && !opts?.allowEmpty) {
        throw new Error(`Invalid SQL syntax: empty item before "${sep}".`)
      }
      out.push(trimmed)
      cur = ''
      i += sep.length - 1
      continue
    }
    cur += ch
  }
  if (depth !== 0) throw new Error('Invalid SQL syntax: unbalanced parentheses.')
  const tail = cur.trim()
  if (tail) {
    out.push(tail)
  } else if (out.length > 0 && !opts?.allowEmpty) {
    throw new Error(`Invalid SQL syntax: trailing "${sep}" with missing item.`)
  }
  return out
}

const VALID_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/
const VALID_NUMBER_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

function assertValidIdentifier(ident: string, context: string): string {
  const s = ident.trim()
  if (!VALID_IDENTIFIER_RE.test(s)) {
    throw new Error(`Invalid SQL ${context} identifier: "${ident}"`)
  }
  if (BLOCKED_IDENTIFIERS.has(s)) {
    throw new Error(`Disallowed SQL ${context}: "${s}"`)
  }
  return s
}

function parseQuotedStringLiteral(raw: string): string {
  const s = raw.trim()
  if (!s.startsWith("'") && !s.startsWith('"')) {
    throw new Error(`Expected quoted SQL string literal, got: "${raw}"`)
  }
  const quote = s[0]!
  if (s.length < 2 || scanSqlStringEnd(s, 0) !== s.length - 1) {
    throw new Error(`Invalid SQL string literal: ${raw}`)
  }
  const inner = s.slice(1, -1)
  return inner.split(`${quote}${quote}`).join(quote)
}

function parseLiteral(raw: string): unknown {
  const s = raw.trim()
  if (!s) throw new Error('Invalid SQL syntax: missing literal value.')
  if (s.startsWith("'") || s.startsWith('"')) {
    return parseQuotedStringLiteral(s)
  }
  if (/^null$/i.test(s)) return null
  if (/^true$/i.test(s)) return true
  if (/^false$/i.test(s)) return false
  if (VALID_NUMBER_LITERAL_RE.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n)) return n
  }
  throw new Error(
    `Invalid SQL literal "${s}": quote string values with single quotes (e.g. '${s.replace(/'/g, "''")}').`,
  )
}

const BLOCKED_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype'])

function readRowField(row: Row, field: string): unknown {
  if (BLOCKED_IDENTIFIERS.has(field)) return undefined
  return Object.hasOwn(row, field) ? row[field] : undefined
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  if (typeof a !== 'boolean' && typeof b !== 'boolean') {
    const na = Number(a)
    const nb = Number(b)
    if (!Number.isNaN(na) && !Number.isNaN(nb) && a !== '' && b !== '') {
      return na - nb
    }
  }
  return String(a).localeCompare(String(b))
}

function matchSegmentAt(s: string, offset: number, seg: string): boolean {
  for (let k = 0; k < seg.length; k++) {
    const pc = seg[k]
    if (pc !== '_' && pc !== s[offset + k]) return false
  }
  return true
}

function findSegmentIndex(
  s: string,
  seg: string,
  start: number,
  endLimit: number,
  budget: { remaining: number },
): number {
  const maxStart = endLimit - seg.length
  if (start > maxStart) return -1
  if (!seg.includes('_')) {
    const idx = s.indexOf(seg, start)
    return idx !== -1 && idx <= maxStart ? idx : -1
  }
  // Pick the longest literal (non-`_`) run inside `seg` as a fast native indexOf anchor
  let anchorStart = -1
  let anchorLen = 0
  let curStart = -1
  for (let i = 0; i <= seg.length; i++) {
    if (i < seg.length && seg[i] !== '_') {
      if (curStart === -1) curStart = i
    } else if (curStart !== -1) {
      const len = i - curStart
      if (len >= anchorLen) {
        anchorLen = len
        anchorStart = curStart
      }
      curStart = -1
    }
  }
  if (anchorLen === 0) return start // all `_` wildcard segment
  const anchor = seg.slice(anchorStart, anchorStart + anchorLen)
  let searchFrom = start + anchorStart
  while (searchFrom <= maxStart + anchorStart) {
    const hit = s.indexOf(anchor, searchFrom)
    if (hit === -1) return -1
    const cand = hit - anchorStart
    if (cand > maxStart) return -1
    budget.remaining -= seg.length
    if (budget.remaining < 0) {
      throw new Error('SQL LIKE pattern exceeded work budget; simplify wildcard pattern.')
    }
    if (matchSegmentAt(s, cand, seg)) return cand
    searchFrom = hit + 1
  }
  return -1
}

function likeMatch(val: unknown, pattern: string): boolean {
  const s = String(val ?? '').toLowerCase()
  const p = pattern.toLowerCase().replace(/%+/g, '%')
  if (!p.includes('%')) {
    if (s.length !== p.length) return false
    return p.includes('_') ? matchSegmentAt(s, 0, p) : s === p
  }
  const parts = p.split('%')
  const first = parts[0]!
  const last = parts[parts.length - 1]!
  let pos = 0
  if (first.length > 0) {
    if (s.length < first.length || !matchSegmentAt(s, 0, first)) return false
    pos = first.length
  }
  let endLimit = s.length
  if (last.length > 0) {
    endLimit = s.length - last.length
    if (endLimit < pos || !matchSegmentAt(s, endLimit, last)) return false
  }
  const budget = { remaining: 500_000 }
  for (let k = 1; k < parts.length - 1; k++) {
    const seg = parts[k]!
    if (seg.length === 0) continue
    const idx = findSegmentIndex(s, seg, pos, endLimit, budget)
    if (idx === -1) return false
    pos = idx + seg.length
  }
  return true
}

function stripOuterParens(expr: string): string {
  let s = expr.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let wrapsAll = true
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!
      if (ch === "'" || ch === '"') {
        const end = scanSqlStringEnd(s, i)
        if (end === -1) {
          throw new Error(`Unterminated string literal in WHERE clause: "${expr}"`)
        }
        i = end
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth < 0) throw new Error('Invalid SQL WHERE clause: unbalanced parentheses.')
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false
          break
        }
      }
    }
    if (depth !== 0) throw new Error('Invalid SQL WHERE clause: unbalanced parentheses.')
    if (!wrapsAll) break
    s = s.slice(1, -1).trim()
    if (!s) throw new Error('Invalid SQL WHERE clause: empty parentheses "()".')
  }
  return s
}

function splitTopLevelLogical(expr: string, keyword: 'AND' | 'OR'): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  let matched = false
  const upper = expr.toUpperCase()
  const kwLen = keyword.length
  const isBoundary = (ch: string | undefined) => !ch || /[\s()'"`]/.test(ch)

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!
    if (ch === "'" || ch === '"') {
      const end = scanSqlStringEnd(expr, i)
      if (end === -1) throw new Error(`Unterminated string literal in WHERE clause: "${expr}"`)
      i = end
      continue
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth--
      if (depth < 0) throw new Error('Invalid SQL WHERE clause: unbalanced parentheses.')
      continue
    }
    if (
      depth === 0 &&
      upper.startsWith(keyword, i) &&
      isBoundary(expr[i - 1]) &&
      isBoundary(expr[i + kwLen])
    ) {
      matched = true
      const part = expr.slice(start, i).trim()
      if (!part) throw new Error(`Invalid SQL WHERE clause: missing operand before ${keyword}`)
      out.push(part)
      i += kwLen - 1
      start = i + 1
    }
  }
  if (depth !== 0) throw new Error('Invalid SQL WHERE clause: unbalanced parentheses.')
  const tail = expr.slice(start).trim()
  if (matched && !tail) {
    throw new Error(`Invalid SQL WHERE clause: missing operand after ${keyword}`)
  }
  if (tail) out.push(tail)
  return out
}

type WherePredicate = (row: Row) => boolean

function compileSimpleCondition(cond: string): WherePredicate {
  const c = stripOuterParens(cond)
  if (!c) throw new Error('Invalid SQL WHERE clause: empty condition.')

  // Handle IS NOT NULL / IS NULL
  const nullM = /^([a-zA-Z_][a-zA-Z0-9_.-]*)\s+IS\s+(NOT\s+)?NULL$/i.exec(c)
  if (nullM) {
    const field = assertValidIdentifier(nullM[1]!, 'column')
    const negate = Boolean(nullM[2])
    return (row) => {
      const v = readRowField(row, field)
      const isNull = v === null || v === undefined || v === ''
      return negate ? !isNull : isNull
    }
  }

  // Handle IN (...) / NOT IN (...)
  const inM = /^([a-zA-Z_][a-zA-Z0-9_.-]*)\s+(NOT\s+)?IN\s*\((.*)\)$/is.exec(c)
  if (inM) {
    const field = assertValidIdentifier(inM[1]!, 'column')
    const negate = Boolean(inM[2])
    const inner = inM[3]!.trim()
    if (!inner) throw new Error(`Invalid SQL IN clause: empty list for "${field}".`)
    const list = splitTopLevel(inner, ',').map(parseLiteral)
    if (list.length === 0) throw new Error(`Invalid SQL IN clause: empty list for "${field}".`)
    return (row) => {
      const val = readRowField(row, field)
      const hit = list.some((it) => compareValues(val, it) === 0)
      return negate ? !hit : hit
    }
  }

  // Handle LIKE / NOT LIKE (strictly requires quoted string pattern)
  const likeM = /^([a-zA-Z_][a-zA-Z0-9_.-]*)\s+(NOT\s+)?(?:I?LIKE)\s+(.+)$/is.exec(c)
  if (likeM) {
    const field = assertValidIdentifier(likeM[1]!, 'column')
    const negate = Boolean(likeM[2])
    const pat = parseQuotedStringLiteral(likeM[3]!)
    return (row) => {
      const val = readRowField(row, field)
      const hit = likeMatch(val, pat)
      return negate ? !hit : hit
    }
  }

  // Handle binary comparison operators
  const opM = /^([a-zA-Z_][a-zA-Z0-9_.-]*)\s*(>=|<=|!=|<>|=|>|<)\s*(.+)$/s.exec(c)
  if (opM) {
    const field = assertValidIdentifier(opM[1]!, 'column')
    const op = opM[2]!
    const right = parseLiteral(opM[3]!)
    return (row) => {
      const left = readRowField(row, field)
      const cmp = compareValues(left, right)
      if (op === '=') return cmp === 0
      if (op === '!=' || op === '<>') return cmp !== 0
      if (op === '>') return cmp > 0
      if (op === '>=') return cmp >= 0
      if (op === '<') return cmp < 0
      return cmp <= 0
    }
  }

  throw new Error(`Unsupported WHERE condition: "${c}"`)
}

function compileWhere(whereClause: string): WherePredicate {
  const cleaned = stripOuterParens(whereClause)
  if (!cleaned) throw new Error('Invalid SQL WHERE clause: empty expression.')
  const orParts = splitTopLevelLogical(cleaned, 'OR')
  if (orParts.length > 1) {
    const preds = orParts.map((part) => compileWhere(part))
    return (row) => preds.some((p) => p(row))
  }
  const andParts = splitTopLevelLogical(cleaned, 'AND')
  if (andParts.length > 1) {
    const preds = andParts.map((part) => compileWhere(part))
    return (row) => preds.every((p) => p(row))
  }
  return compileSimpleCondition(cleaned)
}

const AGG_EXPR_RE = /^(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*(\*|[a-zA-Z_][a-zA-Z0-9_.-]*)\s*\)$/i

function parseSelectList(selectPart: string): SelectExpr[] {
  const items = splitTopLevel(selectPart, ',')
  if (items.length === 0) throw new Error('Invalid SQL SELECT list: no columns specified.')
  const parsed = items.map((raw) => {
    const aliasM = /^(.+?)\s+AS\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i.exec(raw)
    const expr = (aliasM ? aliasM[1]! : raw).trim()
    const explicitAlias = aliasM ? aliasM[2]!.trim() : ''
    if (explicitAlias && BLOCKED_IDENTIFIERS.has(explicitAlias)) {
      throw new Error(`Disallowed SQL column alias: "${explicitAlias}"`)
    }

    const aggM = AGG_EXPR_RE.exec(expr)
    if (aggM) {
      const agg = aggM[1]!.toUpperCase() as NonNullable<SelectExpr['agg']>
      const field = aggM[2]!
      if (field === '*' && agg !== 'COUNT') {
        throw new Error(`Invalid SQL aggregate: ${agg}(*) is not supported (only COUNT(*)).`)
      }
      if (field !== '*') assertValidIdentifier(field, 'column')
      const alias = explicitAlias || `${agg.toLowerCase()}_${field === '*' ? 'all' : field}`
      return { raw, alias, agg, field }
    }
    if (expr === '*') {
      if (explicitAlias) throw new Error('Invalid SQL syntax: "*" cannot have an alias.')
      return { raw, alias: '*', field: '*' }
    }
    const validField = assertValidIdentifier(expr, 'column')
    return {
      raw,
      alias: explicitAlias || validField,
      field: validField,
    }
  })
  if (parsed.length > 1 && parsed.some((e) => !e.agg && e.field === '*')) {
    throw new Error('Invalid SQL syntax: "*" cannot be combined with explicit columns.')
  }
  return parsed
}

function computeAgg(agg: NonNullable<SelectExpr['agg']>, field: string, group: Row[]): unknown {
  if (agg === 'COUNT') {
    if (field === '*') return group.length
    return group.filter((r) => {
      const v = readRowField(r, field)
      return v !== null && v !== undefined
    }).length
  }
  const nums: number[] = []
  for (const r of group) {
    const v = readRowField(r, field)
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') continue
    const n = Number(v)
    if (Number.isFinite(n)) nums.push(n)
  }
  if (nums.length === 0) return null
  if (agg === 'SUM') return Math.round(nums.reduce((a, b) => a + b, 0) * 10000) / 10000
  if (agg === 'AVG') return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100
  if (agg === 'MIN') {
    let minVal = nums[0]!
    for (let i = 1; i < nums.length; i++) {
      if (nums[i]! < minVal) minVal = nums[i]!
    }
    return minVal
  }
  let maxVal = nums[0]!
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! > maxVal) maxVal = nums[i]!
  }
  return maxVal
}

interface ParsedSqlClauses {
  sql: string
  selectRaw: string
  whereRaw: string
  groupRaw: string
  orderRaw: string
  limit: number
  hasExplicitLimit: boolean
  offset: number
}

function parseSqlClauses(rawSql: string): ParsedSqlClauses {
  const trimmed = rawSql.trim()
  const sql = trimmed.endsWith(';') ? trimmed.slice(0, -1).trim() : trimmed
  const syntaxErr = () =>
    new Error(
      'Supported SQL syntax: SELECT <cols|agg> FROM data [WHERE ...] [GROUP BY ...] [ORDER BY ... ASC|DESC] [LIMIT N]',
    )
  if (!/^SELECT\s+/i.test(sql)) throw syntaxErr()

  type ClauseName = 'FROM' | 'WHERE' | 'GROUP BY' | 'ORDER BY' | 'LIMIT' | 'OFFSET'
  const hits: Array<{ name: ClauseName; start: number; end: number }> = []
  const isBound = (ch: string | undefined) => !ch || /[\s()'"`]/.test(ch)

  let depth = 0
  for (let i = 6; i < sql.length; i++) {
    const ch = sql[i]!
    if (ch === "'" || ch === '"') {
      const end = scanSqlStringEnd(sql, i)
      if (end === -1) throw new Error('Unterminated string literal in SQL query.')
      i = end
      continue
    }
    if (ch === ';') {
      throw new Error('Invalid SQL syntax: multiple statements or unexpected ";" are not allowed.')
    }
    if (ch === '(') {
      depth++
      continue
    }
    if (ch === ')') {
      depth--
      if (depth < 0) throw new Error('Invalid SQL syntax: unbalanced parentheses.')
      continue
    }
    if (depth !== 0 || !isBound(sql[i - 1])) continue
    const slice = sql.slice(i)
    const m = /^(FROM|WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET)(?=[\s(]|$)/i.exec(slice)
    if (m) {
      const normalized = m[1]!.toUpperCase().replace(/\s+/g, ' ') as ClauseName
      hits.push({ name: normalized, start: i, end: i + m[0].length })
      i += m[0].length - 1
    }
  }
  if (depth !== 0) throw new Error('Invalid SQL syntax: unbalanced parentheses.')

  if (hits.length === 0 || hits[0]!.name !== 'FROM') throw syntaxErr()
  const selectRaw = sql.slice(6, hits[0]!.start).trim()
  if (!selectRaw) throw syntaxErr()

  const orderRank: Record<ClauseName, number> = {
    FROM: 0,
    WHERE: 1,
    'GROUP BY': 2,
    'ORDER BY': 3,
    LIMIT: 4,
    OFFSET: 5,
  }
  const sections: Partial<Record<ClauseName, string>> = {}
  let prevRank = -1
  for (let k = 0; k < hits.length; k++) {
    const cur = hits[k]!
    const rank = orderRank[cur.name]
    if (rank <= prevRank) throw syntaxErr()
    prevRank = rank
    const nextStart = hits[k + 1]?.start ?? sql.length
    sections[cur.name] = sql.slice(cur.end, nextStart).trim()
  }

  const fromTarget = sections.FROM || ''
  if (!/^[a-zA-Z0-9_."`'-]+$/.test(fromTarget)) throw syntaxErr()

  if (sections.WHERE !== undefined && !sections.WHERE) {
    throw new Error('Invalid SQL syntax: empty WHERE clause.')
  }
  if (sections['GROUP BY'] !== undefined && !sections['GROUP BY']) {
    throw new Error('Invalid SQL syntax: empty GROUP BY clause.')
  }
  if (sections['ORDER BY'] !== undefined && !sections['ORDER BY']) {
    throw new Error('Invalid SQL syntax: empty ORDER BY clause.')
  }

  let limit = 200
  let hasExplicitLimit = false
  if (sections.LIMIT !== undefined) {
    if (!/^\d+$/.test(sections.LIMIT)) throw syntaxErr()
    hasExplicitLimit = true
    limit = Math.min(5000, Math.max(0, Number(sections.LIMIT)))
  }
  let offset = 0
  if (sections.OFFSET !== undefined) {
    if (!/^\d+$/.test(sections.OFFSET)) throw syntaxErr()
    offset = Math.max(0, Number(sections.OFFSET))
  }

  return {
    sql,
    selectRaw,
    whereRaw: sections.WHERE || '',
    groupRaw: sections['GROUP BY'] || '',
    orderRaw: sections['ORDER BY'] || '',
    limit,
    hasExplicitLimit,
    offset,
  }
}

function parseOrderSpecs(
  orderRaw: string,
  exprs: SelectExpr[],
): Array<{ field: string; dir: 1 | -1 }> {
  const parts = splitTopLevel(orderRaw, ',')
  if (parts.length === 0) throw new Error('Invalid SQL syntax: empty ORDER BY clause.')
  return parts.map((part) => {
    const dirM = /^(.+?)(?:\s+(ASC|DESC))$/i.exec(part)
    const targetRaw = (dirM ? dirM[1]! : part).trim()
    const dir: 1 | -1 = (dirM?.[2] || 'ASC').toUpperCase() === 'DESC' ? -1 : 1

    const aggM = AGG_EXPR_RE.exec(targetRaw)
    if (aggM) {
      const agg = aggM[1]!.toUpperCase() as NonNullable<SelectExpr['agg']>
      const field = aggM[2]!
      if (field === '*' && agg !== 'COUNT') {
        throw new Error(`Invalid SQL ORDER BY aggregate: ${agg}(*) is not supported.`)
      }
      if (field !== '*') assertValidIdentifier(field, 'ORDER BY column')
      const matched = exprs.find((e) => e.agg === agg && e.field === field)
      const alias = matched?.alias || `${agg.toLowerCase()}_${field === '*' ? 'all' : field}`
      return { field: alias, dir }
    }

    if (!VALID_IDENTIFIER_RE.test(targetRaw)) {
      throw new Error(`Invalid SQL ORDER BY expression: "${part}"`)
    }
    const field = assertValidIdentifier(targetRaw, 'ORDER BY column')
    return { field, dir }
  })
}

export function executeSqlOnRows(
  rows: Row[],
  sourceColumns: string[],
  rawSql: string,
  opts?: { maxResultRows?: number },
): Omit<SqlQueryResult, 'scannedRows' | 'truncatedSource' | 'elapsedMs' | 'engine'> {
  const { sql, selectRaw, whereRaw, groupRaw, orderRaw, limit, hasExplicitLimit, offset } =
    parseSqlClauses(rawSql)

  // Always compile & validate all clauses upfront (even when input rows are empty!)
  const wherePredicate = whereRaw ? compileWhere(whereRaw) : null
  const exprs = parseSelectList(selectRaw)
  const hasAgg = exprs.some((e) => Boolean(e.agg))
  const selectAliasMap = new Map<string, string>()
  for (const e of exprs) {
    if (!e.agg && e.alias && e.field !== '*') {
      selectAliasMap.set(e.alias, e.field)
    }
  }
  const groupFields = groupRaw
    ? splitTopLevel(groupRaw, ',').map((f) => {
        const ident = assertValidIdentifier(f, 'GROUP BY column')
        return selectAliasMap.get(ident) || ident
      })
    : []
  const orderSpecs = orderRaw ? parseOrderSpecs(orderRaw, exprs) : []

  const filtered = wherePredicate ? rows.filter((r) => wherePredicate(r)) : rows

  let resultRows: Row[] = []
  let resultCols: string[] = []

  if (groupFields.length > 0 || hasAgg) {
    const groups = new Map<string, Row[]>()
    if (groupFields.length === 0) {
      groups.set('__all__', filtered)
    } else {
      for (const r of filtered) {
        const gk = JSON.stringify(groupFields.map((f) => readRowField(r, f) ?? null))
        const arr = groups.get(gk) || []
        arr.push(r)
        groups.set(gk, arr)
      }
    }

    resultCols = exprs.map((e) => e.alias)
    for (const grp of groups.values()) {
      const out: Row = Object.create(null) as Row
      const first = grp[0] || {}
      for (const e of exprs) {
        out[e.alias] = e.agg
          ? computeAgg(e.agg, e.field, grp)
          : (readRowField(first, e.field) ?? null)
      }
      resultRows.push({ ...out })
    }
  } else if (exprs.length === 1 && exprs[0]!.field === '*') {
    resultCols = sourceColumns
    resultRows = filtered
  } else {
    resultCols = exprs.map((e) => e.alias)
    resultRows = filtered.map((r) => {
      const out: Row = Object.create(null) as Row
      for (const e of exprs) out[e.alias] = readRowField(r, e.field) ?? null
      return { ...out }
    })
  }

  if (orderSpecs.length > 0) {
    resultRows = [...resultRows].sort((a, b) => {
      for (const s of orderSpecs) {
        const c = compareValues(readRowField(a, s.field), readRowField(b, s.field))
        if (c !== 0) return c * s.dir
      }
      return 0
    })
  }

  const totalMatched = resultRows.length
  const hasMaxResult =
    typeof opts?.maxResultRows === 'number' &&
    Number.isFinite(opts.maxResultRows) &&
    Math.trunc(opts.maxResultRows) >= 1
  const cappedResult = hasMaxResult ? Math.min(5000, Math.trunc(opts!.maxResultRows!)) : undefined
  const effectiveLimit =
    cappedResult !== undefined
      ? hasExplicitLimit
        ? Math.min(limit, cappedResult)
        : cappedResult
      : limit
  return {
    sql,
    columns: resultCols,
    rows: resultRows.slice(offset, offset + effectiveLimit),
    totalMatched,
  }
}

export interface CloudSqlOptions {
  maxScanRows?: number
  maxResultRows?: number
}

export async function queryCloudObjectSql(
  driver: StorageDriver,
  bucket: string,
  key: string,
  sql: string,
  optsOrScanRows: number | CloudSqlOptions = 5000,
): Promise<SqlQueryResult> {
  const start = Date.now()
  // Validate SQL grammar upfront before performing any cloud Range-GET
  executeSqlOnRows([], [], sql)

  const rawScan = typeof optsOrScanRows === 'number' ? optsOrScanRows : optsOrScanRows?.maxScanRows
  const parsedScan =
    typeof rawScan === 'number' && Number.isFinite(rawScan) ? Math.trunc(rawScan) : 0
  const safeMaxScanRows = Math.min(50_000, Math.max(1, parsedScan >= 1 ? parsedScan : 5000))

  const rawResult = typeof optsOrScanRows === 'object' ? optsOrScanRows?.maxResultRows : undefined
  const parsedResult =
    typeof rawResult === 'number' && Number.isFinite(rawResult) ? Math.trunc(rawResult) : 0
  const safeMaxResultRows = parsedResult >= 1 ? Math.min(5000, parsedResult) : undefined

  const prev = await previewObject(driver, bucket, key, {
    maxRows: safeMaxScanRows,
    maxBytes: 2 * 1024 * 1024,
  })
  if (prev.kind !== 'parquet' && prev.kind !== 'table') {
    throw new Error(
      `SQL queries are supported on Parquet, CSV, TSV, and JSONL/Gzip files (detected "${prev.kind}").`,
    )
  }
  const executed = executeSqlOnRows(prev.rows, prev.columns, sql, {
    ...(safeMaxResultRows !== undefined ? { maxResultRows: safeMaxResultRows } : {}),
  })
  return {
    ...executed,
    scannedRows: prev.rows.length,
    truncatedSource: prev.truncated,
    elapsedMs: Date.now() - start,
    engine: 'builtin-sql',
  }
}
