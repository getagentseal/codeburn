import type { DateRange } from '../../lib/types'
import { createContext, useContext } from 'react'
import type { ReactNode, Ref } from 'react'

import { TipLayer } from '../charts/Tip'
import { Guess } from '../text'

type Comparison = {before:DateRange;now:DateRange}
export const SyncSlot = createContext<((comparison: Comparison|undefined, children:ReactNode) => ReactNode) | null>(null)

export function Page({ children, ref, guess = false, comparison }: { comparison?: Comparison; children: ReactNode; ref?: Ref<HTMLDivElement>; /** The cost it is about holds estimates. */ guess?: boolean }) {
  return <Guess value={guess}><div ref={ref} className="cb cb-content"><div className="cb-board">{useContext(SyncSlot)?.(comparison,children)??children}</div><TipLayer /></div></Guess>
}

export function Card({ title, hint, action, wide, className, children }: {
  title: ReactNode
  hint?: ReactNode
  /** Right of the title, on its line. */
  action?: ReactNode
  /** Columns of six. The whole width without it. */
  wide?: 'two' | 'three' | 'four'
  className?: string
  children?: ReactNode
}) {
  return (
    <section className={['cb-tile', wide, className].filter(Boolean).join(' ')}>
      <div className="cb-head">
        <div><h2>{title}</h2>{hint && <p className="cb-hint">{hint}</p>}</div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Stands where a card will be while its numbers are read. */
export function Ghost({ wide, label, hint, className }: { wide?: 'two' | 'three' | 'four'; label: string; /** Where it can take long: the label is there to read, with this below it. */ hint?: string; className?: string }) {
  return (
    <section className={['cb-tile', wide, className].filter(Boolean).join(' ')} role="status" aria-label={label}>
      {hint && <div className="cb-head"><div><h2>{label}</h2><p className="cb-hint">{hint}</p></div></div>}
      <GhostLines />
    </section>
  )
}

/** The same for a part of a card, or for the figures above the cards. */
export const GhostLines = ({ count = 4, label }: { count?: number; label?: string }) => <div className="cb-ghost" role={label && 'status'} aria-label={label}>{Array.from({ length: count }, (_, i) => <i key={i} />)}</div>
