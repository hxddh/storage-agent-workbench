/** Unsaved drafts anywhere in the app. Leaving a view asks first while one of them is dirty. */
import { useEffect, useRef } from 'react'

/** Each dirty editor, with how to drop its edits. */
const dirty = new Map<string, () => void>()
let ask: () => Promise<boolean> = async () => true

/** The app installs its own dialog: native confirm() does not exist in every desktop web view. */
export function setDiscardPrompt(prompt: () => Promise<boolean>): void {
  ask = prompt
}

export function useDirty(id: string, isDirty: boolean, drop: () => void): void {
  const latest = useRef(drop)
  latest.current = drop
  useEffect(() => {
    if (!isDirty) return
    dirty.set(id, () => latest.current())
    return () => {
      dirty.delete(id)
    }
  }, [id, isDirty])
}

export const hasDrafts = () => dirty.size > 0

/** Runs `go` now, or after the person agrees to drop their unsaved edits. */
export function guard(go: () => void): void {
  if (dirty.size === 0) {
    go()
    return
  }
  void ask().then((ok) => {
    if (!ok) return
    // The view may stay on screen, so the edits have to go too, not only the warning about them.
    for (const drop of dirty.values()) drop()
    dirty.clear()
    go()
  })
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (dirty.size > 0) e.preventDefault()
  })
}
