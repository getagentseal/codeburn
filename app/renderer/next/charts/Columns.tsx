import { Fragment, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { tipOn, useMarks, walkMarks, type TipText } from './Tip'

export type Tick = { at: number; text: string }
export type ColumnMark = {
  key: string | number
  /** Nothing is known about it: a line has a gap here. */
  unknown?: boolean
  /** One height for each of `colors`, the first at the bottom. */
  values: number[]
  sum: number
  amount: string
  tick: string
  label: string
  now?: boolean
  /** Shown elsewhere on the page. Marks that can be chosen all say whether they are. */
  on?: boolean
  /** A dot above it. */
  flag?: boolean
  pale?: boolean
  tip: () => TipText
  onOpen?: () => void
}

/** The width of an element, 0 where nothing is laid out. */
export function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => setWidth(element.clientWidth)
    measure()
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    watch?.observe(element)
    return () => watch?.disconnect()
  }, [ref])
  return width
}

/** `values` of the height, each in the middle of its column. */
function Area({ values, color }: { values: Array<number | null>; color: string }) {
  const runs: Array<{ from: number; tops: number[] }> = []
  values.forEach((value, i) => {
    if (value === null) return
    if (i === 0 || values[i - 1] === null) runs.push({ from: i, tops: [] })
    runs.at(-1)!.tops.push(1 - value)
  })
  return (
    <svg className="cb-area" viewBox={`0 0 ${values.length} 1`} preserveAspectRatio="none" aria-hidden="true" style={{ '--c': color }}>
      {runs.map(({ from, tops }) => {
        const to = from + tops.length, line = `${from},${tops[0]} ${tops.map((top, i) => `${from + i + 0.5},${top}`).join(' ')} ${to},${tops.at(-1)}`
        return <Fragment key={from}><path d={`M${from},1 ${line} ${to},1Z`} /><path d={`M${line}`} /></Fragment>
      })}
    </svg>
  )
}

const LETTER = 7
/** Chinese, Japanese and Korean letters are twice as wide. */
export const lettersOf = (text: string) => [...text].reduce((sum, letter) => sum + (letter > '\u2e80' ? 2 : 1), 0)
export const axisWidth = (ticks: Tick[]) => Math.max(40, 12 + 7.5 * Math.max(0, ...ticks.map(tick => tick.text.length)))

/** Lines and amounts behind a chart, from the lowest tick up. */
export function Grid({ ticks }: { ticks: Tick[] }) {
  const top = ticks.at(-1)?.at || 1
  return (
    <div className="cb-grid" aria-hidden="true">
      {ticks.map(tick => <i key={tick.at} style={{ bottom: `${tick.at / top * 100}%` }} />)}
      {ticks.map(tick => <span key={tick.at} style={{ bottom: `${tick.at / top * 100}%` }}>{tick.text}</span>)}
    </div>
  )
}

export function Columns({ label, columns, colors, ticks, average, from, area, grouped }: {
  label: string
  /** Where names start when there is no room for all. */
  from: 'start' | 'end'
  columns: ColumnMark[]
  colors: Array<{ color: string; hatched?: boolean }>
  ticks: Tick[]
  average: number | null
  /** One line with everything under it filled, in place of columns: for something that is carried on, not added up. */
  area?: boolean
  grouped?: boolean
}) {
  const row = useRef<HTMLDivElement>(null)
  useMarks(row)
  const top = ticks.at(-1)?.at || 1
  const room = useWidth(row) / columns.length
  const longest = Math.max(...columns.map(column => lettersOf(column.tick))) * LETTER + (columns.length > 8 ? 20 : 6)
  const step = room > 0 ? Math.max(1, Math.ceil(longest / room)) : 1
  const fits = room > 0 && lettersOf(columns.at(-1)?.tick ?? '') * LETTER <= room
  const amounts = room > 0 && columns.every(column => column.amount.length * LETTER + 4 <= room)
  return (
    <div className="cb-chart" style={{ '--axis': `${axisWidth(ticks)}px` }}>
      <Grid ticks={ticks} />
      {area && <Area values={columns.map(column => column.unknown ? null : column.sum / top)} color={colors[0]!.color} />}
      <div ref={row} className={(fits ? 'cb-columns fits' : 'cb-columns') + (grouped ? ' grouped' : '')} role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {columns.map((column, i) => (
          <button
            key={column.key} type="button" data-mark className={column.pale ? 'cb-column pale' : 'cb-column'} aria-pressed={column.on} tabIndex={i ? -1 : 0} aria-label={column.label} aria-current={column.now ? 'date' : undefined}
            aria-disabled={column.onOpen ? undefined : true} onClick={column.onOpen} style={{ '--t': `${column.sum / top} * var(--h, var(--chart-height))` }} {...tipOn(column.tip)}
          >
            <span>{(from === 'start' ? i : columns.length - 1 - i) % step ? '' : column.tick}</span>
            <div>{column.flag && <s />}{!area && column.values.map((value, j) => (grouped || value > 0) && <i key={j} className={colors[j].hatched ? 'cb-hatch' : undefined} style={{ '--v': `${value / top * 100}%`, '--c': colors[j].color }} />)}</div>
            {amounts && column.sum > 0 && <em aria-hidden="true">{column.amount}</em>}
          </button>
        ))}
      </div>
      {average !== null && <div className="cb-average" style={{ bottom: `calc(24px + ${average / top} * var(--h, var(--chart-height)))` }} />}
    </div>
  )
}
