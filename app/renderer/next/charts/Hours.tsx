import { useRef } from 'react'

import { t } from '../../i18n'
import type { HourGrid } from '../overview/story'
import { isEstimatedCost } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import { dayTick, longDay, useCostText, weekdayName } from '../text'
import { tipOn, useMarks, walkMarks } from './Tip'

const clock = (hour: number) => `${hour}:00`
/** A Monday, to name weekdays by. */
const MONDAY = '2026-01-05'

/** A row for each day, or for each weekday on average, and a cell for each hour. */
export function Hours({ label, grid, onOpen }: { label: string; grid: HourGrid; onOpen: (day: string) => void }) {
  const cells = useRef<HTMLDivElement>(null)
  useMarks(cells)
  const money = useCostText()
  const guess = (row: HourGrid['rows'][number], j: number) => row.guessed ? isEstimatedCost(row.cells[j], row.guessed[j]) : undefined
  const costliest = grid.rows.find(row => row.cells.includes(grid.max))!
  const today = localDateKey(new Date())
  const inBest = (hour: number) => !grid.missing && hour >= grid.best.from && hour < grid.best.from + 3
  return (
    <>
      <div ref={cells} className="cb-hours" role="group" aria-label={label} style={{ '--n': grid.hours.length, '--rows': grid.rows.length }} onKeyDown={event => walkMarks(event, grid.hours.length)}>
        {grid.rows.map((row, i) => {
          const day = row.day
          const name = day ?? MONDAY.slice(0, 8) + String(5 + row.weekday!).padStart(2, '0')
          return [
            <span key={`${i}n`} aria-hidden="true">{day ? day === today ? t('next.period.today') : dayTick(day) : weekdayName(name, 'short')}</span>,
            <div key={`${i}c`}>
              {row.cells.map((cost, j) => {
                const open = day && row.sum > 0 ? () => onOpen(day) : undefined
                const hour = grid.hours[j]
                const title = `${day ? longDay(day) : weekdayName(name)}, ${clock(hour)}`
                const amount = money(cost, guess(row, j))
                const said = { role: 'button' as const, 'data-mark': true, tabIndex: i || j ? -1 : 0, 'aria-label': `${title}, ${amount}`, 'aria-disabled': open ? undefined : true }
                return (
                  <i
                    key={hour} {...said} style={{ '--v': `${cost > 0 ? Math.max(6, Math.round(cost / grid.max * 100)) : 0}%` }}
                    onClick={open} onKeyDown={open && (event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open() } })}
                    {...tipOn(() => ({ name: title, amount, note: !day ? t('next.over.hours.average') : t(open ? 'next.over.openDay' : 'next.over.dayUnused') }))}
                  />
                )
              })}
            </div>,
            <b key={`${i}s`}>{row.sum > 0 ? money(row.sum, row.guessed ? isEstimatedCost(row.sum, row.guessed.reduce((a, part) => a + part, 0)) : undefined) : ''}</b>,
          ]
        })}
        <span />
        <div className="axis" aria-hidden="true">{grid.hours.map(hour => <span key={hour} className={inBest(hour) ? 'best' : undefined}>{hour % 3 === 0 ? clock(hour) : ''}</span>)}</div>
        <span />
      </div>
      <p className="cb-shades" aria-hidden="true">
        {t('next.over.hours.less')}{[0, 25, 50, 75, 100].map(shade => <i key={shade} style={{ '--v': `${shade}%` }} />)}{t('next.over.hours.more', { amount: money(grid.max, guess(costliest, costliest.cells.indexOf(grid.max))) })}
      </p>
    </>
  )
}
