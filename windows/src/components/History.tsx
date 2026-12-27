import { useState, type PointerEvent, type ReactNode } from 'react'

import { formatTokens } from '../lib/currency'
import { monthDay, monthName, prettyDate } from '../lib/dates'
import { calendarStats, calendarWeeks, dayBefore, forecast, trendWindow, type Forecast, type MapDay, type TrendBar, type TrendWindow } from '../lib/history'
import { t } from '../lib/i18n'
import { useMoney } from '../lib/money'
import type { DailyEntry } from '../lib/payload'
import type { Period } from '../lib/period'
import { useFlag } from '../lib/settings'
import { FigureTriple, LeadFigure, Middle, Segments, callCount } from './parts'

/// The sections about time: trend, forecast and calendar. Port of
/// mac/.../Views/HeatmapSection.swift.

const WIDTH = 328

const signedPercent = (value: number): string => `${value >= 0 ? '+' : ''}${value.toFixed(0)}%`

export function Trend({ days, period, chosenDays }: { days: DailyEntry[]; period: Period; chosenDays: string[] }) {
  const money = useMoney()
  const [wantsTokens, setWantsTokens] = useFlag('trendShowsTokens')
  const trend = trendWindow(days, period, chosenDays)
  const { bars, unit, countToToday, lastDay } = trend
  const hasTokens = bars.some(bar => bar.tokens > 0)
  // The history of one tool can come without tokens.
  const measure = wantsTokens && hasTokens ? 'tokens' : 'cost'
  const format = measure === 'tokens' ? (value: number) => formatTokens(value) : money.short

  const total = bars.reduce((sum, bar) => sum + bar[measure], 0)
  const average = total / trend.recordedCount
  const peak = bars.reduce<TrendBar | null>((best, bar) => (bar[measure] > (best?.[measure] ?? 0) ? bar : best), null)
  const yesterday = dayBefore(days)
  const before = trend.before?.[measure] ?? 0

  const title = countToToday === null
    ? t('%1$@ to %2$@', monthDay(bars[0].date), monthDay(lastDay))
    : t(unit === 'day' ? 'Last %lld days' : 'Last %lld weeks', countToToday)
  return (
    <div className="stack">
      <div className="lead-row">
        <LeadFigure
          label={title}
          value={measure === 'tokens' ? t('%@ tokens', formatTokens(total)) : money.full(total)}
          note={before > 0 ? t('%1$@ vs the %2$lld days before', signedPercent((total / before - 1) * 100), countToToday ?? bars.length) : null}
        />
        {hasTokens && (
          <Segments
            label={t('Trend')}
            choices={[{ value: 'cost', label: t('Cost') }, { value: 'tokens', label: t('Tokens') }]}
            selected={wantsTokens ? 'tokens' : 'cost'}
            isSmall
            onChoose={choice => setWantsTokens(choice === 'tokens')}
          />
        )}
      </div>
      <TrendChart {...{ trend, measure, format, average }} />
      <FigureTriple figures={[
        { label: t('Average'), value: format(average), note: t(unit === 'day' ? 'per day' : 'per week') },
        { label: t('Peak'), value: format(peak?.[measure] ?? 0), note: peak ? monthDay(peak.date) : '' },
        { label: t('Yesterday'), value: format(yesterday[measure]), note: monthDay(yesterday.date) },
      ]} />
    </div>
  )
}

const TREND_HEIGHT = 96

