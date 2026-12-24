// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { EMPTY_FILTERS } from '../lib/investigation'
import type { NavState } from '../lib/navHistory'
import { addressOf, placeOf, startPlace } from './address'

const nav: NavState = { section: 'overview', period: 'week', range: null, provider: 'all', filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: 25 }
const roundTrip = (part: Partial<NavState>, project: Parameters<typeof addressOf>[0]['project'] = null) => {
  const [path, search = ''] = addressOf({ nav: { ...nav, ...part }, project }).split('?')
  return placeOf(path!, search)
}

describe('the address of a place', () => {
  it('has a name of its own for every page', () => {
    const at = (section: NavState['section']) => addressOf({ nav: { ...nav, section }, project: null })
    expect(at('overview')).toBe('/overview?period=week')
    expect(at('spend')).toBe('/breakdown?period=week')
    expect(at('models')).toBe('/breakdown/tables?period=week')
    expect(at('pullRequests')).toBe('/pull-requests?period=week')
    expect(at('periods')).toBe('/compare/periods')
    // It is always today there.
    expect(at('today')).toBe('/today')
  })

  it('opens the same place again', () => {
    const filters = { ...EMPTY_FILTERS, days: ['2026-12-16'], projects: ['/code/a b'], models: ['Opus 4.6 & co'], branches: [{ project: '/code/a:b', branch: 'fix/x' }], sessions: [{ provider: 'claude', sessionId: 'a:b' }] }
    expect(roundTrip({ section: 'sessions', provider: 'codex', filters }).nav).toEqual({ section: 'sessions', period: 'week', provider: 'codex', filters })
    expect(roundTrip({ section: 'spend', range: { from: '2026-12-01', to: '2026-12-10' } }).nav).toMatchObject({ section: 'spend', range: { from: '2026-12-01', to: '2026-12-10' } })
    expect(roundTrip({ section: 'overview' }, { name: 'web', path: '/code/web' }).project).toEqual({ name: 'web', path: '/code/web' })
  })

  it('names one session by its id alone, whatever that has in it', () => {
    expect(addressOf({ nav: { ...nav, section: 'sessions', sessionId: ['claude', 'main', 'a/b c'].join('\0') }, project: null })).toBe('/sessions/a%2Fb%20c?period=week')
    expect(roundTrip({ section: 'sessions', sessionId: 'a/b c' }).nav).toMatchObject({ section: 'sessions', sessionId: 'a/b c' })
  })

  it('starts where it was, but not on a page that it no longer has', () => {
    const before = window.codeburn, at = (section: string) => { history.replaceState({ nav: { ...nav, section }, project: null }, '', `/${section}`); return startPlace()?.nav.section }
    try {
      window.codeburn = { host: 'web', access: 'full' } as typeof window.codeburn
      expect([at('plugins'), at('results')]).toEqual(['plugins', 'results'])
      window.codeburn = { host: 'web', access: 'read' } as typeof window.codeburn
      expect([at('plugins'), at('results')]).toEqual(['today', 'results'])
    } finally { window.codeburn = before; history.replaceState(null, '', '/') }
  })

  it('leaves open what makes no sense', () => {
    expect(placeOf('/nothing/here', '').nav).toEqual({ filters: EMPTY_FILTERS })
    expect(placeOf('/sessions/%zz', '?period=nonsense&tool=%3Cb%3E&from=2026-12-10&to=2026-12-01&day=x&branch=main&session=a:')).toEqual({ nav: { section: 'sessions', filters: EMPTY_FILTERS }, project: null })
  })
})
