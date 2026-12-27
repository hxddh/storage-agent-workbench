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
