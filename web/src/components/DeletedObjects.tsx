/** What was deleted in a versioned bucket and can come back. */
import { RefreshCw, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson, messageOf, qs } from '../api'
import { useChanges } from '../changes'
import { formatBytes, formatDateTime, type Lang, t } from '../i18n'
import type { DeletedObject } from '../types'
import { useShown } from './Kept'

export function DeletedObjects(props: {
  lang: Lang
  conn: string
  bucket: string
  prefix: string
  refreshNonce?: number
}) {
  const shown = useShown()
  const changes = useChanges()
  const [deleted, setDeleted] = useState<DeletedObject[]>([])
  const [delWhole, setDelWhole] = useState(false)
  const [delTruncated, setDelTruncated] = useState(false)
  const [delLoading, setDelLoading] = useState(false)
  const [delError, setDelError] = useState('')
  const [delSelected, setDelSelected] = useState<Set<string>>(new Set())
  const [restoring, setRestoring] = useState(false)
  const delSeqRef = useRef(0)
  const delAbortRef = useRef<AbortController | null>(null)
  const loadedScopeRef = useRef('')
  const loadingScopeRef = useRef('')

  const delPrefix = delWhole ? '' : props.prefix
  const scopeKey = `${props.conn}\0${props.bucket}\0${delPrefix}`
  const [shownScope, setShownScope] = useState(scopeKey)
  if (shownScope !== scopeKey) {
    setShownScope(scopeKey)
    setDeleted([])
    setDelTruncated(false)
    setDelError('')
    setDelSelected(new Set())
    loadedScopeRef.current = ''
  }

  const loadDeleted = useCallback(async () => {
    if (!props.bucket) return
    delAbortRef.current?.abort()
    const ac = new AbortController()
    delAbortRef.current = ac
    const seq = ++delSeqRef.current
    loadingScopeRef.current = scopeKey
    setDelLoading(true)
    setDelError('')
    try {
      const res = await apiJson<{ deleted: DeletedObject[]; truncated: boolean }>(
        `/api/deleted${qs({ conn: props.conn, bucket: props.bucket, prefix: delPrefix })}`,
        { signal: ac.signal },
      )
      if (delSeqRef.current !== seq || ac.signal.aborted) return
      setDeleted(res.deleted)
      setDelTruncated(res.truncated)
      setDelSelected(new Set())
      loadedScopeRef.current = scopeKey
    } catch (err) {
      if (delSeqRef.current !== seq || ac.signal.aborted) return
      const msg = messageOf(err)
      setDelError(msg)
    } finally {
      if (delSeqRef.current === seq) {
        loadingScopeRef.current = ''
        setDelLoading(false)
      }
    }
  }, [props.conn, props.bucket, delPrefix, scopeKey])

  useEffect(() => {
    if (!shown || loadedScopeRef.current === scopeKey) return
    if (loadingScopeRef.current !== scopeKey) void loadDeleted()
  }, [shown, scopeKey, loadDeleted])
  // A scan goes on while another page is open. It ends with the place that it is about.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place is what ends it.
  useEffect(
    () => () => {
      delAbortRef.current?.abort()
      delSeqRef.current += 1
      loadingScopeRef.current = ''
    },
    [scopeKey],
  )
  const read = useRef(props.refreshNonce ?? 0)
  useEffect(() => {
    if ((props.refreshNonce ?? 0) === read.current) return
    read.current = props.refreshNonce ?? 0
    if (!shown) loadedScopeRef.current = ''
    else void loadDeleted()
  }, [props.refreshNonce, shown, loadDeleted])

  const restore = async (keys: string[]) => {
    if (keys.length === 0 || restoring) return
    setRestoring(true)
    try {
      await changes.run({
        conn: props.conn,
        bucket: props.bucket,
        intent: { type: 'undelete', keys },
      })
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">{t(props.lang, 'undeleteTitle')}</h3>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            {t(props.lang, 'undeleteSubtitle')}
          </p>
          <p data-testid="undelete-scope" className="mt-1 text-xs">
            {props.lang === 'zh' ? '扫描范围：' : 'Scanned: '}
            <span className="break-all font-mono-num font-medium">
              {props.bucket}/{delPrefix}
            </span>
            {props.prefix && (
              <button
                type="button"
                onClick={() => setDelWhole((v) => !v)}
                className="ml-2 font-medium text-[var(--accent-text)] hover:underline"
              >
                {delWhole
                  ? props.lang === 'zh'
                    ? '只看当前目录'
                    : 'Only the open folder'
                  : props.lang === 'zh'
                    ? '扫描整个桶'
                    : 'Scan the whole bucket'}
              </button>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {delSelected.size > 0 && (
            <button
              type="button"
              disabled={restoring}
              onClick={() => void restore([...delSelected])}
              className="btn-primary"
            >
              {t(props.lang, 'restoreSelected')} ({delSelected.size})
            </button>
          )}
          <button type="button" onClick={() => void loadDeleted()} className="btn">
            <RefreshCw className={`h-3.5 w-3.5 ${delLoading ? 'animate-spin' : ''}`} />
            {t(props.lang, 'rescan')}
          </button>
        </div>
      </div>

      {delTruncated && !delError && (
        <div className="text-amber-800 dark:text-amber-300">
          {props.lang === 'zh'
            ? '对象版本太多，只扫描了一部分。进入更具体的目录后再扫描，可以看到其余内容。'
            : 'There are too many versions, so only part was scanned. Open a deeper folder to see the rest.'}
        </div>
      )}

      {delError ? (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <XCircle className="h-6 w-6 text-rose-500" />
          <div className="text-[13px] font-semibold text-rose-700 dark:text-rose-300">
            {props.lang === 'zh' ? '扫描已删除对象失败' : 'Failed to scan deleted objects'}
          </div>
          <div className="max-w-md text-xs" style={{ color: 'var(--text-secondary)' }}>
            {delError}
          </div>
          <button type="button" onClick={() => void loadDeleted()} className="btn">
            {props.lang === 'zh' ? '重试扫描' : 'Retry scan'}
          </button>
        </div>
      ) : delLoading && deleted.length === 0 ? (
        <div className="surface-card py-4 space-y-2.5">
          {[0, 1, 2].map((k) => (
            <div key={k} className="h-9 animate-pulse rounded-xl bg-current opacity-8" />
          ))}
        </div>
      ) : deleted.length === 0 ? (
        <div className="py-14 text-center" style={{ color: 'var(--text-muted)' }}>
          {delTruncated
            ? props.lang === 'zh'
              ? '已扫描的部分里没有被删除的对象，其余部分还没有扫描。'
              : 'No deleted object in the part that was scanned. The rest was not scanned.'
            : t(props.lang, 'noDeleteMarkers')}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left">
            <thead>
              <tr
                className="border-b text-[11px] font-medium"
                style={{
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-muted)',
                }}
              >
                <th className="h-7 w-9 px-3 py-1" />
                <th className="h-7 px-3 py-1">{t(props.lang, 'colName')}</th>
                <th className="h-7 px-3 py-1">{t(props.lang, 'colSize')}</th>
                <th className="h-7 px-3 py-1">{t(props.lang, 'colModified')}</th>
                <th className="h-7 px-3 py-1 text-right">{t(props.lang, 'undeleteAction')}</th>
              </tr>
            </thead>
            <tbody>
              {deleted.map((d) => {
                const checked = delSelected.has(d.key)
                const lost = !d.previousVersionId
                return (
                  <tr
                    key={d.key}
                    className="border-b last:border-b-0 transition hover:bg-black/[0.025] dark:hover:bg-white/[0.025]"
                  >
                    <td className="h-7 px-3 py-1">
                      <input
                        type="checkbox"
                        aria-label={d.key}
                        checked={checked}
                        disabled={lost}
                        onChange={() => {
                          const next = new Set(delSelected)
                          if (checked) next.delete(d.key)
                          else next.add(d.key)
                          setDelSelected(next)
                        }}
                        className="accent-[var(--accent)]"
                      />
                    </td>
                    <td className="break-all h-7 px-3 py-1 font-mono-num font-medium">{d.key}</td>
                    <td
                      className="h-7 px-3 py-1 font-mono-num"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {d.previousSize === undefined ? '—' : formatBytes(d.previousSize)}
                    </td>
                    <td
                      className="h-7 px-3 py-1 font-mono-num"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {formatDateTime(d.deletedAt)}
                    </td>
                    <td className="h-7 px-3 py-1 text-right">
                      {lost ? (
                        <span style={{ color: 'var(--text-muted)' }}>
                          {props.lang === 'zh' ? '旧版本已不在' : 'No version left'}
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={restoring}
                          onClick={() => void restore([d.key])}
                          className="link disabled:opacity-50"
                        >
                          {t(props.lang, 'restoreNow')}
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
