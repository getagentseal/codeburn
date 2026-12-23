import type { ReactNode } from 'react'

import './compare.css'

import { t } from '../../i18n'
import type { InvestigationFilters } from '../../lib/investigation'
import type { DailyHistoryEntry, DateRange, Period } from '../../lib/types'
import { Segments } from '../frame/Segments'
import type { Ways } from '../overview/open'
import { ModelsView } from './Models'
import { PeriodsView } from './Periods'

export type CompareProps = {
  /** Two models, or two periods. Each keeps its own place in the history and its own shortcut. */
  view: 'compare' | 'periods'
  period: Period
  provider: string
  /** The Claude account the comparison is limited to. */
  account: string | null
  range: DateRange | null
  refreshToken: number
  ready: boolean
  /** What each day cost, for the calendars. */
  daily: DailyHistoryEntry[]
  toolName: (id: string) => string
  workName: (key: string) => string
  /** Opens the sessions of other days than the ones of the bar. */
  onInspect: (range: DateRange, filters: InvestigationFilters, sessionId?: string) => void
  covers: ReactNode
  /** Why there is nothing, when there is nothing. */
  nothing: string
  /** Something besides the days limits the page. */
  filtered: boolean
  ways: Ways
}

export function ComparePage({ view, ...props }: CompareProps) {
  const tabs = <Segments label={t('next.compare.what')} options={[{ value: 'compare', label: t('next.compare.models') }, { value: 'periods', label: t('next.compare.periods') }]} value={view} onChange={next => { if (next !== view) props.ways.go(next) }} />
  return view === 'periods' ? <PeriodsView {...props} tabs={tabs} /> : <ModelsView {...props} tabs={tabs} />
}
