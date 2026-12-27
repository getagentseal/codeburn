import { useRef } from 'react'

import { tipOn, useMarks, walkMarks, type TipText } from './Tip'
import { axisWidth, Grid, type Tick } from './Columns'

export type Dot = { key: string; x: number; cost: number; big: boolean; label: string; tip: () => TipText; onOpen: () => void }

/** One dot for each session: when it began, and what it cost. */
export function Dots({ label, dots, ticks, names, border }: {
  label: string
  dots: Dot[]
  ticks: Tick[]
  names: Array<{ at: number; text: string }>
  /** What the cheapest of the costly sessions cost. */
  border: number | null
}) {
  const top = ticks.at(-1)?.at || 1
  const plane = useRef<HTMLDivElement>(null)
  useMarks(plane)
  return (
    <div className="cb-chart grow" style={{ '--axis': `${axisWidth(ticks)}px` }}>
      <Grid ticks={ticks} />
      <div ref={plane} className={dots.length > 150 ? 'cb-plane many' : 'cb-plane'} role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {border !== null && <i className="half" style={{ '--y': `${border / top * 100}%` }} />}
        {dots.map((dot, i) => (
          <button
            key={dot.key} type="button" data-mark tabIndex={i ? -1 : 0} className="cb-spot" aria-label={dot.label} onClick={dot.onOpen}
            style={{ '--x': `${dot.x * 100}%`, '--y': `${dot.cost / top * 100}%`, '--c': dot.big ? 'var(--accent)' : 'var(--series-4)' }} {...tipOn(dot.tip)}
          />
        ))}
      </div>
      <div className="cb-days" aria-hidden="true">{names.map(name => <span key={name.at} style={{ '--x': `${name.at * 100}%` }}>{name.text}</span>)}</div>
    </div>
  )
}
