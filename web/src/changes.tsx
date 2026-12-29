/**
 * The one path for every write from the UI: propose, let the person decide when it carries a risk,
 * apply, and show what really happened. Views call `useChanges()`; nothing else sends a write.
 */
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  History,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ApiError,
  apiJson,
  applyChange,
  type ChangeRequest,
  copyToClipboard,
  fetchChange,
  messageOf,
  proposeChange,
  proposeUndo,
  putChangeContent,
  qs,
  rejectChange,
  serverText,
} from './api'
import { Dialog } from './components/Dialog'
import type { Lang } from './i18n'
import type { ChangeStatus, ChangeView } from './types'

const SECTION_ZH: Record<string, string> = {
  policy: '桶策略',
  cors: 'CORS 规则',
  lifecycle: '生命周期规则',
  publicAccessBlock: '公共访问阻止',
  encryption: '默认加密',
  referer: '防盗链',
}

const STATUS: Record<ChangeStatus, { zh: string; en: string; cls: string }> = {
  pending: {
    zh: '待确认',
    en: 'Waiting',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  applying: {
    zh: '执行中',
    en: 'Running',
    cls: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  },
  applied: {
    zh: '已执行',
    en: 'Applied',
    cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  partial: {
    zh: '部分完成',
    en: 'Partly done',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  conflict: {
    zh: '有冲突，未执行',
    en: 'Conflict',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
  failed: { zh: '失败', en: 'Failed', cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  rejected: { zh: '已拒绝', en: 'Rejected', cls: 'bg-slate-500/12' },
  expired: { zh: '已过期', en: 'Expired', cls: 'bg-slate-500/12' },
  interrupted: {
    zh: '中断，结果未知',
    en: 'Interrupted',
    cls: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
}

const RISK: Record<string, { zh: string; en: string }> = {
  data_loss: { zh: '会删除数据', en: 'Removes data' },
  public_access: { zh: '会放宽访问权限', en: 'Widens access' },
  lockout: { zh: '可能让你失去管理权限', en: 'May lock you out' },
  overwrite: {
    zh: '会覆盖现有对象，且没有旧版本可恢复',
    en: 'Overwrites objects with no old version',
  },
}

const ACTOR = {
  human: { zh: '由你发起', en: 'by you' },
  agent: { zh: '由 Agent 提议', en: 'proposed by the Agent' },
  mcp: { zh: '由 MCP 客户端提议', en: 'proposed by an MCP client' },
}

export function changeTitle(lang: Lang, c: ChangeView): string {
  if (lang !== 'zh') return c.title
  const { op } = c
  const n = c.itemsTotal ?? 0
  const title = {
    config: `修改${SECTION_ZH[op.section ?? ''] ?? '桶配置'}`,
    delete: `删除 ${n} 个对象`,
    undelete: `恢复 ${n} 个已删除对象`,
    abort_multiparts: `清理 ${n} 个未完成的分片上传`,
    copy: `拷贝 ${n} 个对象到 ${op.destConnectionId}/${op.destBucket}`,
    storage_class: `将 ${n} 个对象改为 ${op.storageClass}`,
    tags: `修改标签：${op.key}`,
    folder: `新建目录 ${op.prefix}`,
    create_bucket: '新建存储桶',
    share: `生成分享链接：${op.key}`,
    put: `上传 ${op.key}`,
  }[op.kind]
  return c.undoOf ? `撤销：${title}` : title
}

export function ChangeBadge(props: { lang: Lang; status: ChangeStatus }) {
  const s = STATUS[props.status]
  return (
    <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${s.cls}`}>
      {props.lang === 'zh' ? s.zh : s.en}
    </span>
  )
}

function DiffView(props: { diff: string }) {
  if (!props.diff.trim()) return null
  return (
    <pre
      data-testid="change-diff"
      className="max-h-64 overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed"
      style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
    >
      {props.diff.split('\n').map((line, i) => (
        <div
          key={i}
          className={
            line.startsWith('+')
              ? 'text-emerald-700 dark:text-emerald-400'
              : line.startsWith('-')
                ? 'text-rose-600 dark:text-rose-400'
                : 'opacity-75'
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  )
}

function CopyButton(props: { lang: Lang; text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      onClick={() =>
        void copyToClipboard(props.text).then((ok) => {
          setDone(ok)
          if (ok) setTimeout(() => setDone(false), 1500)
        })
      }
      className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
    >
      {done ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {done ? (props.lang === 'zh' ? '已复制' : 'Copied') : props.label}
    </button>
  )
}

/** What a change will do, or did: shared by the dialog and the chat. */
export function ChangeBody(props: { lang: Lang; change: ChangeView; compact?: boolean }) {
  const { change: c, lang } = props
  const zh = lang === 'zh'
  const r = c.receipt
  const bad = ['partial', 'conflict', 'failed', 'interrupted'].includes(c.status)
  return (
    <div className="space-y-3 text-xs">
      {c.status === 'pending' &&
        c.risks.map((risk, i) => (
          <div
            key={i}
            data-testid={`risk-${risk.code}`}
            className="flex gap-2 rounded-xl border border-rose-500/30 bg-rose-500/8 px-3 py-2.5 text-rose-700 dark:text-rose-300"
          >
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 break-words">
              <div className="font-semibold">{RISK[risk.code]?.[lang] ?? risk.code}</div>
              <div className="mt-0.5 opacity-90">{serverText(risk.message)}</div>
            </div>
          </div>
        ))}
      {c.notes.map((note, i) => (
        <div
          key={i}
          className="rounded-xl border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-amber-800 dark:text-amber-300"
        >
          {serverText(note)}
        </div>
      ))}
      {c.status === 'interrupted' && (
        <div className="text-rose-700 dark:text-rose-300">
          {zh
            ? '程序在执行途中退出了，可能已经写入一部分。请先检查实际状态，再决定是否重做。'
            : 'The app stopped while this was running, so some of it may be written. Check before retrying.'}
        </div>
      )}
      {r && c.status !== 'pending' && (
        <div
          data-testid="change-receipt"
          className={`space-y-1.5 rounded-xl border px-3 py-2.5 ${
            bad ? 'border-rose-500/30 bg-rose-500/8' : 'border-emerald-500/30 bg-emerald-500/8'
          }`}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            {bad ? (
              <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            )}
            {STATUS[c.status][lang]}
            {r.itemsTotal > 1 && ` · ${r.itemsDone}/${r.itemsTotal}`}
            {r.verified === 'verified' && (zh ? ' · 已回读核对' : ' · read back and confirmed')}
          </div>
          {r.verified === 'mismatch' && (
            <div className="text-amber-700 dark:text-amber-300">
              {zh
                ? '已写入，但回读的内容和预期不一致，请检查。'
                : 'Written, but a fresh read shows something different. Please check.'}
            </div>
          )}
          {r.verified === 'unreadable' && (
            <div className="text-amber-700 dark:text-amber-300">
              {zh
                ? '已写入，但没能回读确认。'
                : 'Written, but it could not be read back to confirm.'}
            </div>
          )}
          {r.error && <div className="break-words">{serverText(r.error)}</div>}
          {r.warnings?.map((w, i) => (
            <div key={i} className="break-words text-amber-700 dark:text-amber-300">
              {serverText(w)}
            </div>
          ))}
          {r.problems.length > 0 && (
            <ul className="max-h-40 space-y-1 overflow-y-auto">
              {r.problems.map((p, i) => (
                <li key={i} className="break-all">
                  <span className="font-mono-num">{p.key}</span>:{' '}
                  {p.reason === 'conflict' ? (zh ? '对象已被改动，' : 'changed since, ') : ''}
                  {serverText(p.message)}
                </li>
              ))}
              {r.problemsTotal > r.problems.length && (
                <li>… {zh ? `共 ${r.problemsTotal} 个问题` : `${r.problemsTotal} in total`}</li>
              )}
            </ul>
          )}
        </div>
      )}
      {r?.shareUrl && (
        <div
          className="flex items-center gap-2 rounded-xl border px-3 py-2"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <input
            readOnly
            value={r.shareUrl}
            aria-label={zh ? '分享链接' : 'Share link'}
            className="min-w-0 flex-1 truncate bg-transparent font-mono-num text-[11px] outline-none"
          />
          <CopyButton lang={lang} text={r.shareUrl} label={zh ? '复制' : 'Copy'} />
        </div>
      )}
      <DiffView diff={props.compact ? c.diff.split('\n').slice(0, 14).join('\n') : c.diff} />
      {!props.compact && c.terraformHcl && (
        <details>
          <summary className="cursor-pointer font-medium" style={{ color: 'var(--text-muted)' }}>
            Terraform
          </summary>
          <div className="mt-2 flex justify-end">
            <CopyButton lang={lang} text={c.terraformHcl} label={zh ? '复制 HCL' : 'Copy HCL'} />
          </div>
          <pre
            className="mt-1 max-h-56 overflow-auto rounded-xl border p-3.5 font-mono-num text-[11.5px] leading-relaxed"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)' }}
          >
            {c.terraformHcl}
          </pre>
        </details>
      )}
    </div>
  )
}

/** Shown before they run even without a risk: one click changes a whole bucket or many objects. */
const SHOW_FIRST = new Set<ChangeRequest['intent']['type']>(['config', 'fix', 'storage_class'])

export interface UploadRequest {
  conn: string
  bucket: string
  key: string
  body: Blob
  contentType?: string
  /** ETag the edit started from. */
  baseEtag?: string
}

export interface ChangeApi {
  /**
   * Does small things without a risk at once, otherwise asks. Resolves with the outcome, which the
   * person has already been told about, or null if nothing was done.
   */
  run: (req: ChangeRequest, opts?: { quiet?: boolean }) => Promise<ChangeView | null>
  /** Uploads one after the other; asks once for all files that would be overwritten. */
  upload: (
    files: UploadRequest[],
    onProgress?: (index: number, loaded: number, total: number) => void,
  ) => Promise<Array<ChangeView | null>>
  /** Shows a stored change: to decide on it, or to see how it went. */
  open: (id: string) => void
  undo: (id: string) => Promise<void>
}

const ChangesContext = createContext<ChangeApi | null>(null)
export const ChangesProvider = ChangesContext.Provider
export function useChanges(): ChangeApi {
  const api = useContext(ChangesContext)
  if (!api) throw new Error('useChanges needs a ChangesProvider')
  return api
}

/** Tells every part of the page that a change moved on. The id is absent for another process's write. */
export const CHANGE_EVENT = 'sagent:change'
export interface ChangeEventDetail {
  id?: string
  status?: ChangeStatus
  kind?: ChangeView['op']['kind']
  /** The buckets it writes to. */
  places?: Array<{ conn: string; bucket: string }>
}

type Notify = (
  msg: string,
  tone?: 'ok' | 'err',
  action?: { label: string; onClick: () => void },
) => void

export function useChangeFlow(
  lang: Lang,
  notify: Notify,
): { api: ChangeApi; dialog: ReactNode; dialogOpen: boolean } {
  const [shown, setShown] = useState<ChangeView[]>([])
  const [busy, setBusy] = useState(false)
  /** Set while run() or upload() waits for the answer. */
  const answer = useRef<((ok: boolean) => void) | null>(null)
  /** Changes this window started in the background, to report when they end. */
  const background = useRef(new Set<string>())
  const latest = useRef({ lang, notify })
  latest.current = { lang, notify }
  const shownIds = useRef<string[]>([])
  shownIds.current = shown.map((c) => c.id)
  const openRef = useRef<(id: string) => void>(() => {})

  const close = useCallback(() => {
    const settle = answer.current
    answer.current = null
    setShown([])
    setBusy(false)
    settle?.(false)
  }, [])

  /** Tells how background work ended. Does nothing while it runs, or if that was told already. */
  const reportEnd = useCallback((id: string) => {
    void fetchChange(id).then(
      (c) => {
        if (c.status === 'applying' || !background.current.delete(id)) return
        if (c.status === 'applied') {
          const title = changeTitle(latest.current.lang, c)
          latest.current.notify(`${latest.current.lang === 'zh' ? '已完成' : 'Done'}: ${title}`)
        } else if (shownIds.current.length === 0) setShown([c])
        else {
          // Another dialog is open, so do not take its place.
          latest.current.notify(
            `${latest.current.lang === 'zh' ? '没有全部完成' : 'Not completed'}: ${changeTitle(latest.current.lang, c)}`,
            'err',
            {
              label: latest.current.lang === 'zh' ? '查看结果' : 'Result',
              onClick: () => openRef.current(id),
            },
          )
        }
      },
      (err) => latest.current.notify(messageOf(err), 'err'),
    )
  }, [])

  const api = useMemo<ChangeApi>(() => {
    const say = (zh: string, en: string) => (latest.current.lang === 'zh' ? zh : en)

    const ask = (changes: ChangeView[]) =>
      new Promise<boolean>((resolve) => {
        // A second question replaces the first, which then counts as "no".
        answer.current?.(false)
        answer.current = resolve
        setBusy(false)
        setShown(changes)
      })

    const tell = (c: ChangeView) => {
      const title = changeTitle(latest.current.lang, c)
      if (c.status === 'applied') {
        const checked = c.receipt?.verified === 'mismatch' || c.receipt?.warnings?.length
        if (checked) return setShown([c])
        setShown([])
        latest.current.notify(
          `${say('已完成', 'Done')}: ${title}`,
          'ok',
          c.undoable
            ? { label: say('撤销', 'Undo'), onClick: () => void api.undo(c.id) }
            : undefined,
        )
      } else if (c.status === 'applying') {
        background.current.add(c.id)
        setShown([])
        latest.current.notify(`${say('已开始', 'Started')}: ${title}`)
        reportEnd(c.id)
      } else {
        setShown([c])
      }
    }

    const finish = async (work: () => Promise<ChangeView>, quiet?: boolean) => {
      setBusy(true)
      try {
        const done = await work()
        if (quiet && done.status === 'applied') setShown([])
        else tell(done)
        return done
      } catch (err) {
        setShown([])
        latest.current.notify(messageOf(err), 'err')
        return null
      } finally {
        setBusy(false)
      }
    }

    const decide = async (change: ChangeView, quiet?: boolean) => {
      if (change.status !== 'pending') {
        if (!(quiet && change.status === 'applied')) tell(change)
        return change
      }
      if (!(await ask([change]))) {
        // Nobody else is waiting for it, so do not leave it in the queue.
        void rejectChange(change.id).catch(() => {})
        return null
      }
      return finish(() => applyChange(change.id, true), quiet)
    }

    const api: ChangeApi = {
      run: async (req, opts) => {
        try {
          return await decide(
            await proposeChange(req, !SHOW_FIRST.has(req.intent.type)),
            opts?.quiet,
          )
        } catch (err) {
          if (err instanceof ApiError && err.code === 'noop') {
            latest.current.notify(say('没有需要修改的内容', 'Nothing to change'))
          } else latest.current.notify(messageOf(err), 'err')
          return null
        }
      },

      upload: async (files, onProgress) => {
        const failed = (key: string, err: unknown) => {
          latest.current.notify(`${key}: ${messageOf(err)}`, 'err')
          return null
        }
        const changes: Array<ChangeView | null> = []
        for (const f of files) {
          const { conn, bucket, key, baseEtag, body } = f
          const intent = {
            type: 'put' as const,
            key,
            size: body.size,
            contentType: f.contentType || undefined,
            baseEtag,
          }
          changes.push(
            await proposeChange({ conn, bucket, intent }).catch((err) => failed(key, err)),
          )
        }
        const risky = changes.filter((c): c is ChangeView => Boolean(c?.needsConfirm))
        if (risky.length > 0) {
          const ok = await ask(risky)
          setShown([])
          setBusy(false)
          if (!ok) {
            for (const c of changes) if (c) void rejectChange(c.id).catch(() => {})
            return files.map(() => null)
          }
        }
        const results: Array<ChangeView | null> = []
        for (const [i, c] of changes.entries()) {
          const f = files[i]!
          if (!c) {
            results.push(null)
            continue
          }
          onProgress?.(i, 0, f.body.size)
          try {
            const done = await putChangeContent(c.id, f.body, {
              confirm: c.needsConfirm,
              onProgress: (loaded, total) => onProgress?.(i, loaded, total),
            })
            if (done.status !== 'applied') {
              // One result fits in the dialog. Several would replace each other.
              if (files.length === 1) tell(done)
              else failed(f.key, new Error(done.receipt?.error || done.status))
            } else if (done.receipt?.warnings?.length) {
              latest.current.notify(`${f.key}: ${serverText(done.receipt.warnings[0]!)}`, 'err')
            }
            results.push(done)
          } catch (err) {
            results.push(failed(f.key, err))
          }
        }
        return results
      },

      open: (id) => {
        void fetchChange(id).then(
          (c) => {
            answer.current?.(false)
            answer.current = null
            setBusy(false)
            setShown([c])
          },
          (err) => latest.current.notify(messageOf(err), 'err'),
        )
      },

      undo: async (id) => {
        try {
          let change = await proposeUndo(id)
          // Like the original change, undoing it is shown before it runs.
          if (!change.needsConfirm && !['config', 'storage_class'].includes(change.op.kind)) {
            change = await applyChange(change.id, false)
          }
          await decide(change)
        } catch (err) {
          latest.current.notify(messageOf(err), 'err')
        }
      },
    }
    openRef.current = api.open
    return api
  }, [reportEnd])

  // Keep an open dialog, and the outcome of background work, in step with the server.
  useEffect(() => {
    const onChange = (ev: Event) => {
      const { id, status } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (!id || !status || status === 'applying') return
      if (background.current.has(id)) {
        reportEnd(id)
      } else if (shownIds.current.includes(id) && !answer.current) {
        // The event has no share link, so never replace a result that shows one.
        void fetchChange(id).then((c) =>
          setShown((cur) => cur.map((x) => (x.id === id && !x.receipt?.shareUrl ? c : x))),
        )
      }
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [reportEnd])

  const zh = lang === 'zh'
  const first = shown[0]
  const pending = first?.status === 'pending'
  const upload = pending && first.op.kind === 'put' && !answer.current
  const danger = shown.some((c) => c.risks.length > 0)

  const confirm = async () => {
    const settle = answer.current
    if (settle) {
      answer.current = null
      setBusy(true)
      settle(true)
      return
    }
    // Opened from the list or the chat: decide on the stored change.
    setBusy(true)
    try {
      const done = await applyChange(first!.id, true)
      if (done.status === 'applying') {
        background.current.add(done.id)
        setShown([])
        // It may have ended before this answer arrived.
        reportEnd(done.id)
      } else setShown([done])
    } catch (err) {
      notify(messageOf(err), 'err')
      setShown(
        await fetchChange(first!.id)
          .then((c) => [c])
          .catch(() => []),
      )
    } finally {
      setBusy(false)
    }
  }

  const btn = 'btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium'
  const edge = { borderColor: 'var(--border-subtle)' }
  const dialog = first ? (
    <Dialog
      testId="change-dialog"
      label={changeTitle(lang, first)}
      title={
        <>
          <span className="truncate">
            {shown.length > 1
              ? zh
                ? `覆盖 ${shown.length} 个现有对象`
                : `Overwrite ${shown.length} existing objects`
              : changeTitle(lang, first)}
          </span>
          <ChangeBadge lang={lang} status={first.status} />
        </>
      }
      subtitle={
        <span className="font-mono-num">
          {first.connectionId} / {first.bucket} · {ACTOR[first.actor][lang]} · {first.id}
        </span>
      }
      width="max-w-2xl"
      closable={!busy}
      onClose={close}
      footer={
        <>
          {pending && !answer.current && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void rejectChange(first.id).then(close, (err) => notify(messageOf(err), 'err'))
              }
              className={`${btn} mr-auto text-rose-600 dark:text-rose-400`}
              style={edge}
            >
              {zh ? '拒绝' : 'Reject'}
            </button>
          )}
          <button
            type="button"
            data-autofocus
            disabled={busy}
            onClick={close}
            className={btn}
            style={edge}
          >
            {pending ? (zh ? '取消' : 'Cancel') : zh ? '关闭' : 'Close'}
          </button>
          {first.undoable && (
            <button
              type="button"
              onClick={() => void api.undo(first.id)}
              className={`${btn} flex items-center gap-1.5`}
              style={edge}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {zh ? '撤销这次修改' : 'Undo this'}
            </button>
          )}
          {pending && !upload && (
            <button
              type="button"
              data-testid="change-confirm"
              disabled={busy}
              onClick={() => void confirm()}
              className={`rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-60 ${
                danger ? 'bg-rose-600 text-white hover:bg-rose-500' : 'btn-accent'
              }`}
            >
              {busy ? (zh ? '执行中…' : 'Applying…') : zh ? '确认执行' : 'Apply'}
            </button>
          )}
        </>
      }
    >
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {shown.length > 1 ? (
          <div className="space-y-2 text-xs">
            <div className="flex gap-2 font-semibold text-rose-700 dark:text-rose-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {RISK.overwrite![lang]}
            </div>
            <ul className="max-h-72 space-y-1 overflow-y-auto font-mono-num">
              {shown.map((c) => (
                <li key={c.id} className="break-all">
                  {c.op.key}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <ChangeBody lang={lang} change={first} />
        )}
        {upload && (
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {zh
              ? '上传只能在选择了文件的那个窗口里完成。'
              : 'An upload can only be finished in the window that has the file.'}
          </div>
        )}
      </div>
    </Dialog>
  ) : null

  return { api, dialog, dialogOpen: Boolean(first) }
}

/** Every change on this computer, from any window, the agent, MCP and the command line. */
export function ChangesModal(props: { lang: Lang; onClose: () => void; notify: Notify }) {
  const changes = useChanges()
  const [list, setList] = useState<ChangeView[] | null>(null)
  const [error, setError] = useState('')
  const zh = props.lang === 'zh'

  const load = useCallback(async () => {
    try {
      const res = await apiJson<{ changes: ChangeView[] }>(`/api/changes${qs({ limit: 200 })}`)
      setList(res.changes)
      setError('')
    } catch (err) {
      setError(messageOf(err))
    }
  }, [])
  useEffect(() => {
    void load()
    const onChange = () => void load()
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [load])

  const pending = list?.filter((c) => c.status === 'pending') ?? []
  const rest = list?.filter((c) => c.status !== 'pending') ?? []
  const row = (c: ChangeView) => (
    <div
      key={c.id}
      data-testid="change-row"
      className="flex items-center justify-between gap-3 rounded-xl border p-3 text-xs"
      style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
    >
      <button type="button" onClick={() => changes.open(c.id)} className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-2 font-semibold">
          <span className="truncate">{changeTitle(props.lang, c)}</span>
          <ChangeBadge lang={props.lang} status={c.status} />
        </div>
        <div
          className="mt-0.5 truncate font-mono-num text-[11px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {new Date(c.createdAt).toLocaleString()} · {c.connectionId}/{c.bucket} ·{' '}
          {ACTOR[c.actor][props.lang]}
          {c.undoneBy ? (zh ? ' · 已撤销' : ' · undone') : ''}
        </div>
      </button>
      {c.status === 'pending' ? (
        <button
          type="button"
          onClick={() => changes.open(c.id)}
          className="btn-primary shrink-0 rounded-lg px-3 py-1.5 font-medium"
        >
          {zh ? '查看并决定' : 'Review'}
        </button>
      ) : c.undoable ? (
        <button
          type="button"
          onClick={() => void changes.undo(c.id)}
          className="btn-ghost flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 font-medium"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {zh ? '撤销' : 'Undo'}
        </button>
      ) : null}
    </div>
  )
  const heading = (text: string) => (
    <div className="pt-1 text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>
      {text}
    </div>
  )

  return (
    <Dialog
      testId="changes-modal"
      label={zh ? '变更记录' : 'Changes'}
      title={
        <>
          <History className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
          {zh ? '变更记录' : 'Changes'}
        </>
      }
      subtitle={
        zh
          ? '你、Agent、MCP 和命令行做过或提议的所有修改'
          : 'Everything you, the Agent, MCP and the command line changed or proposed'
      }
      width="max-w-2xl"
      onClose={props.onClose}
    >
      <div className="flex-1 space-y-2 overflow-y-auto p-5">
        {error ? (
          <div className="flex flex-col items-center gap-3 py-10 text-xs text-rose-600 dark:text-rose-400">
            {error}
            <button
              type="button"
              onClick={() => void load()}
              className="btn-ghost flex items-center gap-1.5 rounded-lg border px-3 py-1.5"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {zh ? '重试' : 'Retry'}
            </button>
          </div>
        ) : !list ? (
          [0, 1, 2].map((i) => (
            <div key={i} className="h-14 animate-pulse rounded-xl bg-current opacity-5" />
          ))
        ) : list.length === 0 ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            {zh ? '还没有任何修改' : 'No changes yet'}
          </div>
        ) : (
          <>
            {pending.length > 0 &&
              heading(zh ? `待确认 (${pending.length})` : `Waiting (${pending.length})`)}
            {pending.map(row)}
            {rest.length > 0 && heading(zh ? '历史' : 'History')}
            {rest.map(row)}
          </>
        )}
      </div>
    </Dialog>
  )
}
