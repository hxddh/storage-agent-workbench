/** Unsaved drafts anywhere in the app. Leaving their object or bucket asks first. Another view does not: they are kept. */
import { useEffect, useRef } from 'react'

/** Each dirty editor, with how to drop its edits. */
const dirty = new Map<string, () => void>()
let ask: () => Promise<boolean> = async () => true

let uploads = 0
let told = () => {}
/** What would be lost if the page closed now. */
export const heldBy = (): 'work' | 'drafts' | null =>
  uploads > 0 ? 'work' : dirty.size > 0 ? 'drafts' : null
/** Calls `listen` whenever that may have changed. Returns how to stop. */
export function onHeld(listen: () => void): () => void {
  told = listen
  return () => {
    told = () => {}
  }
}
/** Closing the page during `work` would cut it off, so the browser asks first. */
export async function holdPage<T>(work: () => Promise<T>): Promise<T> {
  uploads += 1
  told()
  try {
    return await work()
  } finally {
    uploads -= 1
    told()
  }
}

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
    told()
    return () => {
      dirty.delete(id)
      told()
    }
  }, [id, isDirty])
}

export const hasDrafts = (scope?: string) => (scope ? dirty.has(scope) : dirty.size > 0)

let prompting = false

/** Runs `go` now, or after the person agrees to drop their unsaved edits. Else `stay` runs. */
export function guard(go: () => void, stay?: () => void, scope?: string): void {
  const keys = scope ? (dirty.has(scope) ? [scope] : []) : [...dirty.keys()]
  if (keys.length === 0) {
    go()
    return
  }
  if (prompting) {
    stay?.()
    return
  }
  prompting = true
  void ask()
    .then((ok) => {
      prompting = false
      if (!ok) return stay?.()
      // The view may stay on screen, so the edits have to go too, not only the warning about them.
      for (const k of keys) {
        dirty.get(k)?.()
        dirty.delete(k)
      }
      told()
      go()
    })
    .catch(() => {
      prompting = false
      stay?.()
    })
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (dirty.size > 0 || uploads > 0) e.preventDefault()
  })
}
