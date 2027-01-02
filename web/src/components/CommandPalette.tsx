import { Search } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type Lang, t } from '../i18n'
import { isComposing, mod } from '../platform'
import type { ActiveTab, BucketInfo, ConnectionSummary } from '../types'

interface Item {
  label: string
  /** Where it is. */
  hint?: string
  /** Other words it is found by. */
  also?: string
  kbd?: string
  run: () => void
}

/** Goes to a place or runs a command by its name. */
export function CommandPaletteModal(props: {
  lang: Lang
  open: boolean
  connections: ConnectionSummary[]
  bucketsByConn: Record<string, BucketInfo[]>
  onClose: () => void
  onSelectBucket: (conn: string, bucket: string) => void
  onSelectTab: (tab: ActiveTab) => void
  onOpenInsightsMode: (mode: 'space' | 'lakehouse') => void
  onOpenGovTool: (tool: 'undelete' | 'cors' | 'xray', xrayUrl?: string) => void
  onJumpUri?: (uri: string) => void
  onAskCopilot?: (prompt: string) => void
  onOpenConnect: () => void
  onOpenModel: () => void
  onOpenChanges: () => void
  onToggleTheme: () => void
  onFollowSystem: () => void
  onToggleCopilot: () => void
  onToggleSidebar: () => void
}) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (props.open) {
      restoreFocusRef.current = document.activeElement as HTMLElement | null
      setQuery('')
      setActiveIndex(0)
    } else if (restoreFocusRef.current) {
      const prev = restoreFocusRef.current
      restoreFocusRef.current = null
      if (document.body.contains(prev)) prev.focus()
    }
  }, [props.open])

  const zh = props.lang === 'zh'
  const raw = query.trim()
  const q = raw.toLowerCase()

  const items: Item[] = [
    { label: zh ? '首页' : 'Home', kbd: mod('1'), run: () => props.onSelectTab('home') },
    { label: zh ? '文件' : 'Files', kbd: mod('2'), run: () => props.onSelectTab('objects') },
    {
      label: zh ? '洞察' : 'Insights',
      kbd: mod('3'),
      run: () => props.onOpenInsightsMode('space'),
    },
    { label: zh ? '治理' : 'Guard', kbd: mod('4'), run: () => props.onSelectTab('governance') },
    {
      label: zh ? '数据湖表' : 'Lakehouse tables',
      also: 'delta iceberg lance',
      run: () => props.onOpenInsightsMode('lakehouse'),
    },
    {
      label: zh ? '恢复已删除的文件' : 'Restore deleted files',
      also: 'undelete 误删',
      run: () => props.onOpenGovTool('undelete'),
    },
    {
      label: zh ? '测试网页能否访问（跨域）' : 'Test whether a web page gets in (CORS)',
      also: 'cors',
      run: () => props.onOpenGovTool('cors'),
    },
    {
      label: zh ? '检查临时链接' : 'Check a temporary link',
      also: 'presigned 签名',
      run: () => props.onOpenGovTool('xray'),
    },
    {
      label: zh ? '连接云存储…' : 'Connect storage…',
      also: 'aws oss cos bos r2 minio',
      kbd: mod('N'),
      run: props.onOpenConnect,
    },
    {
      label: zh ? '设置…' : 'Settings…',
      also: '模型 model 更新 update',
      kbd: mod(','),
      run: props.onOpenModel,
    },
    { label: zh ? '变更记录' : 'Changes', run: props.onOpenChanges },
    {
      label: zh ? '显示或隐藏 Agent' : 'Show or hide the Agent',
      kbd: mod('L'),
      run: props.onToggleCopilot,
    },
    {
      label: zh ? '显示或隐藏边栏' : 'Show or hide the sidebar',
      kbd: mod('B'),
      run: props.onToggleSidebar,
    },
    {
      label: zh ? '切换深色或浅色' : 'Switch between dark and light',
      also: 'theme 外观',
      run: props.onToggleTheme,
    },
    {
      label: zh ? '外观跟随系统' : 'Follow the system appearance',
      also: 'theme 外观',
      run: props.onFollowSystem,
    },
  ]
  for (const c of props.connections) {
    for (const b of props.bucketsByConn[c.id] || []) {
      items.push({
        label: b.name,
        hint: c.name,
        run: () => props.onSelectBucket(c.id, b.name),
      })
    }
  }

  // Smart intent items when the user pastes a storage URI, presigned URL, or types natural language
  const smartItems: Item[] = []
  if (/^(s3|oss|cos|bos):\/\/.+/i.test(raw) && props.onJumpUri) {
    smartItems.push({
      label: `${t(props.lang, 'openUriAction')}：${raw}`,
      run: () => props.onJumpUri?.(raw),
    })
  }
  if (
    /^https?:\/\/.+/i.test(raw) &&
    /(x-amz-|signature=|ossaccesskeyid=|q-signature=|expires=)/i.test(raw)
  ) {
    smartItems.push({
      label: t(props.lang, 'xrayUrlAction'),
      run: () => {
        props.onOpenGovTool('xray', raw)
      },
    })
  }

  const matchedStatic = q
    ? items.filter((it) =>
        `${it.label} ${it.hint ?? ''} ${it.also ?? ''}`.toLowerCase().includes(q),
      )
    : items

  const askAiItem: Item[] =
    raw.length >= 2 && props.onAskCopilot
      ? [
          {
            label: `${t(props.lang, 'askAiIntent')}：「${raw}」`,
            run: () => props.onAskCopilot?.(raw),
          },
        ]
      : []

  const filtered =
    matchedStatic.length > 0
      ? [...smartItems, ...matchedStatic, ...askAiItem]
      : [...smartItems, ...askAiItem]
  const safeIdx = Math.min(activeIndex, Math.max(0, filtered.length - 1))

  useEffect(() => {
    if (!props.open) return
    itemRefs.current[safeIdx]?.scrollIntoView({ block: 'nearest' })
  }, [props.open, safeIdx])

  if (!props.open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/20 p-4 pt-20 dark:bg-black/45 sm:pt-24"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'commandHint')}
        className="surface-modal animate-modal w-full max-w-lg overflow-hidden rounded-[10px] border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // The arrow keys move through the list, so focus stays in the input.
          if (e.key === 'Tab') e.preventDefault()
          if (e.key === 'Escape' && isComposing(e.nativeEvent)) {
            e.stopPropagation()
          }
        }}
      >
        <div
          className="flex items-center gap-2.5 border-b px-4 py-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(e) => {
              if (isComposing(e.nativeEvent)) return
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIndex((i) => Math.min(filtered.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter' && filtered[safeIdx]) {
                e.preventDefault()
                filtered[safeIdx]!.run()
                props.onClose()
              }
            }}
            placeholder={t(props.lang, 'commandPlaceholder')}
            className="flex-1 bg-transparent text-[13px] outline-none"
          />
        </div>
        <div className="max-h-[344px] overflow-y-auto p-1">
          {filtered.length === 0 ? (
            <div className="py-8 text-center" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noSearchMatch')}
            </div>
          ) : (
            filtered.map((it, i) => {
              const selected = i === safeIdx
              return (
                <button
                  key={`${it.hint ?? ''}/${it.label}`}
                  ref={(el) => {
                    itemRefs.current[i] = el
                  }}
                  type="button"
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => {
                    it.run()
                    props.onClose()
                  }}
                  className={`flex h-7 w-full items-center gap-3 rounded-md px-3 text-left ${
                    selected ? 'bg-[var(--accent)] text-white' : ''
                  }`}
                >
                  <span className="truncate">{it.label}</span>
                  {(it.hint || it.kbd) && (
                    <span
                      className={`ml-auto shrink-0 text-[11px] ${selected ? '' : 'text-[var(--text-muted)]'}`}
                    >
                      {it.hint || it.kbd}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
