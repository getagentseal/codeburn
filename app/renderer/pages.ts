import type { IconName } from './components/icons'
import { codeburn } from './lib/ipc'
import { isIdeHost } from './lib/platform'
import { readDisabledProviders } from './lib/providers'
import { reportMemoKey } from './lib/reportMemoKey'
import { resultsMemoKey } from './next/results/useResults'
import type { DateRange, Period } from './lib/types'
import { periodCompareMemoKey } from './sections/PeriodCompare'
import { pullRequestsMemoKey } from './sections/PullRequests'

export type Section = 'today' | 'overview' | 'sessions' | 'pullRequests' | 'spend' | 'optimize' | 'models' | 'compare' | 'periods' | 'plans' | 'settings' | 'plugins' | 'results'

/** What the page is asked for. `overviewKey` already covers account and devices. */
export type PageView = {
  period: Period
  provider: string
  range: DateRange | null
  /** The Claude account the reports beside the overview are limited to. */
  account?: string | null
  overviewKey: string
  disabledProviders: Iterable<string>
}

/** One report on a page, under the key it is kept by. `early` loads it before
 *  the page is opened; reports that take up to a minute (Compare, Optimize) have
 *  none, because every other click would wait behind them. */
export type PageLoad = { key: string; early?: () => Promise<unknown> }

export type Page = {
  id: Section
  /** Pressed together with ⌘ or Ctrl. */
  key: string
  icon: IconName
  group?: 'usage' | 'insight' | 'account'
  /** It shows the chosen period or dates. */
  dated?: true
  /** It follows the chosen Claude account, all of it or only a part. */
  account?: 'all' | 'part'
  /** It can add up all computers. */
  computers?: true
  /** The page of the new design that shows this one as a view of its own. */
  partOf?: Section
  /** Only the new design has it. */
  next?: true
  loads?: (view: PageView) => PageLoad[]
}

/** Every page, in the order of the sidebar, which is also the order of the early
 *  loads. The keys are the ones the pages have always had. */
export const PAGES: readonly Page[] = [
  { id: 'today', key: 't', icon: 'calendar-range', account: 'all', next: true, loads: view => [{ key: view.overviewKey }] },
  { id: 'overview', key: '1', icon: 'layout-dashboard', dated: true, account: 'all', computers: true, loads: view => [{ key: view.overviewKey }] },
  {
    id: 'sessions', key: '2', icon: 'list', group: 'usage', dated: true, account: 'all',
    loads: ({ period, provider, range, account }) => [{
      key: reportMemoKey('sessions', period, provider, range, account ?? ''),
      early: () => codeburn.getSessions(period, provider, undefined, true),
    }],
  },
  { id: 'pullRequests', key: '3', icon: 'git-pull-request', group: 'usage', dated: true, account: 'all', loads: view => [{ key: pullRequestsMemoKey(view.overviewKey) }] },
  {
    id: 'spend', key: '4', icon: 'coins', group: 'usage', dated: true, account: 'all',
    loads: ({ period, provider, range, overviewKey }) => [{ key: overviewKey }, {
      key: reportMemoKey('spendflow', period, provider, range),
      early: () => codeburn.getSpendFlow(period, provider, undefined, true),
    }],
  },
  {
    id: 'models', key: '6', icon: 'box', group: 'usage', dated: true, account: 'all', partOf: 'spend',
    loads: ({ period, provider, range }) => [{
      key: reportMemoKey('models', period, provider, range, 'false'),
      early: () => codeburn.getModels(period, provider, false, undefined, true),
    }],
  },
  {
    id: 'optimize', key: '5', icon: 'sparkles', group: 'insight', dated: true, account: 'part',
    loads: ({ period, provider, range, account, overviewKey }) => [{ key: overviewKey }, { key: reportMemoKey('optimize', period, provider, range, account ?? '') }],
  },
  { id: 'compare', key: '7', icon: 'scale', group: 'insight', dated: true, account: 'all', loads: ({ period, provider, range, account }) => [{ key: reportMemoKey('comparemodels', period, provider, range, account ?? '') }] },
  { id: 'periods', key: '9', icon: 'calendar-range', group: 'insight', account: 'all', partOf: 'compare', loads: ({ provider, account }) => [{ key: periodCompareMemoKey(provider) + (account ?? '') }] },
  { id: 'results', key: 'e', icon: 'trending-up', group: 'insight', next: true, loads: () => [{ key: resultsMemoKey() }] },
  {
    id: 'plans', key: '8', icon: 'credit-card', group: 'account',
    loads: ({ period, disabledProviders }) => [{ key: `quota|${[...disabledProviders].sort().join(',')}` }, {
      key: reportMemoKey('plans', period),
      early: () => codeburn.getPlans(period, true),
    }],
  },
  { id: 'plugins', key: '.', icon: 'puzzle', group: 'account' },
  { id: 'settings', key: ',', icon: 'settings', group: 'account' },
]

const BY_ID = new Map<string, Page>(PAGES.map(page => [page.id, page]))
const BY_KEY = new Map<string, Page>(PAGES.map(page => [page.key, page]))

export function isPage(id: string): id is Section {
  return BY_ID.has(id)
}

export function pageOf(id: Section): Page {
  return BY_ID.get(id)!
}

/** The editor extension answers nothing of what Results asks for. */
export const isShown = (id: Section, next: boolean): boolean => !BY_ID.get(id)!.next || (next && !(id === 'results' && isIdeHost()))

export function pageForKey(key: string, next: boolean): Section | undefined {
  const page = BY_KEY.get(key)
  return page && isShown(page.id, next) ? page.id : undefined
}

export function pageLoads(id: Section, view: PageView): PageLoad[] {
  return BY_ID.get(id)?.loads?.(view) ?? []
}

/** The reports worth loading before anyone opens their page. */
export function earlyLoads(period: Period, provider: string): Array<Required<PageLoad>> {
  const view: PageView = { period, provider, range: null, overviewKey: '', disabledProviders: readDisabledProviders() }
  return PAGES.flatMap(page => page.loads?.(view) ?? []).filter((load): load is Required<PageLoad> => load.early !== undefined)
}
