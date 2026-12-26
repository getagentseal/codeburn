/// One whole frame: the tab bar, a page, the bottom line, and a box on top. Drawn from the state and
/// the data alone, so the same input always gives the same frame.

import { type Data, dayBeside, shownPeriodId } from './data/data.js'
import { isRead, loadingOf, notRead, shareRead } from './data/history.js'
import type { PlanView } from './data/plans.js'
import { clock, dateOf, dayMonth, moment, percent } from './draw/numbers.js'
import { bar, chip, panel, paragraph } from './draw/parts.js'
import { type Area, type Characters, type Click, contains, Screen } from './draw/screen.js'
import { textWidth, wrap } from './draw/text.js'
import type { Theme } from './draw/theme.js'
import { findBox } from './overlays/find.js'
import { fixedBox, goneBox, helpBox, planBox } from './overlays/boxes.js'
import { sessionBox } from './overlays/session.js'
import { menuBox } from './overlays/menu.js'
import { breakdownPage } from './pages/breakdown.js'
import { comparePage } from './pages/compare.js'
import { livePage } from './pages/live.js'
import { loadingPage } from './pages/loading.js'
import { chosenFinding, fixAction, optimizePage } from './pages/optimize.js'
import { overviewPage } from './pages/overview.js'
import { plansPage } from './pages/plans.js'
import { sessionsPage } from './pages/sessions.js'
import { lowPage, narrowPage } from './pages/small.js'
import { welcomePage } from './pages/welcome.js'
import { type Context, HEIGHT, isSmall, nameOfPeriod, onlyTool, sessionByKey, shownReport, WIDTH } from './panels/context.js'
import { headline, needsHeadline } from './panels/headline.js'
import { runningSessions } from './panels/live.js'
import { pageWheel } from './panels/long.js'
import { READ_LIMITS } from './panels/plans.js'
import { type Action, canGoBack, dayOf, hasPeriod, initialState, otherUnit, type PageId, type PeriodId, PERIODS, type State, UNIT_PAGES } from './state.js'
import { TABS } from './tabs.js'

export type View = { width: number; height: number; theme: Theme; chars: Characters; now: Date; plans: PlanView[]; mouse: boolean }

const PAGES: Record<PageId, (ctx: Context, area: Area) => void> = {
  overview: overviewPage, live: livePage, sessions: sessionsPage, breakdown: breakdownPage, plans: plansPage, optimize: optimizePage, compare: comparePage,
}

/// The state as a window of this size can show it. Small views have one page, and Live is always about today.
export function shownState(state: State, width: number, height: number): State {
  if (isSmall(width, height)) return { ...initialState({ theme: state.theme }), chart: state.chart, unit: state.unit, hidden: state.hidden, scroll: state.scroll, overlay: state.overlay, selected: state.selected, mouse: state.mouse, message: state.message, waitsFor: state.waitsFor }
  return state.page === 'live' && state.period !== 'today' ? { ...state, period: 'today' } : state
}

export function frame(given: State, data: Data, view: View): Screen {
  const { width, height } = view, state = shownState(given, width, height), screen = new Screen(width, height, view.theme, view.chars)
  const ctx: Context = { screen, state, data, plans: view.plans, now: view.now }, small = isSmall(width, height), body = { x: 0, y: 0, w: width, h: height - 1 }
  if (small && !(width >= WIDTH.small ? height >= HEIGHT.strip : width >= WIDTH.least && height >= HEIGHT.slim)) {
    screen.put(1, 0, screen.cut('Make the window a bit larger:', width - 1), 'ink', { bold: true })
    paragraph(screen, { x: 1, y: 1, w: width - 1, h: height - 1 }, `${WIDTH.least} by ${HEIGHT.slim} is enough, now ${width} by ${height}.`, 'sub')
    return screen
  }

  let hidden = 0
  const loading = loadingOf(state, data)
  if (small && loading) loadingPage(ctx, body, loading)
  else if (small && !data.empty && width < WIDTH.small) narrowPage(ctx, body)
  else if (small) hidden = data.empty ? welcomePage(ctx, body) : lowPage(ctx, body)
  else {
    topBar(ctx)
    const line = height >= 30 ? 2 : 1, isSaid = !loading && needsHeadline(ctx), top = isSaid ? line + 1 : line, tips = loading ? 0 : tipLines(ctx), page = { x: 0, y: top, w: width, h: height - 1 - top - tips }
    if (isSaid) headline(ctx, { ...body, y: line, h: 1 })
    if (loading) loadingPage(ctx, page, loading)
    else if (data.empty && state.page !== 'plans') welcomePage(ctx, page)
    else { PAGES[state.page](ctx, page); if (tips) tipOfNow(ctx, { x: 1, y: height - 1 - tips, w: width - 2, h: tips }) }
  }

  overlay(ctx)
  const pointed = clickAt(screen, state)
  bottomBar(ctx, view, pointed ? tipOf(screen, pointed) : '', small, hidden, loading !== null)
  const click = pointed ?? clickAt(screen, state)
  if (click) screen.highlight(click)
  return screen
}

