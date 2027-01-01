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

const NOT_A_STORE = 'NotObjectStorage'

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
  // Both can carry a 403, but no permission would help.
  if (code === 'InvalidObjectState' || code === NOT_A_STORE) return 'other'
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

/** For a success answer that no object store would give, e.g. the web page of a console or proxy. */
export function notAStore(): Error {
  return Object.assign(
    new Error(
      'The endpoint answered, but not as an object store. Check the endpoint address and port.',
    ),
    { code: NOT_A_STORE },
  )
}

export const isNotAStore = (err: unknown): boolean => storageErrorCode(err) === NOT_A_STORE

/** True for the XML documents S3, OSS and COS answer with, false for web pages and empty bodies. */
export function isStoreAnswer(body: string): boolean {
  const root = /^\s*(?:<\?[^>]*\?>\s*|<!--[\s\S]*?-->\s*)*<(?:[\w-]+:)?(\w+)/.exec(
    body.replace(/^\uFEFF/, ''),
  )?.[1]
  return /(Result|Configuration|Policy|Controls|Status|Tagging|Info|Stat|Constraint|Error)$/.test(
    root ?? '',
  )
}

/** What a finished write answers does not matter, unless it shows that no store received it. */
export const isWebPage = (body: string): boolean =>
  /^\s*(?:<\?[^>]*>\s*)?<(!doctype )?html/i.test(body)

/** Every store sends an ETag with an object and with the answer to an upload. */
export function requireEtag(etag: string | undefined): string {
  if (!etag) throw notAStore()
  return etag
}

/** Gives errors that arrive without a reason, as every failed HEAD request does, a clear message. */
export function explainError(raw: unknown): unknown {
  // The COS SDK fails with plain objects when the answer has no body.
  const isObject = !(raw instanceof Error) && raw !== null && typeof raw === 'object'
  const err = isObject
    ? Object.assign(new Error(String((raw as { message?: unknown }).message ?? '')), raw)
    : raw
  if (!(err instanceof Error)) return err
  if (storageErrorCode(err) === 'InvalidObjectState') {
    err.message =
      'This object is archived, so its content cannot be read. Restore it in the console of your cloud first, which can take hours and cost money.'
    return err
  }
  if (
    storageErrorCode(err) === 'PublicEndpointForbidden' ||
    (err as { ecCode?: unknown }).ecCode === '0048-00000401'
  ) {
    // https://help.aliyun.com/zh/oss/user-guide/access-oss-via-bind-custom-domain-name
    err.message =
      'Alibaba Cloud does not let this account read or write objects in mainland China over the public address of OSS. This is so for accounts that started to use OSS after 20 March 2025. Bind a domain of your own to the bucket in the OSS console. Then enter that domain as the address of the connection, and the bucket as its default bucket. A domain that begins with "oss" is taken for an address of OSS itself.'
    return err
  }
  // ali-oss appends the whole page it could not parse.
  err.message = err.message.split('\nraw xml:')[0]!
  // With no answer at all, it appends the state of its sockets.
  err.message = err.message.replace(
    /, (?:GET|PUT|POST|HEAD|DELETE|OPTIONS) https?:\/\/\S+ -?\d+ \(connected: [\s\S]*$/,
    '',
  )
  const status = storageErrorStatus(err)
  const bare =
    /^(|UnknownError|Unknown|Unknow error, status: \d+|Object not exists|Not Found|Forbidden|Bad Request|Moved Permanently|Temporary Redirect)$/i
  if (!status || !bare.test(err.message.trim())) return err
  err.message =
    status === 404
      ? 'Not found: this object or bucket does not exist.'
      : status === 403
        ? 'Access denied. Check the access key, the secret and their permissions here.'
        : status === 400
          ? 'The store refused the request. Check the region, and that temporary credentials have not expired.'
          : status === 301 || status === 307
            ? 'The bucket is in another region or needs another endpoint.'
            : `The store answered with status ${status} and no reason.`
  return err
}
