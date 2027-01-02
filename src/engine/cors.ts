/** Does this bucket's CORS setup let a browser page make a given request? */
import type { CorsRule, StorageDriver } from '../drivers/types.js'
import { assertSafeExternalUrl } from '../safety/url.js'

export interface CorsProbeResult {
  url: string
  origin: string
  method: string
  requestHeaders: string[]
  mode: 'live-http' | 'rule-simulation'
  status?: number
  allowed: boolean
  responseHeaders: Record<string, string>
  diagnosis: string
  suggestedRule: CorsRule
}

function wildcardMatchLinear(pattern: string, input: string): boolean {
  const p = pattern.toLowerCase()
  const s = input.toLowerCase()
  if (!p.includes('*')) return p === s
  const parts = p.split('*')
  let pos = 0
  if (parts[0] && !s.startsWith(parts[0])) return false
  pos = parts[0]!.length
  const last = parts[parts.length - 1]!
  if (last && !s.endsWith(last)) return false
  const end = s.length - last.length
  if (end < pos) return false
  for (let i = 1; i < parts.length - 1; i++) {
    const seg = parts[i]!
    if (!seg) continue
    const idx = s.indexOf(seg, pos)
    if (idx === -1 || idx + seg.length > end) return false
    pos = idx + seg.length
  }
  return true
}

function matchesPattern(patterns: string[], value: string): boolean {
  return patterns.some((o) => {
    if (o === '*' || o === value) return true
    if (o.includes('*')) return wildcardMatchLinear(o, value)
    return false
  })
}

export async function probeCors(
  driver: StorageDriver,
  bucket: string,
  params: {
    url?: string
    key?: string
    origin: string
    method?: string
    requestHeaders?: string[]
  },
): Promise<CorsProbeResult> {
  const method = (params.method || 'GET').toUpperCase()
  const requestHeaders = (params.requestHeaders || []).map((h) => h.trim()).filter(Boolean)
  const origin = params.origin.trim()
  const suggestedRule: CorsRule = {
    id: `allow-${origin.replace(/[^a-z0-9]/gi, '-').slice(0, 24)}`,
    allowedOrigins: [origin],
    allowedMethods: [...new Set(['GET', 'HEAD', method])],
    allowedHeaders: requestHeaders.length > 0 ? requestHeaders : ['*'],
    exposeHeaders: ['ETag', 'Content-Length'],
    maxAgeSeconds: 3600,
  }

  // Validate any explicitly provided probe URL before simulation or live fetch (guard scheme & block metadata SSRF)
  let parsedUrl: URL | null = null
  if (params.url) {
    parsedUrl = assertSafeExternalUrl(params.url, 'CORS probe URL')
  }

  // If Sandbox or no live HTTP URL provided, evaluate deterministically against bucket CORS rules
  if (driver.provider === 'sandbox' || !parsedUrl) {
    const gov = await driver.getBucketGovernance(bucket)
    if (gov.unreadableSections?.includes('cors')) {
      throw new Error(
        `The CORS rules of "${bucket}" could not be read, so nothing can be concluded.`,
      )
    }
    if (gov.unsupportedSections?.includes('cors')) {
      throw new Error(
        'This storage does not report CORS rules. Give the address of an object to test it directly.',
      )
    }
    const matched = gov.corsRules.find(
      (r) =>
        matchesPattern(r.allowedOrigins, origin) &&
        r.allowedMethods.map((m) => m.toUpperCase()).includes(method) &&
        requestHeaders.every((h) =>
          matchesPattern(
            (r.allowedHeaders ?? []).map((a) => a.toLowerCase()),
            h.toLowerCase(),
          ),
        ),
    )
    return {
      url: params.url || `s3://${bucket}/${params.key || ''}`,
      origin,
      method,
      requestHeaders,
      mode: 'rule-simulation',
      status: matched ? 200 : 403,
      allowed: Boolean(matched),
      responseHeaders: matched
        ? {
            'access-control-allow-origin': matched.allowedOrigins.includes('*') ? '*' : origin,
            'access-control-allow-methods': matched.allowedMethods.join(', '),
          }
        : {},
      diagnosis: matched
        ? `Allowed by bucket CORS rule "${matched.id || 'unnamed'}".`
        : `Blocked: Origin "${origin}" + Method "${method}" ${requestHeaders.length ? ` + Headers "${requestHeaders.join(', ')}"` : ''} is not matched by any of the ${gov.corsRules.length} CORS rule(s) on bucket "${bucket}".`,
      suggestedRule,
    }
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 10_000)
  try {
    const headers: Record<string, string> = {
      Origin: origin,
      'Access-Control-Request-Method': method,
    }
    if (requestHeaders.length > 0) {
      headers['Access-Control-Request-Headers'] = requestHeaders.join(', ')
    }
    const resp = await fetch(parsedUrl.toString(), {
      method: 'OPTIONS',
      headers,
      redirect: 'manual',
      signal: ac.signal,
    })
    void resp.body?.cancel().catch(() => {})
    const resHeaders: Record<string, string> = {}
    for (const [k, v] of resp.headers.entries()) {
      if (k.startsWith('access-control-') || k === 'vary' || k === 'server') {
        resHeaders[k] = v
      }
    }
    const acao = resHeaders['access-control-allow-origin'] || ''
    const acam = (resHeaders['access-control-allow-methods'] || '').toUpperCase()
    const acah = (resHeaders['access-control-allow-headers'] || '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim())
    const missing = requestHeaders.filter(
      (h) => !acah.includes(h.toLowerCase()) && !acah.includes('*'),
    )
    const methods = acam
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const safelistedMethod = method === 'GET' || method === 'HEAD' || method === 'POST'
    const methodBlocked = acam
      ? !methods.includes(method) && !methods.includes('*')
      : !safelistedMethod
    const why = !acao
      ? 'missing Access-Control-Allow-Origin header'
      : acao !== '*' && acao !== origin
        ? `ACAO="${acao}" did not match "${origin}"`
        : methodBlocked
          ? acam
            ? `method ${method} is not allowed, only ${methods.join(', ')}`
            : `missing Access-Control-Allow-Methods header for ${method}`
          : missing.length > 0
            ? `request header(s) ${missing.join(', ')} not allowed`
            : resp.status < 200 || resp.status >= 300
              ? 'the server did not accept the request'
              : undefined
    const allowed = why === undefined
    return {
      url: parsedUrl.toString(),
      origin,
      method,
      requestHeaders,
      mode: 'live-http',
      status: resp.status,
      allowed,
      responseHeaders: resHeaders,
      diagnosis: allowed
        ? `Live OPTIONS preflight succeeded (HTTP ${resp.status}): Access-Control-Allow-Origin="${acao}".`
        : `Live OPTIONS preflight FAILED (HTTP ${resp.status}): ${why}.`,
      suggestedRule,
    }
  } catch (err) {
    return {
      url: parsedUrl.toString(),
      origin,
      method,
      requestHeaders,
      mode: 'live-http',
      allowed: false,
      responseHeaders: {},
      diagnosis: `OPTIONS probe error: ${err instanceof Error ? err.message : String(err)}`,
      suggestedRule,
    }
  } finally {
    clearTimeout(timer)
  }
}
