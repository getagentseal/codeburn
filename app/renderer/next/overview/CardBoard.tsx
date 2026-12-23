import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as Press, type ReactNode } from 'react'

import { t } from '../../i18n'
import { motionEnabled } from '../../lib/motion'
import { Icon } from '../icons'
import { CARDS, FIRST_LAYOUT, fitBeside, isFirst, movedBeside, widthsOf, type CardId, type Layout } from './layout'

/** Under this width the cards stand below each other (system.css). */
const STACKED = 860
const START_PX = 4
/** After a card made room, the pointer has to go this far before the next one does. */
const REST_PX = 8
const EDGE_PX = 56
const SCROLL_PX = 14

type Place = { left: number; top: number }
type Drag = Place & { id: CardId; order: CardId[]; x: number; y: number; from: { x: number; y: number }; size: { width: number; height: number }; on: boolean; turned: Place | null; frame: number }

const cardName = (id: CardId) => t(`next.over.card.${id}`)

/** The cards below the figures, in the order somebody gave them. */
export function CardBoard({ cards, layout, kept, onLayout, arranging, onArranging }: {
  /** Those that have something to show, in any order. */
  cards: Array<{ id: CardId; card: ReactNode }>
  layout: Layout
  /** False when it couldn't be saved. */
  kept: boolean
  onLayout: (layout: Layout) => void
  arranging: boolean
  onArranging: (on: boolean) => void
}) {
  const board = useRef<HTMLDivElement>(null), bar = useRef<HTMLDivElement>(null)
  const slots = useRef(new Map<CardId, HTMLElement>())
  const drag = useRef<Drag | null>(null), stopDrag = useRef<(() => void) | null>(null)
  const landing = useRef<{ id: CardId; left: number; top: number } | null>(null)
  const places = useRef<{ look: string; at: Map<CardId, Place> }>({ look: '', at: new Map() })
  const focusNext = useRef<CardId | 'done' | null>(null), arranged = useRef(arranging)
  const [held, setHeld] = useState<Pick<Drag, 'id' | 'order' | 'size'> | null>(null)
  const [said, setSaid] = useState('')
  const how = useId()

  const byId = new Map(cards.map(({ id, card }) => [id, card]))
  const shown = (held?.order ?? layout.order).filter(id => byId.has(id) && !layout.hidden.includes(id))
  const widths = widthsOf(shown)
  const hidden = CARDS.filter(id => layout.hidden.includes(id) && (id !== 'computers' || byId.has(id)))

  /** The held card stays under the pointer, wherever its place in the board is now. */
  const follow = () => {
    const run = drag.current, slot = run && slots.current.get(run.id)
    if (!run?.on || !slot) return
    const box = slot.getBoundingClientRect()
    ;(slot.firstElementChild as HTMLElement).style.transform = `translate(${run.x - run.left - box.left}px, ${run.y - run.top - box.top}px)`
  }

  useLayoutEffect(() => {
    // Before anything slides: a card on its way would be taken for one that is in sight.
    if (focusNext.current) {
      const slot = focusNext.current === 'done' ? undefined : slots.current.get(focusNext.current)
      const next = slot?.querySelector<HTMLElement>('.cb-grab') ?? bar.current?.querySelector<HTMLElement>('.cb-button') ?? slot
      // Read, not moved: nothing on the card itself takes the focus.
      if (next && next === slot) slot.tabIndex = -1
      focusNext.current = null
      if (motionEnabled()) slot?.getAnimations().forEach(animation => animation.cancel())
      next?.focus({ preventScroll: true })
      next?.scrollIntoView?.({ block: 'nearest' })
    }
    const look = `${arranging}|${shown.join()}|${widths.join()}`, before = places.current, base = board.current?.getBoundingClientRect()
    const at = new Map<CardId, Place>()
    for (const [id, slot] of slots.current) {
      const now = { left: slot.offsetLeft, top: slot.offsetTop }, last = before.at.get(id)
      at.set(id, now)
      if (!last || !base || before.look === look || id === drag.current?.id || !motionEnabled()) continue
      // A card that is still on its way goes on from where it is seen.
      const seen = slot.getBoundingClientRect()
      const left = last.left + seen.left - base.left - now.left - now.left, top = last.top + seen.top - base.top - now.top - now.top
      slot.getAnimations().forEach(animation => animation.cancel())
      if (Math.abs(left) > 1 || Math.abs(top) > 1) slot.animate([{ transform: `translate(${left}px, ${top}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, 0, 0, 1)' })
    }
    places.current = { look, at }
    follow()
    const down = landing.current, card = down && slots.current.get(down.id)?.firstElementChild
    landing.current = null
    if (down && card && motionEnabled()) {
      const box = card.getBoundingClientRect()
      card.animate([{ transform: `translate(${down.left - box.left}px, ${down.top - box.top}px)`, zIndex: 2 }, { transform: 'none', zIndex: 2 }], { duration: 180, easing: 'cubic-bezier(.2, 0, 0, 1)' })
    }
  })

  useEffect(() => {
    if (arranging) bar.current?.scrollIntoView?.({ block: 'nearest' })
    else {
      setSaid('')
      // What had the focus is gone: it goes back to where arranging began.
      if (arranged.current && document.activeElement === document.body) document.querySelector<HTMLElement>('[data-arrange]')?.focus()
    }
    arranged.current = arranging
  }, [arranging])
  useEffect(() => {
    if (!arranging) return
    // A menu that is open closes first.
    const onEscape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('.cb-menu')) onArranging(false) }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [arranging, onArranging])
  useEffect(() => () => stopDrag.current?.(), [arranging])

  const say = (id: CardId, order: CardId[]) => {
    const list = order.filter(other => slots.current.has(other))
    setSaid(t('next.over.arrange.place', { name: cardName(id), at: list.indexOf(id) + 1, all: list.length }))
  }

  const press = (id: CardId) => (event: Press<HTMLElement>) => {
    if (event.button !== 0 || drag.current) return
    const box = slots.current.get(id)!.getBoundingClientRect()
    const run: Drag = {
      id, order: layout.order, x: event.clientX, y: event.clientY, from: { x: event.clientX, y: event.clientY },
      left: event.clientX - box.left, top: event.clientY - box.top, size: { width: box.width, height: box.height }, on: false, turned: null, frame: 0,
    }
    drag.current = run
    let scroller = board.current!.parentElement
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement

    const aim = () => {
      const area = board.current
      if (!area) return
      const base = area.getBoundingClientRect(), left = run.x - base.left, top = run.y - base.top
      if (run.turned && Math.hypot(left - run.turned.left, top - run.turned.top) < REST_PX) return
      for (const [other, slot] of slots.current) {
        const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = slot
        if (other === id || left < offsetLeft || left >= offsetLeft + offsetWidth || top < offsetTop || top >= offsetTop + offsetHeight) continue
        const after = area.clientWidth > STACKED && fitBeside(id, other) ? left > offsetLeft + offsetWidth / 2 : top > offsetTop + offsetHeight / 2
        const order = movedBeside(run.order, id, other, after ? 'after' : 'before')
        const seen = (list: CardId[]) => list.filter(one => slots.current.has(one)).join()
        if (seen(order) === seen(run.order)) return
        run.order = order
        run.turned = { left, top }
        setHeld({ id, order, size: run.size })
        return
      }
    }
    const scroll = () => {
      const box = scroller?.getBoundingClientRect()
      if (box) {
        const by = run.y < box.top + EDGE_PX ? -1 : run.y > box.bottom - EDGE_PX ? 1 : 0, was = scroller!.scrollTop
        if (by) scroller!.scrollTop += by * SCROLL_PX
        if (scroller!.scrollTop !== was) { follow(); aim() }
      }
      run.frame = requestAnimationFrame(scroll)
    }
    const move = (to: PointerEvent) => {
      if (to.pointerId !== event.pointerId) return
      // It was let go where nobody told us.
      if (to.buttons === 0) return end(true)
      run.x = to.clientX
      run.y = to.clientY
      if (!run.on) {
        if (Math.hypot(run.x - run.from.x, run.y - run.from.y) < START_PX) return
        run.on = true
        setHeld({ id, order: run.order, size: run.size })
        run.frame = requestAnimationFrame(scroll)
      }
      follow()
      aim()
    }
    const end = (keep: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', drop)
      window.removeEventListener('pointercancel', drop)
      window.removeEventListener('keydown', key, true)
      cancelAnimationFrame(run.frame)
      drag.current = stopDrag.current = null
      if (!run.on) return
      const card = slots.current.get(id)?.firstElementChild as HTMLElement | undefined
      if (card) {
        const { left, top } = card.getBoundingClientRect()
        landing.current = { id, left, top }
        card.style.transform = ''
      }
      setHeld(null)
      // A card that went away with new numbers has no place to be put.
      if (keep && card && run.order.join() !== layout.order.join()) { onLayout({ ...layout, order: run.order }); say(id, run.order) }
    }
    const drop = (up: PointerEvent) => { if (up.pointerId === event.pointerId) end(up.type === 'pointerup') }
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      end(false)
    }
    stopDrag.current = () => end(false)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', drop)
    window.addEventListener('pointercancel', drop)
    window.addEventListener('keydown', key, true)
  }

  const hide = (id: CardId) => {
    const at = shown.indexOf(id)
    focusNext.current = shown[at + 1] ?? shown[at - 1] ?? id
    onLayout({ ...layout, hidden: [...layout.hidden, id] })
    setSaid(t('next.over.arrange.isHidden', { name: cardName(id) }))
  }
  const show = (id: CardId) => {
    focusNext.current = id
    onLayout({ ...layout, hidden: layout.hidden.filter(other => other !== id) })
    setSaid(t('next.over.arrange.isShown', { name: cardName(id) }))
  }
  const onKey = (id: CardId) => (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const at = shown.indexOf(id)
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); return hide(id) }
    const to = { ArrowLeft: at - 1, ArrowUp: at - 1, ArrowRight: at + 1, ArrowDown: at + 1, Home: 0, End: shown.length - 1 }[event.key]
    if (to === undefined) return
    event.preventDefault()
    const beside = shown[to]
    if (!beside || to === at) return
    const order = movedBeside(layout.order, id, beside, to < at ? 'before' : 'after')
    focusNext.current = id
    onLayout({ ...layout, order })
    say(id, order)
  }

  const more = hidden.filter(id => byId.has(id))
  const chip = (id: CardId) => <button key={id} type="button" className="cb-chip" aria-label={t('next.over.arrange.show', { name: cardName(id) })} onClick={() => show(id)}><span className="cb-cut">{cardName(id)}</span><Icon name="add" /></button>

  return (
    <div className="cb-arrange">
      {arranging && (
        <div ref={bar} className="cb-arrange-bar">
          <p id={how}>{t(kept ? 'next.over.arrange.how' : 'next.over.arrange.lost')}</p>
          {hidden.length > 0 && (
            <div role="group" aria-label={t('next.over.arrange.hidden')}>
              <span className="cb-sub" aria-hidden="true">{t('next.over.arrange.hidden')}</span>
              {hidden.map(chip)}
            </div>
          )}
          {!isFirst(layout) && <button type="button" className="cb-link" onClick={() => { focusNext.current = 'done'; onLayout(FIRST_LAYOUT); setSaid(t('next.over.arrange.isFirst')) }}>{t('next.over.arrange.reset')}</button>}
          <button type="button" className="cb-button" onClick={() => onArranging(false)}>{t('next.over.arrange.done')}</button>
        </div>
      )}
      {shown.length === 0 && !arranging && cards.length > 0 && <p className="cb-hint">{t('next.over.arrange.none')} <button type="button" className="cb-link" onClick={() => onArranging(true)}>{t('next.over.arrange')}</button></p>}
      <div ref={board} className={['cb-cards', arranging && 'arranging', held && 'moving'].filter(Boolean).join(' ')}>
        {shown.map((id, i) => (
          <div
            key={id} data-card={id} ref={slot => { if (slot) slots.current.set(id, slot); else slots.current.delete(id) }}
            className={['cb-slot', widths[i] === 6 && 'whole', held?.id === id && 'held'].filter(Boolean).join(' ')} style={{ '--span': widths[i] }}
          >
            <div className="cb-lift" inert={arranging} style={held?.id === id ? held.size : undefined}>{byId.get(id)}</div>
            {arranging && <>
              <button type="button" className="cb-grab" aria-label={t('next.over.arrange.place', { name: cardName(id), at: i + 1, all: shown.length })} aria-describedby={how} onPointerDown={press(id)} onKeyDown={onKey(id)} />
              <button type="button" className="cb-square" aria-label={t('next.over.arrange.hide', { name: cardName(id) })} title={t('next.over.arrange.hide', { name: cardName(id) })} onClick={() => hide(id)}><Icon name="close" /></button>
            </>}
          </div>
        ))}
      </div>
      {!arranging && shown.length > 0 && more.length > 0 && (
        <div className="cb-arrange-more" role="group" aria-label={t('next.over.more')}>
          <span className="cb-sub" aria-hidden="true">{t('next.over.more')}</span>
          {more.map(chip)}
        </div>
      )}
      <span className="sr-only" role="status">{said}</span>
    </div>
  )
}
