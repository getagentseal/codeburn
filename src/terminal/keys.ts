/// What a key or a click means on the frame that is on screen right now.

import { type Data, dayBeside, shownPeriodId } from './data/data.js'
import { isRead, notRead } from './data/history.js'
import { periodName } from './data/period.js'
import { contains, type Click, type Screen, type Wheel } from './draw/screen.js'
import { clickAt } from './frame.js'
import type { Input, KeyName } from './io/input.js'
import { FIND_LIST } from './overlays/find.js'
import { chosenFinding, fixAction } from './pages/optimize.js'
import { canTotal } from './panels/chart.js'
import { isSmall, WIDTH } from './panels/context.js'
import { pageWheel } from './panels/long.js'
import { READ_LIMITS } from './panels/plans.js'
import { type Action, BREAKDOWN_TABS, canGoBack, dayOf, hasPeriod, otherUnit, PERIODS, type PeriodId, showPeriod, SORTS, type State, UNIT_PAGES } from './state.js'
import { TABS } from './tabs.js'

const WHEEL_LINES = 3
/// More of a pasted text is of no use in a search.
const LONGEST_LINE = 200
const FIXED_TIME = 'This page has a time of its own.'

export function actionFor(input: Input, state: State, screen: Screen, data: Data): Action | null {
  const action = input.kind === 'mouse' ? forMouse(input, state, screen) : input.kind === 'key' ? forKey(input.key, state, screen, data) : input.kind === 'text' ? forText(input, state, screen, data) : null
  if (action && isSmall(screen.width, screen.height) && !fitsSmall(action, screen.width < WIDTH.small)) return { do: 'say', message: `Make the window ${screen.width < WIDTH.small ? 'wider' : 'taller'} for this.` }
  const time = action?.do === 'go' || action?.do === 'period' ? action.period : action?.do === 'effect' && action.effect.run === 'showTool' ? action.effect.period : undefined
  if (time !== undefined && !isRead(time, data)) return { do: 'say', message: notRead(time === 'custom' ? data.scope.custom!.name : periodName(time, new Date()), time, data), waitsFor: time }
  // Whatever time the first page shows, its figures lead to the same time.
  return action?.do === 'go' && !action.period && (action.page === 'sessions' || action.page === 'breakdown') ? { ...action, period: shownPeriodId({ state, data }) } : action
}

function fitsSmall(action: Action, isNarrow: boolean): boolean {
  if (action.do === 'open') return ['help', 'session', 'plan'].includes(action.overlay.kind) || (action.overlay.kind === 'menu' && (action.overlay.menu === 'theme' || (isNarrow && action.overlay.menu === 'panels')))
  return ['point', 'scroll', 'select', 'theme', 'chart', 'unit', 'hide', 'close', 'back', 'say', 'effect'].includes(action.do)
}

function forMouse({ what, x, y }: Extract<Input, { kind: 'mouse' }>, state: State, screen: Screen): Action | null {
  if (what === 'move') return state.mouse?.x === x && state.mouse.y === y ? null : { do: 'point', x, y }
  if (what === 'press') return clickAt(screen, { ...state, mouse: { x, y } })?.action ?? null
  const wheel = [...screen.wheels].reverse().find(area => contains(area, x, y))
  return wheel ? scrollBy(wheel, what === 'wheelUp' ? -WHEEL_LINES : WHEEL_LINES) : null
}

function scrollBy({ list, top, last }: Wheel, lines: number): Action | null {
  const to = Math.max(0, Math.min(last, top + lines))
  return to === top ? null : { do: 'scroll', list, to }
}

