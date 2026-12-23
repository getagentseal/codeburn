import { describe, expect, it } from 'vitest'

import type { LimitCourse, QuotaProvider, QuotaWindow } from '../../lib/types'
import { courseOf, lookAt, planCounts, planLooks } from './plans'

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

describe('with the readings that are kept', () => {
  const MIN = 60_000, RESET = NOW + WEEK * 0.75 * HOUR
  /** Readings as [minutes before now, use], each standing until the next. */
  const course = (readings: Array<[number, number]>, over: Partial<LimitCourse> = {}, resetsAt: number | null = RESET): LimitCourse => ({ provider: 'claude', account: 0, window: 'Weekly', readings: readings.map(([ago, usedFraction]) => ({ at: NOW - ago * MIN, until: NOW - ago * MIN, usedFraction, resetsAt })), ...over })
  const row = (minutes: number, over: Partial<QuotaProvider> = {}) => plan('claude', [limit(0.5, WEEK * 0.75, WEEK)], { readAt: NOW - minutes * MIN, ...over })
  const first = (quota: QuotaProvider, history: LimitCourse[] | null) => planLooks([quota], new Set(), NOW, history)[0]

  it('makes a forecast only from readings that are an hour apart, or a twentieth of a short limit', () => {
    expect(first(row(0), [course([[59, 0.4], [0, 0.5]])]).looks[0]).toMatchObject({ rank: 3, early: true, end: 0.5 })
    expect(first(row(0), [course([[60, 0.4], [0, 0.5]])]).looks[0]).toMatchObject({ rank: 1 })
    expect(first(row(0), []).looks[0]).toMatchObject({ rank: 3, early: true })
    expect(first(row(0), null).looks[0]).toMatchObject({ rank: 1 })
    const short = plan('claude', [limit(0.95, 4, 5)], { readAt: NOW })
    expect(first(short, [course([[14, 0.4]], {}, NOW + 4 * HOUR)]).looks[0].rank).toBe(3)
    expect(first(short, [course([[15, 0.4]], {}, NOW + 4 * HOUR)]).looks[0].rank).toBe(1)
  })

  it('counts no reading from before the limit started again', () => {
    expect(first(row(0), [course([[3000, 0.9], [2000, 0.95]], {}, NOW - 5 * HOUR)]).looks[0]).toMatchObject({ rank: 3, early: true })
  })

  it('shows what the app read by itself since the page did', () => {
    const plan = first(row(300, { connection: 'transientFailure' }), [course([[400, 0.4], [300, 0.5], [20, 0.62]])])
    expect(plan).toMatchObject({ readAt: NOW - 20 * MIN, looks: [{ used: 0.62, rank: 1 }] })
    expect(plan.old).toBeUndefined()
    const started = first(row(300), [course([[300, 0.5]]), course([[10, 0.02]], { window: 'x' })])
    expect(started.looks[0].used).toBe(0.5)
  })

  it('calls numbers old when nothing was read for 45 minutes, whatever the connection says', () => {
    const kept = [course([[600, 0.4], [46, 0.5]])]
    expect(first(row(45), kept).old).toBeUndefined()
    expect(first(row(46), kept)).toMatchObject({ old: true, readAt: NOW - 46 * MIN, looks: [{ rank: 3, used: 0.5, end: 0.5 }] })
    expect(first(row(46), null)).toMatchObject({ old: true })
    expect(first(row(1, { connection: 'transientFailure' }), kept).old).toBe(true)
  })

  it('keeps two accounts of one tool apart', () => {
    const mine = course([[600, 0.4], [100, 0.5]]), other = course([[90, 0.9], [5, 0.95]], { account: 1 })
    expect(first(row(100), [other, mine])).toMatchObject({ readAt: NOW - 100 * MIN, looks: [{ used: 0.5 }] })
    expect(first(row(5), [mine, other])).toMatchObject({ looks: [{ used: 0.5 }] })
    expect(courseOf([mine, other], { provider: 'claude', readAt: NOW - 5 * MIN }, 'Weekly')).toBe(other)
    expect(courseOf([mine, other], { provider: 'claude' }, 'Weekly')).toBe(other)
    const long = { ...mine, readings: [{ ...mine.readings[0], until: NOW }] }
    expect(courseOf([long, other], { provider: 'claude', readAt: NOW - 90 * MIN }, 'Weekly')).toBe(other)
    expect(courseOf([long, other], { provider: 'claude', readAt: NOW - 95 * MIN }, 'Weekly')).toBe(long)
    expect(courseOf([mine, other], { provider: 'claude', readAt: NOW - 5 * MIN, partial: true }, 'Weekly')).toBeUndefined()
    expect(courseOf([mine], { provider: 'claude', partial: true }, 'Weekly')).toBe(mine)
  })

  it('finds a limit under the short clean name it is kept by', () => {
    const kept = course([], { window: 'Weekly x' })
    expect(courseOf([kept], { provider: 'claude' }, ' Weekly\n\u001bx ')).toBe(kept)
    expect(courseOf([course([], { window: 'y'.repeat(80) })], { provider: 'claude' }, 'y'.repeat(90))).toBeDefined()
    expect(courseOf([kept], { provider: 'codex' }, 'Weekly x')).toBeUndefined()
  })
})
