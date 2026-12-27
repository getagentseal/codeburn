import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

import { useEscape } from '../../hooks/useEscape'

const EDGE = 8
const OFFSET = 6
const FOCUSABLE = ':is(button, input):not(:disabled, [tabindex="-1"])'

/** A menu under its button, drawn over the page. The focus moves into it and
 *  goes back to the button; Escape, a click beside it and tabbing out close it. */
export function Popover({ anchor, label, onClose, children }: {
  anchor: RefObject<HTMLElement | null>
  label: string
  onClose: () => void
  children: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const button = anchor.current
    const menu = box.current
    if (!button || !menu) return
    const place = () => {
      const rect = button.getBoundingClientRect()
      menu.style.top = `${rect.bottom + OFFSET}px`
      menu.style.maxHeight = `${Math.max(120, window.innerHeight - rect.bottom - OFFSET - EDGE)}px`
      const edge = window.innerWidth - EDGE
      const left = rect.left + menu.offsetWidth <= edge ? rect.left : Math.min(rect.right, edge) - menu.offsetWidth
      menu.style.left = `${Math.max(EDGE, left)}px`
    }
    place()
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    watch?.observe(menu)
    // The button moves when the bar gets another width.
    const bar = button.closest('.cb-bar')
    if (bar) watch?.observe(bar)
    window.addEventListener('resize', place)
    return () => {
      watch?.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [anchor])

  useEffect(() => {
    const button = anchor.current
    const menu = box.current
    const first = menu?.querySelector<HTMLElement>('[data-autofocus]') ?? menu?.querySelector<HTMLElement>(FOCUSABLE)
    first?.focus()
    // Only when the menu had it: a click elsewhere has already moved the focus.
    return () => { if (!document.activeElement || document.activeElement === document.body || menu?.contains(document.activeElement)) button?.focus() }
  }, [anchor])

  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target as Node
      if (!box.current?.contains(target) && !anchor.current?.contains(target)) onClose()
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [anchor, onClose])

  useEscape(true, onClose)

  // The menu stands at the end of the document. For Tab it stands behind its button,
  // which has the focus again once the menu is closed.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)]
    if (event.target !== (event.shiftKey ? stops[0] : stops[stops.length - 1])) return
    if (event.shiftKey) event.preventDefault()
    onClose()
  }

  return createPortal(
    <div className="cb">
      <div ref={box} className="cb-menu float" role="dialog" aria-label={label} onKeyDown={onKeyDown}>{children}</div>
    </div>,
    document.body,
  )
}
