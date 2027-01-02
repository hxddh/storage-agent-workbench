/**
 * The one place where the page and the desktop shell (apps/desktop/src-tauri) talk. In a browser
 * every function here does nothing.
 *
 * Page to shell, as commands: `set_language`, `set_menu_state`, `set_progress`, `set_badge`,
 * `notify`, `zoom_page`, `quit_asked`, `quit_now`. The window title follows `document.title`.
 *
 * Shell to page, as window events:
 * - `sagent:menu`: a menu item was chosen, `detail` is its `MenuAction`
 * - `sagent:zoom`: `detail` is the new zoom of the page
 * - `sagent:quit`: a change is running or edits are not saved, so ask whether to quit (components/QuitDialog.tsx)
 *
 * On <html>: `desktop` in the app, `mac` on a Mac (browser too), `window-inactive` while another
 * window is in front, and `--desktop-zoom`, by which lengths that belong to the window, like the
 * room for its three buttons, must be divided.
 */
import { serverText } from './api'
import { CHANGE_EVENT, type ChangeEventDetail } from './changes'
import type { Lang } from './i18n'
import { IS_MAC, isTyping } from './platform'
import type { TransferJob } from './types'

/** The menu items the page carries out. The ids are those of src-tauri/src/menu.rs. */
export type MenuAction =
  | 'settings'
  | 'check-updates'
  | 'connect'
  | 'new-folder'
  | 'upload'
  | 'download'
  | 'delete'
  | 'select-all'
  | 'find'
  | 'tab:home'
  | 'tab:objects'
  | 'tab:insights'
  | 'tab:governance'
  | 'sidebar'
  | 'inspector'
  | 'agent'
  | 'refresh'
  | 'back'
  | 'forward'
  | 'up'
  | 'palette'

export interface MenuState {
  /** What does something now. Every other item above is grey, except `select-all`. */
  enabled: MenuAction[]
  /** Open panels: the menu offers to hide these and to show the others. */
  open?: Array<'sidebar' | 'inspector' | 'agent'>
}

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
const invoke: Invoke | undefined =
  typeof window === 'undefined'
    ? undefined
    : (window as unknown as { __TAURI_INTERNALS__?: { invoke?: Invoke } }).__TAURI_INTERNALS__
        ?.invoke

async function tell(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  try {
    return await invoke?.(cmd, args)
  } catch {
    // The start screen of another version, or a closing window.
    return undefined
  }
}

/** Sends only what is new, because views call these on every render. */
function teller(cmd: string) {
  let last = ''
  return (args: Record<string, unknown>) => {
    const now = JSON.stringify(args)
    if (now === last) return
    last = now
    void tell(cmd, args)
  }
}

const sendMenu = teller('set_menu_state')
/** In a text field these keys edit the text. */
const NOT_WHILE_TYPING: MenuAction[] = ['delete', 'up', 'back', 'forward']
let wanted: MenuState | null = null
function showMenu() {
  if (!wanted) return
  const typing = isTyping(document.activeElement)
  // The key for deleting files does nothing in the panels beside the list, so neither does the menu.
  const beside = document.activeElement?.closest(
    '[data-inspector-panel], [data-agent-panel], aside',
  )
  const enabled = wanted.enabled.filter(
    (id) => !(typing && NOT_WHILE_TYPING.includes(id)) && !(beside && id === 'delete'),
  )
  sendMenu({ menu: { enabled, open: wanted.open ?? [] } })
}

export function setMenuState(state: MenuState): void {
  wanted = state
  showMenu()
}

/** Returns the function that stops listening. */
export function onMenu(handler: (action: MenuAction) => void): () => void {
  const on = (ev: Event) => handler((ev as CustomEvent<MenuAction>).detail)
  window.addEventListener('sagent:menu', on)
  return () => window.removeEventListener('sagent:menu', on)
}

const sendLanguage = teller('set_language')
/** The language of the menu. The shell remembers it for the next start. */
export const setLanguage = (lang: Lang) => sendLanguage({ lang })

const sendProgress = teller('set_progress')
/** The bar on the Dock icon, 0 to 1. While it is there, or something is `held`, quitting asks first. */
export const setProgress = (fraction: number | null, held: string | null) =>
  sendProgress({
    fraction: fraction === null ? null : Math.round(fraction * 100) / 100,
    held: held !== null,
  })

/** How far all running transfers are together, or null when none runs. */
export function progressOf(jobs: TransferJob[]): number | null {
  const shares = jobs
    .filter((j) => j.status === 'running')
    .map((j) => (j.bytesTotal ? j.bytesDone / j.bytesTotal : j.itemsDone / (j.itemsTotal || 1)))
  return shares.length ? shares.reduce((a, b) => a + b) / shares.length : null
}

