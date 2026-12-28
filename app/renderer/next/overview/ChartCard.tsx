import { useMemo } from 'react'

import { t } from '../../i18n'
import { formatCompact, isEstimatedCost, moneyTicks } from '../../lib/format'
import { tightTicks } from '../../lib/chartAxis'
import { contiguousDailyWindow, localDateKey } from '../../lib/period'
import type { DailyHistoryEntry, DateRange, OverviewBlock } from '../../lib/types'
import { Columns, type ColumnMark } from '../charts/Columns'
import { Strip } from '../charts/Strip'
import { shiftDays } from '../frame/dates'
import { Segments } from '../frame/Segments'
import { columnName, columnTick, hourText, longDay, plainDay, useCostText, weekdayName } from '../text'
import { Card } from './Card'
import { tipOn } from '../charts/Tip'
import { useKept } from '../place'
import { wayTo, type Ways } from './open'
import { averageOf, colorsOf, columnsOf, hasTokens, mostlyKnown, partsOf, peakOf, SPLITS, type Column, type Measure, type Part, type SplitBy } from './story'

const STRIP_DAYS = 366
const tokens = (day: DailyHistoryEntry) => (day.inputTokens ?? 0) + (day.outputTokens ?? 0) + (day.cacheReadTokens ?? 0) + (day.cacheWriteTokens ?? 0)

// What was looked at last, for as long as the app runs.
let last: { by: SplitBy; measure: Measure } = { by: 'model', measure: 'cost' }

export const nameOf = (part: Pick<Part, 'name'>) => part.name === null ? t('next.over.other') : part.name ?? t('next.over.unknown')

const upper = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1)

