import { useLayoutEffect, useRef, type ReactNode } from 'react'

import { tipOn, type TipLine } from './charts/Tip'

export type Figure = { name: string; value: string; /** The value is a name, which can be too long. */ named?: true; /** The value is words in place of a number. */ words?: true; note: ReactNode; lines?: TipLine[]; more?: string }

/** Fewer figures in a row while a number needs more room than it has, for example in rupiah. */
export function useRoom() {
  const list = useRef<HTMLDListElement>(null)
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const fit = () => {
      delete el.dataset.columns
      for (const columns of [3, 2, 1]) {
        if (![...el.querySelectorAll('dt + dd')].some(value => value.scrollWidth > value.clientWidth)) return
        el.dataset.columns = String(columns)
      }
    }
    fit()
    if (typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const watch = new ResizeObserver(() => { if (el.clientWidth !== width) { width = el.clientWidth; requestAnimationFrame(fit) } })
    watch.observe(el)
    return () => watch.disconnect()
  })
  return list
}

/** The numbers at the top of a page. One row, or two full ones: the first figure takes the room that is left over. */
export function FigureList({ figures, lead }: { figures: Figure[]; /** The first one is large, the others small beside it. */ lead?: boolean }) {
  const columns = lead ? figures.length + 1 : figures.length > 6 ? Math.ceil(figures.length / 2) : figures.length
  const first = (of: number) => of - (figures.length - 1) % of
  return (
    <dl ref={useRoom()} className={lead ? 'cb-figures lead' : 'cb-figures'} style={{ '--n': columns, '--first': first(columns), '--first-3': first(3), '--first-2': first(2) }}>
      {figures.map(figure => (
        <div key={figure.name}>
          <dt>{figure.name}</dt>
          <dd {...(figure.lines || figure.more ? { tabIndex: 0, 'aria-description': [...(figure.lines ?? []).map(line => `${line.name} ${line.amount}`), figure.more].filter(Boolean).join(', '), ...tipOn(() => ({ name: figure.name, amount: figure.value, lines: figure.lines, note: figure.more })) } : {})}>{figure.named ? <span className="cb-cut">{figure.value}</span> : figure.words ? <span className="word">{figure.value}</span> : figure.value}</dd>
          <dd>{figure.note}</dd>
        </div>
      ))}
    </dl>
  )
}
