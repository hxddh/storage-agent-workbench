/** Modal shell: backdrop, title, focus trap, focus return, and Esc for the topmost dialog only. */

import { X } from 'lucide-react'
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { serverText } from '../api'
import { isComposing } from '../platform'

const stack: symbol[] = []
/** A button that is disabled while it works loses the focus before its dialog opens. */
let lastFocused: HTMLElement | null = null
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    lastFocused = e.target as HTMLElement
  })
}
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]'

export function Dialog(props: {
  title: ReactNode
  label: string
  subtitle?: ReactNode
  width?: string
  /** False while a write is running: the outcome must not be hidden. */
  closable?: boolean
  footer?: ReactNode
  testId?: string
  onClose: () => void
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closable = props.closable !== false
  const live = useRef({ close: props.onClose, closable })
  const self = useRef<symbol | null>(null)
  live.current = { close: props.onClose, closable }

  useLayoutEffect(() => {
    const me = Symbol('dialog')
    self.current = me
    stack.push(me)
    const active = document.activeElement as HTMLElement | null
    const before = active && active !== document.body ? active : lastFocused
    const panel = panelRef.current!
    if (!panel.contains(document.activeElement)) {
      const wanted = panel.querySelector<HTMLElement>('[data-autofocus]')
      ;(wanted ?? panel).focus()
    }
    const onKey = (e: KeyboardEvent) => {
      if (stack.at(-1) !== me) return
      if (e.key === 'Escape') {
        if (isComposing(e)) return
        e.preventDefault()
        e.stopPropagation()
        if (live.current.closable) live.current.close()
        return
      }
      if (e.key !== 'Tab') return
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      )
      const first = items[0]
      const last = items.at(-1)
      const active = document.activeElement
      if (!first || !last) {
        e.preventDefault()
      } else if (!panel.contains(active) || active === panel) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      } else if (e.shiftKey && active === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    // Capture phase, so the views underneath never see Esc meant for the dialog.
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      stack.splice(stack.indexOf(me), 1)
      before?.focus()
      if (document.activeElement === before) return
      // It may still be disabled until the view hears the answer.
      setTimeout(() => {
        if (document.activeElement === document.body) before?.focus()
      }, 50)
    }
  }, [])

  // The answers can come after the dialog, which opens at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: what it holds can be new.
  useEffect(() => {
    const at = document.activeElement
    if (stack.at(-1) !== self.current || (at !== panelRef.current && at !== document.body)) return
    panelRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [props.children, props.footer])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 dark:bg-black/45"
      onClick={(e) => {
        // The second click of a double click was meant for what the dialog came up over.
        if (closable && e.detail < 2) props.onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        tabIndex={-1}
        data-testid={props.testId}
        className={`surface-modal animate-modal flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl border outline-none ${props.width ?? 'max-w-xl'}`}
        style={{ borderColor: 'var(--border-subtle)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 items-center justify-between gap-3 border-b px-5 py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-base font-semibold ">{props.title}</div>
            {props.subtitle && (
              <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {props.subtitle}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={!closable}
            onClick={props.onClose}
            className="btn-ghost rounded-lg p-1.5 disabled:opacity-40"
            aria-label={serverText('Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {props.children}
        {props.footer && (
          <div
            className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-5 py-3.5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {props.footer}
          </div>
        )}
      </div>
    </div>
  )
}
