/** The top of the first page: what happened to the buckets since the person last looked. */
import { useState } from 'react'
import { serverText } from '../api'
import { MAX_FIX, useChanges } from '../changes'
import type { Lang } from '../i18n'
import type { BucketNews, GoalInput } from '../types'

const muted = { color: 'var(--text-muted)' }
const edge = { borderColor: 'var(--border-subtle)' }
const NAMES = 6
const ROWS = 50

/** The same thing in several buckets of a connection is one line. */
function groupsOf(news: BucketNews[]): BucketNews[][] {
  const found = new Map<string, BucketNews[]>()
  for (const n of news) {
    const key = JSON.stringify([n.connection, n.back, n.items.map((i) => [i.text, i.change])])
    found.set(key, [...(found.get(key) ?? []), n])
  }
  return [...found.values()]
}

/** The goal that would keep this from happening again, as far as it can be told from the news. */
function goalFor(group: BucketNews[]): GoalInput | undefined {
  const [first] = group
  const at = { connections: [first!.connection], buckets: group.map((n) => n.bucket) }
  const sections = first!.items.flatMap((i) => i.section ?? [])
  if (first!.publicNow || sections.some((s) => /^(policy|acl|publicAccessBlock)$/.test(s))) {
    return { kind: 'private', ...at }
  }
  return sections.includes('lifecycle') ? { kind: 'retention', ...at } : undefined
}

export function NewsSection(props: {
  lang: Lang
  news: BucketNews[]
  many: boolean
  canAsk: boolean
  onAccept: (news: BucketNews[]) => void
  onGoal: (goal: GoalInput) => void
  onOpenBucket: (conn: string, bucket: string) => void
  onAskCopilot: (prompt: string) => void
}) {
  const { lang, news } = props
  const zh = lang === 'zh'
  const changes = useChanges()
  const [busy, setBusy] = useState(false)
  const [all, setAll] = useState(false)
  if (news.length === 0) return null
  const groups = groupsOf(news)
  const shown = all ? groups : groups.slice(0, ROWS)

  const putBack = async (group: BucketNews[]) => {
    if (busy) return
    setBusy(true)
    try {
      await changes.plan({
        goal: zh ? '改回上次看到的样子' : 'Put it back as it was',
        steps: group
          .flatMap((n) =>
            n.back.map((section) => ({
              conn: n.connection,
              bucket: n.bucket,
              intent: { type: 'put_back' as const, section },
            })),
          )
          .slice(0, MAX_FIX),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section data-testid="news">
      <div className="mb-1 flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">
          {zh ? '上次看过之后的变化' : 'Since you last looked'}
        </h2>
        <div className="flex flex-wrap gap-1.5">
          {props.canAsk && (
            <button
              type="button"
              onClick={() =>
                props.onAskCopilot(
                  zh
                    ? '首页列出了上次看过之后的变化。请说明哪些要紧、可能的影响，再给出一份处理方案。拿不准是不是有意改的，先问我。'
                    : 'The first page lists what changed since I last looked. Say which of it matters and what it can lead to, then propose one plan. Ask me first when it may have been on purpose.',
                )
              }
              className="btn"
            >
              {zh ? '让 Agent 分析' : 'Ask the Agent'}
            </button>
          )}
          {groups.length > 1 && (
            <button type="button" onClick={() => props.onAccept(shown.flat())} className="btn">
              {zh ? '全部知道了' : 'All fine'}
            </button>
          )}
        </div>
      </div>
      <ul className="surface-card">
        {shown.map((group, i) => {
          const first = group[0]!
          const goal = goalFor(group)
          const change = first.items.find((x) => x.change)?.change
          const since = group.map((n) => n.since ?? '').sort()[0]
          return (
            <li
              key={`${first.connection}/${first.bucket}/${first.id}`}
              data-testid="news-item"
              className={`flex flex-wrap items-start gap-x-3 gap-y-2 py-2.5 text-[13px] ${i > 0 ? 'border-t' : ''}`}
              style={edge}
            >
              <div className="min-w-0 flex-1 basis-64">
                <div className="break-all font-mono-num font-medium">
                  {group.slice(0, NAMES).map((n, k) => (
                    <span key={n.bucket}>
                      {k > 0 && (zh ? '、' : ', ')}
                      <button
                        type="button"
                        disabled={n.items.some((x) => x.kind === 'gone')}
                        onClick={() => props.onOpenBucket(n.connection, n.bucket)}
                        className="text-left enabled:hover:underline"
                      >
                        {n.bucket}
                      </button>
                    </span>
                  ))}
                  {group.length > NAMES &&
                    (zh ? ` 等 ${group.length} 个桶` : ` and ${group.length - NAMES} more`)}
                </div>
                {first.items.map((item) => (
                  <div
                    key={item.text}
                    className={`break-words ${item.urgent ? 'text-rose-700 dark:text-rose-300' : ''}`}
                  >
                    {serverText(item.text)}
                  </div>
                ))}
                <div className="text-xs" style={muted}>
                  {[
                    props.many && first.connection,
                    first.items.some((x) => x.kind === 'setting') &&
                      (zh ? '在别处改的' : 'Changed somewhere else'),
                    since &&
                      first.items.some((x) => x.kind === 'setting') &&
                      (zh
                        ? `${new Date(since).toLocaleString('zh-CN')} 时还是原样`
                        : `still as before on ${new Date(since).toLocaleString('en-US')}`),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap gap-1.5">
                {first.back.length > 0 && (
                  <button
                    type="button"
                    data-testid="news-back"
                    disabled={busy}
                    onClick={() => void putBack(group)}
                    className="btn"
                  >
                    {zh ? '改回去' : 'Put back'}
                  </button>
                )}
                {goal && (
                  <button type="button" onClick={() => props.onGoal(goal)} className="btn">
                    {zh ? '定成目标' : 'Make it a goal'}
                  </button>
                )}
                {change && (
                  <button type="button" onClick={() => changes.open(change)} className="btn">
                    {zh ? '查看修改' : 'Show the change'}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="news-accept"
                  onClick={() => props.onAccept(group)}
                  className="btn"
                >
                  {zh ? '知道了' : 'It is fine'}
                </button>
              </div>
            </li>
          )
        })}
      </ul>
      {shown.length < groups.length && (
        <button
          type="button"
          onClick={() => setAll(true)}
          className="mt-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
        >
          {zh ? `显示全部 ${groups.length} 项` : `Show all ${groups.length}`}
        </button>
      )}
    </section>
  )
}
