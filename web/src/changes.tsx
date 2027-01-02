/**
 * The one path for every write from the UI: propose, let the person decide when it carries a risk,
 * apply, and show what really happened. Views call `useChanges()`; nothing else sends a write.
 */
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react'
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
  fetchChange,
  messageOf,
  type PlanRequest,
  proposeChange,
  proposeGoalFix,
  proposePlan,
  proposeUndo,
  putChangeContent,
  qs,
  rejectChange,
  saveGoal,
  serverText,
  type UndoOptions,
} from './api'
import {
  ACTOR,
  applyLabel,
  ChangeBadge,
  ChangeBody,
  changeTitle,
  placeText,
  RISK,
} from './components/ChangeBody'
import { Dialog } from './components/Dialog'
import { holdPage } from './dirty'
import { formatDateTime, type Lang } from './i18n'
import type { ChangeStatus, ChangeView, GoalInput } from './types'

/** Shown before they run even without a risk: one click changes a whole bucket or many objects. */
const SHOW_FIRST = new Set<ChangeRequest['intent']['type']>(['config', 'fix', 'storage_class'])

/** As many buckets as one plan takes. Those that get the same change are shown as one. */
export const MAX_FIX = 1000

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
  /** Shows several changes for one goal, to be approved together. */
  plan: (req: PlanRequest) => Promise<ChangeView | null>
  /** Adds or changes a goal, or removes it (null). */
  goal: (goal: GoalInput | null, id?: string, from?: GoalInput) => Promise<ChangeView | null>
  /** Shows what these buckets need to meet a goal, as one plan. */
  meetGoal: (
    id: string,
    buckets: Array<{ conn: string; bucket: string }>,
  ) => Promise<ChangeView | null>
  /** Uploads a few at a time; asks once for all files that would be overwritten. */
  upload: (
    files: UploadRequest[],
    onProgress?: (p: UploadProgress) => void,
  ) => Promise<Array<ChangeView | null>>
  /** Shows a stored change: to decide on it, or to see how it went. */
  open: (id: string) => void
  /** `steps`: only these of a plan. `dialog`: the one it was asked in. */
  undo: (id: string, steps?: number[], dialog?: number) => Promise<void>
  /** Takes back the last thing that was done in this window. False if there is nothing. */
  undoLast: () => boolean
}

export interface UploadProgress {
  /** It is still being looked up which of them exist already. */
  checking: boolean
  done: number
  total: number
  bytes: number
  totalBytes: number
}

/** More at once would not be faster: a browser opens six connections, and the page needs some. */
const PARALLEL_UPLOADS = 4
/** Runs `work` for each item, a few at a time, and keeps the order of the answers. */
async function each<T, R>(items: T[], work: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await work(items[i]!, i)
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, run))
  return out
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
  title?: string
  kind?: ChangeView['op']['kind']
  /** The buckets it writes to. */
  places?: Array<{ conn: string; bucket: string }>
}

type Notify = (
  msg: string,
  tone?: 'ok' | 'err',
  action?: { label: string; onClick: () => void },
) => void

/** One dialog: a question somebody waits for, a stored change to decide on, or a result. */
interface Entry {
  key: number
  /** Empty while the server still looks up what it is about: `waiting` says what that is. */
  changes: ChangeView[]
  waiting?: string
  /** Set while run(), plan() or upload() waits. Gets the dropped steps, or null for "no". */
  answer?: (dropped: number[] | null) => void
  dropped: number[]
  busy: boolean
}