const TIP = 'tip ', TIP_EVERY = 12_000, MOST_TIP_LINES = 2

/// How many lines the longest tip takes, so that nothing moves when the next one comes.
function tipLines(ctx: Context): number {
  const { screen: { width, height }, state, data } = ctx, tips = shownReport(ctx)?.tips
  return state.page !== 'overview' || height < 30 || data.empty || !tips?.length || state.hidden.includes('tips') ? 0
    : Math.min(MOST_TIP_LINES, Math.max(...tips.map(tip => wrap(tip, width - 2 - TIP.length).length)))
}

function tipOfNow(ctx: Context, area: Area): void {
  const { tips } = shownReport(ctx)!, x = ctx.screen.put(area.x, area.y, TIP, 'orange', { bold: true })
  paragraph(ctx.screen, { ...area, x, w: area.w - TIP.length }, tips[Math.floor(ctx.now.getTime() / TIP_EVERY) % tips.length]!, 'sub')
}

/// What the mouse is over, or what the arrow keys chose.
export function clickAt(screen: Screen, { mouse, selected }: State): Click | undefined {
  if (mouse) return [...screen.clicks].reverse().find(click => contains(click, mouse.x, mouse.y))
  return selected ? screen.clicks.find(click => click.row?.list === selected.list && click.row.id === selected.id) : undefined
}

function tipOf(screen: Screen, click: Click): string {
  const { row, tip, glow } = click, ids = row && glow === 'row' ? screen.wheels.find(wheel => wheel.list === row.list)?.ids ?? [] : []
  return row && ids.length > 1 && screen.width >= WIDTH.paired ? `${ids.indexOf(row.id) + 1} of ${ids.length}: ${tip}` : tip
}

const TIGHT_TAIL: PageId[] = ['optimize', 'compare'], BRAND = 'CodeBurn'

