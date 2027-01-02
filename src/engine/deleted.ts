/** Objects hidden by a delete marker, which can still be restored. */
import type { StorageDriver } from '../drivers/types.js'

const MAX_PAGES = 20

export interface DeletedObject {
  key: string
  deletedAt: string
  /** Newest real version under the marker. Absent when only markers are left, so nothing can come back. */
  previousVersionId?: string
  previousSize?: number
}

export async function scanDeletedObjects(
  driver: StorageDriver,
  bucket: string,
  prefix = '',
  signal?: AbortSignal,
): Promise<{ deleted: DeletedObject[]; scannedVersions: number; truncated: boolean }> {
  const found = new Map<string, DeletedObject>()
  let scannedVersions = 0
  let cursor: string | undefined
  let truncated = false
  for (let page = 0; page < MAX_PAGES; page++) {
    signal?.throwIfAborted()
    const res = await driver.listObjectVersions(bucket, { prefix, maxKeys: 1000, cursor })
    scannedVersions += res.versions.length
    for (const v of res.versions) {
      if (v.isLatest && v.isDeleteMarker && !found.has(v.key)) {
        found.set(v.key, { key: v.key, deletedAt: v.lastModified })
      }
      const entry = found.get(v.key)
      // Versions arrive newest first, so the first real one is what a restore brings back.
      if (entry && !v.isDeleteMarker && !entry.previousVersionId) {
        entry.previousVersionId = v.versionId
        entry.previousSize = v.size
      }
    }
    if (!res.truncated) {
      truncated = false
      break
    }
    truncated = true
    cursor = res.nextCursor
    if (!cursor) break
  }
  const deleted = [...found.values()].sort(
    (a, b) => (Date.parse(b.deletedAt) || 0) - (Date.parse(a.deletedAt) || 0),
  )
  return { deleted, scannedVersions, truncated }
}
