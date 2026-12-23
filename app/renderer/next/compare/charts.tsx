import { useMemo, useRef, type CSSProperties } from 'react'

import { axisWidth, Grid, lettersOf, useWidth, type Tick } from '../charts/Columns'
import { tipOn, useMarks, walkMarks, type TipText } from '../charts/Tip'
import { COLORS, SIDES, type Pair } from './pair'

const LETTER = 7.8

/** The ticks whose words have room on `width`, from the first on. All of them where nothing is laid out. */
export function spaced(ticks: Tick[], width: number): Tick[] {
  let end = -Infinity
  return width <= 0 ? ticks : ticks.filter(({ at, text }) => {
    const half = (text.length * 7 + 10) / 2
    if (at * width - half < end) return false
    end = at * width + half
    return true
  })
}

// --- two values on one line ---

export type DuelRow = {
  key: string
  name: string
  sub?: string
  /** Where on the line, from 0 to 1, and what it says. */
  at: Pair<number>
  text: Pair<string>
  /** The one in bold. */
  best?: 'a' | 'b'
  tip: () => TipText
  onOpen?: () => void
}

/** A line for each row with one dot for each of two models. */
export function Duel({ label, rows, marks, top }: { label: string; rows: DuelRow[]; marks: Tick[]; /** The names of the marks stand above. */ top?: boolean }) {
  const list = useRef<HTMLDivElement>(null), axis = useRef<HTMLDivElement>(null)
  const ticks = spaced(marks, useWidth(axis))
  useMarks(list)
  const room = Math.max(...rows.flatMap(row => [row.text.a.length, row.text.b.length])) * LETTER + 14
  const first = top ? 2 : 1
  const words = <div ref={axis} className="cb-compare-axis" aria-hidden="true" style={{ gridRow: top ? 1 : rows.length + 1 }}>{ticks.map(mark => <span key={mark.at} style={{ '--x': `${mark.at * 100}%` }}>{mark.text}</span>)}</div>
  return (
    <div ref={list} className={room > 85 ? 'cb-list cb-compare-duel wide' : 'cb-list cb-compare-duel'} role="group" aria-label={label} onKeyDown={event => walkMarks(event)} style={{ '--cols': 'minmax(0, 1fr) minmax(0, 1.7fr)', '--fold': 'minmax(0, 1fr)', '--room': `${room}px` }}>
      <div className="cb-compare-lines" aria-hidden="true" style={{ gridRow: `${first} / span ${rows.length}` }}>{ticks.map(mark => <i key={mark.at} style={{ '--x': `${mark.at * 100}%` }} />)}</div>
      {words}
      {rows.map((row, i) => {
        const left = row.at.a <= row.at.b ? 'a' : 'b', right = left === 'a' ? 'b' : 'a'
        const Row = row.onOpen ? 'button' : 'div'
        return (
          <Row
            key={row.key} data-mark tabIndex={i ? -1 : 0} className="cb-row" style={{ gridRow: first + i }} {...(row.onOpen ? { type: 'button' as const, onClick: row.onOpen } : { role: 'img' })}
            aria-label={(tip => [tip.name, ...(tip.lines ?? []).map(line => `${line.name} ${line.amount}`)].join(', '))(row.tip())} {...tipOn(row.tip)}
          >
            <span>{row.name}{row.sub && <small>{row.sub}</small>}</span>
            <span className="cb-duel pic">
              <i className="way" style={{ '--x': `${row.at[left] * 100}%`, '--w': `${(row.at[right] - row.at[left]) * 100}%` }} />
              {SIDES.map(side => <i key={side} className="d" style={{ '--x': `${row.at[side] * 100}%`, '--c': COLORS[side] }} />)}
              {([[left, 'left'], [right, 'right']] as const).map(([side, place]) => <u key={side} className={[place, row.best === side && 'best'].filter(Boolean).join(' ')} style={{ '--x': `${row.at[side] * 100}%` }}>{row.text[side]}</u>)}
            </span>
          </Row>
        )
      })}
    </div>
  )
}

// --- every session as a dot ---

