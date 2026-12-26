import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { type NavState, sameState } from '../lib/navHistory'

type Spot = { name: string; nth: number }

/** A page as it was left. */
type Kept = {
  filter: string
  /** The list a session was opened from. */
  list: NavState | null
  chosen: Map<string, unknown>
  top: number
  focus: Spot | null
  arrive: 'top' | 'stay' | 'back'
}

const places = new WeakMap<NavState, Kept>()
let ahead = new Map<string, unknown>()
const ChosenContext = createContext<Map<string, unknown> | null>(null)

/** Chooses something on the page that is opened next. */
export const chooseAhead = (name: string, value: unknown) => { ahead.set(name, value) }

/** Something chosen on a page. Back and forward bring it back, and other days leave it as it is. */
export function useKept<T>(name: string, first: T | (() => T)): [T, (next: T | ((old: T) => T)) => void] {
  const chosen = useContext(ChosenContext)
  const start = (): T => chosen?.has(name) ? chosen.get(name) as T : first instanceof Function ? first() : first
  const [own, setOwn] = useState(() => ({ chosen, name, value: start() }))
  let { value } = own
  if (own.chosen !== chosen || own.name !== name) {
    if (own.name !== name || chosen?.has(name)) value = start()
    setOwn({ chosen, name, value })
  }
  useEffect(() => { chosen?.set(name, value) }, [chosen, name, value])
  return [value, useCallback(next => setOwn(old => ({ ...old, value: next instanceof Function ? next(old.value) : next })), [])]
}

const CAN = 'button, a[href], input, select, textarea, [tabindex]'
const nameOf = (one: HTMLElement) => one.dataset.session ? `session ${one.dataset.session}` : `${one.tagName} ${one.getAttribute('aria-label') ?? one.textContent}`
const spotOf = (box: Element, one: HTMLElement): Spot => {
  const name = nameOf(one)
  return { name, nth: [...box.querySelectorAll<HTMLElement>(CAN)].filter(other => nameOf(other) === name).indexOf(one) }
}
function at(box: Element, { name, nth }: Spot): HTMLElement | undefined {
  const all = [...box.querySelectorAll<HTMLElement>(CAN)], same = all.filter(one => nameOf(one) === name)
  // The amounts in a row can have gone up in the meantime.
  const words = (text: string) => text.replace(/[\d.,]+/g, '')
  return same[nth] ?? same[0] ?? all.find(one => words(nameOf(one)) === words(name))
}

/** Its key stays in the position when one goes to another page. */
const openIn = (nav: NavState) => nav.section === 'sessions' ? nav.sessionId : null

function arrive(nav: NavState, filter: string, from: { nav: NavState; kept: Kept } | null): Kept {
  const known = places.get(nav)
  if (known?.filter === filter) return known
  if (from?.kept.filter === filter && sameState(from.nav, nav)) return from.kept
  const fresh: Kept = { filter, list: null, chosen: ahead, top: 0, focus: null, arrive: 'top' }
  ahead = new Map()
  if (from?.kept.filter !== filter) return fresh
  // More rows, or the same in another order.
  if (sameState({ ...from.nav, visibleCount: nav.visibleCount, sort: nav.sort }, nav)) return { ...from.kept, chosen: new Map(from.kept.chosen), arrive: 'stay' }
  const session = openIn(from.nav)
  if (openIn(nav) !== null) return { ...fresh, list: session === null ? from.nav : from.kept.list }
  if (session === null || nav.section !== 'sessions') return fresh
  const list = from.kept.list && sameState(from.kept.list, nav) ? places.get(from.kept.list) : undefined
  return { ...fresh, chosen: new Map(list?.chosen), top: list?.top ?? 0, focus: { name: `session ${session}`, nth: 0 }, arrive: 'back' }
}

const WAIT_MS = 10_000

/** Around the pages: each place in the history has what was chosen there, how far down one was and what had the focus. */
export function Place({ on, nav, filter, children }: {
  on: boolean
  nav: NavState
  /** What is chosen in the bar and has no place in the history: the project, the account, all computers. */
  filter: string
  children: ReactNode
}) {
  const last = useRef<{ nav: NavState; kept: Kept } | null>(null)
  const kept = useMemo(() => {
    const its = arrive(nav, filter, last.current)
    places.set(nav, its)
    return its
  }, [nav, filter])
  const pressed = useRef<Spot | null>(null), waiting = useRef(false), again = useRef<(() => () => void) | null>(null)

  useEffect(() => {
    if (!on) return
    const onScroll = ({ target }: Event) => { if (!waiting.current && target instanceof HTMLElement && target.classList.contains('body')) last.current!.kept.top = target.scrollTop }
    const onFocus = ({ target }: FocusEvent) => {
      if (waiting.current || !(target instanceof Element)) return
      const one = target as HTMLElement, body = one.closest('.body')
      pressed.current = null
      if (body) last.current!.kept.focus = spotOf(body, one)
      else if (one.closest('.cb-bar')) pressed.current = spotOf(one.closest('.cb-bar')!, one)
    }
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('focusin', onFocus)
    return () => { document.removeEventListener('scroll', onScroll, true); document.removeEventListener('focusin', onFocus) }
  }, [on])

  useLayoutEffect(() => {
    const same = last.current?.kept === kept
    last.current = { nav, kept }
    again.current = null
    const how = kept.arrive, { top, focus } = kept
    kept.arrive = 'back'
    if (!on || same || how === 'stay') return
    const body = () => document.querySelector<HTMLElement>('.ct .body')
    // Whoever is typing a search wants its first hits, and to go on typing.
    if (how === 'top' || document.activeElement?.matches('input')) {
      const box = body()
      if (box) box.scrollTop = 0
      return
    }
    waiting.current = true
    const settle = () => {
      const box = body(), one = box && focus && at(box, focus)
      if (box) box.scrollTop = top
      if (one && one !== document.activeElement) one.focus({ preventScroll: true })
      return !!box && box.scrollTop >= top - 1 && (!focus || !!one)
    }
    settle()
    // What is read again comes later than the page.
    again.current = () => {
      const done = () => { waiting.current = false; watch.disconnect(); clearTimeout(timer); for (const kind of ['wheel', 'pointerdown', 'keydown']) window.removeEventListener(kind, done, true) }
      const watch = new MutationObserver(() => { if (settle()) done() }), timer = setTimeout(done, WAIT_MS)
      if (settle()) done()
      else {
        watch.observe(document.querySelector('.ct')!, { childList: true, subtree: true })
        for (const kind of ['wheel', 'pointerdown', 'keydown']) window.addEventListener(kind, done, true)
      }
      const bar = document.querySelector('.cb-bar')
      if (pressed.current && bar && document.activeElement === document.body) at(bar, pressed.current)?.focus({ preventScroll: true })
      return done
    }
  }, [on, nav, kept])
  // After the page has put the focus where it wants it for somebody who is there for the first time.
  useEffect(() => again.current?.(), [on, nav, kept])

  return <ChosenContext.Provider value={on ? kept.chosen : null}>{children}</ChosenContext.Provider>
}