function forKey(key: KeyName, state: State, screen: Screen, data: Data): Action | null {
  const { overlay, search } = state
  if (key === 'interrupt') return { do: 'effect', effect: { run: 'quit' } }
  if (key === 'escape') return canGoBack(state) ? { do: 'back' } : null
  if (overlay?.kind === 'find') {
    const rows = screen.clicks.filter(click => click.row?.list === FIND_LIST), at = (index: number): Action => ({ do: 'open', overlay: { ...overlay, index: Math.max(0, Math.min(rows.length - 1, index)) } })
    if (key === 'up') return at(overlay.index - 1)
    if (key === 'down') return at(overlay.index + 1)
    if (key === 'enter') return rows[Math.min(overlay.index, rows.length - 1)]?.action ?? null
    if (key === 'backspace') return { do: 'open', overlay: { kind: 'find', text: [...overlay.text].slice(0, -1).join(''), index: 0 } }
    return key === 'clearLine' ? { do: 'open', overlay: { kind: 'find', text: '', index: 0 } } : null
  }
  if (state.typing && !overlay) {
    if (key === 'enter') return state.selected ? openRow(state, screen) : { do: 'search', text: search, typing: false }
    if (key === 'backspace') return { do: 'search', text: [...search].slice(0, -1).join(''), typing: true }
    if (key === 'clearLine') return { do: 'search', text: '', typing: true }
    if (key === 'left' || key === 'right') return null
  }
  switch (key) {
    case 'up': return moveBy(state, screen, -1)
    case 'down': return moveBy(state, screen, 1)
    case 'pageUp': return moveBy(state, screen, 'pageUp')
    case 'pageDown': return moveBy(state, screen, 'pageDown')
    case 'home': return moveBy(state, screen, 'first')
    case 'end': return moveBy(state, screen, 'last')
    case 'tab': return nextList(state, screen, 1)
    case 'backTab': return nextList(state, screen, -1)
    case 'left': return overlay ? null : periodBy(state, data, -1)
    case 'right': return overlay ? null : periodBy(state, data, 1)
    case 'enter': return openRow(state, screen)
    default: return null
  }
}

function forText({ text, pasted }: Extract<Input, { kind: 'text' }>, state: State, screen: Screen, data: Data): Action | null {
  const { overlay } = state, line = text.slice(0, LONGEST_LINE).replace(/\s+/g, ' ')
  if (overlay?.kind === 'find') return { do: 'open', overlay: { kind: 'find', text: overlay.text + line, index: 0 } }
  if (state.typing && !overlay) return { do: 'search', text: state.search + line, typing: true }
  // Pasted text is meant for a field, never as a row of keys. And nothing changes what lies behind an open box.
  if (pasted || (overlay && ['v', 'x', 'f', 'u', 'd'].includes(text))) return null

  const tab = TABS.find(({ key }) => key === text)
  if (tab) return { do: 'go', page: tab.page }
  const number = '123456'.indexOf(text)
  if (number >= 0) return hasPeriod(state) ? { do: 'period', period: PERIODS[number]! } : { do: 'say', message: FIXED_TIME }
  switch (text) {
    case 'j': return moveBy(state, screen, 1)
    case 'k': return moveBy(state, screen, -1)
    case ' ': return moveBy(state, screen, 'pageDown')
    case 'g': return moveBy(state, screen, 'first')
    case 'G': return moveBy(state, screen, 'last')
    case 'b': return canGoBack(state) ? { do: 'back' } : null
    case '/': return { do: 'open', overlay: { kind: 'find', text: '', index: 0 } }
    case 't': return { do: 'open', overlay: { kind: 'menu', menu: 'theme' } }
    case 'p': return { do: 'open', overlay: { kind: 'menu', menu: 'tool' } }
    case 'v': return nextTab(state, data)
    case 'd': return oneDay(state, data)
    case 'x': return state.page === 'sessions' ? { do: 'sort', by: SORTS[(SORTS.indexOf(state.sort) + 1) % SORTS.length]! } : { do: 'say', message: 'x sorts the list on Sessions.' }
    case 'h': return { do: 'open', overlay: { kind: 'menu', menu: 'panels' } }
    case 'u': return UNIT_PAGES.includes(state.page) ? otherUnit(state) : { do: 'say', message: 'u turns lists from cost to tokens, on the first four pages.' }
    case 'r': return READ_LIMITS.action
    case 'f': {
      const finding = state.page === 'optimize' ? chosenFinding({ state, data }) : null
      return finding?.class === 'fix' ? fixAction(finding).action : { do: 'say', message: finding ? 'CodeBurn can\'t change this one by itself.' : 'f fixes what is chosen on Optimize.' }
    }
    case 'm': return { do: 'effect', effect: { run: 'toggleMouse' } }
    case '?': return overlay?.kind === 'help' ? { do: 'close' } : { do: 'open', overlay: { kind: 'help' } }
    case 'q': return { do: 'effect', effect: { run: 'quit' } }
    default: return null
  }
}

