import { Search, Sparkles } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type Lang, t } from '../i18n'
import { mod } from '../platform'
import type { ActiveTab, BucketInfo, ConnectionSummary } from '../types'

// Raycast-Grade Unified Command + URI + Presigned URL X-Ray + AI Intent Bar (Cmd/Ctrl+K)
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

  useEffect(() => {
    if (props.open) {
      setQuery('')
      setActiveIndex(0)
    }
  }, [props.open])

  const zh = props.lang === 'zh'
  const raw = query.trim()
  const q = raw.toLowerCase()

  const items: Array<{
    id: string
    label: string
    hint?: string
    kbd?: string
    group: string
    accent?: boolean
    run: () => void
  }> = [
    {
      id: 'tab-home',
      label: zh ? '首页：目标与所有桶' : 'Home: Goals and All Buckets',
      kbd: mod('1'),
      group: zh ? '视图' : 'Views',
      run: () => props.onSelectTab('home'),
    },
    {
      id: 'tab-objects',
      label: zh ? '文件浏览 (Files)' : 'Switch to Files',
      kbd: mod('2'),
      group: zh ? '视图' : 'Views',
      run: () => props.onSelectTab('objects'),
    },
    {
      id: 'tab-analytics',
      label: zh ? '洞察：空间与成本热图' : 'Insights: Space & Cost Treemap',
      kbd: mod('3'),
      group: zh ? '视图' : 'Views',
      run: () => {
        props.onOpenInsightsMode('space')
      },
    },
    {
      id: 'tab-lakehouse',
      label: zh
        ? '洞察：云端数据湖透视 (Delta / Iceberg / Lance)'
        : 'Insights: Cloud Lakehouse (Delta / Iceberg / Lance)',
      group: zh ? '视图' : 'Views',
      run: () => {
        props.onOpenInsightsMode('lakehouse')
      },
    },
    {
      id: 'tab-gov',
      label: zh ? '治理：安全与成本体检' : 'Guard: Security & Cost Audit',
      kbd: mod('4'),
      group: zh ? '视图' : 'Views',
      run: () => props.onSelectTab('governance'),
    },
    {
      id: 'tab-undelete',
      label: zh ? '诊断工具：误删恢复 (Time-Travel Undelete)' : 'Diagnostics: Time-Travel Undelete',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onOpenGovTool('undelete')
      },
    },
    {
      id: 'tab-cors',
      label: zh ? '测试网页能否访问（跨域）' : 'Test whether a web page gets in (CORS)',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onOpenGovTool('cors')
      },
    },
    {
      id: 'tab-xray',
      label: zh ? '检查临时链接' : 'Check a temporary link',
      group: zh ? '诊断' : 'Tools',
      run: () => {
        props.onOpenGovTool('xray')
      },
    },
    {
      id: 'act-connect',
      label: zh
        ? '连接云存储 (AWS / OSS / COS / R2 / MinIO)'
        : 'Connect Cloud Storage (AWS / OSS / COS / R2 / MinIO)',
      kbd: mod('N'),
      group: zh ? '操作' : 'Actions',
      run: props.onOpenConnect,
    },
    {
      id: 'act-model',
      label: zh
        ? '配置 Agent 模型 (DeepSeek / Qwen / Claude / Ollama)'
        : 'Configure Agent Model (DeepSeek / Qwen / Claude / Ollama)',
      kbd: mod(','),
      group: zh ? '操作' : 'Actions',
      run: props.onOpenModel,
    },
    {
      id: 'act-changes',
      label: zh ? '变更记录' : 'Changes',
      group: zh ? '操作' : 'Actions',
      run: props.onOpenChanges,
    },
    {
      id: 'act-agent',
      label: zh ? '展开 / 收起 Agent 面板' : 'Toggle Agent Panel',
      kbd: mod('L'),
      group: zh ? '操作' : 'Actions',
      run: props.onToggleCopilot,
    },
    {
      id: 'act-sidebar',
      label: zh ? '展开 / 收起左侧边栏' : 'Toggle Left Sidebar',
      kbd: mod('B'),
      group: zh ? '操作' : 'Actions',
      run: props.onToggleSidebar,
    },
    {
      id: 'act-theme',
      label: zh ? '切换深色 / 浅色外观' : 'Toggle Dark / Light Theme',
      group: zh ? '操作' : 'Actions',
      run: props.onToggleTheme,
    },
    {
      id: 'act-theme-system',
      label: zh ? '外观跟随系统' : 'Follow the System Appearance',
      group: zh ? '操作' : 'Actions',
      run: props.onFollowSystem,
    },
  ]
  for (const c of props.connections) {
    for (const b of props.bucketsByConn[c.id] || []) {
      items.push({
        id: `bk-${c.id}-${b.name}`,
        label: `${c.name} / ${b.name}`,
        group: zh ? '存储桶' : 'Buckets',
        run: () => props.onSelectBucket(c.id, b.name),
      })
    }
  }

  // Smart intent items when the user pastes a storage URI, presigned URL, or types natural language
  const smartItems: typeof items = []
  if (/^(s3|oss|cos):\/\/.+/i.test(raw) && props.onJumpUri) {
    smartItems.push({
      id: 'smart-uri',
      label: `${t(props.lang, 'openUriAction')}：${raw}`,
      group: 'URI',
      accent: true,
      run: () => props.onJumpUri?.(raw),
    })
  }
  if (
    /^https?:\/\/.+/i.test(raw) &&
    /(x-amz-|signature=|ossaccesskeyid=|q-signature=|expires=)/i.test(raw)
  ) {
    smartItems.push({
      id: 'smart-xray',
      label: t(props.lang, 'xrayUrlAction'),
      hint: raw.slice(0, 48),
      group: 'X-Ray',
      accent: true,
      run: () => {
        props.onOpenGovTool('xray', raw)
      },
    })
  }

  const matchedStatic = q
    ? items.filter((it) => it.label.toLowerCase().includes(q) || it.group.toLowerCase().includes(q))
    : items

  const askAiItem: typeof items =
    raw.length >= 2 && props.onAskCopilot
      ? [
          {
            id: 'smart-ai',
            label: `${t(props.lang, 'askAiIntent')}：「${raw}」`,
            group: 'Agent',
            accent: true,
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
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 p-4 pt-20 dark:bg-black/45 sm:pt-24"
      onClick={props.onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(props.lang, 'commandHint')}
        className="surface-modal animate-modal w-full max-w-lg overflow-hidden rounded-2xl border"
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // The arrow keys move through the list, so focus stays in the input.
          if (e.key === 'Tab') e.preventDefault()
        }}
      >
        <div
          className="flex items-center gap-2.5 border-b px-4 py-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {matchedStatic.length === 0 && raw.length >= 2 ? (
            <Sparkles className="h-4 w-4 text-[var(--accent-text)]" />
          ) : (
            <Search className="h-4 w-4 text-[var(--accent-text)]" />
          )}
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
          <kbd
            className="rounded-md border px-1.5 py-0.5 font-mono-num text-[11px]"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            ESC
          </kbd>
        </div>
        <div className="max-h-80 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {t(props.lang, 'noSearchMatch')}
            </div>
          ) : (
            filtered.map((it, i) => {
              const selected = i === safeIdx
              return (
                <button
                  key={it.id}
                  ref={(el) => {
                    itemRefs.current[i] = el
                  }}
                  type="button"
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => {
                    it.run()
                    props.onClose()
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition ${
                    selected
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'hover:bg-[var(--accent-soft)]'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {it.accent && (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
                    )}
                    <span className="truncate font-medium">{it.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {it.kbd && (
                      <kbd
                        className="rounded-md border px-1.5 py-0.5 font-mono-num text-[11px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-canvas)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {it.kbd}
                      </kbd>
                    )}
                    <span
                      className={`rounded-md px-1.5 py-0.5 font-mono-num text-[11px] ${
                        it.accent
                          ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                          : ''
                      }`}
                      style={
                        it.accent
                          ? undefined
                          : { backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }
                      }
                    >
                      {it.group}
                    </span>
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
