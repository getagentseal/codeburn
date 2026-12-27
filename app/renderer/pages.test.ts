import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({
  getSessions: vi.fn(async () => []), getSpendFlow: vi.fn(async () => null), getModels: vi.fn(async () => []), getPlans: vi.fn(async () => ({})),
}))
vi.mock('./lib/ipc', () => ({ codeburn: calls, normalizeCliError: (err: unknown) => err }))

import { earlyLoads, isPage, isShown, pageForKey, pageLoads, PAGES } from './pages'

describe('the page list', () => {
  it('gives every page one key, and the keys people know', () => {
    expect(Object.fromEntries(PAGES.map(page => [page.key, page.id]))).toEqual({
      t: 'today', e: 'results', 1: 'overview', 2: 'sessions', 3: 'pullRequests', 4: 'spend', 5: 'optimize', 6: 'models', 7: 'compare', 8: 'plans', 9: 'periods', '.': 'plugins', ',': 'settings',
    })
    expect(pageForKey('9', false)).toBe('periods')
    expect(pageForKey('0', true)).toBeUndefined()
  })

  it('has Today and Results only in the new design', () => {
    expect(PAGES.filter(page => !isShown(page.id, false)).map(page => page.id)).toEqual(['today', 'results'])
    expect(pageForKey('t', true)).toBe('today')
    expect(pageForKey('e', true)).toBe('results')
    expect([pageForKey('t', false), pageForKey('e', false)]).toEqual([undefined, undefined])
  })

  it('knows its pages and nothing else', () => {
    expect(PAGES.every(page => isPage(page.id))).toBe(true)
    expect(isPage('constructor')).toBe(false)
  })

  it('has no Results in an editor, which answers nothing of it', () => {
    expect(PAGES.every(page => isShown(page.id, true))).toBe(true)
    vi.stubGlobal('window', { codeburn: { host: 'vscode' } })
    expect([isShown('results', true), isShown('plans', true), pageForKey('e', true)]).toEqual([false, true, undefined])
    vi.unstubAllGlobals()
  })

  it('names what the open page waits for, with its dates', () => {
    const range = { from: '2026-09-01', to: '2026-09-08' }
    const view = { period: 'week', provider: 'codex', range, overviewKey: 'O', disabledProviders: ['b', 'a'] } as const
    expect(pageLoads('spend', view).map(load => load.key)).toEqual(['O', expect.stringContaining('2026-09-01')])
    expect(pageLoads('plans', view)[0].key).toBe('quota|a,b')
    expect(pageLoads('settings', view)).toEqual([])
  })

  it('says which filters a page follows', () => {
    const having = (field: 'dated' | 'account' | 'computers') => PAGES.filter(page => page[field]).map(page => page.id)
    expect(having('dated')).toEqual(['overview', 'sessions', 'pullRequests', 'spend', 'models', 'optimize', 'compare'])
    expect(having('account')).toEqual(['today', 'overview', 'sessions', 'pullRequests', 'spend', 'models', 'optimize', 'compare', 'periods'])
    expect(having('computers')).toEqual(['overview'])
    expect(PAGES.filter(page => page.account === 'part').map(page => page.id)).toEqual(['optimize'])
  })

  it('loads four reports early, one after the other in this order, each marked as background work', async () => {
    const loads = earlyLoads('week', 'claude')
    for (const load of loads) await load.early()
    expect(calls.getSessions).toHaveBeenCalledWith('week', 'claude', undefined, true)
    expect(calls.getSpendFlow).toHaveBeenCalledWith('week', 'claude', undefined, true)
    expect(calls.getModels).toHaveBeenCalledWith('week', 'claude', false, undefined, true)
    expect(calls.getPlans).toHaveBeenCalledWith('week', true)
    const order = [calls.getSessions, calls.getSpendFlow, calls.getModels, calls.getPlans].map(call => call.mock.invocationCallOrder[0])
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(loads).toHaveLength(4)
  })
})
