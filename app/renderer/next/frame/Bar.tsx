import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

import { t } from '../../i18n'
import { shortenProjectPath } from '../../lib/format'
import { providerLabel } from '../../lib/providers'
import type { DailyHistoryEntry, DateRange, Period } from '../../lib/types'
import { isPeriodOpen, useRead } from '../history'
import { Icon } from '../icons'
import { DateMenu } from './DateMenu'
import { viewText } from './dates'
import { ProjectMenu, ToolMenu, type Filters } from './FilterMenu'
import { Popover } from './Popover'
import { Segments } from './Segments'

type Chip = { id: string; name: string; remove: () => void }

export type History = { canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void }

/** For the pages that draw a bar of their own. */
export const HistoryContext = createContext<History | null>(null)

const PERIODS: Period[] = ['today', 'week', '30days', 'month', 'all', 'lifetime']

/** The name of the page, and what the numbers on it are limited to. */
export function Bar({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  const history = useContext(HistoryContext)
  return (
    <header className="cb cb-bar">
      <div className="next-title">
        <div className="next-history" role="group" aria-label={t('shell.topbar.historyGroup')}>
          <button type="button" className="cb-square" aria-label={t('shell.action.back')} title={t('shell.action.back')} aria-disabled={!history?.canBack} onClick={history?.onBack}><Icon name="back" /></button>
          <button type="button" className="cb-square" aria-label={t('shell.action.forward')} title={t('shell.action.forward')} aria-disabled={!history?.canForward} onClick={history?.onForward}><Icon name="forward" /></button>
        </div>
        <div>
          <h1 className="cb-cut">{title}</h1>
          {sub && <p className="cb-cut">{sub}</p>}
        </div>
      </div>
      {children}
    </header>
  )
}

export function ViewBar({ title, alone, sub, dated, readAt, period, onPeriod, range, onRange, daily, filters, chosen = [], onClear, search, arrange }: {
  title: string
  /** The page shows one thing, which no dates or filters change. Says what stands under the title. */
  alone?: string
  /** Under the title of a page with days of its own. */
  sub?: string
  /** False on a page with dates of its own. */
  dated: boolean
  /** When the numbers on the page were read. Until they are read again, they are about the days up to then. */
  readAt?: number | null
  period: Period
  onPeriod: (period: Period) => void
  range: DateRange | null
  onRange: (range: DateRange) => void
  daily: Array<Pick<DailyHistoryEntry, 'date' | 'cost'>>
  filters: Filters
  /** What a click on another page limited this one to. */
  chosen?: Chip[]
  onClear?: () => void
  search?: { label: string; value: string; onChange: (value: string) => void }
  /** The cards of the page can be moved. */
  arrange?: { on: boolean; onChange: (on: boolean) => void }
}) {
  const read = useRead()
  const chips = alone === undefined ? [...chosen, ...activeFilters(filters)] : []
  const { project, onProject, host, provider, account, onAccount, scope, scopeElsewhere, onScope } = filters
  const places = !!onProject || !!host, computers = !!onScope && !scopeElsewhere
  const menus = useRef<HTMLDivElement>(null)
  const chipRow = useRef<HTMLDivElement>(null)
  const removed = useRef<number | null>(null)

  // The chip that had the focus is gone: the next one gets it, or the last menu.
  useEffect(() => {
    if (removed.current === null) return
    const left = chipRow.current?.querySelectorAll('button')
    const next = left?.[Math.min(removed.current, left.length - 1)] ?? menus.current?.querySelector<HTMLElement>('button:last-of-type')
    removed.current = null
    next?.focus()
  }, [chips.length])

  return (
    <>
      <Bar title={title} sub={alone ?? (dated ? viewText(period, range, new Date(readAt ?? Date.now())) : sub)}>
        {dated && alone === undefined && <Segments label={t('next.period.label')} options={PERIODS.map(value => ({ value, label: t(`next.period.${value}`), off: isPeriodOpen(read, value, null) ? undefined : t('next.period.later') }))} value={range ? null : period} onChange={onPeriod} />}
        {alone === undefined && <div ref={menus} className="next-menus">
          {dated && (
            <MenuButton label={t('shell.calendar.choose')} on={range !== null} icon="calendar">
              {close => <DateMenu value={range} daily={daily} onSelect={next => { onRange(next); close() }} />}
            </MenuButton>
          )}
          {(places || computers) && (
            <MenuButton label={t(places ? 'next.filter.projects' : 'next.filter.computers')} on={(!!project && !!onProject) || (computers && scope === 'combined')} icon={places ? 'project' : 'device'} named>
              {close => <ProjectMenu filters={filters} close={close} />}
            </MenuButton>
          )}
          <MenuButton label={t('next.filter.tools')} on={provider !== 'all' || (!!account && !!onAccount)} icon="tool" named>
            {close => <ToolMenu filters={filters} close={close} />}
          </MenuButton>
        </div>}
        {arrange && <button type="button" className="cb-button plain next-only-icon" data-arrange data-on={arrange.on ? '' : undefined} aria-pressed={arrange.on} aria-label={t('next.over.arrange')} title={t('next.over.arrange')} onClick={() => arrange.onChange(!arrange.on)}><Icon name="arrange" /></button>}
        {search && <input type="search" className="cb-field next-search" aria-label={search.label} placeholder={search.label} value={search.value} onChange={event => search.onChange(event.target.value)} />}
      </Bar>
      {chips.length > 0 && (
        <div ref={chipRow} className="cb cb-chips">
          {chips.map(({ id, name, remove }, i) => (
            <button key={id} type="button" className="cb-chip" aria-label={t('next.filter.remove', { name })} onClick={() => { removed.current = i; remove() }}>
              <span className="cb-cut">{name}</span>
              <Icon name="close" />
            </button>
          ))}
          {chosen.length > 1 && onClear && <button type="button" className="cb-link" onClick={() => { removed.current = 0; onClear() }}>{t('next.sess.clear.all')}</button>}
        </div>
      )}
    </>
  )
}

function activeFilters({ provider, providerOptions, onProvider, accounts, account, onAccount, project, onProject, scope, onScope }: Filters): Chip[] {
  return [
    ...(provider !== 'all' ? [{ id: 'tool', name: providerOptions.find(option => option.value === provider)?.label ?? providerLabel(provider), remove: () => onProvider('all') }] : []),
    ...(account && onAccount ? [{ id: 'account', name: accounts?.options.find(option => option.id === account)?.label ?? t('next.filter.account'), remove: () => onAccount('') }] : []),
    ...(project && onProject ? [{ id: 'project', name: project.label ?? shortenProjectPath(project.path, 1), remove: () => onProject(null) }] : []),
    ...(scope === 'combined' && onScope ? [{ id: 'computers', name: t('next.filter.allComputers'), remove: () => onScope('local') }] : []),
  ]
}

function MenuButton({ label, icon, named, on, children }: { label: string; icon: 'calendar' | 'project' | 'tool' | 'device'; /** Its name stands on it, where the bar has room. */ named?: boolean; on: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button
        ref={button}
        type="button"
        className={named ? 'cb-button plain next-named' : 'cb-button plain next-only-icon'}
        data-on={on ? '' : undefined}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <Icon name={icon} />
        {named && <><span>{label}</span><Icon name="expand" /></>}
      </button>
      {open && <Popover anchor={button} label={label} onClose={close}>{children(close)}</Popover>}
    </>
  )
}
