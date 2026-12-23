import { useMemo } from 'react'

import { t } from '../../i18n'
import { formatCompact, formatMoney, moneyTicks } from '../../lib/format'
import { tightTicks } from '../../lib/chartAxis'
import { contiguousDailyWindow, localDateKey } from '../../lib/period'
import type { DailyHistoryEntry, OverviewBlock } from '../../lib/types'
import { Columns, type ColumnMark } from '../charts/Columns'
import { Strip } from '../charts/Strip'
import { shiftDays } from '../frame/dates'
import { Segments } from '../frame/Segments'
import { dayTick, longDay, plainDay, shortDay, weekdayName } from '../text'
import { Card } from './Card'
import { tipOn } from '../charts/Tip'
import { useKept } from '../place'
import { wayTo, type Ways } from './open'
import { averageOf, colorsOf, columnsOf, hasTokens, mostlyKnown, partsOf, peakOf, SPLITS, type Measure, type Part, type SplitBy } from './story'

const STRIP_DAYS = 366

// What was looked at last, for as long as the app runs.
let last: { by: SplitBy; measure: Measure } = { by: 'model', measure: 'cost' }

export const nameOf = (part: Pick<Part, 'name'>) => part.name === null ? t('next.over.other') : part.name ?? t('next.over.unknown')

const upper = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1)

