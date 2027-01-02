import type { Lang } from './i18n'
import type {
  BucketNews,
  ChangeView,
  GoalBucket,
  GoalInput,
  Intent,
  ObjectEntry,
  Overview,
} from './types'
import { toChinese } from './zh'

export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

let shownIn: Lang = 'en'
export const setServerTextLang = (lang: Lang) => {
  shownIn = lang
}
/** Text written by the server, in the language of the workbench. */
export const serverText = (text: string) => (shownIn === 'zh' ? toChinese(text) : text)

export const messageOf = (err: unknown) =>
  serverText(err instanceof Error ? err.message : String(err))

export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof ArrayBuffer) && !(init.body instanceof Blob)
        ? { 'content-type': 'application/json' }
        : {}),
      ...(init?.headers || {}),
    },
  })
  const text = await res.text()
  let parsed: any = {}
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = { error: text }
    }
  }
  if (!res.ok) {
    throw new ApiError(parsed?.error || `HTTP ${res.status}`, res.status, parsed?.code)
  }
  return parsed as T
}

export function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export interface SearchObjectsResponse {
  bucket: string
  prefix: string
  q: string
  scanned: number
  truncated: boolean
  /** What was searched, as a sentence. */
  coverage: string
  objects: ObjectEntry[]
}

export function searchObjects(
  params: {
    conn: string
    bucket: string
    prefix?: string
    q: string
    maxScan?: number
  },
  signal?: AbortSignal,
) {
  return apiJson<SearchObjectsResponse>(`/api/objects/search${qs(params)}`, { signal })
}

export interface SqlQueryResponse {
  sql: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  /** Absent when counting every result row took too long. */
  totalMatched?: number
  resultTruncated: boolean
  scannedRows: number
  truncatedSource: boolean
  elapsedMs: number
  notes: string[]
}

export function queryObjectSql(params: { conn: string; bucket: string; key: string; sql: string }) {
  return apiJson<SqlQueryResponse>('/api/objects/query', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export interface UpdateCheckResponse {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  releaseUrl: string | null
  enabled?: boolean
  checked?: boolean
}

export function checkForUpdate(opts?: { manual?: boolean; force?: boolean }) {
  const query = qs({
    manual: opts?.manual ? 1 : undefined,
    force: opts?.force ? 1 : undefined,
  })
  return apiJson<UpdateCheckResponse>(`/api/update-check${query}`)
}

/**
 * Preflights `/api/objects/download` with HEAD before triggering an anchor download.
 * Prevents non-200 JSON errors from navigating the desktop WKWebView away from the app.
 */
export async function triggerSafeDownload(
  url: string,
  opts?: { filename?: string; onError?: (msg: string) => void },
): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', credentials: 'same-origin' })
    if (!res.ok) {
      const msg = serverText(
        res.status === 404
          ? 'Object not found (404)'
          : res.status === 403
            ? 'Access denied (403)'
            : `Download failed (HTTP ${res.status})`,
      )
      opts?.onError?.(msg)
      return false
    }
    const a = document.createElement('a')
    a.href = url
    a.download = opts?.filename || ''
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    return true
  } catch (err) {
    opts?.onError?.(messageOf(err))
    return false
  }
}

/** Several objects and whole folders as one .zip, made while it is sent. */
export async function downloadZip(
  what: {
    conn: string
    bucket: string
    keys: string[]
    prefixes: string[]
    /** The folder they are in, which the names in the archive do not repeat. */
    base: string
    name: string
    lang: string
  },
  onError: (msg: string) => void,
): Promise<{ objects: number; bytes: number } | null> {
  try {
    const made = await post<{ id: string; objects: number; bytes: number }>(
      '/api/objects/zip',
      what,
    )
    const url = `/api/objects/zip${qs({ id: made.id })}`
    return (await triggerSafeDownload(url, { filename: `${what.name}.zip`, onError })) ? made : null
  } catch (err) {
    onError(messageOf(err))
    return null
  }
}

const post = <T>(url: string, body: unknown = {}) =>
  apiJson<T>(url, { method: 'POST', body: JSON.stringify(body) })

export interface ChangeRequest {
  conn: string
  bucket: string
  intent: Intent
}

export const proposeChange = (req: ChangeRequest, apply = false) =>
  post<ChangeView>('/api/changes', { ...req, apply })

