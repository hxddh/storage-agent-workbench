/** The menu of a right click or of a button: arrow keys, Enter and Esc work, and it stays inside the window. */
import { ChevronRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface MenuItem {
  label: string
  /** Its shortcut. */
  hint?: string
  title?: string
  /** A line above it. */
  sep?: boolean
  disabled?: boolean
  /** Opens beside it. */
  items?: MenuItem[]
  run?: () => void
}

/** Where to open it. The menu key has no pointer, so it opens at what has the focus. */
export function menuPoint(e: React.MouseEvent<HTMLElement>): { x: number; y: number } {
  if (e.clientX || e.clientY) return { x: e.clientX, y: e.clientY }
  const box = e.currentTarget.getBoundingClientRect()
  return { x: box.left + 24, y: box.bottom }
}

function Submenu(props: { label: string; flipLeft: boolean; children: React.ReactNode }) {
  const subRef = useRef<HTMLDivElement | null>(null)
  const [offsetY, setOffsetY] = useState(-5)
  useLayoutEffect(() => {
    const el = subRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const overflow = rect.bottom - (window.innerHeight - 8)
    if (overflow > 0) setOffsetY((cur) => cur - overflow)
  }, [])
  return (
    <div
      ref={subRef}
      role="menu"
      data-submenu
      aria-label={props.label}
      style={{ top: offsetY }}
      className={`surface-float absolute z-10 max-h-[calc(100vh-16px)] min-w-40 overflow-y-auto rounded-lg p-[5px] ${
        props.flipLeft ? 'right-full' : 'left-full'
      }`}
    >
      {props.children}
    </div>
  )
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
  const [open, setOpen] = useState<string | null>(null)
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
      const focused = document.activeElement as HTMLElement | null
      const inner = focused?.closest<HTMLElement>('[data-submenu]')
      const level = inner ?? menu
      const items = [
        ...level.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])'),
      ].filter((b) => b.closest('[data-submenu]') === (inner ?? null))
      const here = items.indexOf(focused as HTMLButtonElement)
      if (e.key === 'ArrowRight' && focused?.getAttribute('aria-haspopup')) {
        setOpen(focused.textContent)
        setTimeout(() =>
          focused.parentElement?.querySelector<HTMLElement>('[data-submenu] button')?.focus(),
        )
      } else if (e.key === 'ArrowLeft' && inner) {
        inner.parentElement?.querySelector('button')?.focus()
        setOpen(null)
      }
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

  const entry = (item: MenuItem) => (
    <div key={item.label} className="relative">
      {item.sep && (
        <div className="mx-2.5 my-[5px] border-t" style={{ borderColor: 'var(--border-subtle)' }} />
      )}
      <button
        type="button"
        role="menuitem"
        title={item.title}
        disabled={item.disabled}
        aria-haspopup={item.items ? 'menu' : undefined}
        aria-expanded={item.items ? open === item.label : undefined}
        onMouseEnter={(e) => {
          e.currentTarget.focus()
          if (!e.currentTarget.closest('[data-submenu]')) setOpen(item.items ? item.label : null)
        }}
        onClick={() => {
          if (item.items) return setOpen(item.label)
          props.onClose()
          item.run?.()
        }}
        className={`flex h-6 w-full items-center justify-between gap-6 rounded-md px-2.5 text-left whitespace-nowrap outline-none focus:bg-[var(--accent)] focus:text-white disabled:opacity-40 ${
          open === item.label ? 'bg-[var(--bg-selected)]' : ''
        }`}
      >
        {item.label}
        {item.items ? (
          <ChevronRight className="h-3 w-3 opacity-60" />
        ) : (
          item.hint && <span className="opacity-60">{item.hint}</span>
        )}
      </button>
      {item.items && open === item.label && (
        <Submenu label={item.label} flipLeft={at.left + 480 > window.innerWidth}>
          {item.items.map(entry)}
        </Submenu>
      )}
    </div>
  )

  return (
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      aria-label={props.label}
      style={at}
      onContextMenu={(e) => e.preventDefault()}
      className="surface-float fixed z-50 min-w-52 rounded-lg p-[5px] outline-none select-none"
    >
      {props.items.map(entry)}
    </div>
  )
}
