import { beforeEach, describe, expect, it } from 'vitest'

import { setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { sampleBlock } from '../overview/sample'
import { addsUp, costText, DAY, endOf, idsOf, looseOf, median, otherWork, restOf, roundGroups, roundsOf, sessionsOf, splitOf, stateOf, storyOf, sumsOf, timeLine, timeText, titleOf, tookOf } from './rules'
import { closed, merged, mergedAfter, open, pullOf, runOf, samplePulls } from './sample'

beforeEach(() => { setCurrentLocale('en'); setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 }) })

describe('what is known about one', () => {
  it('takes the last state its sessions saw', () => {
    expect([merged, open, closed, pullOf()].map(stateOf)).toEqual(['merged', 'open', 'closed', 'unknown'])
    expect(stateOf(pullOf({ state: 'draft' }))).toBe('open')
    expect(stateOf(pullOf({ openedAt: '2026-12-16T10:00:00Z' }))).toBe('open')
    expect(stateOf(pullOf({ mergedAt: '2026-12-16T10:00:00Z' }))).toBe('merged')
    // Opened again after it was closed: the old end is no end.
    expect(endOf(pullOf({ state: 'open', closedAt: '2026-12-16T10:00:00Z' }))).toBeNull()
    expect([endOf(merged), endOf(closed)]).toEqual([merged.mergedAt, closed.closedAt])
  })

  it('knows the time to the merge only with both ends', () => {
    expect(tookOf(merged)).toBe(26 * 3_600_000)
    expect([open, closed, pullOf({ state: 'merged', mergedAt: '2026-12-16T10:00:00Z' }), pullOf({ state: 'merged', openedAt: '2026-12-16T10:00:00Z' })].map(tookOf)).toEqual([null, null, null, null])
    // The first of several merges may have failed.
    expect(tookOf({ ...merged, lastMergeAt: '2026-12-20T12:00:00Z' })).toBe(Date.parse('2026-12-20T12:00:00Z') - Date.parse(merged.openedAt!))
    expect(tookOf(pullOf({ state: 'merged', openedAt: '2026-12-17T10:00:00Z', mergedAt: '2026-12-16T10:00:00Z' }))).toBeNull()
  })

  it('splits the cost at the first review, and says when nobody knows', () => {
    expect(splitOf(merged)).toEqual({ building: 25, review: 5, after: 10, reviewed: true })
    expect(splitOf(open)).toMatchObject({ after: 0, reviewed: false })
    expect(splitOf(pullOf({ linkEvidence: null }))).toBeNull()
    expect(splitOf(pullOf({ costSplit: undefined }))).toBeNull()
    expect(splitOf(pullOf({ reviewRuns: undefined }))).toBeNull()
    expect(splitOf(pullOf({ costSplit: { buildUSD: -0.001, reviewUSD: 5, fixesUSD: 5 } }))!.building).toBe(0)
  })

  it('counts rounds only where all of them were seen', () => {
    expect([merged, open, pullOf({ followUpRounds: 3, oneShot: null }), pullOf(), pullOf({ oneShot: undefined, followUpRounds: undefined })].map(roundsOf)).toEqual([2, 0, null, null, null])
  })

  it('never shows an unknown price as an amount', () => {
    expect(costText(merged)).toEqual({ text: '$40.00' })
    expect(costText(pullOf({ cost: 0 }))).toEqual({ text: 'No price', words: true })
    expect(costText(pullOf({ cost: 0, savingsUSD: 2 }))).toEqual({ text: 'Free', words: true })
    expect(costText(pullOf({ cost: 0.004 })).text).not.toBe('$0.00')
    expect(costText(pullOf({ approx: true })).text).toBe('~$10.00')
    expect(costText(pullOf({ runList: [runOf('s5', 6, { estimated: true }), runOf('s1', 4)] })).text).toBe('~$10.00')
    expect(costText(pullOf({ runList: [runOf('s1', 10)] })).text).toBe('$10.00')
  })

  it('names the owner only where there are several', () => {
    const other = pullOf({ label: 'zeta/api#9' })
    expect(idsOf([merged, open])(merged)).toEqual({ repo: 'api', number: '#12' })
    expect(idsOf([merged, other])(other)).toEqual({ repo: 'zeta/api', number: '#9' })
    expect(idsOf([pullOf({ label: 'a link' })])(pullOf({ label: 'a link' }))).toEqual({ repo: 'a link', number: '' })
  })

  it('is called like the session that opened it, else like the costliest', () => {
    expect(titleOf(merged)).toBe('Fix the login')
    expect(titleOf(pullOf({ runList: [runOf('a', 1, { name: 'Small' }), runOf('b', 5, { name: 'Large' }), runOf('c', 9)] }))).toBe('Large')
    expect(titleOf(pullOf({ runList: [runOf('b', 5, { name: 'Large' }), runOf('a', 1, { name: 'Small', link: 'opened' })] }))).toBe('Small')
    expect(titleOf(pullOf())).toBeUndefined()
  })

  it('has one line for a session and its helpers', () => {
    const [first, second, ...none] = sessionsOf(merged)
    expect(first).toMatchObject({ name: 'Fix the login', cost: 28, helpers: 1, reason: 'opened', at: merged.runList![0]!.at, open: { key: 'claude\0api\0s1' } })
    expect(first!.open!.filters.sessions).toEqual([{ provider: 'claude', sessionId: 's1' }])
    expect(second).toMatchObject({ cost: 12, helpers: 0, reason: 'gh-pr' })
    expect(none).toEqual([])
  })

  it('keeps the strongest reason and the first time of a session', () => {
    const [only] = sessionsOf(pullOf({ runList: [runOf('a', 1, { link: 'carried', at: '2026-12-16T10:00:00Z' }), runOf('a', 1, { link: 'gh-pr', at: '2026-12-16T09:00:00Z' }), runOf('a', 1, { link: 'named', at: '2026-12-16T11:00:00Z' })] }))
    expect(only).toMatchObject({ reason: 'gh-pr', at: '2026-12-16T09:00:00Z', cost: 3 })
    expect(sessionsOf(pullOf({ runList: [runOf('a', 1, { at: '' }), runOf('a', 1, { at: '2026-12-16T09:00:00Z' }), runOf('a', 1, { at: '' })] }))[0]!.at).toBe('2026-12-16T09:00:00Z')
  })

  it('keeps runs apart that do not say their session, and opens none of them', () => {
    const run = { ...runOf('a', 4), sessionId: undefined, provider: undefined, project: undefined, description: 'Review the diff' }
    const lines = sessionsOf(pullOf({ runList: [run, { ...run, kind: 'subagent' }] }))
    expect(lines.map(line => [line.name, line.cost, line.helpers, line.open])).toEqual([['Review the diff', 4, 0, undefined], ['Review the diff', 4, 0, undefined]])
    // What a helper was asked is no name for its session.
    expect(sessionsOf(pullOf({ runList: [runOf('a', 4, { kind: 'subagent', description: 'Review the diff' })] }))[0]).not.toHaveProperty('name')
  })

  it('tells what happened in the order it happened', () => {
    expect(storyOf(merged).map(entry => entry.kind)).toEqual(['session', 'opened', 'review', 'round', 'review', 'yours', 'session', 'round', 'merged'])
    expect(storyOf(closed).at(-1)).toEqual({ kind: 'closed', at: closed.closedAt })
    expect(storyOf(pullOf({ openedAt: '2026-12-16T10:00:00Z', followUpAt: ['2026-12-16T11:30:00+02:00'] })).map(entry => entry.kind)).toEqual(['round', 'opened'])
    expect(storyOf(merged).filter(entry => entry.kind === 'round')).toMatchObject([{ n: 1 }, { n: 2 }])
  })

  it('mentions other work only when it is much of the cost', () => {
    expect(otherWork(open)).toBe(8)
    expect(otherWork(pullOf({ cost: 10, carriedUSD: 1.9 }))).toBe(0)
    expect(otherWork(pullOf({ cost: 1, carriedUSD: 0.4 }))).toBe(0)
    expect(otherWork(pullOf({ carriedUSD: undefined }))).toBe(0)
  })
})

