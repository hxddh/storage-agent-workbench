/** Where the selected files and folders are copied or moved to. The person chooses; nothing is preset. */

import { ChevronRight, CornerLeftUp, Folder } from 'lucide-react'
import { useEffect, useState } from 'react'
import { messageOf } from '../api'
import { useChanges } from '../changes'
import { classLabel, formatCount, type Lang, t } from '../i18n'
import { readPage } from '../lists'
import { isComposing } from '../platform'
import type { BucketInfo, ConnectionSummary, Intent } from '../types'
import { Dialog } from './Dialog'
import { getStorageClassOptions } from './ObjectExplorer'

export interface TransferRequest {
  move: boolean
  keys: string[]
  prefixes: string[]
}

const nameOf = (key: string) => key.replace(/\/$/, '').split('/').pop() ?? ''

export function TransferDialog(props: {
  lang: Lang
  request: TransferRequest
  conn: string
  bucket: string
  /** The folder the selection is in. */
  prefix: string
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  onEnsureBuckets: (conn: string) => void
  onClose: () => void
}) {
  const { lang, request, connections } = props
  const zh = lang === 'zh'
  const changes = useChanges()
  const [conn, setConn] = useState(props.conn)
  const [bucket, setBucket] = useState(props.bucket)
  const [dest, setDest] = useState(props.prefix)
  const [storageClass, setStorageClass] = useState('')
  const [folders, setFolders] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const buckets = props.bucketsByConn[conn]
  const asFolder = (text: string) => {
    const clean = text.trim().replace(/^\/+/, '')
    return clean && !clean.endsWith('/') ? `${clean}/` : clean
  }
  const target = asFolder(dest)

  useEffect(() => {
    setFolders(null)
    setError('')
    if (!bucket) return
    const stop = new AbortController()
    const timer = setTimeout(() => {
      readPage({ conn, bucket, prefix: target }, undefined, stop.signal).then(
        (page) => setFolders(page.folders.map((f) => f.key)),
        (err) => {
          if (!stop.signal.aborted) setError(messageOf(err))
        },
      )
    }, 150)
    return () => {
      clearTimeout(timer)
      stop.abort()
    }
  }, [conn, bucket, target])

  const { keys, prefixes, move } = request
  /** Everything in the folder that is shown, not a folder in it. */
  const whole = prefixes.length === 1 && prefixes[0] === props.prefix
  const samePlace = conn === props.conn && bucket === props.bucket
  const inside = samePlace && prefixes.some((p) => target.startsWith(p) && (!whole || move))
  const here = samePlace && target === props.prefix
  const problem = !bucket
    ? zh
      ? '请选择目标桶'
      : 'Choose a bucket'
    : here
      ? zh
        ? '它们已经在这里'
        : 'They are here already'
      : inside
        ? zh
          ? '目录不能放进它自己里面'
          : 'A folder cannot go into itself'
        : ''

  const start = async () => {
    if (problem || busy) return
    setBusy(true)
    const to = { destConnectionId: conn, destBucket: bucket }
    const tier = storageClass ? { storageClass } : {}
    // One folder is compared with what is there already, so it can be of any size and go on later.
    const intent: Intent = move
      ? { type: 'move', keys, prefixes, base: props.prefix, destPrefix: target, ...to }
      : keys.length === 0 && prefixes.length === 1
        ? {
            type: 'sync',
            prefix: prefixes[0]!,
            destPrefix: whole ? target : `${target}${nameOf(prefixes[0]!)}/`,
            ...to,
            ...tier,
          }
        : { type: 'copy', keys, prefixes, base: props.prefix, destPrefix: target, ...to, ...tier }
    try {
      const done = await changes.run({ conn: props.conn, bucket: props.bucket, intent })
      if (done && done.status !== 'failed' && done.status !== 'conflict') props.onClose()
    } finally {
      setBusy(false)
    }
  }

  const n = keys.length + prefixes.length
  const what = whole
    ? zh
      ? '全部内容'
      : 'everything'
    : n === 1
      ? nameOf(keys[0] ?? prefixes[0] ?? '')
      : zh
        ? `${formatCount(n)} 项`
        : `${formatCount(n)} items`
  const verb = move ? (zh ? '移动' : 'Move') : zh ? '拷贝' : 'Copy'
  const label = 'mb-1 block text-[11px] text-[var(--text-muted)]'
  return (
    <Dialog
      testId="transfer-dialog"
      label={verb}
      title={<span className="truncate">{zh ? `${verb} ${what} 到…` : `${verb} ${what} to…`}</span>}
      width="max-w-lg"
      closable={!busy}
      onClose={props.onClose}
      footer={
        <>
          <span className="mr-auto self-center text-[11px] text-[var(--text-muted)]">
            {problem ||
              (move && !samePlace
                ? zh
                  ? '拷贝核对无误后才删除原件'
                  : 'Each original is deleted after its copy was checked'
                : '')}
          </span>
          <button type="button" disabled={busy} onClick={props.onClose} className="btn">
            {t(lang, 'cancel')}
          </button>
          <button
            type="button"
            disabled={Boolean(problem) || busy}
            onClick={() => void start()}
            className="btn-primary"
          >
            {zh ? `${verb}到这里` : `${verb} here`}
          </button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
        <div className="grid grid-cols-2 gap-3">
          <label>
            <span className={label}>{zh ? '连接' : 'Connection'}</span>
            <select
              value={conn}
              onChange={(e) => {
                setConn(e.target.value)
                setBucket('')
                setDest('')
                // Every provider names its classes differently.
                setStorageClass('')
                props.onEnsureBuckets(e.target.value)
              }}
              className="field w-full"
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className={label}>{zh ? '桶' : 'Bucket'}</span>
            <input
              value={bucket}
              list="transfer-buckets"
              placeholder={zh ? '选择或输入桶名' : 'Choose or type a name'}
              onChange={(e) => {
                setBucket(e.target.value.trim())
                setDest('')
              }}
              className="field w-full"
            />
            <datalist id="transfer-buckets">
              {buckets?.map((b) => (
                <option key={b.name} value={b.name} />
              ))}
            </datalist>
          </label>
        </div>
        <label>
          <span className={label}>{zh ? '目录（可以是新的）' : 'Folder (may be new)'}</span>
          <input
            data-autofocus
            value={dest}
            onChange={(e) => setDest(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isComposing(e.nativeEvent)) void start()
            }}
            placeholder={zh ? '留空是桶的最上层' : 'Empty is the top of the bucket'}
            className="field w-full"
          />
        </label>
        <div
          className="h-48 overflow-y-auto rounded-lg border p-1"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {target && (
            <button
              type="button"
              onClick={() => setDest(target.replace(/[^/]*\/$/, ''))}
              className="flex h-7 w-full items-center gap-2 rounded px-2 text-left hover:bg-[var(--bg-hover)]"
            >
              <CornerLeftUp className="h-4 w-4 text-[var(--text-muted)]" />
              {zh ? '上一层' : 'Up'}
            </button>
          )}
          {error ? (
            <div className="p-2 break-words text-[var(--text-muted)]">{error}</div>
          ) : (
            folders?.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setDest(f)}
                className="flex h-7 w-full items-center gap-2 rounded px-2 text-left hover:bg-[var(--bg-hover)]"
              >
                <Folder className="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
                <span className="min-w-0 flex-1 truncate">{nameOf(f)}</span>
                <ChevronRight className="h-3 w-3 text-[var(--text-muted)]" />
              </button>
            ))
          )}
        </div>
        {!move && (
          <label className="flex items-center gap-2">
            {t(lang, 'storageClass')}
            <select
              value={storageClass}
              onChange={(e) => setStorageClass(e.target.value)}
              className="field"
            >
              <option value="">
                {conn === props.conn
                  ? zh
                    ? '和原来一样'
                    : 'As it is'
                  : zh
                    ? '目标的默认类型'
                    : 'The default there'}
              </option>
              {getStorageClassOptions(connections.find((c) => c.id === conn)?.provider).map((c) => (
                <option key={c} value={c}>
                  {classLabel(c, lang)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </Dialog>
  )
}
