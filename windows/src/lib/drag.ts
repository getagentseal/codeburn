import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

export type Shift = { x: number; y: number }

const swallow = (event: MouseEvent) => { event.stopPropagation(); event.preventDefault() }

/// Dragging with the pointer. Nothing moves before `slack` pixels, so a click stays a click, and
/// Escape puts the thing back.
export function useDrag<Id>(slack: number, onDrop: (id: Id, by: Shift) => void) {
  const [held, setHeld] = useState<{ id: Id; by: Shift } | null>(null)
  const drop = useRef(onDrop)
  drop.current = onDrop
  const stop = useRef(() => {})
  useEffect(() => () => stop.current(), [])

  const start = (id: Id, event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    const { currentTarget: target, pointerId, clientX, clientY } = event
    let by: Shift | null = null
    let isCancelled = false

    const move = (next: PointerEvent) => {
      const shift = { x: next.clientX - clientX, y: next.clientY - clientY }
      if (isCancelled || (!by && Math.hypot(shift.x, shift.y) < slack)) return
      if (!by) target.setPointerCapture(pointerId)
      by = shift
      setHeld({ id, by })
    }
    const release = (last: PointerEvent) => {
      stop.current()
      if (!by) return
      // Letting go is not a click on what was dragged.
      window.addEventListener('click', swallow, true)
      window.setTimeout(() => window.removeEventListener('click', swallow, true))
      setHeld(null)
      if (last.type === 'pointerup' && !isCancelled) drop.current(id, by)
    }
    const cancel = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || !by) return
      key.stopPropagation()
      isCancelled = true
      setHeld(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    window.addEventListener('keydown', cancel, true)
    stop.current = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('keydown', cancel, true)
    }
  }
  return { held, start }
}
