import { useRef, useState } from 'react'

import { addDays, firstOfMonth, formatDateKey, monthAndYear, parseDateKey, todayKey, weekdayNames } from '../lib/dates'
import { t } from '../lib/i18n'
import { PERIODS, type Period } from '../lib/period'
import { ChevronLeft, ChevronRight, Glyph } from './Icons'
import { Overlay, Segments, SquareButton } from './parts'

/// The span the window shows: a period, or days picked in a calendar. Port of
/// mac/.../Views/PeriodSegmentedControl.swift.
export function PeriodRow({ period, days, onPeriod, onDays }: {
  period: Period
  /// Sorted. Not empty: these days win over the period.
  days: string[]
  onPeriod: (period: Period) => void
  onDays: (days: string[]) => void
}) {
  const [isPicking, setPicking] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const isDayMode = days.length > 0
  return (
    <div className="period-row">
      <Segments
        label={t('Period')}
        choices={PERIODS.map(({ id, label }) => ({ value: id, label: t(label) }))}
        selected={isDayMode ? null : period}
        onChoose={onPeriod}
      />
      <SquareButton
        ref={button}
        label={t('Choose days')}
        isOn={isDayMode || isPicking}
        className={isDayMode ? 'is-tinted' : undefined}
        aria-pressed={isDayMode}
        onClick={() => setPicking(!isPicking)}
      >
        <Glyph name="calendar" />
      </SquareButton>
      {isPicking && (
        <Overlay anchor={button} label={t('Choose days')} className="calendar" onClose={() => setPicking(false)}>
          <Calendar days={days} onDone={picked => { setPicking(false); onDays(picked) }} />
        </Overlay>
      )}
    </div>
  )
}

function Calendar({ days, onDone }: { days: string[]; onDone: (days: string[]) => void }) {
  const [picked, setPicked] = useState(days)
  const [month, setMonth] = useState(() => firstOfMonth(days[0] ? parseDateKey(days[0]) : new Date()))
  const today = todayKey()
  const nextMonth = new Date(month.getFullYear(), month.getMonth() + 1, 1)
  // Whole weeks, Monday first.
  const start = addDays(month, -((month.getDay() + 6) % 7))
  const cells = Array.from({ length: 42 }, (_, index) => addDays(start, index)).filter((_, index) => addDays(start, index - index % 7) < nextMonth)

  const toggle = (day: string) => setPicked(picked.includes(day) ? picked.filter(other => other !== day) : [...picked, day].sort())
  return (
    <>
      <div className="calendar-month">
        <button type="button" aria-label={t('Previous month')} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
          <ChevronLeft size={11} strokeWidth={2.2} />
        </button>
        <h2>{monthAndYear(month)}</h2>
        <button type="button" aria-label={t('Next month')} disabled={nextMonth > new Date()} onClick={() => setMonth(nextMonth)}>
          <ChevronRight size={11} strokeWidth={2.2} />
        </button>
      </div>
      <div className="calendar-days">
        {weekdayNames().map((name, index) => <span key={index}>{name}</span>)}
        {cells.map(date => {
          const day = formatDateKey(date)
          return (
            <button
              key={day}
              type="button"
              className={`${day === today ? 'is-today' : ''} ${date.getMonth() === month.getMonth() ? '' : 'is-outside'}`}
              aria-pressed={picked.includes(day)}
              disabled={day > today}
              onClick={() => toggle(day)}
            >
              {date.getDate()}
            </button>
          )
        })}
      </div>
      <div className="calendar-foot">
        {picked.length > 0 && <button type="button" className="calendar-clear" onClick={() => setPicked([])}>{t('Clear')}</button>}
        <span>{picked.length === 0 ? t('Pick dates') : picked.length === 1 ? t('1 day') : t('%lld days', picked.length)}</span>
        <button type="button" className={`calendar-done ${picked.length === 0 ? 'is-idle' : ''}`} onClick={() => onDone(picked)}>{t('Done')}</button>
      </div>
    </>
  )
}