describe('all of them', () => {
  it('add up', () => {
    // Not the sum of rounded rows: with many of them that is no longer what the Overview shows.
    expect(sumsOf([...Array(40)].map(() => pullOf({ cost: 3.004 }))).cost).toBeCloseTo(120.16)
    expect(sumsOf(samplePulls().rows)).toMatchObject({ cost: 68, guess: false, reviewed: 2, review: 8, after: 10, reviewRuns: 4, typical: 18, took: null, states: [{ state: 'open', count: 1 }, { state: 'merged', count: 1 }, { state: 'closed', count: 1 }] })
  })

  it('have no middle below three, and none without a price in it', () => {
    expect(sumsOf([merged, open]).typical).toBeNull()
    expect(sumsOf([merged, open, pullOf({ cost: 0 })]).typical).toBeNull()
    expect(sumsOf([merged, open, closed, pullOf({ cost: 0 })]).typical).toBe(18)
    expect([median([3, 1, 2]), median([4, 1, 3, 2])]).toEqual([2, 2.5])
  })

  it('have no amount after a review where the reviewed ones have no price', () => {
    expect(sumsOf([open, { ...merged, cost: 0 }])).toMatchObject({ reviewed: 1, reviewRuns: 3, review: null, after: null, priced: 1 })
    expect(sumsOf([open])).toMatchObject({ reviewed: 0, after: null })
  })

  it('are an estimate when one of the sessions is, not when a session was shared out', () => {
    expect(sumsOf([pullOf({ approx: true })]).guess).toBe(false)
    expect(sumsOf([pullOf({ runList: [runOf('s5', 10, { estimated: true })] })]).guess).toBe(true)
  })

  it('count a merge at exactly a day as within a day', () => {
    expect(sumsOf([mergedAfter(24, 1, 1), mergedAfter(3, 1, 2), mergedAfter(25, 1, 3)]).took).toEqual({ typical: DAY, count: 3, inOneDay: 2 })
    expect(sumsOf([mergedAfter(24, 1, 1), mergedAfter(3, 1, 2)]).took).toBeNull()
    // Shown as 24 hours, so it counts as that.
    expect(sumsOf([mergedAfter(24.3, 1, 1), mergedAfter(24.4, 1, 2), mergedAfter(24.6, 1, 3)]).took!.inOneDay).toBe(2)
  })

  it('average by rounds, and compare only when it says something', () => {
    const rows = [mergedAfter(1, 2, 1), mergedAfter(1, 4, 2), mergedAfter(1, 9, 3, 1), mergedAfter(1, 10, 4, 2), mergedAfter(1, 14, 5, 5)]
    const found = roundGroups(rows)!
    expect(found.groups.map(group => [group.rounds, group.count, group.cost, group.building])).toEqual([[0, 2, 3, 3], [1, 1, 9, 9], [2, 2, 12, 12]])
    expect(found.times).toBe(4)
    expect(roundGroups(rows.slice(0, 4))!.times).toBeNull()
    expect(roundGroups(rows.slice(1))!.times).toBeNull()
    expect(roundGroups([mergedAfter(1, 10, 1), mergedAfter(1, 10, 2), mergedAfter(1, 14, 3, 1), mergedAfter(1, 14, 4, 1)])!.times).toBeNull()
  })

  it('leave out of that average what is not known', () => {
    const known = [mergedAfter(1, 2, 1), mergedAfter(1, 4, 2), mergedAfter(1, 9, 3, 1)]
    expect(roundGroups([...known, mergedAfter(1, 99, 4, null), { ...mergedAfter(1, 99, 5), linkEvidence: null }, mergedAfter(1, 0, 6)])!.groups).toEqual(roundGroups(known)!.groups)
    expect(roundGroups(known.slice(0, 2))).toBeNull()
    expect(roundGroups([known[0]!, known[2]!])).toBeNull()
  })

  it('put equal steps between equal multiples of time', () => {
    const { at, names } = timeLine([3_600_000, 7 * DAY])
    expect(at(8 * 3_600_000) - at(4 * 3_600_000)).toBeCloseTo(at(4 * 3_600_000) - at(2 * 3_600_000))
    expect(at(30 * 60_000)).toBeGreaterThan(0)
    expect(at(7 * DAY)).toBeLessThan(1)
    expect(names.map(name => name.text)).toEqual(['1 hour', '6 hours', '1 day', '3 days'])
    expect(names.every((name, i) => !i || name.at > names[i - 1]!.at)).toBe(true)
    expect(timeLine([500 * DAY]).names.at(-1)!.text).toBe('1 year')
  })

  it('tell a time in the unit people would use', () => {
    expect([20_000, 40 * 60_000, 59.6 * 60_000, 26 * 3_600_000, 47.4 * 3_600_000, 3 * DAY].map(timeText)).toEqual(['1 minute', '40 minutes', '1 hour', '26 hours', '47 hours', '3 days'])
  })
})

