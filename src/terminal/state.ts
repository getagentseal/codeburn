/// Where the person is and what they chose. Every click and key becomes an `Action`; `reduce` answers with the
/// next state and touches nothing else.

import type { ThemeId } from './draw/theme.js'

export const PAGES = ['overview', 'live', 'sessions', 'breakdown', 'plans', 'optimize', 'compare'] as const
export type PageId = typeof PAGES[number]
export const PERIODS = ['today', 'week', '30days', 'month', 'all', 'lifetime'] as const
/// `custom` is a day or range given on the command line.
export type PeriodId = typeof PERIODS[number] | 'custom'
export const SPLITS = ['project', 'model', 'tool', 'work', 'branch'] as const
export type SplitId = typeof SPLITS[number]
export type BreakdownTab = SplitId | 'actions' | 'other'
export const BREAKDOWN_TABS: readonly BreakdownTab[] = [...SPLITS, 'actions', 'other']

export type SessionFilter = { project?: string; model?: string; tool?: string }
export const SORTS = ['time', 'cost', 'title', 'project', 'model', 'prompts'] as const
export type SortKey = typeof SORTS[number]
/// The hour or the day of one bar in the chart.
export type BucketId = number | string

export type MenuId = 'period' | 'more' | 'theme' | 'tool' | 'left' | 'right'
export type Overlay =
  | { kind: 'menu'; menu: MenuId }
  | { kind: 'help' }
  | { kind: 'session'; key: string }
  | { kind: 'plan'; id: string }
  | { kind: 'fixed' }
  | { kind: 'find'; text: string; index: number }

/// What only the running program can do. `frame` and `reduce` just name it.
export type Effect = { run: 'quit' } | { run: 'readLimits' } | { run: 'applyFix'; finding: string } | { run: 'toggleMouse' }

type Place = {
  page: PageId
  period: PeriodId
  tab: BreakdownTab
  filter: SessionFilter
  bucket: BucketId | null
  search: string
  /// The row whose details stand beside a list.
  pick: string | null
  scroll: Readonly<Record<string, number>>
}

export type State = Place & {
  back: readonly Place[]
  overlay: Overlay | null
  /// The search field takes the keys.
  typing: boolean
  sort: SortKey
  reversed: boolean
  chart: 'bars' | 'total'
  /// The finding whose details are shown. Null is the first one.
  finding: string | null
  compareTab: 'results' | 'habits'
  left: string | null
  right: string | null
  theme: ThemeId
  /// Row chosen with the arrow keys.
  selected: { list: string; id: string } | null
  mouse: { x: number; y: number } | null
  message: string
}

export type Action =
  | { do: 'go'; page: PageId; period?: PeriodId; tab?: BreakdownTab; filter?: SessionFilter; bucket?: BucketId; search?: string; pick?: string; sort?: SortKey }
  | { do: 'period'; period: PeriodId }
  | { do: 'tab'; tab: BreakdownTab }
  | { do: 'chart'; chart: State['chart'] }
  | { do: 'compareTab'; tab: State['compareTab'] }
  | { do: 'compare'; side: 'left' | 'right'; model: string }
  | { do: 'filter'; filter: SessionFilter; bucket: BucketId | null }
  | { do: 'search'; text: string; typing: boolean }
  | { do: 'sort'; by: SortKey }
  | { do: 'pick'; id: string }
  | { do: 'finding'; id: string }
  | { do: 'theme'; theme: ThemeId }
  | { do: 'scroll'; list: string; to: number }
  | { do: 'select'; list: string; id: string; to?: number }
  | { do: 'point'; x: number; y: number }
  | { do: 'open'; overlay: Overlay }
  | { do: 'close' }
  | { do: 'back' }
  | { do: 'say'; message: string }
  | { do: 'effect'; effect: Effect }

const MOST_STEPS_BACK = 20
export const SESSIONS_LIST = 'sessions-table', FINDINGS_LIST = 'findings'