export function ChartCard({ block, whole, daily, sharedRange, read, ways }: {
  block: OverviewBlock
  /** The same days without the tool filter, for the colors. */
  whole?: OverviewBlock
  daily: DailyHistoryEntry[]
  sharedRange?: DateRange
  /** When the numbers were read. The days since then are not known yet. */
  read: string
  ways: Ways
}) {
  const [shown, setShown] = useKept('chart', last)
  const choose = (next: Partial<typeof last>) => { last = { ...last, ...shown, ...next }; setShown(last) }
  const { by } = shown
  const split = block.splits[by]
  const counted = hasTokens(split)
  const measure: Measure = counted && (shown.measure === 'tokens' || block.total.cost <= 0) ? 'tokens' : 'cost'
  const money = useCostText(), amount = (value: number, guess?: boolean) => measure === 'cost' ? money(value, guess) : formatCompact(value)
  const guess = (column: Column) => block.estimated && isEstimatedCost(column.sum, column.estimated)
  const guessIn = (part: Part) => part.row === undefined ? undefined : isEstimatedCost(split.rows[part.row].cost, split.rows[part.row].estimated)
  const today = localDateKey(new Date())
  const { bucket } = block

  const parts = useMemo(() => partsOf(by, split, colorsOf(by, split, whole?.splits[by])), [by, split, whole])
  const columns = useMemo(() => columnsOf(block, by, measure, parts), [block, by, measure, parts])
  const strip = useMemo(() => {
    const until = localDateKey(new Date(read)), from = daily.reduce((first, day) => day.date < first ? day.date : first, until), oldest = shiftDays(until, 1 - STRIP_DAYS)
    return from < until ? contiguousDailyWindow(daily, from > oldest ? from : oldest, until).map(day => ({ day: day.date, cost: day.cost, used: day.cost > 0 || day.calls > 0 || (!!sharedRange && tokens(day) > 0) })) : null
  }, [daily, read, sharedRange])

  // The splits belong to this computer. Only the daily series spans devices.
  if (sharedRange) {
    const { from, to } = sharedRange
    const first = daily[0]?.date
    const rows = first ? contiguousDailyWindow(daily, first > from ? first : from, to) : []
    const hasCost = rows.some(day => day.cost > 0)
    const hasCount = rows.some(day => tokens(day) > 0)
    const unit = hasCount && (!hasCost || shown.measure === 'tokens') ? 'tokens' : 'cost'
    const marks = rows.map((day): ColumnMark => {
      const sum = unit === 'cost' ? day.cost : tokens(day)
      const name = longDay(day.date), amount = unit === 'cost' ? money(sum) : formatCompact(sum)
      return {
        key: day.date, values: [sum], sum, amount, tick: columnTick(day.date, rows.length <= 8),
        label: name + ', ' + amount, now: day.date === today, tip: () => ({ name, amount }),
        onOpen: rows.length > 1 && (day.calls || day.cost || tokens(day)) ? () => ways.day(day.date) : undefined,
      }
    })
    const top = Math.max(0, ...marks.map(mark => mark.sum))
    const ticks = unit === 'cost' ? moneyTicks(top) : tightTicks(top).map(at => ({ at, text: formatCompact(at) }))
    const label = t(`next.over.chart.per.${unit}.day`)
    return (
      <Card title={t('next.filter.allComputers')} hint={label}
        action={hasCost && hasCount && <Segments look="small" label={t('next.over.chart.measure')} value={unit}
          onChange={(measure: Measure) => choose({ measure })}
          options={[{ value: 'cost', label: t('next.over.cost') }, { value: 'tokens', label: t('next.over.tokens') }]} />}>
        {top > 0 ? <Columns label={label} columns={marks} colors={[{ color: 'var(--accent)' }]} ticks={ticks} average={null} from="end" />
          : <p className="cb-sub">{t('next.over.chart.none')}</p>}
        {strip && <Strip days={strip} from={from} to={to} onOpen={ways.day} />}
      </Card>
    )
  }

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
    const when: Record<string, string> = bucket === 'hour' ? { from: hourText(Number(at)), to: hourText(Number(at) + 1) } : { day: bucket === 'day' ? longDay(String(at)) : plainDay(String(at)) }
    if (peak.alone && !unplaced) return t(`next.over.chart.only.${bucket}`, when)
    if (columns.some(column => column !== peak.column && amount(column.sum) === amount(sum))) return per
    // Eight days hold one weekday twice.
    const how = bucket === 'day' && few && !columns.some(column => column !== peak.column && column.sum > 0 && weekdayName(String(column.at)) === weekdayName(String(at))) ? 'weekday' : bucket
    return upper(t(`next.over.chart.${measure}.${how}`, { ...when, ...(how === 'weekday' ? { day: weekdayName(String(at)) } : {}), amount: amount(sum, guess(peak.column)) }))
  }
  const marks = columns.map((column, i): ColumnMark => {
    const at = column.at
    const name = columnName(at, bucket)
    const onOpen = bucket === 'day' && typeof at === 'string' && columns.length > 1 && column.used ? () => ways.day(at) : undefined
    return {
      key: at, values: column.values, sum: column.sum, amount: amount(column.sum, guess(column)), tick: columnTick(at, few), now: at === today,
      label: column.unknown ? `${name}, ${t('next.over.dayUnknown')}` : `${name}, ${amount(column.sum, guess(column))}`, onOpen,
      tip: () => ({
        name, amount: amount(column.sum, guess(column)),
        lines: live.filter(({ i }) => column.values[i] > 0).map(({ part, i }) => ({ name: nameOf(part), amount: amount(column.values[i], guess(column) === false ? false : guessIn(part)), color: part.color, hatched: part.row === undefined })),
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
          return <li key={part.id}>{way ? <button type="button" className="cb-named" onClick={way.open} {...tipOn(() => ({ name: nameOf(part), amount: amount(columns.reduce((sum, column) => sum + column.values[i], 0), guessIn(part)), note: t(way.filters ? 'next.over.only' : 'next.over.itsSessions') }))}>{inside}</button> : inside}</li>
        })}
        {average !== null && <li className="cb-sub"><i className="cb-stroke dashed" />{t('next.over.chart.average', { amount: amount(average) })}</li>}
      </ul>
      {block.unplaced && block.unplaced.cost >= 0.005 && <p className="cb-hint">{t('next.over.chart.unplaced', { amount: money(block.unplaced.cost) })}</p>}
      {strip && sharedRange && <p className="cb-sub">{t('next.filter.sharedRange')}</p>}
      {strip && <Strip days={strip} from={block.total.from} to={block.total.to} onOpen={ways.day} />}
    </Card>
  )
}
