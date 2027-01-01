/** The edges that every page shares: the toolbar on top and the status line at the bottom. */
import { ArrowDownUp, ChevronLeft, ChevronRight, PanelLeft } from 'lucide-react'
import { createContext, type ReactNode, useContext } from 'react'
import { formatBytes, type Lang, t } from '../i18n'
import { mod } from '../platform'
import type { ActiveTab, TransferJob } from '../types'
import { BrandMark } from './BrandMark'

export interface ShellState {
  lang: Lang
  sidebarOpen: boolean
  /** The window buttons of a Mac lie over the toolbar. */
  besideWindowButtons: boolean
  tab: ActiveTab
  canBack: boolean
  canForward: boolean
  agentOpen: boolean
  /** A model is set up. Without one nothing offers to ask it. */
  canAsk: boolean
  jobs: TransferJob[]
  onTab: (tab: ActiveTab) => void
  onGo: (by: -1 | 1) => void
  onSidebar: () => void
  onAgent: () => void
  onTransfers: () => void
}

const Shell = createContext<ShellState | null>(null)
export const ShellProvider = Shell.Provider
export function useShell(): ShellState {
  const shell = useContext(Shell)
  if (!shell) throw new Error('A page needs a ShellProvider')
  return shell
}

const BUCKET_TABS: ActiveTab[] = ['objects', 'insights', 'governance']

export function Toolbar(props: {
  title: ReactNode
  /** Buttons for what the page shows. */
  children?: ReactNode
  /** The pages of one bucket. The first page is about all of them. */
  tabs?: boolean
}) {
  const s = useShell()
  const step = (by: -1 | 1, can: boolean, Icon: typeof ChevronLeft, label: string) => (
    <button
      type="button"
      disabled={!can}
      onClick={() => s.onGo(by)}
      title={label}
      aria-label={label}
      className="icon-btn hidden @md/bar:inline-flex"
    >
      <Icon className="h-4 w-4" />
    </button>
  )
  const zh = s.lang === 'zh'
  return (
    <header
      data-tauri-drag-region="deep"
      className="@container/bar chrome flex h-[52px] shrink-0 items-center gap-2 border-b px-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {!s.sidebarOpen && (
          <button
            type="button"
            onClick={s.onSidebar}
            title={`${t(s.lang, 'toggleSidebar')} (${mod('B')})`}
            className={`icon-btn ${s.besideWindowButtons ? 'ml-[calc(66px/var(--desktop-zoom,1))]' : ''}`}
          >
            <PanelLeft className="h-4 w-4" />
          </button>
        )}
        {step(-1, s.canBack, ChevronLeft, zh ? '后退' : 'Back')}
        {step(1, s.canForward, ChevronRight, zh ? '前进' : 'Forward')}
        <div className="ml-1 flex min-w-0 items-center">{props.title}</div>
      </div>
      {props.tabs && (
        <nav className="segmented" aria-label={zh ? '桶的页面' : 'Pages of the bucket'}>
          {BUCKET_TABS.map((tab, i) => (
            <button
              key={tab}
              type="button"
              aria-current={s.tab === tab ? 'page' : undefined}
              title={`${t(s.lang, tab)} (${mod(String(i + 2))})`}
              onClick={() => s.onTab(tab)}
              className="max-sm:!px-2"
            >
              {t(s.lang, tab)}
            </button>
          ))}
        </nav>
      )}
      <div className="flex items-center justify-end gap-1 @3xl/bar:flex-1">
        {props.children}
        <button
          type="button"
          onClick={s.onAgent}
          aria-pressed={s.agentOpen}
          title={`Agent (${mod('L')})`}
          className="icon-btn"
        >
          <BrandMark className="h-4 w-4" />
          <span className="hidden @4xl/bar:inline">{t(s.lang, 'agent')}</span>
        </button>
      </div>
    </header>
  )
}

export function StatusBar(props: { children?: ReactNode }) {
  const { lang, jobs, onTransfers } = useShell()
  const zh = lang === 'zh'
  const active = jobs.filter((j) => j.status === 'running')
  const speed = active.reduce((n, j) => n + j.speedBytesPerSec, 0)
  const done = active.reduce((n, j) => n + j.itemsDone, 0)
  const total = active.reduce((n, j) => n + j.itemsTotal, 0)
  return (
    <footer
      data-testid="status-bar"
      className="chrome flex h-7 shrink-0 items-center gap-3 border-t px-4 text-[11px] whitespace-nowrap"
      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">{props.children}</div>
      {jobs.length > 0 && (
        <button
          type="button"
          onClick={onTransfers}
          title={t(lang, 'transfers')}
          className="flex items-center gap-1.5 rounded px-1 hover:text-[var(--text-primary)]"
        >
          <ArrowDownUp className="h-3 w-3" />
          {active.length > 0
            ? [
                total > 1 ? `${done} / ${total}` : zh ? '进行中' : 'Running',
                speed > 0 && `${formatBytes(speed)}/s`,
              ]
                .filter(Boolean)
                .join(' · ')
            : `${t(lang, 'transfers')} ${jobs.length}`}
        </button>
      )}
    </footer>
  )
}