export type LaneDot = { key: string; at: number; label: string; tip: () => TipText; onOpen: () => void }
export type Lane = { key: string; name: string; note: string; color: string; dots: LaneDot[]; /** Where the middle one is. */ middle: number | null }

const LANE = 92
const DOT = 9

/** Dots side by side where there is room, else above and below one another. The more there are, the closer they stand. */
export function swarm(places: number[], width: number, height = LANE): number[] {
  const order = places.map((at, i) => ({ x: at * width, i })).sort((a, b) => a.x - b.x || a.i - b.i)
  const lay = (gap: number): number[] | null => {
    const most = Math.floor((height - DOT) / gap / 2), tops: number[] = [], laid: Array<{ x: number; y: number }> = []
    for (const { x, i } of order) {
      const near = laid.filter(dot => x - dot.x < gap)
      const free = (y: number) => !near.some(dot => (dot.x - x) ** 2 + (dot.y - y) ** 2 < gap ** 2 - 1)
      const y = Array.from({ length: most * 2 + 1 }, (_, step) => (step % 2 ? -1 : 1) * Math.ceil(step / 2) * gap).find(free)
      if (y === undefined) return null
      tops[i] = y
      laid.push({ x, y })
    }
    return tops
  }
  for (const gap of [DOT, 7, 5, 4, 3, 2]) { const tops = lay(gap); if (tops) return tops }
  return places.map((_, i) => (i * 7 % (height - DOT)) - (height - DOT) / 2)
}

export function Lanes({ label, lanes, ticks: marks }: { label: string; lanes: Lane[]; ticks: Tick[] }) {
  const box = useRef<HTMLDivElement>(null), plane = useRef<HTMLDivElement>(null)
  const room = useWidth(plane), width = room || 600, ticks = spaced(marks, room)
  useMarks(box)
  const tops = useMemo(() => lanes.map(lane => swarm(lane.dots.map(dot => dot.at), width)), [lanes, width])
  // The last amount stands in the middle under its line, which can be the edge.
  const beyond = Math.max(0, lettersOf(marks.at(-1)?.text ?? '') * 3.5 - 14)
  const first = lanes.findIndex(lane => lane.dots.length > 0)
  let mark = 0
  return (
    <div ref={box} className="cb-compare-lanes" role="group" aria-label={label} onKeyDown={event => walkMarks(event)} style={{ marginRight: beyond }}>
      <div className="cb-compare-lines" aria-hidden="true">{ticks.map(tick => <i key={tick.at} style={{ '--x': `${tick.at * 100}%` }} />)}</div>
      {lanes.map((lane, i) => (
        <div key={lane.key}>
          <p><b>{lane.name}</b> <span className="cb-sub">{lane.note}</span></p>
          {lane.dots.length > 0 && <div ref={i === first ? plane : undefined} className={lane.dots.length > 150 ? 'cb-plane many' : 'cb-plane'} style={{ '--h': `${LANE}px`, '--c': lane.color }}>
            {lane.dots.map((dot, j) => (
              <button
                key={dot.key} type="button" data-mark tabIndex={mark++ ? -1 : 0} className="cb-spot" aria-label={dot.label} onClick={dot.onOpen}
                style={{ '--x': `${dot.at * 100}%`, '--y': `${LANE / 2 - tops[i]![j]!}px` }} {...tipOn(dot.tip)}
              />
            ))}
            {lane.middle !== null && <i className="middle" style={{ '--x': `${lane.middle * 100}%` }} />}
          </div>}
        </div>
      ))}
      <div className="cb-days" aria-hidden="true">{ticks.map(tick => <span key={tick.at} style={{ '--x': `${tick.at * 100}%` }}>{tick.text}</span>)}</div>
    </div>
  )
}

// --- what each was used for ---

const SLOPES = 214
const LINE = 17

