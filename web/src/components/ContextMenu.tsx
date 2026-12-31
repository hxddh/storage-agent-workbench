/** The menu of a right click: arrow keys, Enter and Esc work, and it stays inside the window. */
import type { LucideIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface MenuItem {
  label: string
  icon: LucideIcon
  /** Deletes something. It is set apart from the others. */
  danger?: boolean
  disabled?: boolean
  run: () => void
}

/** Where to open it. The menu key has no pointer, so it opens at what has the focus. */
export function menuPoint(e: React.MouseEvent<HTMLElement>): { x: number; y: number } {
  if (e.clientX || e.clientY) return { x: e.clientX, y: e.clientY }
  const box = e.currentTarget.getBoundingClientRect()
  return { x: box.left + 24, y: box.bottom }
}

export function ContextMenu(props: {
  x: number
  y: number
  label: string
  items: MenuItem[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [at, setAt] = useState({ left: props.x, top: props.y })
  const close = useRef(props.onClose)
  close.current = props.onClose

  useLayoutEffect(() => {
    const { offsetWidth, offsetHeight } = ref.current!
    setAt({
      left: Math.max(8, Math.min(props.x, window.innerWidth - offsetWidth - 8)),
      top: Math.max(8, Math.min(props.y, window.innerHeight - offsetHeight - 8)),
    })
  }, [props.x, props.y])

  useEffect(() => {
    const menu = ref.current!
    const before = document.activeElement as HTMLElement | null
    menu.focus()
    const away = (e: Event) => {
      if (!menu.contains(e.target as Node)) close.current()
    }
    const leave = () => close.current()
    const onKey = (e: KeyboardEvent) => {
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
      const here = items.indexOf(document.activeElement as HTMLButtonElement)
      const to = {
        ArrowDown: (here + 1) % items.length,
        ArrowUp: here <= 0 ? items.length - 1 : here - 1,
        Home: 0,
        End: items.length - 1,
      }[e.key]
      if (to !== undefined) items[to]?.focus()
      else if (e.key === 'Escape' || e.key === 'Tab') close.current()
      // Enter and Space press the button, but are not for the view underneath.
      else if (e.key === 'Enter' || e.key === ' ') return e.stopPropagation()
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('wheel', away, { capture: true, passive: true })
    window.addEventListener('blur', leave)
    window.addEventListener('resize', leave)
    // Capture phase, so the view underneath never sees a key that is meant for the menu.
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', away, true)
      window.removeEventListener('wheel', away, true)
      window.removeEventListener('blur', leave)
      window.removeEventListener('resize', leave)
      window.removeEventListener('keydown', onKey, true)
      if (document.activeElement === document.body || menu.contains(document.activeElement)) {
        before?.focus()
      }
    }
  }, [])

  return (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      aria-label={props.label}
      style={at}
      onContextMenu={(e) => e.preventDefault()}
      className="surface-glass fixed z-50 min-w-48 overflow-hidden rounded-xl p-1 text-xs outline-none"
    >
      {props.items.map((item) => (
        <div key={item.label}>
          {item.danger && (
            <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
          )}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onMouseEnter={(e) => e.currentTarget.focus()}
            onClick={() => {
              props.onClose()
              item.run()
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left outline-none disabled:opacity-45 ${
              item.danger
                ? 'font-medium text-rose-600 focus:bg-rose-500/10 dark:text-rose-400'
                : 'focus:bg-[var(--bg-hover)]'
            }`}
          >
            <item.icon className="h-3.5 w-3.5 shrink-0 opacity-75" />
            {item.label}
          </button>
        </div>
      ))}
    </div>
  )
}
