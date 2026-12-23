import { describe, expect, it } from 'vitest'

import type { QuotaProvider, QuotaWindow } from '../../lib/types'
import { lookAt, planCounts, planLooks } from './plans'

const NOW = Date.parse('2026-12-22T12:00:00Z'), HOUR = 3_600_000, WEEK = 7 * 24
const limit = (percent: number, left: number | null, hours?: number): QuotaWindow => ({ label: 'Weekly', percent, resetsAt: left === null ? null : new Date(NOW + left * HOUR).toISOString(), ...(hours ? { windowSeconds: hours * 3600 } : {}) })
const plan = (provider: QuotaProvider['provider'], details: QuotaWindow[], over: Partial<QuotaProvider> = {}): QuotaProvider => ({ provider, connection: 'connected', primary: details[0] ?? null, details, planLabel: null, footerLines: [], ...over })

describe('how a limit will end', () => {
  it('says when it runs out at this pace', () => {
    expect(lookAt(limit(0.5, WEEK * 0.75, WEEK), NOW)).toMatchObject({ rank: 1, at: NOW + WEEK * 0.25 * HOUR })
    expect(lookAt(limit(0.5, WEEK * 0.25, WEEK), NOW)).toMatchObject({ rank: 2, at: NOW + WEEK * 0.25 * HOUR })
  })

  it.each([
    ['without a length', limit(0.9, 20)], ['without a reset', limit(0.9, null, WEEK)], ['right after it started', limit(0.4, WEEK * 0.98, WEEK)],
    ['with a reset further off than it is long', limit(0.9, WEEK * 2, WEEK)], ['for one busy hour of a short one', limit(0.6, 4, 5)],
  ])('makes no forecast %s', (_, window) => {
    expect(lookAt(window, NOW)).toMatchObject({ rank: 3, end: window.percent })
  })

  it('knows a short one that will not last, once little is left', () => {
    expect(lookAt(limit(0.95, 4, 5), NOW)).toMatchObject({ rank: 1 })
    expect(lookAt(limit(0.95, 0.1, 5), NOW)).toMatchObject({ rank: 2 })
  })

  it('knows nothing about one that started again since it was read, not even when it was used up', () => {
    for (const used of [0.4, 1]) expect(lookAt(limit(used, -1, WEEK), NOW)).toMatchObject({ rank: 3, passed: true, used: 0 })
  })

  it('knows a limit that is used up', () => {
    expect(lookAt(limit(1.2, 5, WEEK), NOW)).toMatchObject({ rank: 0, used: 1, at: NOW + 5 * HOUR })
    expect(lookAt(limit(1, null), NOW)).toMatchObject({ rank: 0, at: null })
  })
})

describe('the plans in order', () => {
  it('puts the one in the worst shape first, with its worst limit first', () => {
    const plans = planLooks([
      plan('gemini', [limit(0.2, WEEK * 0.25, WEEK)]), plan('codex', [limit(0.1, 4, 5), limit(0.5, WEEK * 0.75, WEEK)]), plan('kimi', [], { connection: 'transientFailure' }), plan('claude', [limit(1, 3, WEEK)]), plan('grokbot', [limit(0.3, null)]),
    ], new Set(), NOW)
    expect(plans.map(entry => entry.id)).toEqual(['claude', 'codex', 'gemini', 'grokbot', 'kimi'])
    expect(plans[1].looks[0].rank).toBe(1)
    expect(planCounts(plans)).toEqual({ all: 5, gone: 1, early: 1, lasting: 1, unknown: 2 })
  })

  it('hides plans nobody has, and an unchecked login only when that tool was never used', () => {
    const quota = [plan('codex', [], { connection: 'disconnected' }), plan('claude', [], { connection: 'keychainUnchecked' })]
    expect(planLooks(quota, new Set(['codex']), NOW)).toEqual([])
    expect(planLooks(quota, new Set(['claude']), NOW)).toEqual([expect.objectContaining({ id: 'claude', reason: 'unchecked' })])
  })

  it('makes no forecast from numbers a failed reading left behind, but what is used up stays used up', () => {
    const plans = planLooks([plan('claude', [limit(0.5, WEEK * 0.75, WEEK), limit(1, 5, WEEK)], { connection: 'transientFailure' }), plan('codex', [limit(0.1, WEEK * 0.25, WEEK)], { connection: 'stale' })], new Set(), NOW)
    expect(plans.map(entry => [entry.old, entry.looks.map(look => look.rank)])).toEqual([[true, [0, 3]], [true, [3]]])
    expect(planCounts(plans)).toMatchObject({ gone: 1, lasting: 0, unknown: 1 })
  })

  it('names the tool once', () => {
    expect(planLooks([plan('claude', [], { planLabel: 'Max' }), plan('codex', [], { planLabel: 'ChatGPT Codex Plus' }), plan('kimi', [])], new Set(), NOW).map(entry => entry.name)).toEqual(['Claude Max', 'ChatGPT Codex Plus', expect.stringContaining('Kimi')])
  })

  it('counts a plan whose limits are still read as unknown, not as fine', () => {
    const plans = planLooks([plan('claude', [], { connection: 'loading' })], new Set(), NOW)
    expect(plans[0].waiting).toBe(true)
    expect(planCounts(plans)).toMatchObject({ unknown: 1, lasting: 0 })
  })
})
