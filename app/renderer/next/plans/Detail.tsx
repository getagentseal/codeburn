import { useRef } from 'react'

import { t } from '../../i18n'
import { localDateKey } from '../../lib/period'
import { Columns, Grid, useWidth, type ColumnMark } from '../charts/Columns'
import { tipOn, useMarks, walkMarks, type TipText } from '../charts/Tip'
import { limitName } from '../names'
import { Card } from '../overview/Card'
import { clockText, dayName, longDay, momentText, pastText, percentText, plainDay, shortDay } from '../text'
import { currentCourse, earlierOf, usedUpBefore, type Course, type Earlier, type Limit, type Slot } from './rules'
import { roomOf, sentences } from './words'

const DAY = 86_400_000
const percents = () => [0, 0.5, 1].map(at => ({ at, text: percentText(at) }))
const dayKey = (at: number) => localDateKey(new Date(at))

function titleOf({ plan, look }: Limit, now: number): string {
  const name = `${plan.name}, ${limitName(look.name)}`
  if (look.passed) return t('next.plans.one.passed', { name })
  const used = percentText(look.used)
  if (look.rank === 0) return look.at === null ? t('next.plans.one.gone', { name }) : t('next.plans.one.goneUntil', { name, when: momentText(look.at, now) })
  if (look.rank === 1) return t('next.plans.one.early', { name, when: momentText(look.at!, now) })
  return look.rank === 2 ? t('next.plans.one.lasts', { name, share: percentText(look.end) }) : t('next.plans.one.used', { name, share: used })
}

/** One limit: how it filled up since it last started again, and where it stood the times before. */
export function Detail({ limit, kept, wide, now }: { limit: Limit; /** Readings are kept on this computer. */ kept: boolean; wide?: 'three'; now: number }) {
  const { plan, look, course } = limit
  const current = currentCourse(limit, now), earlier = earlierOf(limit, now), before = earlier && usedUpBefore(earlier.list)
  const since = course?.readings[0]?.at
  const hint = sentences([
    plan.old && plan.readAt !== undefined && t('next.over.plans.since', { when: pastText(plan.readAt, now) }),
    !plan.old && look.early && t('next.plans.lane.early'),
    plan.row.partial && t('next.plans.state.partial'),
    !kept ? t('next.plans.one.notKept') : since === undefined || now - since < DAY ? t('next.plans.one.new') : t('next.plans.one.since', { day: plainDay(dayKey(since)) }),
  ])
  return (
    <Card wide={wide} className="fill" title={titleOf(limit, now)} hint={hint}>
      {(current || !look.passed || earlier) && (
        <div className="cb-split cb-plans-one">
          {current ? <div><CourseChart course={current} alert={look.rank === 1} now={now} /></div> : !look.passed && <p className="cb-hint">{t('next.plans.one.noReset')}</p>}
          {earlier && (
            <div className="cb-plans-before">
              <h3 className="cb-h">{t(earlier.by === 'day' ? 'next.plans.before.days' : 'next.plans.before.resets')}</h3>
              {earlier.by === 'reset' && before!.all > 1 && <p className="cb-hint">{t(before!.gone === 1 ? 'next.plans.before.gone.one' : before!.gone ? 'next.plans.before.gone.other' : 'next.plans.before.never', { count: before!.gone, all: before!.all })}</p>}
              <Columns
                label={t(earlier.by === 'day' ? 'next.plans.before.days' : 'next.plans.before.resets')} from="end" average={null} colors={[{ color: 'var(--accent)' }]} ticks={percents()}
                columns={earlier.list.map(one => columnOf(one, earlier.by, now))}
              />
            </div>
          )}
        </div>
      )}
    </Card>
  )
}

function columnOf(one: Earlier, by: 'reset' | 'day', now: number): ColumnMark {
  const share = one.used === null ? t('next.plans.notRead') : one.least ? t('next.plans.atLeast', { share: percentText(one.used) }) : percentText(one.used)
  const name = by === 'day' ? longDay(dayKey(one.from)) : t('next.plans.before.until', { when: pastText(one.to, now) })
  return {
    key: one.from, values: [one.used ?? 0], sum: one.used ?? 0, amount: one.used === null ? '' : percentText(one.used), tick: by === 'day' ? dayName(dayKey(one.from)) : shortDay(dayKey(one.to)), unknown: one.used === null,
    now: by === 'day' && one.to > now, label: `${name}: ${share}`, tip: () => ({ name, amount: share, note: one.plan }),
  }
}

