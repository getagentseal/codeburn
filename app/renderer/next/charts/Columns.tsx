import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { tipOn, useMarks, walkMarks, type TipText } from './Tip'

export type Tick = { at: number; text: string }
export type ColumnMark = {
  key: string | number
  /** One height for each of `colors`, the first at the bottom. */
  values: number[]
  sum: number
  amount: string
  tick: string
  label: string
  now?: boolean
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

const LETTER = 7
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

export function Columns({ label, columns, colors, ticks, average, from }: {
  label: string
  /** Where names start when there is no room for all. */
  from: 'start' | 'end'
  columns: ColumnMark[]
  colors: Array<{ color: string; hatched?: boolean }>
  ticks: Tick[]
  average: number | null
}) {
  const row = useRef<HTMLDivElement>(null)
  useMarks(row)
  const top = ticks.at(-1)?.at || 1
  const room = useWidth(row) / columns.length
  const longest = Math.max(...columns.map(column => column.tick.length)) * LETTER + (columns.length > 8 ? 20 : 6)
  const step = room > 0 ? Math.max(1, Math.ceil(longest / room)) : 1
  const amounts = room > 0 && columns.every(column => column.amount.length * LETTER + 4 <= room)
  return (
    <div className="cb-chart" style={{ '--axis': `${axisWidth(ticks)}px` }}>
      <Grid ticks={ticks} />
      <div ref={row} className="cb-columns" role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {columns.map((column, i) => (
          <button
            key={column.key} type="button" data-mark className="cb-column" tabIndex={i ? -1 : 0} aria-label={column.label} aria-current={column.now ? 'date' : undefined}
            aria-disabled={column.onOpen ? undefined : true} onClick={column.onOpen} style={{ '--t': `${column.sum / top} * var(--h, var(--chart-height))` }} {...tipOn(column.tip)}
          >
            <span>{(from === 'start' ? i : columns.length - 1 - i) % step ? '' : column.tick}</span>
            <div>{column.values.map((value, j) => value > 0 && <i key={j} className={colors[j].hatched ? 'cb-hatch' : undefined} style={{ '--v': `${value / top * 100}%`, '--c': colors[j].color }} />)}</div>
            {amounts && column.sum > 0 && <em aria-hidden="true">{column.amount}</em>}
          </button>
        ))}
      </div>
      {average !== null && <div className="cb-average" style={{ bottom: `calc(24px + ${average / top} * var(--h, var(--chart-height)))` }} />}
    </div>
  )
}