describe('the rest', () => {
  it('adds up to the cost of the Overview', () => {
    const rest = restOf(samplePulls(), 100, sampleBlock())!
    expect(rest).toEqual({ total: 100, pulls: 68, before: 2, without: 30, gone: 0, outside: 32 })
  })

  it('says how much of it no one can tell any more', () => {
    const block = sampleBlock()
    block.total = { ...block.total, cost: 130 }
    const rest = restOf(samplePulls(), 130, block)!
    expect(rest).toMatchObject({ total: 130, without: 30, gone: 30, outside: 62 })
    expect(rest.pulls + rest.before + rest.without! + rest.gone).toBe(130)
  })

  it('makes no missing session out of a rounded cent', () => {
    const block = sampleBlock()
    block.total = { ...block.total, cost: 100.02 }
    expect(restOf(samplePulls(), 100.02, block)).toMatchObject({ without: 30.02, gone: 0 })
  })

  it('claims no more than it knows without the block, and nothing where a session counts twice', () => {
    expect(restOf(samplePulls(), 100, undefined)).toMatchObject({ without: null, gone: 30 })
    expect(addsUp(samplePulls({ attributedCost: undefined }))).toBe(false)
    expect(restOf(samplePulls({ attributedCost: undefined }), 100, sampleBlock())).toBeNull()
  })

  it('blames no missing file on many small roundings', () => {
    const rows = [...Array(40)].map(() => pullOf({ cost: 3.004 })), block = sampleBlock()
    block.total = { ...block.total, cost: 130.16 }
    block.sessions = { ...block.sessions, cost: 130.16 }
    expect(restOf(samplePulls({ rows, distinctCost: 120.16, attributedCost: 120.16, unattributedCost: 0 }), 130.16, block)).toEqual({ total: 130.16, pulls: 120.16, before: 0, without: 10, gone: 0, outside: 10 })
  })

  it('is left out where the parts can not add up', () => {
    const totalOf = (cost: number) => { const block = sampleBlock(); block.total = { ...block.total, cost }; return block }
    // A stored day holds less than its sessions priced again.
    expect(restOf(samplePulls(), 60, undefined)).toBeNull()
    expect(restOf(samplePulls(), 60, totalOf(60))).toBeNull()
    // Everything in pull requests, and yet sessions without one.
    expect(restOf(samplePulls(), 70, totalOf(70))).toBeNull()
    expect(restOf(samplePulls(), 0, totalOf(0))).toBeNull()
    expect(restOf(samplePulls(), 80, totalOf(80))).toMatchObject({ without: 10, gone: 0, outside: 12 })
  })

  it('knows the sessions without one', () => {
    const { count, list } = looseOf(samplePulls(), sampleBlock())!
    expect([count, list.map(session => session.key)]).toEqual([3, ['claude\0-w-site\0s4', 'codex\0-w-site\0s5', 'codex\0-w-site\0s6']])
    expect(list[1]).toMatchObject({ estimated: true, project: 'site', filters: { sessions: [{ provider: 'codex', sessionId: 's5' }] } })
    expect(list[2]).not.toHaveProperty('project')
    const old = samplePulls()
    old.rows = [{ ...merged, runList: [{ ...runOf('s1', 40), sessionId: undefined }] }]
    expect(looseOf(old, sampleBlock())).toBeNull()
    expect(looseOf(samplePulls(), undefined)).toBeNull()
  })
})
