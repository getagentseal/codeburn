import { useRef, useState } from 'react'

import { formatMoney } from '../../lib/format'
import type { Band, Stop, Stream as Layout } from '../overview/story'
import { hideTip, tipOn, useMarks, walkMarks, type TipText } from './Tip'

/** Names in columns, with bands for how much goes from one to the next. Pointing at
 *  a name follows it through the whole picture. */
export function Stream({ label, stream, titles, nameOf, tipOf, bandTip, onOpen }: {
  label: string
  stream: Layout
  titles: string[]
  nameOf: (stop: Stop) => string
  tipOf: (stop: Stop) => TipText
  bandTip: (band: Band) => TipText
  /** Undefined for a name that opens nothing. */
  onOpen: (stop: Stop) => (() => void) | undefined
}) {
  const [followed, setFollowed] = useState<Stop | null>(null)
  const picture = useRef<HTMLDivElement>(null)
  useMarks(picture)
  // The layout is made anew with every answer, the place of a name is not.
  const on = followed && stream.stops.find(stop => stop.id === followed.id)
  const through = on && stream.bands.map(band => ({
    band, share: band.trips.reduce((sum, i) => sum + (stream.trips[i].at[on.column] === on.index ? stream.trips[i].cost : 0), 0) / band.cost,
  })).filter(part => part.share > 0)
  const x = (column: number) => column === 2 ? '100% - var(--last)' : `(100% - var(--last)) * ${column / 2}`
  const w = (column: number) => column === 2 ? 'var(--last)' : '(100% - var(--last)) / 2 - 18px'
  return (
    <div ref={picture} className="cb-stream" style={{ '--h': `${stream.height}px` }} role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
      {titles.map((title, column) => <p key={title} aria-hidden="true" style={{ '--x': `calc(${x(column)})`, '--w': `calc(${w(column)})` }}>{title}</p>)}
      <svg viewBox={`0 0 100 ${stream.height}`} preserveAspectRatio="none" aria-hidden="true" className={on ? 'on' : undefined}>
        <g>{stream.bands.map(band => <path key={band.id} d={band.path} style={{ '--c': band.color }} {...tipOn(() => bandTip(band))} />)}</g>
        {through && <g className="over">{through.map(({ band, share }) => <path key={band.id} d={stream.bandPath(band, share)} style={{ '--c': band.color }} />)}</g>}
      </svg>
      {stream.stops.map((stop, i) => {
        const open = onOpen(stop)
        const tip = tipOn(() => tipOf(stop))
        const leave = () => { setFollowed(null); hideTip() }
        return (
          <button
            key={stop.id} type="button" data-mark tabIndex={i ? -1 : 0} className="cb-stop" aria-disabled={open ? undefined : true} onClick={open}
            aria-label={`${titles[stop.column]}: ${nameOf(stop)}, ${formatMoney(stop.cost)}`}
            style={{ '--x': `calc(${x(stop.column)})`, '--w': `calc(${w(stop.column)})`, '--y': `${stop.top}px`, '--v': `${stop.height}px`, ...(stop.color ? { '--c': stop.color } : {}) }}
            onPointerEnter={event => { setFollowed(stop); tip.onPointerEnter(event) }} onFocus={event => { setFollowed(stop); tip.onFocus(event) }} onPointerLeave={leave} onBlur={leave}
          >
            <span><b className="cb-cut">{nameOf(stop)}</b><em>{formatMoney(stop.cost)}</em></span>
          </button>
        )
      })}
    </div>
  )
}
