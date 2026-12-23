import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'

export type TipLine = { name: string; amount: string; /** Absent where nothing is drawn in it. */ color?: string; hatched?: boolean }
export type TipText = { name: string; amount?: string; lines?: TipLine[]; note?: string }

type Shown = TipText & { at: DOMRect; mark: Element }

const EDGE = 8
const OFFSET = 10

// Outside React's tree on purpose: pointing at a mark must not draw the page again.
let shown: Shown | null = null
const listeners = new Set<() => void>()
const set = (next: Shown | null) => {
  shown = next
  for (const listener of [...listeners]) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const hideTip = () => { if (shown) set(null) }

// The keyboard scrolls the page to the mark it lands on, which must not close that mark's tip.
const onScroll = () => {
  const at = shown?.mark === document.activeElement ? shown?.mark.getBoundingClientRect() : undefined
  if (shown && at && at.bottom > 0 && at.top < window.innerHeight) set({ ...shown, at })
  else hideTip()
}

/** What a mark needs to show `text` under the pointer and with the keyboard. */
export function tipOn(text: () => TipText) {
  const show = (event: { currentTarget: Element }) => set({ ...text(), at: event.currentTarget.getBoundingClientRect(), mark: event.currentTarget })
  return { onPointerEnter: show, onFocus: show, onPointerLeave: hideTip, onBlur: hideTip }
}

/** Draws the tip of the mark that is pointed at. Marks say the same in their own label. */
export function TipLayer() {
  const tip = useSyncExternalStore(subscribe, () => shown)
  useLayoutEffect(() => { if (shown && !shown.mark.isConnected) hideTip() })
  const box = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = box.current
    if (!tip || !element) return
    const right = tip.at.right + OFFSET
    const left = right + element.offsetWidth > window.innerWidth - EDGE ? tip.at.left - OFFSET - element.offsetWidth : right
    const top = Math.min(tip.at.top + OFFSET, window.innerHeight - EDGE - element.offsetHeight)
    element.style.transform = `translate(${Math.max(EDGE, left)}px, ${Math.max(EDGE, top)}px)`
  }, [tip])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') hideTip() }
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKey)
      hideTip()
    }
  }, [])

  return createPortal(
    <div className="cb" aria-hidden="true">
      <div ref={box} className={tip ? 'cb-tip float on' : 'cb-tip float'}>
        {tip && <>
          <b><span>{tip.name}</span><span>{tip.amount}</span></b>
          {tip.lines?.map((line, i) => (
            <p key={i} className={line.color ? undefined : 'plain'}>{line.color && <i className={line.hatched ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': line.color }} />}<span>{line.name}</span><span>{line.amount}</span></p>
          ))}
          {tip.note && <small>{tip.note}</small>}
        </>}
      </div>
    </div>,
    document.body,
  )
}

/** Keeps a chart one stop for Tab when an answer brings other marks, and closes the
 *  tip of a mark that is gone. */
export function useMarks(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (shown && !shown.mark.isConnected) hideTip()
    const marks = [...ref.current?.querySelectorAll<HTMLElement>('[data-mark]') ?? []]
    const stops = marks.filter(mark => mark.tabIndex === 0)
    const stop = stops.find(mark => mark === document.activeElement) ?? stops[0] ?? marks[0]
    if (stops.length !== 1) for (const mark of marks) mark.tabIndex = mark === stop ? 0 : -1
  })
}

/** The marks of a chart are one stop for Tab, and the arrows walk over them. The
 *  first mark starts with tabIndex 0, the others with -1. `across` marks make a row. */
export function walkMarks(event: KeyboardEvent<HTMLElement>, across = 0): void {
  const marks = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-mark]')]
  const from = marks.indexOf(document.activeElement as HTMLElement)
  if (from < 0) return
  const step: Record<string, number> = {
    ArrowRight: from + 1, ArrowLeft: from - 1, ArrowDown: from + (across || 1), ArrowUp: from - (across || 1), Home: 0, End: marks.length - 1,
  }
  const to = marks[step[event.key]]
  if (!(event.key in step)) return
  event.preventDefault()
  if (!to) return
  marks[from].tabIndex = -1
  to.tabIndex = 0
  to.focus()
}
