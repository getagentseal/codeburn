import { useRef } from 'react'

import { t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import { longDay, monthMarks, monthName } from '../text'
import { tipOn, useMarks, walkMarks } from './Tip'

/** What a month's name takes of the width. */
const ROOM = 0.08

/** Every day since the first one, small, with the chosen days marked. */
export function Strip({ days, from, to, onOpen }: {
  days: Array<{ day: string; cost: number; /** Something was used, even if it has no price. */ used: boolean }>
  from: string
  to: string
  onOpen: (day: string) => void
}) {
  const strip = useRef<HTMLDivElement>(null)
  useMarks(strip)
  const top = Math.max(0.01, ...days.map(day => day.cost))
  const last = days.length - 1
  const names = monthMarks(days[0].day, days.length, 12).filter(name => name.at < 0.97)
  if (!((names[0]?.at ?? 1) < ROOM)) names.unshift({ at: 0, text: monthName(days[0].day, 'short') })
  return (
    <div className="cb-since">
      <p>{t('next.over.since', { month: monthName(days[0].day, 'short') })}</p>
      <div>
        <div ref={strip} className="cb-strip" role="group" aria-label={t('next.over.everyDay')} onKeyDown={event => walkMarks(event, 7)}>
          {days.map(({ day, cost, used }, i) => (
            <button
              key={day} type="button" data-mark tabIndex={i === last ? 0 : -1} className={day >= from && day <= to ? 'in' : undefined}
              style={{ '--v': `${cost > 0 ? Math.max(6, cost / top * 100) : 0}%` }} aria-label={`${longDay(day)}, ${formatMoney(cost)}`} aria-disabled={used ? undefined : true} onClick={used ? () => onOpen(day) : undefined}
              {...tipOn(() => ({ name: longDay(day), amount: formatMoney(cost), note: !used ? t('next.over.dayUnused') : [cost <= 0 && t('next.over.noPrices'), t('next.over.openDay')].filter(Boolean).join('. ') }))}
            />
          ))}
        </div>
        <div className="cb-days" aria-hidden="true">{names.map(name => <span key={name.at} className="start" style={{ '--x': `${name.at * 100}%` }}>{name.text}</span>)}</div>
      </div>
    </div>
  )
}