function TrendChart({ trend, measure, format, average }: {
  trend: TrendWindow
  measure: 'cost' | 'tokens'
  format: (value: number) => string
  average: number
}) {
  const [pointed, setPointed] = useState<number | null>(null)
  const { bars, unit } = trend
  const step = WIDTH / bars.length
  const gap = Math.min(5, step * 0.28)
  const highest = Math.max(0.01, ...bars.map(bar => bar[measure]))
  const lengthOf = (amount: number) => amount / highest * (TREND_HEIGHT - 6)
  const averageY = TREND_HEIGHT - 1.5 - lengthOf(average)

  const nameOf = (bar: TrendBar) => (unit === 'day' ? prettyDate(bar.date) : t('Week of %@', monthDay(bar.date)))
  const bar = pointed === null ? undefined : bars[pointed]
  return (
    <div className="chart">
      <svg
        width={WIDTH}
        height={TREND_HEIGHT}
        role="list"
        aria-label={t('Trend')}
        onPointerMove={event => setPointed(Math.min(Math.floor(pointIn(event).x / step), bars.length - 1))}
        onPointerLeave={() => setPointed(null)}
      >
        <rect width={WIDTH} height={TREND_HEIGHT} fill="transparent" />
        {bars.map((entry, index) => {
          const amount = entry[measure]
          if (amount <= 0) return null
          const height = Math.max(2, lengthOf(amount))
          return (
            <rect
              key={entry.date}
              role="listitem"
              aria-label={`${nameOf(entry)}: ${format(amount)}`}
              className={entry.isChosen ? 'is-chosen' : index === pointed ? 'is-pointed' : 'is-rest'}
              x={index * step + gap / 2}
              y={TREND_HEIGHT - 1 - height}
              width={step - gap}
              height={height}
              rx="1.5"
            />
          )
        })}
        <rect className="chart-base" y={TREND_HEIGHT - 1} width={WIDTH} height="1" />
        <line className="chart-average" x2={WIDTH} y1={averageY} y2={averageY} />
      </svg>
      {bar && (
        <DayCard
          isLeft={pointed! >= Math.floor(bars.length / 2)}
          title={nameOf(bar)}
          value={bar[measure] > 0 ? format(bar[measure]) : t('no usage')}
        >
          {modelRows(bar, measure).map(row => (
            <div key={row.name} className="day-card-row"><Middle text={row.name} /><span>{format(row.value)}</span></div>
          ))}
        </DayCard>
      )}
    </div>
  )
}

/// The CLI sends no more than five for each day.
const MODEL_LIMIT = 5

/// The largest ones, and what is left of the total.
function modelRows(bar: TrendBar, measure: 'cost' | 'tokens'): Array<{ name: string; value: number }> {
  const largest = bar.models.map(model => ({ name: model.name, value: model[measure] })).sort((a, b) => b.value - a.value).slice(0, MODEL_LIMIT)
  const rest = bar[measure] - largest.reduce((sum, row) => sum + row.value, 0)
  return largest.length > 0 && rest > Math.max(0.005, bar[measure] * 0.001) ? [...largest, { name: t('Others'), value: rest }] : largest
}

function pointIn(event: PointerEvent<SVGSVGElement>) {
  const { left, top } = event.currentTarget.getBoundingClientRect()
  return { x: event.clientX - left, y: event.clientY - top }
}

/// What one bar or one day stands for, over the half of the chart the pointer is not in.
function DayCard({ isLeft, title, value, children }: { isLeft: boolean; title: string; value: string; children?: ReactNode }) {
  return (
    <div className={`day-card ${isLeft ? 'is-left' : ''}`} aria-hidden="true">
      <div className="day-card-head"><span>{title}</span><span>{value}</span></div>
      {children}
    </div>
  )
}

const WEEKS = 43
const STEP = 7.6
const SQUARE = 6.4
const MAP_TOP = 14

export function CalendarMap({ days }: { days: DailyEntry[] }) {
  const { short } = useMoney()
  const weeks = calendarWeeks(days, WEEKS)
  const { peak, average, activeDays, dayCount } = calendarStats(weeks)
  return (
    <div className="stack">
      <DayMap weeks={weeks} />
      <FigureTriple figures={[
        { label: t('Peak'), value: short(peak?.cost ?? 0), note: peak ? monthDay(peak.date) : '' },
        { label: t('Average'), value: short(average), note: t('per active day') },
        { label: t('Active days'), value: String(activeDays), note: t('of %lld', dayCount) },
      ]} />
    </div>
  )
}

