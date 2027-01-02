/** Asked by the desktop shell when quitting would cut off a change or lose edits. */
import { useEffect, useState } from 'react'
import { apiJson } from '../api'
import { quitAsked, quitNow, savedLang } from '../desktop'
import { heldBy } from '../dirty'
import { Dialog } from './Dialog'

export function QuitDialog() {
  const [open, setOpen] = useState(false)
  const [drafts, setDrafts] = useState(false)
  useEffect(() => {
    let ctrl: AbortController | null = null
    const ask = () => {
      ctrl?.abort()
      ctrl = null
      setOpen(true)
      // A change that runs matters more. The shell asks the engine, so look again here.
      setDrafts(false)
      if (heldBy() === 'drafts') {
        const next = new AbortController()
        ctrl = next
        void apiJson<{ changes: number }>('/api/running', { signal: next.signal })
          .then((r) => {
            if (!next.signal.aborted) setDrafts(r.changes === 0)
          })
          .catch(() => {})
      }
      void quitAsked()
    }
    window.addEventListener('sagent:quit', ask)
    return () => {
      ctrl?.abort()
      window.removeEventListener('sagent:quit', ask)
    }
  }, [])
  if (!open) return null

  const zh = savedLang() === 'zh'
  const title = drafts
    ? zh
      ? '有编辑还没保存，要退出吗？'
      : 'There are unsaved edits. Quit anyway?'
    : zh
      ? '还有修改正在进行，要退出吗？'
      : 'A change is still running. Quit anyway?'
  return (
    <Dialog
      title={title}
      label={title}
      width="max-w-md"
      testId="quit-dialog"
      onClose={() => setOpen(false)}
      footer={
        <>
          <button
            type="button"
            className="btn-ghost rounded-lg px-3 py-1.5 text-[12px]"
            onClick={() => void quitNow()}
          >
            {zh ? '仍然退出' : 'Quit Anyway'}
          </button>
          <button
            type="button"
            data-autofocus
            className="btn-primary rounded-lg px-3 py-1.5 text-[12px]"
            onClick={() => setOpen(false)}
          >
            {zh ? '不退出' : 'Cancel'}
          </button>
        </>
      }
    >
      <p className="px-5 py-4 text-[13px] leading-relaxed">
        {drafts
          ? zh
            ? '现在退出，没保存的编辑会丢失。'
            : 'Edits that are not saved are lost when you quit.'
          : zh
            ? '现在退出会让它中途停下：已经写入的部分会保留，其余的不会写入。变更记录会标明它被中断。'
            : 'Quitting now stops it halfway: what is already written stays, the rest is not written. The change history will show it as interrupted.'}
      </p>
    </Dialog>
  )
}