const path = (points: Array<[number, number]>) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${(x * 100).toFixed(2)} ${((1 - y) * 100).toFixed(2)}`).join('')

function CourseChart({ course, alert, now }: { course: Course; alert: boolean; now: number }) {
  const plane = useRef<HTMLDivElement>(null)
  useMarks(plane)
  const width = useWidth(plane)
  const { from, to, lines, ahead, even, slots } = course
  const length = to - from, days = length > 1.5 * DAY
  const x = (time: number) => (time - from) / length
  const slotName = (slot: Slot) => days ? longDay(dayKey(slot.from)) : t('next.dates.range', { from: clockText(new Date(slot.from)), to: clockText(new Date(slot.to)) })
  const tick = (slot: Slot) => !days ? clockText(new Date(slot.from)) : dayName(dayKey(slot.from), length <= 9 * DAY)
  const longest = Math.max(...slots.map(slot => roomOf(tick(slot))))
  const step = width ? Math.max(1, Math.ceil(longest / (width / slots.length))) : 1
  const middle = (slot: Slot) => days ? x((slot.from + slot.to) / 2) : x(slot.from)
  /** The first and the last day can be short. */
  const close = (a: Slot | undefined, b: Slot | undefined) => !!a && !!b && (middle(b) - middle(a)) * width < longest
  const pace = alert ? 'var(--alert)' : 'var(--accent)'
  const words = (slot: Slot): TipText => ({
    name: slotName(slot),
    amount: slot.used === null ? undefined : t('next.plans.used', { share: percentText(slot.used) }),
    lines: [
      ...(slot.ahead === undefined ? [] : [{ name: t('next.plans.legend.pace'), amount: percentText(slot.ahead), color: pace }]),
      ...(slot.even === undefined ? [] : [{ name: t('next.plans.legend.even'), amount: percentText(slot.even), color: 'var(--series-4)' }]),
    ],
    note: slot.when === 'later' ? t('next.plans.slot.later') : slot.used === null ? t('next.plans.notRead') : slot.rise === null ? undefined : slot.rise < 0.005 ? t('next.plans.slot.same') : t('next.plans.slot.up', { share: percentText(slot.rise) }),
  })
  const spoken = (slot: Slot) => { const { name, amount, lines: rows, note } = words(slot); return [name, amount, ...rows!.map(row => `${row.name} ${row.amount}`), note].filter(Boolean).join(', ') }
  return (
    <>
      <div className="cb-chart grow cb-plans-course" style={{ '--axis': '44px' }}>
        <Grid ticks={percents()} />
        <div className="cb-plane">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {even && <path className="even" d="M0 100L100 0" />}
            {ahead && <path className="ahead" d={path(ahead)} style={{ '--c': pace }} />}
            {lines.map(({ points, faint }, i) => <path key={i} className={faint ? 'faint' : 'line'} d={path(points)} style={{ '--c': 'var(--accent)' }} />)}
          </svg>
          <i className="dot" style={{ '--x': `${course.now[0] * 100}%`, '--y': `${course.now[1] * 100}%` }} />
          <div ref={plane} className="slots" role="group" aria-label={t('next.plans.one.chart', { from: pastText(from, now), to: pastText(to, now) })} onKeyDown={event => walkMarks(event)}>
            {slots.map((slot, i) => <i key={slot.from} data-mark role="img" tabIndex={i ? -1 : 0} aria-label={spoken(slot)} style={{ '--x': `${x(slot.from) * 100}%`, '--w': `${(slot.to - slot.from) / length * 100}%` }} {...tipOn(() => words(slot))} />)}
          </div>
        </div>
        <div className="cb-days" aria-hidden="true">
          {slots.map((slot, i) => {
            const at = middle(slot), room = at * width > longest / 2 - 44 && (1 - at) * width > longest / 2 - 8
            return i % step === 0 && room && !(i === 0 && close(slot, slots[step])) && !(!slots[i + step] && close(slots[i - step], slot)) && <span key={slot.from} style={{ '--x': `${at * 100}%` }}>{tick(slot)}</span>
          })}
        </div>
      </div>
      <ul className="cb-legend">
        <li><i className="cb-stroke" />{t('next.plans.legend.used')}</li>
        {lines.some(line => line.faint) && <li><i className="cb-stroke faint" />{t('next.plans.legend.gap')}</li>}
        {ahead && <li><i className="cb-stroke dashed" style={{ '--c': alert ? 'var(--alert)' : 'var(--accent)' }} />{t('next.plans.legend.pace')}</li>}
        {even && <li><i className="cb-stroke dashed" />{t('next.plans.legend.even')}</li>}
      </ul>
    </>
  )
}
