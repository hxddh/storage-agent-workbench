/** What differs between macOS, Windows and Linux in the workbench. */
import type { Lang } from './i18n'

const platform = typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent
export const IS_MAC = /Mac|iPhone|iPad/i.test(platform)
const IS_WINDOWS = /Win/i.test(platform)

/** A shortcut as it is written on this system: `mod('K')` is "⌘K" on a Mac and "Ctrl+K" elsewhere. */
export const mod = (key: string) => (IS_MAC ? `⌘${key}` : `Ctrl+${key === '↵' ? 'Enter' : key}`)

/** The label for showing a saved file in the file manager. */
export function revealLabel(lang: Lang): string {
  if (IS_MAC) return lang === 'zh' ? '在访达中显示' : 'Show in Finder'
  if (IS_WINDOWS) return lang === 'zh' ? '在资源管理器中显示' : 'Show in Explorer'
  return lang === 'zh' ? '在文件夹中显示' : 'Show in folder'
}

export const uriSchemeOf = (provider?: string) =>
  provider === 'oss' || provider === 'cos' ? provider : 's3'

/**
 * Whether a key belongs to an input method, such as the Enter that takes a Chinese word. WebKit, and
 * so the Mac app, sends that one after the composition has ended, with this key code.
 */
export const isComposing = (e: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) =>
  e.isComposing || e.keyCode === 229

/** Whether keys go into a text here. A checkbox has the focus too, but takes only the space bar. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement) return !/^(checkbox|radio|button)$/.test(target.type)
  return /^(TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable
}