const STILL_READING: Action = { do: 'say', message: 'Still reading. Try again in a moment.' }

function periodBy(state: State, data: Data, step: number): Action {
  if (!hasPeriod(state)) return { do: 'say', message: FIXED_TIME }
  const day = dayOf(state.period)
  if (day !== null) {
    if (!data.periods.today) return STILL_READING
    const period = dayBeside(data, day, step)
    return period ? { do: 'period', period } : { do: 'say', message: 'Nothing was used before this day.' }
  }
  const at = (PERIODS as readonly PeriodId[]).indexOf(state.period)
  return { do: 'period', period: at < 0 ? 'today' : PERIODS[(at + step + PERIODS.length) % PERIODS.length]! }
}

/// Yesterday, from where the arrows go to any other day, and back to today.
function oneDay(state: State, data: Data): Action | null {
  const today = data.periods.today?.to
  if (!today) return STILL_READING
  const yesterday = dayBeside(data, today, -1)
  return dayOf(state.period) !== null && hasPeriod(state) ? { do: 'period', period: 'today' } : yesterday ? showPeriod(state, yesterday) : { do: 'say', message: 'Nothing was used before today.' }
}

function nextTab(state: State, data: Data): Action {
  if (state.page === 'breakdown') return { do: 'tab', tab: BREAKDOWN_TABS[(BREAKDOWN_TABS.indexOf(state.tab) + 1) % BREAKDOWN_TABS.length]! }
  if (state.page === 'compare') return { do: 'compareTab', tab: state.compareTab === 'results' ? 'habits' : 'results' }
  const period = data.periods[shownPeriodId({ state, data })]
  if (state.page === 'overview' && period && state.unit === 'cost' && canTotal(data, period)) return { do: 'chart', chart: state.chart === 'bars' ? 'total' : 'bars' }
  return { do: 'say', message: 'No tabs here.' }
}

/// The lists on screen in the order they were drawn: those with rows, then long texts that only scroll.
const listsOn = (screen: Screen): string[] => [...new Set([...screen.clicks.flatMap(click => click.row ? [click.row.list] : []), ...screen.wheels.flatMap(wheel => wheel.last > 0 ? [wheel.list] : [])])]
const rowsOf = (screen: Screen, list: string): Click[] => screen.clicks.filter(click => click.row?.list === list)

function currentList(state: State, screen: Screen): string | undefined {
  const lists = listsOn(screen), pointed = state.mouse ? clickAt(screen, state)?.row?.list : undefined
  return [state.selected?.list, pointed].find(list => list !== undefined && lists.includes(list)) ?? lists[0]
}

/// The row the keys start from: chosen by them before, under the mouse, or shown in detail.
function currentRow(state: State, screen: Screen, list: string): string | undefined {
  if (state.selected?.list === list) return state.selected.id
  const pointed = state.mouse ? clickAt(screen, state)?.row : undefined
  return pointed?.list === list ? pointed.id : rowsOf(screen, list).find(click => click.row!.chosen)?.row!.id
}

type Move = number | 'pageUp' | 'pageDown' | 'first' | 'last'

const scrollTo = (wheel: Wheel, move: Move): Action | null => scrollBy(wheel, move === 'first' ? -wheel.top : move === 'last' ? wheel.last : move === 'pageUp' ? -wheel.page : move === 'pageDown' ? wheel.page : move)