/** Moves names apart that would stand on each other, as little as it takes. */
export function apart(tops: number[], height: number, gap = LINE): number[] {
  const order = tops.map((top, i) => ({ top, i })).sort((a, b) => a.top - b.top || a.i - b.i)
  order.forEach((name, i) => { if (i) name.top = Math.max(name.top, order[i - 1]!.top + gap) })
  for (let i = order.length - 1; i >= 0; i--) order[i]!.top = Math.min(order[i]!.top, height - gap * (order.length - 1 - i))
  const moved: number[] = []
  for (const { top, i } of order) moved[i] = top
  return moved
}

export type Slope = { key: string; name: string; share: Pair<number>; text: Pair<string>; color: string; rest?: boolean; tip: () => TipText }

/** The part of the work each kind has, on one model and on the other. */
export function Slopes({ label, names, slopes }: { label: string; names: Pair<string>; slopes: Slope[] }) {
  const box = useRef<HTMLDivElement>(null)
  useMarks(box)
  const most = Math.max(...slopes.flatMap(slope => [slope.share.a, slope.share.b]))
  const top = (share: number) => (1 - share / most) * SLOPES
  const tops = { a: apart(slopes.map(slope => top(slope.share.a)), SLOPES), b: apart(slopes.map(slope => top(slope.share.b)), SLOPES) }
  const longest = Math.max(...slopes.map(slope => slope.text.b.length))
  return (
    <div className="cb-compare-slopes" style={{ '--h': `${SLOPES}px`, '--last': `${longest * LETTER + 4}px` }}>
      {SIDES.map(side => <b key={side}><i className="cb-dot round" style={{ '--c': COLORS[side] }} /><span className="cb-cut">{names[side]}</span></b>)}
      <div ref={box} role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {slopes.map((slope, i) => (
          <span key={slope.key} data-mark role="img" tabIndex={i ? -1 : 0} style={{ top: tops.a[i] }} aria-label={`${slope.name}, ${names.a} ${slope.text.a}, ${names.b} ${slope.text.b}`} {...tipOn(slope.tip)}>
            <span className="cb-cut">{slope.name}</span> <b>{slope.text.a}</b>
          </span>
        ))}
      </div>
      <svg viewBox={`0 0 100 ${SLOPES}`} preserveAspectRatio="none" aria-hidden="true">
        {slopes.map(slope => <path key={slope.key} className={slope.rest ? 'rest' : undefined} d={`M0,${top(slope.share.a)} L100,${top(slope.share.b)}`} style={{ '--c': slope.color }} />)}
      </svg>
      {SIDES.map(side => <div key={side} className={`ends ${side}`} aria-hidden="true">{slopes.map(slope => <i key={slope.key} style={{ top: top(slope.share[side]), '--c': slope.color }} />)}</div>)}
      <div aria-hidden="true">{slopes.map((slope, i) => <span key={slope.key} style={{ top: tops.b[i] }}><b>{slope.text.b}</b></span>)}</div>
    </div>
  )
}

// --- how the cost of the edits is spread ---

export type Spread = { key: string; color: string; /** From the lowest to the highest, each from 0 to 1. */ values: number[]; marks: Array<{ key: string; at: number; share: number; label: string; tip: () => TipText }> }

/** For each amount, the part of the edits that cost less. */
export function Shares({ label, spreads, ticks: marks, shares }: { label: string; spreads: Spread[]; ticks: Tick[]; shares: Tick[] }) {
  const plane = useRef<HTMLDivElement>(null)
  const ticks = spaced(marks, useWidth(plane))
  useMarks(plane)
  let mark = 0
  return (
    <div className="cb-chart" style={{ '--axis': `${axisWidth(shares)}px` }}>
      <Grid ticks={shares} />
      <div ref={plane} className="cb-plane" role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {spreads.map(({ key, color, values }) => values.length > 0 && <path key={key} className="line" style={{ '--c': color }} d={`M${values[0]! * 100},100 ${values.map((at, i) => `V${100 - (i + 1) / values.length * 100} H${(values[i + 1] ?? 1) * 100}`).join(' ')}`} />)}
        </svg>
        {spreads.flatMap(spread => spread.marks.map(point => (
          <span key={`${spread.key}\0${point.key}`} data-mark role="img" tabIndex={mark++ ? -1 : 0} className="cb-spot" aria-label={point.label} style={{ '--x': `${point.at * 100}%`, '--y': `${point.share * 100}%`, '--c': spread.color }} {...tipOn(point.tip)} />
        )))}
      </div>
      <div className="cb-days" aria-hidden="true">{ticks.map(tick => <span key={tick.at} style={{ '--x': `${tick.at * 100}%` }}>{tick.text}</span>)}</div>
    </div>
  )
}

