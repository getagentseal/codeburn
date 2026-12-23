import { useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { t } from '../../i18n'
import type { MenubarPayload } from '../../lib/types'
import { lettersOf } from '../charts/Columns'
import { tipOn, useMarks, walkMarks } from '../charts/Tip'
import { Guess, percentText } from '../text'
import { areasOf, ROWS, squaresOf, toneOf, type Listing, type Tone } from './rows'
import { amountOf, nameText, shiftText, unitText } from './words'

export const TONES: Record<Tone, string> = { more: '46%', same: '26%', less: '9%' }
const GAP = 2
/** Before anything is laid out. */
const SIZE = { w: 640, h: 284 }

function useSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState(SIZE)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => { const { clientWidth: w, clientHeight: h } = element; if (w && h) setSize(old => old.w === w && old.h === h ? old : { w, h }) }
    measure()
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    watch?.observe(element)
    return () => watch?.disconnect()
  }, [ref])
  return size
}

/** A number is left out before it could be cut. */
const fits = (text: string, width: number) => lettersOf(text) * 8 + 18 <= width

type Area = { key: string; value: number; name: string; short?: string; project?: string; amount: string; more: string; look?: string; tone?: string; on?: boolean; onClick?: () => void }

/** An area for every name, as large as its part. */
export function Areas({ listing, data, chosen, label, onChoose, onRest }: {
  listing: Listing
  data: MenubarPayload
  chosen: string | undefined
  label: string
  onChoose: (id: string) => void
  /** Missing when nothing more can be shown. */
  onRest?: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const { w, h } = useSize(box)
  useMarks(box)
  const { by, unit, total } = listing
  const { items, rest } = areasOf(listing), guess = useContext(Guess)
  if (!items.length) return null
  const areas = items.map((item): Area => ({
    key: `=${item.id}`, value: item.value, name: nameText(by, item.name, item.project), ...(by === 'folder' && item.name && !item.name.startsWith('@') ? { short: item.name.split(/[\\/]/).pop() } : {}), ...(by === 'branch' && item.project ? { project: item.project } : {}), amount: amountOf(by, unit, item, data).text, more: shiftText(item),
    ...(item.name === null ? { look: 'cb-hatch' } : {}), tone: TONES[toneOf(item)], on: item.id === chosen, onClick: () => onChoose(item.id),
  }))
  if (rest) areas.push({ key: 'rest', value: rest.value, name: t('next.over.moves.others', { count: rest.count }), amount: unitText(unit, rest.value, guess), more: '', look: 'rest cb-hatch', onClick: onRest })
  const squares = squaresOf(areas.map(area => area.value), w, h)
  return (
    <div ref={box} className={areas.length === 1 ? 'cb-areas cb-breakdown-areas one' : 'cb-areas cb-breakdown-areas'} role="group" aria-label={label} style={{ '--tall': `${(ROWS - Math.min(ROWS, Math.max(5, listing.items.length))) * 20}px` }} onKeyDown={event => walkMarks(event)}>
      {areas.map(({ key, value, name, short = name, project, amount, more, look, tone, on, onClick }, i) => {
        const { x, y } = squares[i]!, width = Math.max(3, squares[i]!.w - GAP), height = Math.max(3, squares[i]!.h - GAP)
        const up = width < 64 && height > 70 && !fits(short, width), share = t(`next.breakdown.of.${unit}`, { share: percentText(value / total) })
        return (
          <button
            key={key} type="button" data-mark tabIndex={i ? -1 : 0} className={look} aria-pressed={on} aria-disabled={onClick ? undefined : true} aria-label={[name, project, amount, share, more].filter(Boolean).join(', ')}
            onClick={onClick} style={{ left: x, top: y, width, height, '--w': tone }} {...tipOn(() => ({ name, amount, note: [project, share, more].filter(Boolean).join(', ') }))}
          >
            {height >= 22 && (up ? width >= 24 : width >= 44 || fits(short, width)) && (
              <span className={up ? 'cb-breakdown-up' : undefined}>
                <b className="cb-cut">{short}</b>
                {!up && fits(amount, width) && <em>{amount}</em>}
                {!up && more && fits(more, width) && <small>{more}</small>}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
