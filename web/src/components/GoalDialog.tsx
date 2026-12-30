/** The form of one goal. Before it is saved it shows the goal as a sentence and the buckets it is about. */
import { Plus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { messageOf, previewGoal, serverText } from '../api'
import { useChanges } from '../changes'
import type { Lang } from '../i18n'
import type { ConnectionSummary, GoalBucket, GoalInput, GoalStatus } from '../types'
import { Dialog } from './Dialog'

type Kind = GoalInput['kind']
const KINDS: Array<{ id: Kind; zh: string; en: string }> = [
  { id: 'private', zh: '不公开', en: 'Not public' },
  { id: 'retention', zh: '保留多久', en: 'How long to keep' },
  { id: 'tiering', zh: '转为低频或归档', en: 'Move to colder storage' },
  { id: 'cleanup', zh: '清理残留', en: 'Clean up leftovers' },
  { id: 'capacity', zh: '容量上限', en: 'Size limit' },
]
const GIB = 1024 ** 3
const TIB = 1024 ** 4

interface Exception {
  connection?: string
  bucket: string
  prefix: string
  reason: string
}
/** Everything as it is typed, so that a half-written number stays as it is. */
interface Draft {
  kind: Kind
  keepDays: string
  deleteAfterDays: string
  afterDays: string
  to: 'infrequent' | 'archive'
  uploadsDays: string
  oldVersionsDays: string
  maxSize: string
  maxSizeUnit: number
  maxGrowth: string
  maxGrowthUnit: number
  connections: string[]
  buckets: string
  prefixes: string
  exceptions: Exception[]
}

const size = (bytes?: number): [string, number] => {
  if (!bytes) return ['', TIB]
  const unit = bytes % TIB === 0 ? TIB : GIB
  return [String(bytes / unit), unit]
}
const words = (text: string) =>
  text
    .split(/[,，、\n]+/)
    .map((w) => w.trim())
    .filter(Boolean)

function draftOf(g: GoalInput, except?: { connection: string; bucket: string }): Draft {
  const [maxSize, maxSizeUnit] = size(g.maxBytes)
  const [maxGrowth, maxGrowthUnit] = size(g.maxGrowthBytes)
  const text = (n?: number) => (n === undefined ? '' : String(n))
  return {
    kind: g.kind,
    keepDays: text(g.keepDays),
    deleteAfterDays: text(g.deleteAfterDays),
    afterDays: text(g.afterDays),
    to: g.to ?? 'infrequent',
    uploadsDays: text(g.uploadsDays),
    oldVersionsDays: text(g.oldVersionsDays),
    maxSize,
    maxSizeUnit,
    maxGrowth,
    maxGrowthUnit,
    connections: g.connections ?? [],
    buckets: (g.buckets ?? []).join(', '),
    prefixes: (g.prefixes ?? []).join(', '),
    exceptions: [
      ...(g.exceptions ?? []).map((e) => ({ ...e, prefix: e.prefix ?? '' })),
      ...(except ? [{ ...except, prefix: '', reason: '' }] : []),
    ],
  }
}

/** Null while something needed is missing. */
function goalOf(d: Draft): GoalInput | null {
  const days = (s: string) => (s.trim() ? Number(s) : undefined)
  const bytes = (s: string, unit: number) => (s.trim() ? Math.round(Number(s) * unit) : undefined)
  const own: Omit<GoalInput, 'kind'> =
    d.kind === 'retention'
      ? { keepDays: days(d.keepDays), deleteAfterDays: days(d.deleteAfterDays) }
      : d.kind === 'tiering'
        ? { afterDays: days(d.afterDays), to: d.to }
        : d.kind === 'cleanup'
          ? { uploadsDays: days(d.uploadsDays), oldVersionsDays: days(d.oldVersionsDays) }
          : d.kind === 'capacity'
            ? {
                maxBytes: bytes(d.maxSize, d.maxSizeUnit),
                maxGrowthBytes: bytes(d.maxGrowth, d.maxGrowthUnit),
              }
            : {}
  const numbers = Object.values(own).filter((v) => typeof v === 'number')
  if (d.kind !== 'private' && numbers.length === 0) return null
  if (numbers.some((n) => !Number.isFinite(n) || n <= 0)) return null
  if (d.exceptions.some((e) => !e.bucket.trim() || !e.reason.trim())) return null
  return {
    kind: d.kind,
    ...own,
    connections: d.connections,
    buckets: words(d.buckets),
    ...(d.kind === 'capacity' ? {} : { prefixes: words(d.prefixes) }),
    exceptions: d.exceptions.map((e) => ({
      ...(e.connection ? { connection: e.connection } : {}),
      bucket: e.bucket.trim(),
      ...(e.prefix.trim() ? { prefix: e.prefix.trim() } : {}),
      reason: e.reason.trim(),
    })),
  }
}

const muted = { color: 'var(--text-muted)' }
const edge = { borderColor: 'var(--border-subtle)' }
const input = 'rounded-lg border bg-transparent px-2.5 py-1.5 text-[12.5px] outline-none'

export function GoalDialog(props: {
  lang: Lang
  /** Set when an existing goal is changed. */
  id?: string
  initial: GoalInput
  /** A bucket to leave out from now on. Only its reason is missing. */
  except?: { connection: string; bucket: string }
  connections: ConnectionSummary[]
  onClose: () => void
}) {
  const zh = props.lang === 'zh'
  const changes = useChanges()
  const [d, setD] = useState(() => draftOf(props.initial, props.except))
  const [preview, setPreview] = useState<{
    text: string
    buckets: GoalBucket[]
    running: boolean
  } | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const set = (next: Partial<Draft>) => setD((cur) => ({ ...cur, ...next }))

  const goal = goalOf(d)
  const wire = goal ? JSON.stringify(goal) : ''
  useEffect(() => {
    setError('')
    if (!wire) {
      setPreview(null)
      return
    }
    let gone = false
    let timer = 0
    const look = (read: boolean) =>
      previewGoal(JSON.parse(wire), props.id, read).then(
        (p) => {
          if (gone) return
          setPreview(p)
          if (p.running) timer = window.setTimeout(() => void look(false), 1200)
        },
        (err) => {
          if (gone) return
          setPreview(null)
          setError(messageOf(err))
        },
      )
    timer = window.setTimeout(() => void look(true), 300)
    return () => {
      gone = true
      window.clearTimeout(timer)
    }
  }, [wire, props.id])

  const save = async () => {
    if (!goal || saving) return
    setSaving(true)
    // Its own dialog asks when a goal is changed, on top of this one.
    const done = await changes.goal(goal, props.id)
    setSaving(false)
    if (done) props.onClose()
  }

  const days = (label: string, field: keyof Draft, hint?: string) => (
    <label className="flex flex-wrap items-center gap-2">
      <span className="w-36 shrink-0">{label}</span>
      <input
        type="number"
        min={1}
        inputMode="numeric"
        value={String(d[field])}
        onChange={(e) => set({ [field]: e.target.value })}
        className={`${input} w-24`}
        style={edge}
      />
      <span>{zh ? '天' : 'days'}</span>
      {hint && <span style={muted}>{hint}</span>}
    </label>
  )
  const bytes = (label: string, field: 'maxSize' | 'maxGrowth') => (
    <label className="flex items-center gap-2">
      <span className="w-36 shrink-0">{label}</span>
      <input
        type="number"
        min={0}
        step="any"
        value={d[field]}
        onChange={(e) => set({ [field]: e.target.value })}
        className={`${input} w-24`}
        style={edge}
      />
      <select
        aria-label={zh ? '单位' : 'Unit'}
        value={d[`${field}Unit`]}
        onChange={(e) => set({ [`${field}Unit`]: Number(e.target.value) })}
        className={input}
        style={edge}
      >
        <option value={GIB}>GiB</option>
        <option value={TIB}>TiB</option>
      </select>
    </label>
  )

  const count = (s: GoalStatus) => preview?.buckets.filter((b) => b.status === s).length ?? 0
  const patchException = (i: number, next: Partial<Exception>) =>
    set({ exceptions: d.exceptions.map((e, n) => (n === i ? { ...e, ...next } : e)) })
  const folderExceptions =
    d.kind === 'private' || (d.kind === 'retention' && !d.deleteAfterDays.trim())

  return (
    <Dialog
      testId="goal-dialog"
      label={props.id ? (zh ? '修改目标' : 'Change goal') : zh ? '添加目标' : 'Add a goal'}
      title={props.id ? (zh ? '修改目标' : 'Change goal') : zh ? '添加目标' : 'Add a goal'}
      subtitle={
        zh ? '目标本身不会改动云上的任何东西。' : 'A goal changes nothing in the cloud by itself.'
      }
      width="max-w-2xl"
      onClose={props.onClose}
      footer={
        <>
          <button
            type="button"
            onClick={props.onClose}
            className="btn-ghost rounded-lg border px-3.5 py-1.5 text-xs font-medium"
            style={edge}
          >
            {zh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            data-testid="goal-save"
            disabled={!goal || !preview || Boolean(error) || saving}
            onClick={() => void save()}
            className="btn-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-60"
          >
            {props.id ? (zh ? '保存修改' : 'Save') : zh ? '确认目标' : 'Set this goal'}
          </button>
        </>
      }
    >
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-[12.5px]">
        <fieldset aria-label={zh ? '要求' : 'What'} className="flex flex-wrap gap-1.5">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              aria-pressed={d.kind === k.id}
              onClick={() => set({ kind: k.id })}
              className={`rounded-xl border px-3 py-1.5 font-medium ${
                d.kind === k.id ? 'btn-primary' : 'btn-ghost'
              }`}
              style={edge}
            >
              {k[props.lang]}
            </button>
          ))}
        </fieldset>

        <div className="space-y-2.5">
          {d.kind === 'private' && (
            <div style={muted}>
              {zh ? '没有密钥的人不能读取。' : 'Nobody can read it without a key.'}
            </div>
          )}
          {d.kind === 'retention' && (
            <>
              {days(zh ? '多少天后删除' : 'Delete after', 'deleteAfterDays')}
              {days(zh ? '至少保留' : 'Keep for at least', 'keepDays')}
              <div style={muted}>
                {zh
                  ? '可以只填一个。“至少保留”只拦截通过本工具的操作，不能代替云厂商的合规锁定。'
                  : 'One of them is enough. "Keep" only stops what goes through this tool. It does not replace an object lock of the provider.'}
              </div>
            </>
          )}
          {d.kind === 'tiering' && (
            <div className="flex flex-wrap items-center gap-2">
              {days(zh ? '多少天后' : 'After', 'afterDays')}
              <select
                aria-label={zh ? '转为' : 'Move to'}
                value={d.to}
                onChange={(e) => set({ to: e.target.value as Draft['to'] })}
                className={input}
                style={edge}
              >
                <option value="infrequent">{zh ? '转为低频' : 'to infrequent access'}</option>
                <option value="archive">{zh ? '转为归档' : 'to archive'}</option>
              </select>
              {d.to === 'archive' && (
                <span style={muted}>
                  {zh ? '归档的对象要先恢复才能读取。' : 'Archived objects must be restored first.'}
                </span>
              )}
            </div>
          )}
          {d.kind === 'cleanup' && (
            <>
              {days(zh ? '未完成的上传' : 'Unfinished uploads', 'uploadsDays', zh ? '后清理' : '')}
              {days(zh ? '旧版本' : 'Old versions', 'oldVersionsDays', zh ? '后清理' : '')}
            </>
          )}
          {d.kind === 'capacity' && (
            <>
              {bytes(zh ? '每个桶最多' : 'One bucket at most', 'maxSize')}
              {bytes(zh ? '30 天内最多增长' : 'Growth in 30 days', 'maxGrowth')}
            </>
          )}
        </div>

        <fieldset className="space-y-2.5">
          <legend className="mb-2 font-semibold">{zh ? '范围' : 'Which buckets'}</legend>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <span className="w-36 shrink-0">{zh ? '连接' : 'Connections'}</span>
            {props.connections.map((c) => (
              <label key={c.id} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={d.connections.includes(c.id)}
                  onChange={(e) =>
                    set({
                      connections: e.target.checked
                        ? [...d.connections, c.id]
                        : d.connections.filter((x) => x !== c.id),
                    })
                  }
                />
                {c.name}
              </label>
            ))}
            {d.connections.length === 0 && (
              <span style={muted}>
                {zh ? '不选表示全部（不含演示数据）' : 'None ticked: all, without the demo'}
              </span>
            )}
          </div>
          <label className="flex flex-wrap items-center gap-2">
            <span className="w-36 shrink-0">{zh ? '桶' : 'Buckets'}</span>
            <input
              value={d.buckets}
              onChange={(e) => set({ buckets: e.target.value })}
              placeholder={zh ? '不填表示全部。可以写 app-*，用逗号分开' : 'Empty: all. app-*, web'}
              className={`${input} min-w-0 flex-1 font-mono-num`}
              style={edge}
            />
          </label>
          {d.kind !== 'capacity' && (
            <label className="flex flex-wrap items-center gap-2">
              <span className="w-36 shrink-0">{zh ? '目录' : 'Folders'}</span>
              <input
                value={d.prefixes}
                onChange={(e) => set({ prefixes: e.target.value })}
                placeholder={zh ? '不填表示整个桶。例如 logs/' : 'Empty: the whole bucket. logs/'}
                className={`${input} min-w-0 flex-1 font-mono-num`}
                style={edge}
              />
            </label>
          )}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="mb-2 font-semibold">{zh ? '例外' : 'Exceptions'}</legend>
          {d.exceptions.map((e, i) => (
            <div key={i} data-testid="goal-exception" className="flex flex-wrap items-center gap-2">
              <input
                value={e.bucket}
                onChange={(ev) => patchException(i, { bucket: ev.target.value })}
                placeholder={zh ? '桶名' : 'Bucket'}
                aria-label={zh ? '例外的桶' : 'Bucket to leave out'}
                className={`${input} w-44 font-mono-num`}
                style={edge}
              />
              {(folderExceptions || e.prefix) && (
                <input
                  value={e.prefix}
                  onChange={(ev) => patchException(i, { prefix: ev.target.value })}
                  placeholder={zh ? '目录（可不填）' : 'Folder (optional)'}
                  aria-label={zh ? '例外的目录' : 'Folder to leave out'}
                  className={`${input} w-32 font-mono-num`}
                  style={edge}
                />
              )}
              <input
                value={e.reason}
                data-autofocus={props.except && i === d.exceptions.length - 1 ? true : undefined}
                onChange={(ev) => patchException(i, { reason: ev.target.value })}
                placeholder={zh ? '原因（必填）' : 'Reason (required)'}
                aria-label={zh ? '例外的原因' : 'Reason'}
                className={`${input} min-w-0 flex-1`}
                style={edge}
              />
              <button
                type="button"
                onClick={() => set({ exceptions: d.exceptions.filter((_, n) => n !== i) })}
                className="btn-ghost rounded-lg p-1.5"
                aria-label={zh ? '去掉这个例外' : 'Remove this exception'}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              set({ exceptions: [...d.exceptions, { bucket: '', prefix: '', reason: '' }] })
            }
            className="flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
          >
            <Plus className="h-3.5 w-3.5" />
            {zh ? '添加例外' : 'Add an exception'}
          </button>
        </fieldset>

        <div
          data-testid="goal-preview"
          aria-live="polite"
          className="space-y-1 rounded-xl border px-3.5 py-3"
          style={{ ...edge, backgroundColor: 'var(--bg-canvas)' }}
        >
          {error ? (
            <div className="break-words text-rose-700 dark:text-rose-300">{error}</div>
          ) : !goal ? (
            <div style={muted}>
              {d.exceptions.some((e) => !e.bucket.trim() || !e.reason.trim())
                ? zh
                  ? '例外需要桶名和原因。'
                  : 'An exception needs a bucket and a reason.'
                : zh
                  ? '请填写数字。'
                  : 'Fill in a number.'}
            </div>
          ) : !preview ? (
            <div style={muted}>{zh ? '正在检查…' : 'Checking…'}</div>
          ) : (
            <>
              <div className="break-words font-semibold">{serverText(preview.text)}</div>
              <div style={muted}>
                {zh
                  ? `涉及 ${preview.buckets.length} 个桶：${count('unmet')} 个不符合，${count('met')} 个符合，${count('unknown')} 个未知${count('exempt') ? `，${count('exempt')} 个例外` : ''}${preview.running ? '（正在读取…）' : ''}`
                  : `${preview.buckets.length} buckets: ${count('unmet')} do not meet it, ${count('met')} do, ${count('unknown')} unknown${count('exempt') ? `, ${count('exempt')} left out` : ''}${preview.running ? ' (reading…)' : ''}`}
              </div>
              {count('unmet') > 0 && (
                <div className="break-words font-mono-num text-[11.5px]" style={muted}>
                  {zh ? '不符合：' : 'Not met: '}
                  {preview.buckets
                    .filter((b) => b.status === 'unmet')
                    .slice(0, 8)
                    .map((b) => b.bucket)
                    .join(zh ? '、' : ', ')}
                  {count('unmet') > 8 ? ' …' : ''}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </Dialog>
  )
}
