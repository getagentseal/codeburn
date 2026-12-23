import type { ReactNode, Ref } from 'react'

import { TipLayer } from '../charts/Tip'
import { Guess } from '../text'

export function Page({ children, ref, guess = false }: { children: ReactNode; ref?: Ref<HTMLDivElement>; /** The cost it is about holds estimates. */ guess?: boolean }) {
  return <Guess value={guess}><div ref={ref} className="cb cb-content"><div className="cb-board">{children}</div><TipLayer /></div></Guess>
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
      <div className="cb-ghost"><i /><i /><i /><i /></div>
    </section>
  )
}
