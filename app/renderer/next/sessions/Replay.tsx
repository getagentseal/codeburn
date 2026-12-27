import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import type { SessionWhy, WhyTurn } from '../../lib/types'
import { Segments } from '../frame/Segments'
import { clockText } from '../text'
import { helperTime, lengthOf, rowsOf, sum } from './why'

const SPEEDS = ['30', '60', '120'] as const
const CALM_MS = 1000

/** What a prompt had cost `ms` after it began: calls count when they are done. */
export function spentAt(turn: WhyTurn, ms: number): number {
  return sum(turn.steps, step => step.kind === 'model' && step.end <= ms ? step.cost : 0) + sum(turn.helpers, helper => helperTime(turn, helper)[1] <= ms ? helper.cost : 0)
}

const calm = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/** The page filling in as it happened. Time runs outside React: only another prompt draws the page again. */
export function useReplay(why: SessionWhy | null, turn: number, onTurn: (turn: number) => void, box: RefObject<HTMLDivElement | null>) {
  const [state, setState] = useState<'off' | 'on' | 'paused'>('off')
  const [speed, setSpeed] = useState<typeof SPEEDS[number]>('60')
  const where = useRef<HTMLParagraphElement>(null)
  const ms = useRef(0)
  const current = why?.turns.find(one => one.i === turn)

  const draw = () => {
    if (!why || !current) return
    const total = sum(why.turns, one => one.cost + one.helperCost), before = sum(why.turns, one => one.i < turn ? one.cost + one.helperCost : 0)
    const began = Date.parse(current.ts), time = began > 0 ? clockText(new Date(began + ms.current)) : ''
    const text = t(total > 0 && time ? 'next.sess.play.where' : time ? 'next.sess.prompt.where' : 'next.sess.prompt.of', { n: turn, count: why.turns.length, time, spent: formatMoney(before + spentAt(current, ms.current)), total: formatMoney(total) })
    if (where.current && where.current.textContent !== text) where.current.textContent = text
    let now: HTMLElement | undefined
    for (const row of box.current?.querySelectorAll<HTMLElement>('[data-from]') ?? []) {
      const from = Number(row.dataset.from), to = Number(row.dataset.to), runs = from <= ms.current && to > ms.current, bar = row.querySelector<HTMLElement>('.cb-lane i')
      row.classList.toggle('later', from > ms.current)
      row.classList.toggle('now', runs)
      if (bar) bar.style.clipPath = runs ? `inset(0 ${(1 - (ms.current - from) / (to - from)) * 100}% 0 0)` : ''
      if (runs) now = row
    }
    const room = box.current?.closest('.cb-prompt-list') ?? box.current
    if (!now || !room) return
    const at = now.getBoundingClientRect().top - room.getBoundingClientRect().top
    if (at > room.clientHeight - 60) room.scrollTop += at - room.clientHeight / 2
  }

  // Rows that React drew again have lost what the replay had put on them.
  useLayoutEffect(() => { if (state !== 'off') draw() })
  useEffect(() => {
    if (state !== 'off') return
    for (const row of box.current?.querySelectorAll<HTMLElement>('[data-from]') ?? []) {
      row.classList.remove('later', 'now')
      const bar = row.querySelector<HTMLElement>('.cb-lane i')
      if (bar) bar.style.clipPath = ''
    }
  }, [state])

  const length = current ? lengthOf(current, rowsOf(current)) : 0
  useEffect(() => {
    if (state !== 'on' || !why || !current) return
    const slow = calm()
    let last = performance.now(), frame = 0, timer = 0
    const next = () => { if (slow) timer = window.setTimeout(() => step(performance.now()), CALM_MS); else frame = requestAnimationFrame(step) }
    const step = (now: number) => {
      // A window that was hidden goes on where it was.
      ms.current += Math.min(slow ? CALM_MS * 1.5 : 100, Math.max(0, now - last)) * Number(speed)
      last = now
      if (ms.current < length) { draw(); next(); return }
      if (turn === why.turns.at(-1)!.i) { setState('off'); return }
      ms.current = 0
      onTurn(turn + 1)
    }
    next()
    return () => { window.clearTimeout(timer); cancelAnimationFrame(frame) }
  }, [state, speed, turn, why, length])

  const start = () => { ms.current = 0; onTurn(why!.turns[0]!.i); setState('on') }
  const stop = () => setState('off')
  const bar = state !== 'off' && (
    <div className="cb-play" role="group" aria-label={t('next.sess.play')}>
      <button type="button" className="cb-button" autoFocus onClick={() => setState(state === 'on' ? 'paused' : 'on')}>{t(state === 'on' ? 'next.sess.play.pause' : 'next.sess.play.go')}</button>
      <p ref={where} />
      <Segments look="small" label={t('next.sess.play.speed')} value={speed} onChange={setSpeed} options={SPEEDS.map(value => ({ value, label: `${value}×` }))} />
      <button type="button" className="cb-link" onClick={stop}>{t('next.sess.play.stop')}</button>
    </div>
  )
  return { on: state !== 'off', start, stop, bar }
}
