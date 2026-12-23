import { useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { useYieldOnRequest } from '../../hooks/useYieldOnRequest'
import { t } from '../../i18n'
import { applyInvestigation, EMPTY_FILTERS, filtersActive, filtersToKey, type InvestigationFilters } from '../../lib/investigation'
import { codeburn } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { DateRange, Period, SessionDrillRow, SessionRow } from '../../lib/types'
import { rowForKey, sessionRowKey } from '../../sections/Sessions'
import { Stale } from '../notices/Trouble'
import { Ghost, Page } from '../overview/Card'
import { SessionList } from './List'
import { SessionPage } from './Session'
import { type Group, outcomeOf, type Outcome, readSort, resultsOf, searchRows, sortRows, sortText } from './rows'

export type SessionsProps = {
  period: Period
  provider: string
  /** The Claude account the list is limited to. */
  account: string | null
  range: DateRange | null
  refreshToken: number
  ready: boolean
  filters: InvestigationFilters
  onFilters: (filters: InvestigationFilters) => void
  query: string
  onQuery: (query: string) => void
  /** The key of the open session. */
  open: string | null
  onOpen: (key: string | null) => void
  /** The open session is no longer in the list. */
  onGone: () => void
  sort: string
  onSort: (sort: string) => void
  visible: number
  onVisible: (count: number) => void
  tools: Array<{ id: string; label: string }>
  workName: (key: string) => string
  /** Models without a price, by the name the reports use. */
  unpriced: readonly string[]
  /** The cost of these days on the Overview, when it counts the same things. */
  total: number | null
  /** Why there is nothing, when there is nothing. */
  nothing: string
  covers: ReactNode
}

export function SessionsPage({ period, provider, account: limit, range, refreshToken, ready, filters, onFilters, query, onQuery, open, onOpen, onGone, sort: sortedBy, onSort, visible, onVisible, tools, workName, unpriced, total, nothing, covers }: SessionsProps) {
  const [group, setGroup] = useState<Group>('day')
  const [account, setAccount] = useState('')
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const chosen = filtersActive(filters)
  const filterKey = filtersToKey(filters)

  const plain = usePolled<SessionRow[]>(
    () => codeburn.getSessions(period, provider, range ?? undefined, false, limit),
    [period, provider, limit, range?.from, range?.to, refreshToken],
    { enabled: ready && !chosen, memoKey: reportMemoKey('sessions', period, provider, range, limit ?? '') },
  )
  // A chosen day can lie outside the days of the bar.
  const days = useMemo<DateRange | null>(() => {
    if (filters.days.length === 0) return range
    const all = [...filters.days, ...range ? [range.from, range.to] : []].sort()
    return { from: all[0]!, to: all.at(-1)! }
  }, [filters.days, range?.from, range?.to])
  const split = usePolled<SessionDrillRow[]>(
    () => codeburn.getSessionsContributions(period, provider, days ?? undefined, false, limit),
    [period, provider, limit, days?.from, days?.to, refreshToken],
    { enabled: ready && chosen, memoKey: reportMemoKey('sessioncontrib-v2', period, provider, days, limit ?? '') },
  )
  const { data, error } = chosen ? split : plain
  const rows = useMemo(() => (data ?? []) as SessionDrillRow[], [data])

  const labels = tools.map(tool => `${tool.id}\0${tool.label}`).join('\n')
  const toolName = useCallback((id: string) => tools.find(tool => tool.id === id)?.label ?? providerLabel(id), [labels])
  const work = useYieldOnRequest(period, provider, range)
  const results = useMemo(() => resultsOf(work.report), [work.report])
  const accounts = useMemo(() => [...new Map(rows.flatMap(row => row.identity ? [[row.identity.hash, row.identity.label] as const] : []))], [rows])
  const sort = useMemo(() => readSort(sortedBy), [sortedBy])
  const words = useDeferredValue(query)

  const picked = useMemo(() => applyInvestigation(rows, filters), [rows, filterKey])
  const found = useMemo(() => {
    const own = accounts.length > 1 && accounts.some(([hash]) => hash === account) ? picked.included.filter(({ row }) => row.identity?.hash === account) : picked.included
    return searchRows(own, words, toolName)
  }, [picked, accounts, account, words, toolName])
  const counts = useMemo(() => {
    const seen = new Map<Outcome, number>()
    if (results) for (const { row } of found) { const its = outcomeOf(results, row); if (its) seen.set(its, (seen.get(its) ?? 0) + 1) }
    return seen
  }, [found, results])
  const only = outcome && counts.has(outcome) ? outcome : null
  const listed = useMemo(() => sortRows(only ? found.filter(({ row }) => outcomeOf(results, row) === only) : found, sort, results, toolName), [found, only, sort, results, toolName])

  const openRow = open === null ? undefined : rowForKey(rows, open)
  const gone = open !== null && !!data && !openRow
  useLayoutEffect(() => { if (gone) onGone() }, [gone])

  // The list comes back where it was left, on the row that was opened.
  const page = useRef<HTMLDivElement>(null)
  const top = useRef(0), opened = useRef<string | null>(null)
  const isOpen = openRow && sessionRowKey(openRow)
  useLayoutEffect(() => {
    const scroller = page.current?.closest('.body')
    if (!scroller) return
    if (isOpen) { scroller.scrollTop = 0; opened.current = isOpen; return }
    // Whoever is typing a search wants its first hits, and to go on typing.
    if (opened.current && !document.activeElement?.matches('input')) {
      scroller.scrollTop = top.current
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-session]')].find(element => element.dataset.session === opened.current)
      row?.focus({ preventScroll: true })
    } else scroller.scrollTop = 0
    opened.current = null
    const keep = () => { top.current = scroller.scrollTop }
    keep()
    scroller.addEventListener('scroll', keep)
    return () => scroller.removeEventListener('scroll', keep)
  }, [isOpen, !data])
  const openSession = useCallback((row: SessionRow) => onOpen(sessionRowKey(row)), [onOpen])

  if (!data) {
    if (error) return <CliErrorPanel error={error} subject={t('common.subject.sessions')} />
    return <Page><Ghost label={t('next.over.loading')} /></Page>
  }
  if (rows.length === 0 && !chosen) return <Page ref={page}><header><p className="cb-lead">{nothing}</p>{covers}{error && <Stale error={error} />}</header></Page>
  return (
    <Page ref={page}>
      {openRow
        ? <SessionPage key={sessionRowKey(openRow)} row={openRow} rows={rows} filters={filters} toolName={toolName} workName={workName} work={work} results={results} unpriced={unpriced} period={period} provider={provider} limit={limit} range={days} onBack={() => onOpen(null)} onOpen={onOpen} />
        : (
          <SessionList
            entries={listed} covers={covers} period={period} range={range} group={group} onGroup={setGroup} sort={sort} onSort={column => onSort(sortText(sort, column))}
            visible={visible} onVisible={onVisible} toolName={toolName} unpriced={unpriced} error={error}
            total={chosen || words.trim() || only || account ? null : total}
            part={chosen ? { full: listed.reduce((sum, entry) => sum + entry.row.cost, 0), unsplit: picked.unattributable } : null}
            query={words.trim()} onClear={words.trim() ? () => onQuery('') : chosen ? () => onFilters(EMPTY_FILTERS) : undefined}
            accounts={accounts} account={account} onAccount={setAccount}
            work={work} results={results} counts={counts} outcome={only} onOutcome={setOutcome} onOpen={openSession}
          />
        )}
    </Page>
  )
}
