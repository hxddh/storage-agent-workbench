/** Provider-neutral classification of storage SDK errors. Uses codes and statuses, never key names. */
export type StorageErrorKind =
  | 'not_found'
  | 'bucket_not_found'
  | 'forbidden'
  | 'precondition'
  | 'exists'
  | 'throttled'
  | 'network'
  | 'other'

interface ErrorShape {
  name?: unknown
  code?: unknown
  Code?: unknown
  status?: unknown
  statusCode?: unknown
  $metadata?: { httpStatusCode?: unknown }
  error?: { Code?: unknown }
}

export function storageErrorStatus(err: unknown): number | undefined {
  const e = (err || {}) as ErrorShape
  for (const v of [e.$metadata?.httpStatusCode, e.statusCode, e.status]) {
    if (typeof v === 'number' && v >= 100 && v < 600) return v
  }
  return undefined
}

export function storageErrorCode(err: unknown): string {
  const e = (err || {}) as ErrorShape
  for (const v of [e.Code, e.error?.Code, e.code, e.name]) {
    if (typeof v === 'string' && v && v !== 'Error') return v
  }
  return ''
}

export function classifyStorageError(err: unknown): StorageErrorKind {
  const code = storageErrorCode(err)
  const status = storageErrorStatus(err)
  if (code === 'NoSuchBucket') return 'bucket_not_found'
  if (/^(BucketAlreadyExists|BucketAlreadyOwnedByYou)$/.test(code)) return 'exists'
  if (
    // The last one is how OSS and COS refuse a write that must not replace anything.
    /^(PreconditionFailed|ConditionalRequestConflict|FileAlreadyExists?)$/.test(code) ||
    status === 412
  ) {
    return 'precondition'
  }
  if (/^(NoSuchKey|NotFound|NoSuchVersion|NoSuchUpload)$/.test(code)) return 'not_found'
  if (status === 404) return 'not_found'
  if (/^(AccessDenied|Forbidden|AllAccessDisabled)$/.test(code) || status === 403)
    return 'forbidden'
  if (/^(SlowDown|Throttling|TooManyRequests)/.test(code) || status === 429 || status === 503) {
    return 'throttled'
  }
  if (
    /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|TimeoutError|ConnectionTimeoutError|ResponseTimeoutError|RequestError)$/.test(
      code,
    )
  ) {
    return 'network'
  }
  return 'other'
}

export function isNotFound(err: unknown): boolean {
  return classifyStorageError(err) === 'not_found'
}
