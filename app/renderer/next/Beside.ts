import { useLayoutEffect, useRef, type RefObject } from 'react'

import { useWidth } from './charts/Columns'

/** What a list and the details of its chosen row need to stand side by side. */
const ROOM = 760

/** Whether there is room for both, `cb-beside`. Without it the details open under their row, `cb-in`. */
export function useBeside(chosen?: string | number): [box: RefObject<HTMLElement | null>, beside: boolean] {
  const box = useRef<HTMLElement>(null), width = useWidth(box), beside = width === 0 || width >= ROOM
  const last = useRef(chosen)
  useLayoutEffect(() => {
    if (last.current === chosen) return
    last.current = chosen
    // One that closes further up takes the row with it, and a chart can be far above it.
    const row = !beside && box.current!.querySelector('.cb-in')?.previousElementSibling
    if (row) row.scrollIntoView?.({ block: row.contains(document.activeElement) ? 'nearest' : 'center' })
  }, [chosen])
  return [box, beside]
}