export function useChangeFlow(
  lang: Lang,
  notify: Notify,
): { api: ChangeApi; dialog: ReactNode; dialogOpen: boolean } {
  /**
   * Shown one after the other. Several things can want the screen at once, and a question that is
   * replaced or closed by something else would leave its caller waiting for ever.
   */
  const [queue, setQueue] = useState<Entry[]>([])
  const live = useRef(queue)
  const update = useCallback((next: (cur: Entry[]) => Entry[]) => {
    live.current = next(live.current)
    setQueue(live.current)
  }, [])
  const lastKey = useRef(0)
  /** An undo that waits for what shall become of the goals behind the change. */
  const [choice, setChoice] = useState<UndoChoice | null>(null)
  /** Changes this window started in the background, to report when they end. */
  const background = useRef(new Set<string>())
  /**
   * What the keyboard takes back, the last one at the end. Null is a change it cannot take back,
   * so that it never reaches past that one to an older change without a word.
   */
  const done = useRef<Array<string | null>>([])
  const latest = useRef({ lang, notify })
  latest.current = { lang, notify }

  const flow = useMemo(() => {
    const say = (zh: string, en: string) => (latest.current.lang === 'zh' ? zh : en)
    const error = (err: unknown) => latest.current.notify(messageOf(err), 'err')

    const push = (changes: ChangeView[], answer?: Entry['answer']): number => {
      const key = ++lastKey.current
      update((q) => [...q, { key, changes, answer, dropped: [], busy: false }])
      return key
    }
    const patch = (key: number, next: Partial<Entry>) =>
      update((q) => q.map((e) => (e.key === key ? { ...e, ...next } : e)))
    const remove = (key: number) => update((q) => q.filter((e) => e.key !== key))

    const close = (key: number) => {
      const entry = live.current.find((e) => e.key === key)
      remove(key)
      entry?.answer?.(null)
    }

    /** After "yes" the dialog stays, busy, until its caller shows the result in it or removes it. */
    const ask = (changes: ChangeView[], waiting?: number) =>
      new Promise<{ key: number; dropped: number[] } | null>((resolve) => {
        const open = waiting !== undefined && live.current.some((e) => e.key === waiting)
        const key = open ? waiting : push(changes)
        patch(key, {
          changes,
          waiting: undefined,
          answer: (dropped) => resolve(dropped && { key, dropped }),
        })
      })

    const remember = (c: ChangeView) => {
      if (c.title.startsWith('Undo: ') || done.current.includes(c.id)) return
      done.current.push(c.undoable ? c.id : null)
    }

    /** Tells how a change went. `key` is its own dialog; the others are never touched. */
    const tell = (c: ChangeView, key?: number) => {
      const title = changeTitle(latest.current.lang, c)
      const own = key !== undefined && live.current.some((e) => e.key === key)
      const plan = c.op.kind === 'plan'
      const show = () => {
        if (own) patch(key, { changes: [c], answer: undefined, busy: false })
        else push([c])
      }
      if (c.status === 'applying') {
        background.current.add(c.id)
        // The steps of a plan are worth watching. Copies have their own list of transfers.
        if (plan && own) show()
        else {
          if (own) remove(key)
          latest.current.notify(`${say('已开始', 'Started')}: ${title}`)
        }
        // It may have ended before this answer arrived.
        reportEnd(c.id)
        return
      }
      const ok = c.status === 'applied'
      if (ok) remember(c)
      const plain =
        ok && !plan && c.receipt?.verified !== 'mismatch' && !c.receipt?.warnings?.length
      if (plain) {
        if (own) remove(key)
        latest.current.notify(
          `${say('已完成', 'Done')}: ${title}`,
          'ok',
          c.undoable ? { label: say('撤销', 'Undo'), onClick: () => void undo(c.id) } : undefined,
        )
      } else if (own || live.current.length === 0) show()
      else {
        latest.current.notify(
          `${ok ? say('已完成', 'Done') : say('没有全部完成', 'Not completed')}: ${title}`,
          ok ? 'ok' : 'err',
          { label: say('查看结果', 'Result'), onClick: () => open(c.id) },
        )
      }
    }

    /** Tells how background work ended. Does nothing while it runs, or if that was told already. */
    const reading = new Map<string, boolean>()
    const reportEnd = (id: string) => {
      // The steps of a long plan end faster than it can be read, so one look covers several.
      if (reading.has(id)) return void reading.set(id, true)
      reading.set(id, false)
      const next = () => {
        const again = reading.get(id)
        reading.delete(id)
        if (again) reportEnd(id)
      }
      void fetchChange(id).then(
        (c) => {
          const entry = live.current.find((e) => e.changes[0]?.id === id)
          if (c.status === 'applying') {
            if (entry) patch(entry.key, { changes: [c] })
          } else if (background.current.delete(id)) tell(c, entry?.key)
          next()
        },
        (err) => {
          error(err)
          next()
        },
      )
    }

    const finish = async (key: number, work: () => Promise<ChangeView>, quiet?: boolean) => {
      try {
        const done = await work()
        if (quiet && done.status === 'applied') remove(key)
        else tell(done, key)
        return done
      } catch (err) {
        remove(key)
        error(err)
        return null
      }
    }

    const decide = async (change: ChangeView, quiet?: boolean, waiting?: number) => {
      if (change.status !== 'pending') {
        if (!(quiet && change.status === 'applied')) tell(change, waiting)
        else if (waiting !== undefined) remove(waiting)
        return change
      }
      const yes = await ask([change], waiting)
      if (!yes) {
        // Nobody else is waiting for it, so do not leave it in the queue.
        void rejectChange(change.id).catch(() => {})
        return null
      }
      return finish(yes.key, () => applyChange(change.id, true, yes.dropped), quiet)
    }

    const proposed = async (
      work: () => Promise<ChangeView>,
      quiet?: boolean,
      /** Buckets that were left out are worth a reason each. */
      sayWhy?: boolean,
      /** Opens the dialog at once: what it is about can take a while to count. */
      title?: string,
    ) => {
      let waiting: number | undefined
      try {
        let gone = false
        if (title) {
          waiting = push([], () => {
            gone = true
          })
          patch(waiting, { waiting: title })
        }
        const change = await work()
        if (gone) {
          void rejectChange(change.id).catch(() => {})
          return null
        }
        return await decide(change, quiet, waiting)
      } catch (err) {
        if (waiting !== undefined) {
          if (!live.current.some((e) => e.key === waiting)) return null
          remove(waiting)
        }
        if (err instanceof ApiError && err.code === 'noop' && !sayWhy) {
          latest.current.notify(say('没有需要修改的内容', 'Nothing to change'))
        } else error(err)
        return null
      }
    }

    const upload: ChangeApi['upload'] = async (files, onProgress) => {
      const failed = (key: string, err: unknown) => {
        latest.current.notify(`${key}: ${messageOf(err)}`, 'err')
        return null
      }
      const totalBytes = files.reduce((n, f) => n + f.body.size, 0)
      let count = 0
      const loaded = files.map(() => 0)
      const report = (checking: boolean) =>
        onProgress?.({
          checking,
          done: count,
          total: files.length,
          bytes: loaded.reduce((a, b) => a + b, 0),
          totalBytes,
        })
      report(true)
      const changes = await each(files, async (f) => {
        const { conn, bucket, key, baseEtag, body } = f
        const intent = {
          type: 'put' as const,
          key,
          size: body.size,
          contentType: f.contentType || undefined,
          baseEtag,
        }
        const change = await proposeChange({ conn, bucket, intent }).catch((err) =>
          failed(key, err),
        )
        count += 1
        report(true)
        return change
      })
      const risky = changes.filter((c): c is ChangeView => Boolean(c?.needsConfirm))
      if (risky.length > 0) {
        const yes = await ask(risky)
        if (!yes) {
          for (const c of changes) if (c) void rejectChange(c.id).catch(() => {})
          return files.map(() => null)
        }
        // The page behind it shows the progress.
        remove(yes.key)
      }
      count = 0
      let written = 0
      report(false)
      const results = await each(changes, async (c, i) => {
        const f = files[i]!
        try {
          if (!c) return null
          const sent = await putChangeContent(c.id, f.body, {
            confirm: c.needsConfirm,
            onProgress: (bytes) => {
              loaded[i] = Math.min(bytes, f.body.size)
              report(false)
            },
          })
          if (sent.status !== 'applied') {
            // One result fits in the dialog. Several would queue up behind each other.
            if (files.length === 1) tell(sent)
            else failed(f.key, new Error(sent.receipt?.error || sent.status))
          } else {
            written += 1
            if (files.length === 1) remember(sent)
            if (sent.receipt?.warnings?.length) {
              latest.current.notify(`${f.key}: ${serverText(sent.receipt.warnings[0]!)}`, 'err')
            }
          }
          return sent
        } catch (err) {
          return failed(f.key, err)
        } finally {
          count += 1
          loaded[i] = f.body.size
          report(false)
        }
      })
      if (files.length > 1 && written > 0) done.current.push(null)
      return results
    }

    const open = (id: string) => {
      void fetchChange(id).then((c) => {
        if (!live.current.some((e) => e.changes[0]?.id === id)) push([c])
      }, error)
    }

    /** The first buckets for which something can be done. */
    const nextFix = async (id: string, buckets: Array<{ conn: string; bucket: string }>) => {
      for (let at = 0; ; at += MAX_FIX) {
        try {
          return await proposeGoalFix(id, buckets.slice(at, at + MAX_FIX))
        } catch (err) {
          const none = err instanceof ApiError && err.code === 'noop'
          if (!none || at + MAX_FIX >= buckets.length) throw err
        }
      }
    }

    /** `key`: the dialog it was asked in, which stays when it is refused. */
    const undo = async (id: string, steps?: number[], key?: number) => {
      try {
        const original = await fetchChange(id)
        const asked = steps?.flatMap((i) => original.op.steps?.[i]?.solves ?? [])
        const goals = (original.behind ?? []).filter((g) => !asked || asked.includes(g.id))
        if (goals.length > 0) {
          const buckets = (original.op.steps ?? [original])
            .filter((s, i) => (!steps || steps.includes(i)) && !s.undoneBy && ran(s))
            .map((s) => s.bucket)
          setChoice({
            goals: goals.map((g) => g.text),
            buckets: [...new Set(buckets)],
            go: (opts) => propose(id, { ...opts, steps }, key),
          })
        } else await propose(id, { steps }, key)
      } catch (err) {
        error(err)
      }
    }

    /** False if it was refused, so that the person can choose again. */
    const propose = async (id: string, opts: UndoOptions, key?: number): Promise<boolean> => {
      try {
        let change = await proposeUndo(id, opts)
        setChoice(null)
        if (key !== undefined) close(key)
        done.current = done.current.filter((d) => d !== id)
        // Like the original change, undoing it is shown before it runs.
        if (
          !change.needsConfirm &&
          !['config', 'storage_class', 'plan', 'goal'].includes(change.op.kind)
        ) {
          change = await applyChange(change.id, false)
        }
        void decide(change).then((c) => {
          // It was not taken back after all.
          if (!c) done.current.push(id)
        })
        return true
      } catch (err) {
        error(err)
        return false
      }
    }

    const run: ChangeApi['run'] = (req, opts) => {
      const { intent } = req
      const title =
        intent.type === 'delete'
          ? say('删除', 'Delete')
          : intent.type === 'sync' || intent.type === 'copy'
            ? say('拷贝', 'Copy')
            : intent.type === 'move' && !intent.destKey
              ? say('移动', 'Move')
              : undefined
      return proposed(
        () => proposeChange(req, !SHOW_FIRST.has(intent.type)),
        opts?.quiet,
        false,
        title,
      )
    }

    const api: ChangeApi = {
      run,
      plan: (req) => proposed(() => proposePlan(req)),
      goal: async (goal, id, from) => {
        const saved = await proposed(() => saveGoal(goal, id, from))
        // A looser goal changes nothing in the buckets. Its old delete rules would go on.
        if (saved?.status === 'applied' && saved.op.leftovers) {
          void api.plan({
            goal: say('移除这个目标留下的旧规则', 'Remove the old rules of this goal'),
            steps: [{ conn: '', bucket: '', intent: { type: 'goal_leftovers', change: saved.id } }],
          })
        }
        return saved
      },
      meetGoal: (id, buckets) => proposed(() => nextFix(id, buckets), false, true),
      upload: (files, onProgress) => holdPage(() => upload(files, onProgress)),
      open,
      undo,
      undoLast: () => {
        const id = done.current.at(-1)
        if (id) void undo(id)
        else if (id === null) {
          done.current.pop()
          latest.current.notify(
            say(
              '上一步修改不能用快捷键撤销，可以到变更记录里查看',
              'The last change cannot be undone from the keyboard. See the change history.',
            ),
          )
        }
        return id !== undefined
      },
    }

    /** "Yes" in a dialog. */
    const confirm = (entry: Entry) => {
      patch(entry.key, { busy: true, answer: undefined })
      if (entry.answer) return entry.answer(entry.dropped)
      // Opened from the list or the chat: decide on the stored change.
      const { id } = entry.changes[0]!
      void applyChange(id, true, entry.dropped).then(
        (done) => {
          // It was opened to see what happens, so the result stays on screen.
          if (done.status === 'applying') tell(done, entry.key)
          else {
            if (done.status === 'applied') remember(done)
            patch(entry.key, { changes: [done], busy: false })
          }
        },
        (err) => {
          error(err)
          void fetchChange(id).then(
            (c) => patch(entry.key, { changes: [c], busy: false }),
            () => remove(entry.key),
          )
        },
      )
    }

    return { api, close, patch, confirm, reportEnd }
  }, [update])
  const { api } = flow

  // Keep an open dialog, and the outcome of background work, in step with the server.
  useEffect(() => {
    const onChange = (ev: Event) => {
      const { id, status } = (ev as CustomEvent<ChangeEventDetail>).detail
      if (!id || !status) return
      if (background.current.has(id)) return flow.reportEnd(id)
      const entry = live.current.find((e) => e.changes[0]?.id === id)
      if (!entry || entry.answer || entry.busy) return
      // The event has no share link, so never replace a result that shows one.
      if (entry.changes[0]?.receipt?.shareUrl) return
      void fetchChange(id).then(
        (c) => flow.patch(entry.key, { changes: [c] }),
        () => {},
      )
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [flow])

  const zh = lang === 'zh'
  const entry = queue[0]
  const shown = entry?.changes ?? []
  const first = shown[0]
  const busy = entry?.busy ?? false
  const pending = first?.status === 'pending'
  const steps = first?.op.kind === 'plan' ? (first.op.steps ?? []) : null
  // Without somebody waiting for the answer there is no file to send.
  const upload = pending && !busy && first.op.kind === 'put' && !entry?.answer
  const danger = steps
    ? steps.some((s, i) => s.risks.length > 0 && !entry?.dropped.includes(i))
    : shown.some((c) => c.risks.length > 0)
  const places = new Set((steps ?? []).map((s) => `${s.connectionId} / ${s.bucket}`)).size

  const dialog =
    entry?.waiting && !first ? (
      <Dialog
        key={entry.key}
        testId="change-dialog"
        label={entry.waiting}
        title={entry.waiting}
        width="max-w-2xl"
        onClose={() => flow.close(entry.key)}
        footer={
          <button type="button" onClick={() => flow.close(entry.key)} className="btn">
            {zh ? '取消' : 'Cancel'}
          </button>
        }
      >
        <div className="flex h-24 items-center gap-2 px-5" style={{ color: 'var(--text-muted)' }}>
          <RefreshCw className="h-4 w-4 animate-spin" />
          {zh ? '正在核对对象数量和大小…' : 'Counting the objects and their size…'}
        </div>
      </Dialog>
    ) : entry && first ? (
      <Dialog
        key={entry.key}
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
            {places > 1 ? (zh ? `${places} 个桶` : `${places} buckets`) : placeText(first)}
            {placeText(first) || places > 1 ? ' · ' : ''}
            {ACTOR[first.actor][lang]} · {first.id}
          </span>
        }
        width="max-w-2xl"
        closable={!busy}
        onClose={() => flow.close(entry.key)}
        footer={
          <>
            {pending && !entry.answer && !busy && (
              <button
                type="button"
                onClick={() =>
                  void rejectChange(first.id).then(
                    () => flow.close(entry.key),
                    (err) => notify(messageOf(err), 'err'),
                  )
                }
                className="btn mr-auto"
              >
                {zh ? '拒绝' : 'Reject'}
              </button>
            )}
            <button
              type="button"
              data-autofocus
              disabled={busy}
              onClick={() => flow.close(entry.key)}
              className="btn"
            >
              {pending ? (zh ? '取消' : 'Cancel') : zh ? '关闭' : 'Close'}
            </button>
            {first.undoable && (
              <button
                type="button"
                onClick={() => void api.undo(first.id, undefined, entry.key)}
                className="btn"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {steps
                  ? zh
                    ? '撤销整个计划'
                    : 'Undo the plan'
                  : zh
                    ? '撤销这次修改'
                    : 'Undo this'}
              </button>
            )}
            {pending && !upload && (
              <button
                type="button"
                data-testid="change-confirm"
                disabled={busy || entry.dropped.length === steps?.length}
                onClick={() => flow.confirm(entry)}
                className={danger ? 'btn-danger' : 'btn-primary'}
              >
                {busy ? (zh ? '执行中…' : 'Applying…') : applyLabel(lang, first, entry.dropped)}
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
                {RISK.overwrite[lang]}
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
            <ChangeBody
              lang={lang}
              change={first}
              dropped={entry.dropped}
              onDrop={busy ? undefined : (dropped) => flow.patch(entry.key, { dropped })}
              onUndo={(only) => void api.undo(first.id, only, entry.key)}
            />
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

  return {
    api,
    dialog: (
      <>
        {dialog}
        {choice && <UndoDialog lang={lang} {...choice} onClose={() => setChoice(null)} />}
      </>
    ),
    dialogOpen: Boolean(entry || choice),
  }
}

interface UndoChoice {
  goals: string[]
  buckets: string[]
  go: (opts: UndoOptions) => Promise<boolean>
}

/** A single change, or a step of a plan, that wrote something. */
const ran = (s: { status: string }) => s.status === 'applied' || s.status === 'partial'

/** What was done for a goal cannot be taken back while the goal stands. So this asks which of them goes. */
function UndoDialog(props: UndoChoice & { lang: Lang; onClose: () => void }) {
  const { goals, buckets } = props
  const zh = props.lang === 'zh'
  const [remove, setRemove] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const ready = !busy && (remove || reason.trim() !== '')
  const names =
    buckets.length > 3
      ? zh
        ? `${buckets.length} 个桶`
        : `${buckets.length} buckets`
      : buckets.join(zh ? '、' : ', ')
  const go = async () => {
    if (!ready) return
    setBusy(true)
    // The dialog is gone when it worked.
    if (!(await props.go(remove ? { removeGoals: true } : { exception: reason.trim() })))
      setBusy(false)
  }
  const option = (value: boolean, title: string, text: string) => (
    <label className="flex items-start gap-2.5">
      <input
        type="radio"
        name="undo-goal"
        checked={remove === value}
        onChange={() => setRemove(value)}
        className="mt-0.5 h-3.5 w-3.5 shrink-0"
      />
      <span className="min-w-0">
        <span className="block font-semibold">{title}</span>
        <span className="block" style={{ color: 'var(--text-muted)' }}>
          {text}
        </span>
      </span>
    </label>
  )
  return (
    <Dialog
      testId="undo-dialog"
      label={zh ? '撤销' : 'Undo'}
      title={<span className="truncate">{zh ? `撤销：${names}` : `Undo: ${names}`}</span>}
      width="max-w-lg"
      closable={!busy}
      onClose={props.onClose}
      footer={
        <>
          <button type="button" disabled={busy} onClick={props.onClose} className="btn">
            {zh ? '取消' : 'Cancel'}
          </button>
          <button type="submit" form="undo-form" disabled={!ready} className="btn-primary">
            {busy ? (zh ? '正在准备…' : 'Preparing…') : zh ? '查看撤销内容' : 'Show what goes back'}
          </button>
        </>
      }
    >
      <form
        id="undo-form"
        className="flex-1 space-y-4 overflow-y-auto p-5 text-xs leading-relaxed"
        onSubmit={(e) => {
          e.preventDefault()
          void go()
        }}
      >
        <div>
          {zh ? '这是为了下面的目标做的修改：' : 'This was done for:'}
          {goals.map((g) => (
            <div key={g} className="break-words font-semibold">
              {serverText(g)}
            </div>
          ))}
        </div>
        {option(
          false,
          zh ? '只把这里设为例外' : 'Make an exception here',
          zh ? '目标继续管其他桶。' : 'The goal still covers every other bucket.',
        )}
        {!remove && (
          <input
            data-autofocus
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
            placeholder={zh ? '为什么是例外，例如：官网要公开' : 'Why, e.g. a public website'}
            aria-label={zh ? '例外的理由' : 'Reason for the exception'}
            className="field ml-6 w-[calc(100%-1.5rem)]"
          />
        )}
        {option(
          true,
          goals.length > 1
            ? zh
              ? '移除这些目标'
              : 'Remove these goals'
            : zh
              ? '移除这个目标'
              : 'Remove this goal',
          zh ? '之后不再检查任何桶。' : 'No bucket is checked for it any more.',
        )}
      </form>
    </Dialog>
  )
}

const LISTED = 200

/** Every change on this computer, from any window, the agent, MCP and the command line. */
export function ChangesModal(props: { lang: Lang; onClose: () => void; notify: Notify }) {
  const changes = useChanges()
  const [list, setList] = useState<ChangeView[] | null>(null)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const zh = props.lang === 'zh'

  const load = useCallback(async () => {
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    const seq = ++seqRef.current
    try {
      const res = await apiJson<{ changes: ChangeView[] }>(`/api/changes${qs({ limit: LISTED })}`, {
        signal: ac.signal,
      })
      if (seqRef.current !== seq || ac.signal.aborted) return
      setList(res.changes)
      setError('')
    } catch (err) {
      if (seqRef.current !== seq || ac.signal.aborted) return
      setError(messageOf(err))
    }
  }, [])
  useEffect(() => {
    void load()
    let timer = 0
    const onChange = () => {
      if (timer) return
      timer = window.setTimeout(() => {
        timer = 0
        void load()
      }, 250)
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => {
      window.clearTimeout(timer)
      abortRef.current?.abort()
      window.removeEventListener(CHANGE_EVENT, onChange)
    }
  }, [load])

  const pending = list?.filter((c) => c.status === 'pending') ?? []
  const rest = list?.filter((c) => c.status !== 'pending') ?? []
  const row = (c: ChangeView) => (
    <div
      key={c.id}
      data-testid="change-row"
      className="flex items-center justify-between gap-3 border-b px-1 py-2"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <button type="button" onClick={() => changes.open(c.id)} className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-2">
          <span className="truncate">{changeTitle(props.lang, c)}</span>
          <ChangeBadge lang={props.lang} status={c.status} />
        </div>
        <div
          className="mt-0.5 truncate font-mono-num text-[11px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {[formatDateTime(c.createdAt), placeText(c)].filter(Boolean).join(' · ')} ·{' '}
          {ACTOR[c.actor][props.lang]}
          {c.undoneBy ? (zh ? ' · 已撤销' : ' · undone') : ''}
        </div>
      </button>
      {c.status === 'pending' ? (
        <button type="button" onClick={() => changes.open(c.id)} className="btn-primary">
          {zh ? '查看并决定' : 'Review'}
        </button>
      ) : c.undoable ? (
        <button type="button" onClick={() => void changes.undo(c.id)} className="btn">
          <RotateCcw className="h-3.5 w-3.5" />
          {zh ? '撤销' : 'Undo'}
        </button>
      ) : null}
    </div>
  )
  const heading = (text: string) => (
    <div className="pt-3 pb-1 text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>
      {text}
    </div>
  )

  return (
    <Dialog
      testId="changes-modal"
      label={zh ? '变更记录' : 'Changes'}
      title={zh ? '变更记录' : 'Changes'}
      subtitle={
        zh
          ? '你、Agent、MCP 和命令行做过或提议的所有修改'
          : 'Everything you, the Agent, MCP and the command line changed or proposed'
      }
      width="max-w-2xl"
      onClose={props.onClose}
    >
      <div className="flex-1 overflow-y-auto px-5 py-3">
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
            {list.length >= LISTED && (
              <div className="pt-1 text-center text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {zh ? `只列出最近 ${LISTED} 条` : `Only the newest ${LISTED} are listed`}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}
