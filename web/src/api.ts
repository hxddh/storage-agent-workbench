import type { ObjectEntry, TransferJob } from './types'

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
    throw new Error(parsed?.error || `HTTP ${res.status}`)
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
  objects: ObjectEntry[]
}

export function searchObjects(params: {
  conn: string
  bucket: string
  prefix?: string
  q: string
  maxScan?: number
}) {
  return apiJson<SearchObjectsResponse>(`/api/objects/search${qs(params)}`)
}

export function createFolder(params: { conn: string; bucket: string; prefix: string }) {
  return apiJson<{ ok: boolean; prefix: string }>('/api/objects/folder', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export function deleteObjects(params: {
  conn: string
  bucket: string
  items: Array<{ key: string; versionId?: string }>
}) {
  return apiJson<{ deleted: number; errors: Array<{ key: string; message: string }> }>(
    '/api/objects/delete',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
  )
}

export interface SqlQueryResponse {
  sql: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  totalMatched: number
  scannedRows: number
  truncatedSource: boolean
  elapsedMs: number
  engine: string
}

export function queryObjectSql(params: {
  conn: string
  bucket: string
  key: string
  sql: string
  maxScanRows?: number
}) {
  return apiJson<SqlQueryResponse>('/api/objects/query', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export function restoreDeletedItems(params: {
  conn: string
  bucket: string
  items: Array<{ key: string; deleteMarkerVersionId: string }>
}) {
  return apiJson<{ restored: number }>('/api/ops/undelete', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export function batchSetStorageClass(params: {
  conn: string
  bucket: string
  keys: string[]
  storageClass: string
}) {
  return apiJson<{ ok: boolean; job: TransferJob }>('/api/transfers/storage-class', {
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
      const msg =
        res.status === 404
          ? 'Object not found (404)'
          : res.status === 403
            ? 'Access denied (403)'
            : `Download failed (HTTP ${res.status})`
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
    opts?.onError?.(err instanceof Error ? err.message : String(err))
    return false
  }
}

export function uploadObjectStream(params: {
  conn: string
  bucket: string
  key: string
  file: File
  onProgress?: (loaded: number, total: number) => void
}): Promise<{ ok: boolean; job?: TransferJob }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/objects/upload', true)
    xhr.withCredentials = true
    xhr.setRequestHeader('x-sagent-conn', params.conn)
    xhr.setRequestHeader('x-sagent-bucket', encodeURIComponent(params.bucket))
    xhr.setRequestHeader('x-sagent-key', encodeURIComponent(params.key))
    xhr.setRequestHeader('content-type', params.file.type || 'application/octet-stream')
    xhr.upload.onprogress = (ev) => {
      const total = ev.lengthComputable && ev.total > 0 ? ev.total : params.file.size
      params.onProgress?.(ev.loaded, total)
    }
    xhr.onload = () => {
      let parsed: any = {}
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {}
      } catch {
        parsed = { error: xhr.responseText }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed)
      } else {
        reject(new Error(parsed?.error || `Upload failed (${xhr.status})`))
      }
    }
    xhr.onerror = () => reject(new Error('Network error during upload'))
    xhr.onabort = () => reject(new Error('Upload aborted'))
    xhr.send(params.file)
  })
}

export async function assistObjectSql(params: {
  conn: string
  bucket: string
  key: string
  instruction: string
  currentSql?: string
  lastError?: string
  columns?: string[]
}): Promise<{
  sql: string
  explanation: string
  mode: 'ai' | 'heuristic'
  configured: boolean
}> {
  return apiJson('/api/objects/sql-assist', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export async function fetchOpsSnapshot(
  id: string,
): Promise<{ snapshot: import('./types').OpsSnapshot }> {
  return apiJson(`/api/ops/snapshots/${encodeURIComponent(id)}`)
}
