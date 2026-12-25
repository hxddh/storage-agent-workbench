import { useEffect, useState } from 'react'

export interface CommandAction {
  id: string
  group: string
  label: string
  hint?: string
  run: () => void
}

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  actions: CommandAction[]
}

/** Global Cmd+K / Ctrl+K keyboard Command Palette. */
export function CommandPalette({ open, onClose, actions }: CommandPaletteProps) {
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const q = query.trim().toLowerCase()
  const filtered = q
    ? actions.filter(
        (a) =>
          a.label.toLowerCase().includes(q) ||
          a.group.toLowerCase().includes(q) ||
          (a.hint ?? '').toLowerCase().includes(q),
      )
    : actions

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(2, 6, 23, 0.72)',
        zIndex: 999,
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'flex-start',
        paddingTop: 90,
      }}
    >
      <dialog
        open
        aria-label="Command Palette"
        className="card"
        style={{
          position: 'static',
          margin: 0,
          width: 560,
          maxWidth: '92vw',
          padding: 14,
          boxShadow: '0 24px 64px rgba(0,0,0,0.55)',
        }}
      >
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <input
            className="input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Type a command, tab, session, account, or action… (Esc to close)"
            style={{ flex: 1 }}
          />
          <button type="button" className="btn secondary" onClick={onClose}>
            Esc
          </button>
        </div>
        <div
          style={{
            maxHeight: 360,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {filtered.length === 0 && (
            <div className="muted" style={{ padding: 12, textAlign: 'center' }}>
              No matching commands.
            </div>
          )}
          {filtered.slice(0, 24).map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                onClose()
                a.run()
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '8px 10px',
                borderRadius: 6,
                border: '1px solid #1e293b',
                background: '#0f172a',
                color: '#e2e8f0',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <span>
                <span className="badge" style={{ marginRight: 8 }}>
                  {a.group}
                </span>
                {a.label}
              </span>
              {a.hint && (
                <span className="muted" style={{ fontSize: 11 }}>
                  {a.hint}
                </span>
              )}
            </button>
          ))}
        </div>
      </dialog>
    </div>
  )
}
