/**
 * A view that stays as it was while another one is shown: its scroll position, filters, results and
 * drafts. It is made when it is first opened, and does not follow the app while it is hidden, so a
 * hidden view never reads anything for a place that nobody looks at in it.
 */
import { createContext, type ReactNode, useContext, useRef } from 'react'

const Shown = createContext(true)
/** False while the view around it is hidden. Window-wide shortcuts must not reach it then. */
export const useShown = () => useContext(Shown)

export function Kept(props: { active: boolean; className?: string; children: ReactNode }) {
  const outer = useShown()
  const last = useRef<ReactNode>(null)
  if (props.active) last.current = props.children
  if (last.current === null) return null
  return (
    <Shown.Provider value={outer && props.active}>
      <div hidden={!props.active} className={props.className}>
        {last.current}
      </div>
    </Shown.Provider>
  )
}