export function ChartCard({ block, whole, daily, ways }: {
  block: OverviewBlock
  /** The same days without the tool filter, for the colors. */
  whole?: OverviewBlock
  daily: DailyHistoryEntry[]
  ways: Ways
}) {
  const [shown, setShown] = useKept('chart', last)
  const choose = (next: Partial<typeof last>) => { last = { ...last, ...shown, ...next }; setShown(last) }
  const { by } = shown
  const split = block.splits[by]
  const counted = hasTokens(split)
  const measure: Measure = counted && (shown.measure === 'tokens' || block.total.cost <= 0) ? 'tokens' : 'cost'
  const amount = measure === 'cost' ? formatMoney : formatCompact
  const today = localDateKey(new Date())
  const { bucket } = block

  const parts = useMemo(() => partsOf(by, split, colorsOf(by, split, whole?.splits[by])), [by, split, whole])
  const columns = useMemo(() => columnsOf(block, by, measure, parts), [block, by, measure, parts])
  const strip = useMemo(() => {
    const from = daily.reduce((first, day) => day.date < first ? day.date : first, today), oldest = shiftDays(today, 1 - STRIP_DAYS)
    return from < today ? contiguousDailyWindow(daily, from > oldest ? from : oldest, today).map(day => ({ day: day.date, cost: day.cost, used: day.cost > 0 || day.calls > 0 })) : null
  }, [daily, today])

  const live = parts.parts.map((part, i) => ({ part, i })).filter(({ i }) => columns.some(column => column.values[i] > 0))
  const peak = peakOf(columns)
  const average = averageOf(block, columns)
  const top = Math.max(0, ...columns.map(column => column.sum))
  const ticks = measure === 'cost' ? moneyTicks(top) : tightTicks(top).map(at => ({ at, text: formatCompact(at) }))
  const few = columns.length <= 8

  const per = t(`next.over.chart.per.${measure}.${bucket}`)
  const unplaced = block.unplaced?.[measure] ?? 0
  const title = () => {
    if (!peak) return t(columns.some(column => column.used) ? 'next.over.noPrices' : 'next.over.chart.none')
    if (!mostlyKnown(unplaced, block.total[measure])) return per
    const { at, sum } = peak.column
    const when: Record<string, string> = bucket === 'hour' ? { from: `${at}:00`, to: `${Number(at) + 1}:00` } : { day: bucket === 'day' ? longDay(String(at)) : plainDay(String(at)) }
    if (peak.alone && !unplaced) return t(`next.over.chart.only.${bucket}`, when)
    if (columns.some(column => column !== peak.column && amount(column.sum) === amount(sum))) return per
    // Eight days hold one weekday twice.
    const how = bucket === 'day' && few && !columns.some(column => column !== peak.column && column.sum > 0 && weekdayName(String(column.at)) === weekdayName(String(at))) ? 'weekday' : bucket
    return upper(t(`next.over.chart.${measure}.${how}`, { ...when, ...(how === 'weekday' ? { day: weekdayName(String(at)) } : {}), amount: amount(sum) }))
  }
  const tick = (at: string | number) => typeof at === 'number' ? `${at}:00` : at === today ? t('next.period.today') : few ? dayTick(at) : shortDay(at)
  const marks = columns.map((column, i): ColumnMark => {
    const at = column.at
    const name = typeof at === 'number' ? t('next.over.chart.hours', { from: `${at}:00`, to: `${at + 1}:00` }) : bucket === 'week' ? t('next.over.chart.weekOf', { day: plainDay(at) }) : longDay(at)
    const onOpen = bucket === 'day' && typeof at === 'string' && columns.length > 1 && column.used ? () => ways.day(at) : undefined
    return {
      key: at, values: column.values, sum: column.sum, amount: amount(column.sum), tick: tick(at), now: at === today,
      label: column.unknown ? `${name}, ${t('next.over.dayUnknown')}` : `${name}, ${amount(column.sum)}`, onOpen,
      tip: () => ({
        name, amount: amount(column.sum),
        lines: live.filter(({ i }) => column.values[i] > 0).map(({ part, i }) => ({ name: nameOf(part), amount: amount(column.values[i]), color: part.color, hatched: part.row === undefined })),
        note: column.unknown ? t('next.over.dayUnknown') : !column.used ? t('next.over.dayUnused') : [column.sum <= 0 && t('next.over.noPrices'), onOpen && t('next.over.openDay')].filter(Boolean).join('. '),
      }),
    }
  })

  return (
    <Card
      title={title()} hint={title() === per ? undefined : per}
      action={<Segments
        look="small" label={t('next.over.chart.measure')} value={measure} onChange={value => choose({ measure: value })}
        options={[
          { value: 'cost', label: t('next.over.cost'), ...(block.total.cost > 0 ? {} : { off: t('next.over.noPrices') }) },
          { value: 'tokens', label: t('next.over.tokens'), ...(counted ? {} : { off: t('next.over.chart.noTokens') }) },
        ]}
      />}
    >
      <div className="cb-by">
        <span aria-hidden="true">{t('next.over.chart.by')}</span>
        <Segments look="tabs" label={t('next.over.chart.by')} value={by} onChange={value => choose({ by: value })} options={SPLITS.map(value => ({ value, label: t(`next.over.split.${value}`) }))} />
      </div>
      <Columns label={title()} columns={marks} from={bucket === 'hour' ? 'start' : 'end'} colors={parts.parts.map(part => ({ color: part.color, hatched: part.row === undefined }))} ticks={ticks} average={average} />
      <ul className="cb-legend">
        {live.map(({ part, i }) => {
          const way = part.row === undefined ? undefined : wayTo(by, split.rows[part.row], ways)
          const inside = <><i className={part.row === undefined ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': part.color }} /><span className="cb-cut">{nameOf(part)}</span></>
          return <li key={part.id}>{way ? <button type="button" className="cb-named" onClick={way.open} {...tipOn(() => ({ name: nameOf(part), amount: amount(columns.reduce((sum, column) => sum + column.values[i], 0)), note: t(way.filters ? 'next.over.only' : 'next.over.itsSessions') }))}>{inside}</button> : inside}</li>
        })}
        {average !== null && <li className="cb-sub"><i className="line" />{t('next.over.chart.average', { amount: amount(average) })}</li>}
      </ul>
      {block.unplaced && block.unplaced.cost >= 0.005 && <p className="cb-hint">{t('next.over.chart.unplaced', { amount: formatMoney(block.unplaced.cost) })}</p>}
      {strip && <Strip days={strip} from={block.total.from} to={block.total.to} onOpen={ways.day} />}
    </Card>
  )
}