const sendBadge = teller('set_badge')
/** The number on the Dock icon: changes that wait for a person. */
export const setBadge = (n: number | null) => sendBadge({ count: n || null })

/** Shown only while the window is not in front. */
export const notify = (title: string, body: string) => void tell('notify', { title, body })

export const setTitle = (title: string) => {
  document.title = title
}

export const quitAsked = () => tell('quit_asked')
export const quitNow = () => tell('quit_now')

/** The language before the page has called `setLanguage`. */
export const savedLang = (): Lang => {
  try {
    return localStorage.getItem('sagent.lang') === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

const LONG_MS = 20_000
/** Files of one upload follow each other. A shorter gap than this does not end the work. */
const GAP_MS = 1500

/** Collects changes that run together, and gives them back once all have ended, if it took long. */
export class LongWork {
  private running = new Map<string, number>()
  private ended: ChangeEventDetail[] = []
  private since = 0

  /** Returns true when nothing runs any more. */
  see(change: ChangeEventDetail, now: number): boolean {
    const { id, status } = change
    if (!id) return false
    if (status === 'applying') {
      if (this.running.size === 0 && this.ended.length === 0) this.since = now
      this.running.set(id, now)
      return false
    }
    if (!this.running.delete(id)) return false
    this.ended.push(change)
    return this.running.size === 0
  }

  /** Call this a moment after `see` returned true. */
  take(endedAt: number): ChangeEventDetail[] {
    if (this.running.size > 0) return []
    const all = this.ended
    this.ended = []
    return endedAt - this.since >= LONG_MS ? all : []
  }
}

export function endedText(ended: ChangeEventDetail[], lang: Lang): [title: string, body: string] {
  const zh = lang === 'zh'
  const bad = ended.filter((c) => c.status !== 'applied').length
  const title = bad
    ? zh
      ? '修改已结束，有未完成的部分'
      : 'Finished, but not everything was done'
    : zh
      ? '修改已完成'
      : 'Finished'
  const count = zh ? `共 ${ended.length} 项修改` : `${ended.length} changes`
  return [title, ended.length === 1 ? serverText(ended[0]!.title ?? '') : count]
}

function watchLongWork() {
  const work = new LongWork()
  let timer = 0
  window.addEventListener(CHANGE_EVENT, (ev) => {
    const now = Date.now()
    if (!work.see((ev as CustomEvent<ChangeEventDetail>).detail, now)) return
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      const ended = work.take(now)
      if (ended.length) notify(...endedText(ended, savedLang()))
    }, GAP_MS)
  })
}

/** Call once, before the page is drawn. */
export function startDesktop(): void {
  const html = document.documentElement
  html.classList.toggle('mac', IS_MAC)
  if (!invoke) return
  html.classList.add('desktop')

  const front = (on: boolean) => html.classList.toggle('window-inactive', !on)
  front(document.hasFocus())
  window.addEventListener('focus', () => front(true))
  window.addEventListener('blur', () => front(false))

  // The browser's own menu offers Reload and Back. It stays where there is text to work with.
  window.addEventListener('contextmenu', (e) => {
    const selection = window.getSelection()
    const onSelection =
      selection && !selection.isCollapsed && selection.containsNode(e.target as Node, true)
    if (!isTyping(e.target) && !onSelection) e.preventDefault()
  })

  // Before any other listener, so that Select All in a text field or side panel never selects files.
  window.addEventListener('sagent:menu', (e) => {
    if ((e as CustomEvent<MenuAction>).detail !== 'select-all') return
    const active = document.activeElement
    const beside = active?.closest('[data-inspector-panel], [data-agent-panel], aside')
    if (!isTyping(active) && !beside) return
    e.stopImmediatePropagation()
    if (isTyping(active)) document.execCommand('selectAll')
  })
  window.addEventListener('focusin', showMenu)
  window.addEventListener('focusout', () => setTimeout(showMenu))

  const zoomed = (zoom: unknown) => {
    if (typeof zoom === 'number') html.style.setProperty('--desktop-zoom', String(zoom))
  }
  void tell('zoom_page').then(zoomed)
  window.addEventListener('sagent:zoom', (e) => zoomed((e as CustomEvent<number>).detail))
  // The menu shows ⌘=, but on many keyboards the plus sign is another key.
  window.addEventListener('keydown', (e) => {
    if (e.key !== '+' || !(IS_MAC ? e.metaKey : e.ctrlKey) || e.altKey) return
    e.preventDefault()
    void tell('zoom_page', { step: 1 })
  })

  setLanguage(savedLang())
  watchLongWork()
}
