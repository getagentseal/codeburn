import { useLayoutEffect, useRef, type ReactNode } from 'react'

import { localeTag, t } from '../i18n'
import { useKept } from './place'

/** Leads to the rest of a list that is cut, and back. From the keyboard it goes on with the first row that came. */
export function More({ count, all, onAll }: { /** Of the whole list. */ count: number; all: boolean; onAll: (all: boolean) => void }) {
  const button = useRef<HTMLButtonElement>(null), before = useRef<HTMLElement[] | null>(null)
  const rows = () => [...button.current!.closest('.cb-tile')?.querySelectorAll<HTMLElement>('button, input') ?? []]
  useLayoutEffect(() => {
    const were = before.current
    before.current = null
    if (were && all) rows().find(row => !were.includes(row))?.focus({ preventScroll: true })
    if (were && !all) button.current!.scrollIntoView?.({ block: 'nearest' })
  }, [all])
  return (
    <p className="cb-further">
      <button ref={button} type="button" className="cb-link" aria-expanded={all} onClick={event => { before.current = event.detail && !all ? null : rows(); onAll(!all) }}>
        {all ? t('next.more.fewer') : t('next.more.all', { count: count.toLocaleString(localeTag()) })}
      </button>
    </p>
  )
}

/** The first rows of a list, and the way to the others. One more row takes no more room than that way. */
export function useCut<T>(name: string, list: T[], first: number): [shown: T[], more: ReactNode, setAll: (all: boolean) => void] {
  const [all, setAll] = useKept(name, false), cut = list.length > first + 1
  return [cut && !all ? list.slice(0, first) : list, cut && <More count={list.length} all={all} onAll={setAll} />, setAll]
}