function moveBy(state: State, screen: Screen, move: Move): Action | null {
  const list = currentList(state, screen), page = pageWheel(screen)
  if (page && typeof move !== 'number') return scrollTo(page, move)
  if (list === undefined) return null
  const shown = rowsOf(screen, list).map(click => click.row!.id), wheel = screen.wheels.find(area => area.list === list), ids = wheel?.ids ?? shown
  if (!shown.length) return wheel ? scrollTo(wheel, move) : null
  const lines = (wheel?.page ?? shown.length) * (wheel?.across ?? 1), last = ids.length - 1, from = ids.indexOf(currentRow(state, screen, list) ?? '')
  const target = move === 'first' ? 0 : move === 'last' ? last : from < 0 ? ids.indexOf(move === 'pageDown' || Number(move) > 0 ? shown[0]! : shown.at(-1)!) : from + (move === 'pageDown' ? lines : move === 'pageUp' ? -lines : move)
  // Past its first or last row on screen, the page goes on, and at its end the next list.
  if (page && ids[target] === undefined) return scrollBy(page, target < 0 ? -WHEEL_LINES : WHEEL_LINES) ?? besideList(screen, list, target < 0 ? -1 : 1)
  return select(list, ids, Math.max(0, Math.min(last, target)), wheel)
}

function select(list: string, ids: string[], index: number, wheel: Wheel | undefined): Action {
  const line = Math.floor(index / (wheel?.across ?? 1))
  const to = !wheel || (line >= wheel.top && line < wheel.top + wheel.page) ? undefined : Math.min(wheel.last, line < wheel.top ? line : line - wheel.page + 1)
  return { do: 'select', list, id: ids[index]!, ...(to === undefined ? {} : { scroll: { [list]: to } }) }
}

function besideList(screen: Screen, list: string, step: number): Action | null {
  const lists = [...new Set(screen.clicks.flatMap(click => click.row ? [click.row.list] : []))], next = lists[lists.indexOf(list) + step]
  return next === undefined ? null : { do: 'select', list: next, id: rowsOf(screen, next).at(step > 0 ? 0 : -1)!.row!.id }
}

function nextList(state: State, screen: Screen, step: number): Action | null {
  const page = pageWheel(screen), here = listsOn(screen), rows = page?.rows ?? screen.clicks.filter(click => click.row)
  const lists = page ? [...new Set(rows.map(click => click.row!.list))] : here, selected = state.selected?.list, current = currentList(state, screen)
  if (current === undefined || !lists.length) return null
  // The first press shows where the keys are, the next ones move on.
  const list = selected !== undefined && here.includes(selected) ? lists[(lists.indexOf(selected) + step + lists.length) % lists.length]!
    : lists.includes(current) ? current : (rows.find(click => click.y >= page!.top) ?? rows.at(-1)!).row!.list
  const own = rows.filter(click => click.row!.list === list), start = own.find(click => click.row!.chosen) ?? own[0]
  return { do: 'select', list, id: start?.row!.id ?? '', ...(page && own.length ? { scroll: { [page.list]: intoView(page, own[0]!.y - 1, own.at(-1)!.y + 2) } } : {}) }
}

/// Where a long page has to stand to show these lines, or the first of them.
const intoView = ({ top, last, page }: Wheel, from: number, end: number): number => Math.max(0, Math.min(last, from, Math.max(top, end - page)))

function openRow(state: State, screen: Screen): Action | null {
  const at = clickAt(screen, state), click = at?.row ? at : state.page === 'sessions' ? screen.clicks.find(({ row }) => row?.chosen) : undefined
  if (!click) return null
  // Its details already stand beside the list. A box brings its prompts within reach of the keys.
  if (click.action?.do === 'pick' && state.page === 'sessions') return { do: 'open', overlay: { kind: 'session', key: click.action.id } }
  return click.action
}
