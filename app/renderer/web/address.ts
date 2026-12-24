import { useEffect, useRef, type RefObject } from 'react'

import type { TransientProject } from '../components/ProjectScopePicker'
import { EMPTY_FILTERS, normalizeFilters, type FilterDimension, type InvestigationFilters } from '../lib/investigation'
import type { NavState } from '../lib/navHistory'
import { isWebHost, mayChange } from '../lib/platform'
import type { Period } from '../lib/types'
import { isPage, pageOf, type Section } from '../pages'

/** Where somebody is: what the desktop app keeps in its own history, and the project it shows. */
export type Place = { nav: Partial<NavState>; project: TransientProject | null }

const PLAIN: Partial<Record<Section, string>> = { spend: 'breakdown', models: 'breakdown/tables', pullRequests: 'pull-requests', periods: 'compare/periods' }
const LISTS: Array<[name: string, of: Exclude<FilterDimension, 'branches' | 'sessions'>]> = [['day', 'days'], ['provider', 'providers'], ['in', 'projects'], ['model', 'models'], ['work', 'categories'], ['pr', 'prs']]
const PERIODS: Period[] = ['today', 'week', '30days', 'month', 'all', 'lifetime']
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The place as an address that can be kept or opened again. */
export function addressOf({ nav, project }: { nav: NavState; project: TransientProject | null }): string {
  const { section, period, range, provider, filters, sessionId } = nav, asked = new URLSearchParams()
  if (pageOf(section).dated) {
    if (range) { asked.set('from', range.from); asked.set('to', range.to) } else asked.set('period', period)
    if (provider !== 'all') asked.set('tool', provider)
  }
  if (project) asked.set('project', project.path)
  if (section === 'sessions') {
    for (const [name, of] of LISTS) for (const value of filters[of]) asked.append(name, value)
    for (const { project, branch } of filters.branches) asked.append('branch', `${project}:${branch}`)
    for (const { provider, sessionId } of filters.sessions) asked.append('session', `${provider}:${sessionId}`)
  }
  const session = section === 'sessions' && sessionId ? `/${encodeURIComponent(sessionId.split('\u0000')[2] ?? sessionId)}` : ''
  return `/${PLAIN[section] ?? section}${session}${asked.size ? `?${asked}` : ''}`
}

/** What an address says. Whatever isn't in it or makes no sense stays open. */
export function placeOf(pathname: string, search: string): Place {
  const asked = new URLSearchParams(search), path = pathname.replace(/^\/|\/$/g, ''), nav: Partial<NavState> = {}
  const session = /^sessions\/([^/]+)$/.exec(path)?.[1]
  const section = session ? 'sessions' : (Object.keys(PLAIN) as Section[]).find(id => PLAIN[id] === path) ?? path
  if (isPage(section) && (section !== 'plugins' || mayChange())) nav.section = section
  if (session) try { nav.sessionId = decodeURIComponent(session) } catch { /* the list opens */ }

  const period = PERIODS.find(one => one === asked.get('period')), [from, to, tool] = ['from', 'to', 'tool'].map(name => asked.get(name))
  if (period) nav.period = period
  if (from && to && DAY.test(from) && DAY.test(to) && from <= to) nav.range = { from, to }
  if (tool && /^[\w-]+$/.test(tool)) nav.provider = tool

  // A folder can have a colon in its name, a branch and a tool can't.
  const parts = (name: string, split: 'indexOf' | 'lastIndexOf') => asked.getAll(name).filter(value => value.includes(':')).map(value => [value.slice(0, value[split](':')), value.slice(value[split](':') + 1)] as const).filter(([first, last]) => first && last)
  const filters: InvestigationFilters = {
    ...EMPTY_FILTERS,
    ...Object.fromEntries(LISTS.map(([name, of]) => [of, asked.getAll(name).filter(value => value && (name !== 'day' || DAY.test(value)))])),
    branches: parts('branch', 'lastIndexOf').map(([project, branch]) => ({ project, branch })),
    sessions: parts('session', 'indexOf').map(([provider, sessionId]) => ({ provider, sessionId })),
  }
  nav.filters = normalizeFilters(filters)

  const project = asked.get('project')
  return { nav, project: project ? { name: project.split(/[\\/]/).at(-1)!, path: project } : null }
}

/** A place from before the page could only read may be one it doesn't have now. */
const still = (place: Place): Place => place.nav.section !== 'plugins' || mayChange() ? place : { ...place, nav: { ...place.nav, section: 'today' } }

/** Where the page starts: where it was before a reload, else what its address says, else what the command was started
 *  with. Null outside of the browser. */
export function startPlace(): Place | null {
  if (!isWebHost()) return null
  const { location, history, codeburn } = window
  if (history.state?.nav) return still(history.state as Place)
  const start = codeburn.web?.start
  if (location.pathname !== '/' || !start) return placeOf(location.pathname, location.search)
  return { nav: { section: 'overview', period: PERIODS.find(one => one === start.period) ?? 'today', range: start.range, provider: start.provider }, project: null }
}

/** True when the address already says which days are shown. */
export const daysGiven = (): boolean => isWebHost() && /[?&](period|from)=/.test(window.location.search)

/** Every place gets an entry of its own in the browser's history, unless it `replaces` the one before, and Back goes
 *  through them. */
export function useAddress(nav: NavState, project: TransientProject | null, title: string, replaces: RefObject<boolean>, onReturn: (place: { nav: NavState; project: TransientProject | null }) => void): void {
  const shown = useRef<string | null>(null)
  const returns = useRef(onReturn)
  returns.current = onReturn

  useEffect(() => {
    if (!isWebHost()) return
    document.title = title
    const place = { nav, project }, text = JSON.stringify(place), address = addressOf(place)
    if (text === shown.current) return
    shown.current = text
    const same = replaces.current || address === location.pathname + location.search
    replaces.current = false
    window.history[same ? 'replaceState' : 'pushState'](place, '', address)
  }, [nav, project, title])

  useEffect(() => {
    if (!isWebHost()) return
    const onPop = ({ state }: PopStateEvent) => {
      if (!state?.nav) return
      const place = still(state) as { nav: NavState; project: TransientProject | null }
      shown.current = JSON.stringify(place)
      returns.current(place)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
}
