/** Folders that keep filling up without any rule, and one step from there to a goal. */
import { CalendarClock, Search, Sparkles } from 'lucide-react'
import { serverText } from '../api'
import { formatTimeAgo, type Lang } from '../i18n'
import type { GoalInput, Unmanaged, UnmanagedFolder } from '../types'

const muted = { color: 'var(--text-muted)' }
const edge = { borderColor: 'var(--border-subtle)' }
const ghost =
  'btn-ghost flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-50'
const NAMES = 6
const ROWS = 100
/** Older than this, the newest date says that nothing is added any more. */
const STILL_MS = 45 * 864e5

interface Group {
  connection: string
  prefix: string
  folders: UnmanagedFolder[]
  since: string
  until?: string
  mixed: boolean
}

/** The same folder in several buckets gets one decision. */
function groupsOf(folders: UnmanagedFolder[]): Group[] {
  const found = new Map<string, Group>()
  for (const f of folders) {
    const id = JSON.stringify([f.connection, f.prefix])
    const g = found.get(id)
    if (!g) {
      found.set(id, { ...f, folders: [f], mixed: Boolean(f.mixed) })
      continue
    }
    g.folders.push(f)
    if (f.since < g.since) g.since = f.since
    // A year alone goes on until its end, so it counts as later than a day in it.
    const later = `${f.until}~` > `${g.until}~` ? f.until : g.until
    g.until = g.until && f.until ? later : undefined
    g.mixed ||= Boolean(f.mixed)
  }
  return [...found.values()]
}

function spanOf(g: Group, zh: boolean): string {
  const recent = new Date(Date.now() - STILL_MS).toISOString().slice(0, 10)
  if (!g.until) {
    return zh ? `从 ${g.since} 开始，名称太多，看不到最新日期` : `since ${g.since}, newest not seen`
  }
  if (g.until >= recent.slice(0, g.until.length)) {
    return zh ? `从 ${g.since} 积累至今` : `piling up since ${g.since}`
  }
  return zh ? `${g.since} 至 ${g.until}，之后没有新增` : `${g.since} to ${g.until}, nothing since`
}

