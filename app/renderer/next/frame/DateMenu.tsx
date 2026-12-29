import { useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'

import { localeTag, t } from '../../i18n'
import { localDateKey } from '../../lib/period'
import type { DailyHistoryEntry, DateRange } from '../../lib/types'
import { isDayOpen, useRead } from '../history'
import { Icon } from '../icons'
import { dayOf, lastDayOf, rangeText, shiftDays, shiftMonths } from './dates'

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }

/** Two months whose days show how much was used. Two clicks choose a range. */
export function DateMenu({ value, daily, onSelect }: { value: DateRange | null; daily: Array<Pick<DailyHistoryEntry, 'date' | 'cost'>>; onSelect: (range: DateRange) => void }) {
  const read = useRead(), isOpen = (day: string) => isDayOpen(read, day)
  const today = localDateKey(new Date())
  const [first, setFirst] = useState<string | null>(null)
  const [focus, setFocus] = useState(value?.to ?? today)
  const [month, setMonth] = useState(shiftMonths((value?.to ?? today).slice(0, 7), -1))
  const box = useRef<HTMLDivElement>(null)

  const cost = new Map(daily.map(day => [day.date, day.cost]))
  const most = Math.max(0, ...cost.values())
  const shown = first ? { from: first, to: first } : value
  const months = [month, shiftMonths(month, 1)]

  const choose = (day: string) => {
    setFocus(day)
    if (!first) { setFirst(day); return }
    onSelect(first <= day ? { from: first, to: day } : { from: day, to: first })
  }
  const atEnd = months[1] >= today.slice(0, 7)
  const go = (by: number) => {
    if (by > 0 && atEnd) return
    const next = shiftMonths(month, by)
    setMonth(next)
    // The day the arrow keys start from stays on screen.
    if (focus.slice(0, 7) < next) setFocus(`${next}-01`)
    else if (focus.slice(0, 7) > shiftMonths(next, 1)) setFocus(lastDayOf(shiftMonths(next, 1)))
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const step = STEPS[event.key]
    if (!step || !(event.target as HTMLElement).dataset.day) return
    event.preventDefault()
    const day = shiftDays(focus, step)
    if (day > today || !isOpen(day)) return
    if (day.slice(0, 7) < month) setMonth(day.slice(0, 7))
    else if (day.slice(0, 7) > months[1]) setMonth(shiftMonths(day.slice(0, 7), -1))
    setFocus(day)
    requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus())
  }

  const weekStart = shiftDays(today, -((dayOf(today).getDay() + 6) % 7))
  const lastMonth = shiftMonths(today.slice(0, 7), -1)
  const quick: Array<[label: string, range: DateRange]> = [
    [t('next.dates.yesterday'), { from: shiftDays(today, -1), to: shiftDays(today, -1) }],
    [t('next.dates.lastWeek'), { from: shiftDays(weekStart, -7), to: shiftDays(weekStart, -1) }],
    [t('next.dates.lastMonth'), { from: `${lastMonth}-01`, to: lastDayOf(lastMonth) }],
    [t('next.dates.last90'), { from: shiftDays(today, -89), to: today }],
  ]

  return (
    <div ref={box} onKeyDown={onKeyDown}>
      <div className="next-dates-head">
        <button type="button" className="cb-square" tabIndex={0} aria-label={t('shared.rangeCalendar.prevMonth')} onClick={() => go(-1)}><Icon name="back" /></button>
        <p aria-live="polite">{first ? t('next.dates.last', { day: rangeText({ from: first, to: first }) }) : t('next.dates.first')}</p>
        <button type="button" className="cb-square" aria-label={t('shared.rangeCalendar.nextMonth')} aria-disabled={atEnd} onClick={() => go(1)}><Icon name="forward" /></button>
      </div>
      <div className="cb-months">
        {months.map(name => <Month key={name} name={name} today={today} focus={focus} shown={shown} isOpen={isOpen} share={day => most > 0 ? (cost.get(day) ?? 0) / most : 0} onChoose={choose} />)}
      </div>
      <div className="cb-quick">
        {quick.map(([label, range]) => <button key={label} type="button" className="cb-link" disabled={!isOpen(range.from)} title={isOpen(range.from) ? undefined : t('next.period.later')} onClick={() => onSelect(range)}>{label}</button>)}
      </div>
    </div>
  )
}

function Month({ name, today, focus, shown, isOpen, share, onChoose }: {
  name: string
  today: string
  focus: string
  shown: DateRange | null
  isOpen: (day: string) => boolean
  share: (day: string) => number
  onChoose: (day: string) => void
}) {
  const start = dayOf(`${name}-01`)
  const lead = (start.getDay() + 6) % 7
  // 1 January 2024 was a Monday.
  const weekdays = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(localeTag(), { weekday: 'narrow' }))
  const days = Array.from({ length: Number(lastDayOf(name).slice(8)) }, (_, i) => `${name}-${String(i + 1).padStart(2, '0')}`)
  return (
    <div>
      <h3>{start.toLocaleDateString(localeTag(), { month: 'long', year: 'numeric' })}</h3>
      <div className="cb-month">
        {weekdays.map((day, i) => <small key={i} aria-hidden="true">{day}</small>)}
        {Array.from({ length: lead }, (_, i) => <span key={i} />)}
        {days.map((day, i) => {
          const edge = shown && (day === shown.from || day === shown.to)
          const inside = shown && day > shown.from && day < shown.to
          const used = share(day)
          return (
            <button
              key={day}
              type="button"
              data-day={day}
              data-autofocus={day === focus ? '' : undefined}
              tabIndex={day === focus ? 0 : -1}
              className={edge ? 'end' : inside ? 'in' : undefined}
              disabled={day > today || !isOpen(day)}
              aria-label={dayOf(day).toLocaleDateString(localeTag(), { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
              aria-pressed={Boolean(edge || inside)}
              onClick={() => onChoose(day)}
            >
              {i + 1}
              {used > 0 && <s style={{ '--v': `${Math.max(12, Math.round(used * 100))}%` } as CSSProperties} />}
            </button>
          )
        })}
      </div>
    </div>
  )
}