// --- from one total to the other ---

export type Stair = { key: string; from: number; to: number; amount: string; name: string; sub: string; look: 'was' | 'is' | 'up' | 'down'; tip: () => TipText }

/** The first total, what was added or taken away by each reason, and the second total. */
export function Stairs({ label, stairs }: { label: string; stairs: Stair[] }) {
  const row = useRef<HTMLDivElement>(null)
  useMarks(row)
  const top = Math.max(...stairs.map(stair => Math.max(stair.from, stair.to)))
  const share = (value: number) => `${Math.max(0, value) / top * 100}%`
  return (
    <div ref={row} className="cb-compare-stairs" role="group" aria-label={label} onKeyDown={event => walkMarks(event)} style={{ '--n': stairs.length }}>
      {stairs.map((stair, i) => (
        <div key={stair.key} data-mark role="img" tabIndex={i ? -1 : 0} aria-label={[stair.name, stair.amount, stair.sub].filter(Boolean).join(', ')} {...tipOn(stair.tip)}>
          <div style={{ '--low': share(Math.min(stair.from, stair.to)), '--size': share(Math.abs(stair.to - stair.from)), '--end': share(stair.to) }}>
            <i className={stair.look} /><b>{stair.amount}</b>{i < stairs.length - 1 && <s />}
          </div>
          <p>{stair.name}<small>{stair.sub}</small></p>
        </div>
      ))}
    </div>
  )
}

// --- both periods over their days ---

export type Course = { key: string; color: string; values: Array<number | null> }

/** One line for each period over the same days of it. */
export function Courses({ label, courses, ticks, names, tip }: { label: string; courses: Course[]; ticks: Tick[]; /** One for each day. */ names: string[]; tip: (day: number) => TipText & { label: string } }) {
  const plane = useRef<HTMLDivElement>(null)
  useMarks(plane)
  const top = ticks.at(-1)?.at || 1, days = names.length
  const room = useWidth(plane) / days, longest = Math.max(...names.map(name => name.length)) * 7 + 12
  const step = room > 0 ? Math.max(1, Math.ceil(longest / room)) : 1
  const x = (i: number) => (i + 0.5) / days * 100, y = (value: number) => (1 - value / top) * 100
  return (
    <div className="cb-chart grow cb-compare-courses" style={{ '--axis': `${axisWidth(ticks)}px` }}>
      <Grid ticks={ticks} />
      <div ref={plane} className="cb-plane" role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {courses.map(({ key, color, values }) => <path key={key} className="line" style={{ '--c': color }} d={values.map((value, i) => value === null ? '' : `${i && values[i - 1] !== null ? 'L' : 'M'}${x(i)},${y(value)}`).join(' ')} />)}
        </svg>
        {names.map((_, i) => {
          const text = tip(i)
          return (
            <div key={i} data-mark role="img" tabIndex={i ? -1 : 0} className="day" aria-label={text.label} style={{ '--x': `${i / days * 100}%`, '--w': `${100 / days}%` } as CSSProperties} {...tipOn(() => text)}>
              {courses.map(({ key, color, values }) => typeof values[i] === 'number' && <i key={key} className={values[i + 1] === undefined || values[i + 1] === null ? 'last' : undefined} style={{ '--y': `${100 - y(values[i]!)}%`, '--c': color }} />)}
            </div>
          )
        })}
      </div>
      <div className="cb-days" aria-hidden="true">{names.map((name, i) => i % step === 0 && <span key={i} style={{ '--x': `${x(i)}%` }}>{name}</span>)}</div>
    </div>
  )
}