export function initialState(start: Partial<Pick<State, 'period' | 'theme'>> = {}): State {
  return {
    page: 'overview', period: 'today', tab: 'project', filter: {}, bucket: null, search: '', pick: null, scroll: {},
    back: [], overlay: null, typing: false, sort: 'time', reversed: false, chart: 'bars', finding: null, compareTab: 'results', left: null, right: null,
    theme: 'ember', selected: null, mouse: null, message: '', ...start,
  }
}

const placeOf = ({ page, period, tab, filter, bucket, search, pick, scroll }: State): Place => ({ page, period, tab, filter, bucket, search, pick, scroll })

export const canGoBack = (state: State): boolean => state.overlay !== null || state.typing || state.back.length > 0 || state.page !== 'overview'

function goBack(state: State): State {
  if (state.overlay) return { ...state, overlay: null }
  if (state.typing) return { ...state, typing: false }
  const last = state.back.at(-1)
  return last ? { ...state, ...last, back: state.back.slice(0, -1) } : { ...state, page: 'overview' }
}

function go(state: State, target: Extract<Action, { do: 'go' }>): State {
  const { do: _, sort, ...place } = target
  const moved = target.page !== state.page
  const list = target.page === 'sessions' ? { filter: {}, bucket: null, search: '' } : {}
  return {
    ...state, ...list, ...place, overlay: null, typing: false,
    ...(moved ? { back: [...state.back, placeOf(state)].slice(-MOST_STEPS_BACK), scroll: {}, reversed: false, sort: sort ?? 'time' } : {}),
  }
}

/// The button that opened a menu or the keys closes them again.
const isSameBox = (open: Overlay | null, asked: Overlay): boolean =>
  (asked.kind === 'help' && open?.kind === 'help') || (asked.kind === 'menu' && open?.kind === 'menu' && open.menu === asked.menu)

export function reduce(before: State, action: Action): State {
  // Moving about keeps the message and the chosen row; everything else starts clean.
  if (action.do === 'point') return { ...before, mouse: { x: action.x, y: action.y }, selected: null }
  if (action.do === 'scroll') return { ...before, scroll: { ...before.scroll, [action.list]: action.to } }
  if (action.do === 'select') {
    const scroll = action.to === undefined ? before.scroll : { ...before.scroll, [action.list]: action.to }
    // On the two pages with details beside a list, choosing a row shows it, and it stays shown when the keys move on.
    const shown = action.list === SESSIONS_LIST ? { pick: action.id } : action.list === FINDINGS_LIST ? { finding: action.id } : {}
    return { ...before, ...shown, selected: { list: action.list, id: action.id }, mouse: null, scroll }
  }

  const keepsRow = action.do === 'say' || action.do === 'close' || action.do === 'back' || (action.do === 'open' && action.overlay.kind === 'session')
  const state: State = { ...before, message: '', selected: keepsRow ? before.selected : null }
  switch (action.do) {
    case 'go': return go(state, action)
    case 'period': return { ...state, period: action.period, bucket: null, scroll: {}, overlay: null }
    case 'tab': return { ...state, tab: action.tab, pick: null }
    case 'chart': return { ...state, chart: action.chart, overlay: null }
    case 'compareTab': return { ...state, compareTab: action.tab }
    case 'compare': return { ...state, [action.side]: action.model, overlay: null }
    case 'filter': return { ...state, filter: action.filter, bucket: action.bucket, overlay: null, scroll: {} }
    case 'search': return { ...(state.page === 'sessions' ? state : go(state, { do: 'go', page: 'sessions' })), search: action.text, typing: action.typing, scroll: {} }
    case 'sort': return { ...state, sort: action.by, reversed: state.sort === action.by && !state.reversed, scroll: {} }
    case 'pick': return { ...state, pick: action.id }
    case 'finding': return { ...state, finding: action.id, scroll: {} }
    case 'theme': return { ...state, theme: action.theme, overlay: null }
    case 'open': return { ...state, overlay: isSameBox(state.overlay, action.overlay) ? null : action.overlay }
    case 'close': return { ...state, overlay: null }
    case 'back': return goBack(state)
    // It can come at any time, so it leaves an open box and its text alone.
    case 'say': return { ...state, message: action.message }
    case 'effect': return { ...state, overlay: null }
  }
}