/** Several changes for one goal, decided on together. */
export interface PlanRequest {
  goal: string
  reason?: string
  steps: Array<ChangeRequest & { solves?: string[] }>
}

export const proposePlan = (plan: PlanRequest) => post<ChangeView>('/api/changes', plan)

/** Several buckets that should meet one goal, as one plan. */
export const proposeGoalFix = (id: string, buckets: Array<{ conn: string; bucket: string }>) =>
  post<ChangeView>(`/api/goals/${encodeURIComponent(id)}/fix`, { buckets })

/** Adds a goal, changes the one with this id, or removes it (null). `from`: what the person saw. */
export const saveGoal = (goal: GoalInput | null, id?: string, from?: GoalInput) =>
  post<ChangeView>('/api/goals', { goal: goal ?? undefined, id, from, remove: goal === null })

export interface GoalPreview {
  text: string
  buckets: GoalBucket[]
  /** Exceptions that leave out no known bucket. */
  unused: string[]
  running: boolean
}
/** `read`: also read the buckets that are not known yet. Ask again without it until that has ended. */
export const previewGoal = (goal: GoalInput, id: string | undefined, read: boolean) =>
  post<GoalPreview>('/api/goals/preview', {
    goal,
    id,
    read,
  })

/** The stored state, and how far a run that reads it again has come. */
export const fetchOverview = () => apiJson<Overview>('/api/overview')

/** Reads again what is old, or everything. Answers at once. */
export const findUnmanaged = (buckets?: Array<{ connection: string; bucket: string }>) =>
  post<Overview>('/api/unmanaged/find', { buckets })
export const dismissUnmanaged = (conn: string, prefix: string, buckets: string[]) =>
  post<Overview>('/api/unmanaged/dismiss', { conn, prefix, buckets })
export const acceptNews = (news: BucketNews[]) =>
  post<Overview>('/api/news/accept', {
    buckets: news.map(({ connection, bucket, id }) => ({ connection, bucket, id })),
  })
export const refreshOverview = (force = false) => post<Overview>('/api/overview/refresh', { force })

export const dismissSuggestion = (conn: string, bucket: string, code: string, on: boolean) =>
  post('/api/suggestions/dismiss', { conn, bucket, code, on })

export const fetchChange = (id: string) =>
  apiJson<ChangeView>(`/api/changes/${encodeURIComponent(id)}`)

export const applyChange = (id: string, confirm: boolean, drop: number[] = []) =>
  post<ChangeView>(`/api/changes/${encodeURIComponent(id)}/apply`, {
    confirm,
    ...(drop.length > 0 ? { drop } : {}),
  })

export const rejectChange = (id: string) =>
  post<ChangeView>(`/api/changes/${encodeURIComponent(id)}/reject`)

export interface UndoOptions {
  /** 0-based steps of a plan. Without it, everything that can go back. */
  steps?: number[]
  /** Why these buckets need not meet the goal the change was made for. */
  exception?: string
  /** Removes the goals it was made for instead. */
  removeGoals?: boolean
}

export const proposeUndo = (id: string, opts: UndoOptions = {}) =>
  post<ChangeView>(`/api/changes/${encodeURIComponent(id)}/undo`, opts)

/** Sends the content of a proposed upload. XHR, because fetch cannot report upload progress. */
export function putChangeContent(
  id: string,
  body: Blob,
  opts: { confirm: boolean; onProgress?: (loaded: number, total: number) => void },
): Promise<ChangeView> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const query = opts.confirm ? '?confirm=1' : ''
    xhr.open('PUT', `/api/changes/${encodeURIComponent(id)}/content${query}`, true)
    xhr.withCredentials = true
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.upload.onprogress = (ev) => opts.onProgress?.(ev.loaded, body.size)
    xhr.onload = () => {
      let parsed: any = {}
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {}
      } catch {
        parsed = { error: xhr.responseText }
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(parsed)
      else {
        const message = parsed?.error || `Upload failed (${xhr.status})`
        reject(new ApiError(message, xhr.status, parsed?.code))
      }
    }
    xhr.onerror = () => reject(new Error('Network error during upload'))
    xhr.onabort = () => reject(new Error('Upload aborted'))
    xhr.send(body)
  })
}

export function assistObjectSql(params: {
  instruction: string
  currentSql?: string
  lastError?: string
  columns?: string[]
}): Promise<{ sql: string }> {
  return post('/api/objects/sql-assist', params)
}