function topBar(ctx: Context): void {
  const { screen, state, data, now } = ctx, { width, chars } = screen, tight = width < WIDTH.paired, running = runningSessions(ctx).length, pad = tight ? '' : ' '
  const tabs = TABS.filter(({ page }) => !tight || !TIGHT_TAIL.includes(page)).map(tab => ({ ...tab, label: `${pad}${tab.page === 'live' && running && !tight ? `${tab.name} ${running}` : tab.name}${pad}` }))
  const times = PERIODS.map(id => ({ id, label: ` ${id === 'month' ? 'Month' : nameOfPeriod(ctx, id)} ` }))
  const wide = (labels: Array<{ label: string }>): number => labels.reduce((sum, { label }) => sum + textWidth(label), 0), spare = width - wide(tabs) - wide(times) - 2
  let x = spare > BRAND.length + 3 ? screen.put(1, 0, BRAND, 'orange', { bold: true, color: screen.theme.brand }) + 2 : 0
  const left = spare - x
  for (const { page, name, key, label } of tabs) {
    const active = state.page === page, start = x
    x = screen.put(x, 0, label, active ? 'orange' : 'sub', active ? { on: 'accent', bold: true } : {})
    if (!active) {
      const at = name.toLowerCase().indexOf(key)
      if (key) screen.put(start + pad.length + at, 0, name[at]!, 'ink', { underline: true })
      screen.click({ x: start, y: 0, w: x - start, h: 1 }, { do: 'go', page }, `Go to ${name}`)
    }
    if (tight) x++
  }
  if (tight) {
    const active = TIGHT_TAIL.includes(state.page), label = `${active ? TABS.find(tab => tab.page === state.page)!.name : 'More'} ${chars.down}`, start = x
    x = screen.put(x, 0, label, active ? 'orange' : 'sub', { bold: active })
    screen.click({ x: start, y: 0, w: x - start, h: 1 }, { do: 'open', overlay: { kind: 'menu', menu: 'more' } }, 'More pages')
  }
  if (!hasPeriod(state)) {
    const says = state.page === 'live' ? clock(now) : state.page === 'optimize' ? '30 days' : state.page === 'compare' ? '6 months' : ''
    if (x + textWidth(says) + 2 < width) screen.putRight(width - 1, 0, says, 'sub')
    return
  }
  const day = dayOf(state.period), today = data.periods.today?.to, yesterday = today ? dayBeside(data, today, -1) : null
  if (spare < 0 || state.period === 'custom' || (day !== null && left < DAY_ROOM)) {
    const name = nameOfPeriod(ctx, state.period), short = day === null ? [] : [` ${dayMonth(dateOf(day))} ${chars.down} `, ` ${dayMonth(dateOf(day))} `]
    const steps = short.length && width - x - 6 >= textWidth(short[1]!) ? 3 : 0, room = width - x - 2 * steps
    const label = [` ${name} ${chars.down} `, ...short].find(text => textWidth(text) <= room) ?? ` ${screen.cut(name, room - 4)} ${chars.down} `, start = screen.putRight(width - steps, 0, label, 'ink', { on: 'chip', bold: true })
    screen.click({ x: start, y: 0, w: textWidth(label), h: 1 }, { do: 'open', overlay: { kind: 'menu', menu: 'period' } }, 'Choose the time')
    if (steps) dayArrows(ctx, day!, start - steps, width - steps)
    return
  }
  let end = width - 1
  for (const { id, label } of times.reverse()) {
    const active = state.period === id
    end = screen.putRight(end, 0, label, active ? 'ink' : isRead(id, data) ? 'sub' : 'mute', active ? { on: 'selected', bold: true } : {})
    if (!active) screen.click({ x: end, y: 0, w: textWidth(label), h: 1 }, { do: 'period', period: id }, nameOfPeriod(ctx, id))
  }
  if (day !== null) {
    end = screen.putRight(end - 3, 0, ` ${nameOfPeriod(ctx, state.period)} `, 'ink', { on: 'selected', bold: true })
    dayArrows(ctx, day, end - 3, end + textWidth(nameOfPeriod(ctx, state.period)) + 2)
  } else if (yesterday && left >= textWidth(ONE_DAY)) {
    end = screen.putRight(end, 0, ONE_DAY, 'sub')
    screen.click({ x: end, y: 0, w: textWidth(ONE_DAY), h: 1 }, { do: 'period', period: yesterday }, 'One day: yesterday, or any other with the arrows')
  }
}

/// Room for a day with its arrows, "Wed 31 Dec 2025" being the longest.
const DAY_ROOM = 24, ONE_DAY = ' One day '

function dayArrows({ screen, data }: Context, day: string, before: number, after: number): void {
  for (const [x, step, arrow, tip] of [[before, -1, screen.chars.back, 'The day before'], [after, 1, screen.chars.next, 'The day after']] as const) {
    const to: PeriodId | null = dayBeside(data, day, step)
    screen.put(x, 0, ` ${arrow} `, to ? 'orange' : 'mute', { on: 'chip', bold: to !== null })
    if (to) screen.click({ x, y: 0, w: 3, h: 1 }, { do: 'period', period: to }, tip)
  }
}

const OLD_FIGURES = 180_000
type Button = { key: string; label: string; action: Action; tip?: string }

function buttons(ctx: Context, small: boolean): Button[] {
  const { state, screen: { width }, data } = ctx, wide = width >= WIDTH.paired, finding = state.page === 'optimize' && data.findings ? chosenFinding({ state, data }) : null
  return [
    ...(canGoBack(state) ? [{ key: 'b', label: 'Back', action: { do: 'back' } as const, tip: 'One step back' }] : []),
    ...(small ? [] : [{ key: '/', label: 'Find', action: { do: 'open', overlay: { kind: 'find', text: '', index: 0 } } as const, tip: 'Find anything' }]),
    ...(!small && wide ? [{ key: 'p', label: onlyTool(ctx) ?? 'All tools', action: { do: 'open', overlay: { kind: 'menu', menu: 'tool' } } as const, tip: 'Show one tool' }] : []),
    ...(!small && UNIT_PAGES.includes(state.page) ? [{ key: 'u', label: state.unit === 'cost' ? 'Tokens' : 'Cost', action: otherUnit(state), tip: state.unit === 'cost' ? 'Count in tokens: in, out and cache' : 'Count in dollars at API prices' }] : []),
    ...(state.page === 'overview' && (!small || width < WIDTH.small) ? [{ key: 'h', label: 'Panels', action: { do: 'open', overlay: { kind: 'menu', menu: 'panels' } } as const, tip: state.hidden.length ? `${state.hidden.length} hidden. Choose what is shown here` : 'Choose what is shown here' }] : []),
    ...(state.page === 'plans' ? [{ key: 'r', label: 'Read again', ...READ_LIMITS }] : []),
    ...(finding?.class === 'fix' ? [{ key: 'f', label: 'Fix it', ...fixAction(finding) }] : []),
    ...(width >= WIDTH.roomy && !small ? [{ key: 't', label: 'Colors', action: { do: 'open', overlay: { kind: 'menu', menu: 'theme' } } as const }] : []),
    { key: '?', label: wide && !small ? 'Keys' : '', action: { do: 'open', overlay: { kind: 'help' } }, tip: 'Mouse and keys' },
    { key: 'q', label: 'Quit', action: { do: 'effect', effect: { run: 'quit' } } },
  ]
}