/// One square a day, a column a week, stronger where a day cost more.
function DayMap({ weeks }: { weeks: MapDay[][] }) {
  const { short } = useMoney()
  const [pointed, setPointed] = useState<{ week: number; day: MapDay } | null>(null)
  const detail = (day: MapDay) => `${callCount(day.calls)} · ${t('%@ tokens', formatTokens(day.tokens))}`
  return (
    <div className="chart day-map">
      <svg
        width={WEEKS * STEP}
        height={MAP_TOP + 7 * STEP}
        role="list"
        aria-label={t('Calendar')}
        onPointerMove={event => {
          const { x, y } = pointIn(event)
          const week = Math.floor(x / STEP)
          const day = weeks[week]?.[Math.floor((y - MAP_TOP) / STEP)]
          setPointed(day && !day.isFuture ? { week, day } : null)
        }}
        onPointerLeave={() => setPointed(null)}
      >
        <rect width="100%" height="100%" fill="transparent" />
        {weeks.map((week, column) => week.map((day, row) => !day.isFuture && (
          <rect
            key={day.date}
            role={day.calls > 0 ? 'listitem' : undefined}
            aria-label={day.calls > 0 ? `${prettyDate(day.date)}: ${short(day.cost)}, ${detail(day)}` : undefined}
            className={`${day.level > 0 ? 'is-chosen' : 'is-empty'} ${day.date === pointed?.day.date ? 'is-ringed' : ''}`}
            fillOpacity={day.level > 0 ? 0.1 + 0.225 * day.level : undefined}
            x={column * STEP}
            y={MAP_TOP + row * STEP}
            width={SQUARE}
            height={SQUARE}
            rx="1.4"
          />
        )))}
        {/* A month is named where its first day is, unless the name would run over the edge. */}
        {weeks.slice(0, -2).map((week, column) => {
          const first = week.find(day => day.date.endsWith('-01'))
          return first && <text key={first.date} x={column * STEP} y="9">{monthName(first.date)}</text>
        })}
      </svg>
      {pointed && (
        <DayCard
          isLeft={pointed.week >= Math.floor(WEEKS / 2)}
          title={prettyDate(pointed.day.date)}
          value={pointed.day.cost > 0 || pointed.day.calls > 0 ? short(pointed.day.cost) : t('no usage')}
        >
          {pointed.day.calls > 0 && detail(pointed.day)}
        </DayCard>
      )}
    </div>
  )
}

export function ForecastView({ days }: { days: DailyEntry[] }) {
  const { full, short } = useMoney()
  const stats = forecast(days)
  const { projection, previousMonthTotal: last } = stats
  return (
    <div className="stack">
      <div className="lead-row">
        <LeadFigure label={t('On pace for')} value={full(projection)} note={t('by %@', monthDay(stats.lastDay))} />
        <LeadFigure label={t('So far')} value={full(stats.monthToDate)} note={t('Month to date')} isTrailing />
      </div>
      <ForecastChart stats={stats} />
      <FigureTriple figures={[
        { label: t('Average'), value: short(stats.dailyAverage), note: t('per day') },
        { label: t('Last 7 days'), value: short(stats.weekTotal) },
        {
          label: t('Last month'),
          value: last === null ? t('not known') : short(last),
          note: last && stats.isPreviousMonthWhole ? signedPercent((projection / last - 1) * 100) : '',
        },
      ]} />
    </div>
  )
}

const FORECAST_HEIGHT = 84

function ForecastChart({ stats }: { stats: Forecast }) {
  const { projection, previousMonthTotal: last, running, daysInMonth } = stats
  const highest = Math.max(projection, last ?? 0, 0.01) * 1.04
  const x = (day: number) => day / daysInMonth * WIDTH
  const y = (amount: number) => FORECAST_HEIGHT - 1 - amount / highest * (FORECAST_HEIGHT - 8)
  const line = [0, ...running].map((amount, day) => `${x(day)},${y(amount)}`).join(' ')
  const now = { x: x(running.length), y: y(running[running.length - 1]) }
  return (
    <div aria-hidden="true">
      <svg className="forecast-chart" width={WIDTH} height={FORECAST_HEIGHT}>
        {last !== null && <line className="is-last" x2={WIDTH} y1={y(last)} y2={y(last)} />}
        <polygon points={`${line} ${now.x},${FORECAST_HEIGHT - 1}`} />
        <polyline points={line} />
        <line className="is-ahead" x1={now.x} y1={now.y} x2={WIDTH} y2={y(projection)} />
        <circle cx={now.x} cy={now.y} r="3" />
        <rect className="chart-base" y={FORECAST_HEIGHT - 1} width={WIDTH} height="1" />
      </svg>
      <div className="forecast-legend forecast-chart">
        <Key className="is-past" label={t('so far')} />
        <Key className="is-ahead" label={t('on pace')} />
        {last !== null && <Key className="is-last" label={t('last month')} />}
      </div>
    </div>
  )
}

const Key = ({ className, label }: { className: string; label: string }) => (
  <span><svg width="14" height="3"><line className={className} x2="14" y1="1.5" y2="1.5" /></svg>{label}</span>
)
