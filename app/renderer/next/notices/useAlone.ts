import { useLayoutEffect, type RefObject } from 'react'

/** A dialog over the whole window. Nothing behind it can be reached, the focus
 *  moves into it and goes back where it came from. */
export function useAlone(box: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const before = document.activeElement
    const behind = document.querySelector('.win')
    behind?.setAttribute('inert', '')
    box.current?.focus()
    // The app's own shortcuts would turn the page behind it.
    const onKey = (event: KeyboardEvent) => { if (event.metaKey || event.ctrlKey || event.altKey) event.stopPropagation() }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      behind?.removeAttribute('inert')
      if (before instanceof HTMLElement && before.isConnected) before.focus()
    }
  }, [box])
}