/// What was said last. How far a time is read goes on, and once it is there nothing is left to say.
function messageOf(ctx: Context): string {
  const { state: { message, waitsFor }, data } = ctx
  return waitsFor === null ? message : isRead(waitsFor, data) ? '' : notRead(nameOfPeriod(ctx, waitsFor), waitsFor, data)
}

function bottomBar(ctx: Context, view: View, tip: string, small: boolean, hidden: number, isLoading: boolean): void {
  const { screen, state, data } = ctx, { chars } = screen, message = messageOf(ctx), y = screen.height - 1, all = buttons(ctx, small), widthOf = (chips: Button[]): number => chips.reduce((sum, { key, label }) => sum + textWidth(key) + (label ? textWidth(label) + 1 : 0) + 3, -1)
  // What it has to say comes before the buttons where there is no room for all of them.
  while (all.length && textWidth(message) > screen.width - widthOf(all) - 2) all.shift()
  screen.fill({ x: 0, y, w: screen.width, h: 1 })
  let x = screen.width - widthOf(all)
  const room = x - 2
  for (const { key, label, action, tip: says } of all) x = chip(screen, x, y, label, { action, tip: says ?? label }, { key })
  if (message || tip) { screen.put(1, y, screen.cut(message || tip, room), message ? 'ink' : 'sub'); return }
  const share = isLoading ? null : shareRead(data)
  if (share !== null) { readingLine(ctx, { x: 1, y, w: room, h: 1 }, share); return }
  const page = pageWheel(screen), rest = page && page.last > page.top ? `${chars.down} ${page.last - page.top} more ${page.last - page.top === 1 ? 'line' : 'lines'}` : ''
  const says = oldFigures(ctx) || (rest ? screen.width >= WIDTH.roomy ? `${rest}, scroll or press Space` : rest : hidden ? `${hidden} more running` : small ? screen.width < WIDTH.small ? 'wider: all pages' : 'taller: all pages'
    : state.page === 'plans' && view.plans.length ? 'bright: used, dim: by the reset at this pace'
      : screen.width >= 100 ? view.mouse ? 'Click, scroll, or use the keys' : 'Mouse is off, m turns it on' : '')
  if (textWidth(says) <= room) screen.put(1, y, says, 'sub')
}

/// Said when the figures on screen are not from now: reading again is off, takes long, or failed.
function oldFigures({ state, data, now }: Context): string {
  const id = shownPeriodId({ state, data }), read = data.readAt[id], failed = data.failures[`period:${id}`] !== undefined, isOver = dayOf(id) !== null && !data.periods[id]?.isPartial
  return read && !(isOver && !failed) && (failed || now.getTime() - read.getTime() > OLD_FIGURES) ? `Figures from ${moment(read, now)}${failed ? ', reading again failed' : ''}` : ''
}

function readingLine({ screen }: Context, area: Area, share: number): void {
  const says = 'Reading older days '
  if (area.w < textWidth(says)) return
  const x = screen.put(area.x, area.y, says, 'sub')
  if (area.w < textWidth(says) + 16) return
  bar(screen, x, area.y, 10, share)
  screen.put(x + 11, area.y, percent(share), 'sub')
}

function overlay(ctx: Context): void {
  const { state: { overlay: open }, data, plans } = ctx
  if (!open) return
  switch (open.kind) {
    case 'menu': return menuBox(ctx, open.menu)
    case 'help': return helpBox(ctx)
    case 'fixed': return fixedBox(ctx)
    case 'find': return findBox(ctx, open.text, open.index)
    case 'plan': { const plan = plans.find(other => other.id === open.id); return plan ? planBox(ctx, plan) : goneBox(ctx) }
    case 'session': { const session = sessionByKey(ctx, open.key); return session ? sessionBox(ctx, session) : goneBox(ctx) }
  }
}