export function UnmanagedSection(props: {
  lang: Lang
  data: Unmanaged
  many: boolean
  canAsk: boolean
  onFind: () => void
  onGoal: (goal: GoalInput) => void
  onDismiss: (connection: string, prefix: string, buckets: string[]) => void
  onAskCopilot: (prompt: string) => void
}) {
  const { data, lang } = props
  const zh = lang === 'zh'
  const groups = groupsOf(data.folders)
  const looked = data.readAt !== undefined
  const whole = data.partly + data.never + data.notRead.length === 0
  const notes = [
    data.undated > 0 &&
      (zh
        ? `还有 ${data.undated} 个目录没有规则，但名称里没有日期，看不出是否在积累。`
        : `${data.undated} more folders have no rule, but their names carry no date.`),
    data.partly > 0 &&
      (zh
        ? `${data.partly} 个桶只看了一部分：目录太多、太深，或没有权限。`
        : `${data.partly} buckets were looked at only in part: too many or too deep folders, or no permission.`),
    looked &&
      data.never > 0 &&
      !data.running &&
      (zh ? `${data.never} 个桶还没有查找过。` : `${data.never} buckets were not looked at yet.`),
  ].filter((n) => typeof n === 'string')

  return (
    <section data-testid="unmanaged">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[14.5px] font-semibold tracking-tight">
          {zh ? '没有规则管的数据' : 'Data without a rule'}
          {looked && !data.running && (
            <span className="ml-2 font-mono-num text-[11.5px] font-normal" style={muted}>
              {zh
                ? `${formatTimeAgo(data.readAt!, lang)}查找`
                : `looked ${formatTimeAgo(data.readAt!, lang)}`}
            </span>
          )}
        </h2>
        <div className="flex flex-wrap gap-1.5">
          {props.canAsk && groups.length > 0 && (
            <button
              type="button"
              onClick={() =>
                props.onAskCopilot(
                  zh
                    ? '首页列出了没有规则管的目录。请按用途归类，问我每一类要保留多久，然后提交目标，再给出一份处理所有桶的方案。'
                    : 'The first page lists folders that no rule looks after. Group them by purpose, ask me how long to keep each group, then propose the goals and one plan for all buckets.',
                )
              }
              className={ghost}
              style={edge}
            >
              <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
              {zh ? '让 Agent 一起处理' : 'Let the Agent handle them'}
            </button>
          )}
          <button
            type="button"
            data-testid="unmanaged-find"
            disabled={data.running}
            onClick={props.onFind}
            className={ghost}
            style={edge}
          >
            <Search className="h-3.5 w-3.5" />
            {data.running
              ? zh
                ? `已查 ${data.done}/${data.total} 个桶`
                : `${data.done} of ${data.total} buckets`
              : looked
                ? zh
                  ? '重新查找'
                  : 'Look again'
                : zh
                  ? '查找'
                  : 'Look for it'}
          </button>
        </div>
      </div>
      {!looked && !data.running && (
        <div
          className="surface-card rounded-2xl px-4 py-4 text-[12.5px] leading-relaxed"
          style={{ color: 'var(--text-secondary)' }}
        >
          {zh
            ? '找出按日期不断新增、却没有生命周期规则的目录，例如日志。只列目录名，每个桶最多 60 次请求，桶再大也一样。'
            : 'Finds folders that grow by date, such as logs, without a lifecycle rule. It lists names of folders only, with at most 60 requests for a bucket of any size.'}
        </div>
      )}
      {groups.length > 0 && (
        <ul className="surface-card rounded-2xl px-4">
          {groups.slice(0, ROWS).map((g, i) => {
            const buckets = g.folders.map((f) => f.bucket)
            const more = buckets.length - NAMES
            return (
              <li
                key={JSON.stringify([g.connection, g.prefix])}
                data-testid="unmanaged-folder"
                className={`flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-[12.5px] ${i > 0 ? 'border-t' : ''}`}
                style={edge}
              >
                <div className="min-w-0 flex-1 basis-64">
                  <div className="break-words">
                    <b className="break-all font-mono-num">
                      {g.prefix
                        ? g.prefix.endsWith('/')
                          ? g.prefix
                          : `${g.prefix}*`
                        : zh
                          ? '整个桶'
                          : 'the whole bucket'}
                    </b>{' '}
                    {spanOf(g, zh)}
                    {zh ? '，没有清理规则。' : '. No rule cleans it up.'}
                  </div>
                  <div className="break-all text-[11.5px]" style={muted}>
                    {[
                      props.many && g.connection,
                      buckets.slice(0, NAMES).join(zh ? '、' : ', ') +
                        (more > 0 ? (zh ? ` 等 ${buckets.length} 个桶` : ` and ${more} more`) : ''),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  {g.mixed && (
                    <div className="text-[11.5px] text-amber-700 dark:text-amber-300">
                      {zh
                        ? '里面还有名称不带日期的内容，规则会一起处理。'
                        : 'It also holds names without a date. A rule reaches them too.'}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      props.onGoal({
                        kind: 'retention',
                        connections: [g.connection],
                        buckets,
                        ...(g.prefix ? { prefixes: [g.prefix] } : {}),
                      })
                    }
                    className={ghost}
                    style={edge}
                  >
                    <CalendarClock className="h-3.5 w-3.5" />
                    {zh ? '设定保留多久' : 'Set how long to keep'}
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onDismiss(g.connection, g.prefix, buckets)}
                    className={ghost}
                    style={edge}
                  >
                    {zh ? '不再提示' : 'Do not show again'}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {looked && !data.running && groups.length === 0 && (
        <div className="surface-card rounded-2xl px-4 py-3 text-[12.5px]" style={muted}>
          {zh
            ? whole
              ? '没有找到按日期积累、又没有规则的目录。'
              : '在看过的部分里，没有找到按日期积累、又没有规则的目录。'
            : whole
              ? 'No folder that grows by date is without a rule.'
              : 'In what was looked at, no folder that grows by date is without a rule.'}
        </div>
      )}
      <div className="mt-2 space-y-0.5 text-[11.5px]" style={muted}>
        {groups.length > ROWS && (
          <div>
            {zh
              ? `还有 ${groups.length - ROWS} 项没有显示。`
              : `${groups.length - ROWS} more are not shown.`}
          </div>
        )}
        {groups.length > 0 && (
          <div>
            {zh
              ? '日期来自名称，只是线索。规则按对象的写入时间计算。'
              : 'The dates come from names and are a hint. Rules count from the time an object was written.'}
          </div>
        )}
        {notes.map((n) => (
          <div key={n}>{n}</div>
        ))}
        {data.notRead.slice(0, NAMES).map((b) => (
          <div key={`${b.connection}/${b.bucket}`}>
            {zh ? `${b.bucket} 查不了：` : `${b.bucket} could not be looked at: `}
            {serverText(b.error)}
          </div>
        ))}
        {data.notRead.length > NAMES && (
          <div>
            {zh
              ? `另有 ${data.notRead.length - NAMES} 个桶查不了。`
              : `${data.notRead.length - NAMES} more buckets could not be looked at.`}
          </div>
        )}
      </div>
    </section>
  )
}
