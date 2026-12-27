// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest'

import { shortenProjectPath } from '../../lib/format'
import { readPersisted } from '../../sections/PeriodCompare'
import { againstOf, basisOf, courseOf, daysIn, holds, justBefore, keepChoice, mainReason, monthEarlier, moversOf, placeNames, readChoice, runningTotal, stepsOf } from './days'
import { partOf, periodSample } from './sample'

const KEY = 'codeburn.periodCompare.v1', TODAY = '2026-12-22'
const range = (from: string, to = from) => ({ from, to })

beforeEach(() => { localStorage.clear(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 22, 17)) })
afterEach(() => { vi.useRealTimers() })

describe('which days', () => {
  it('counts days over a change of the clock', () => { expect([daysIn(range('2026-03-28', '2026-03-30')), daysIn(range('2026-10-24', '2026-10-26')), daysIn(range('2026-12-22')), daysIn(range('2026-12-23', '2026-12-22'))]).toEqual([3, 3, 1, 0]) })
  it('takes as many days right before', () => { expect(justBefore(range('2026-12-15', '2026-12-21'))).toEqual(range('2026-12-08', '2026-12-14')) })
  it('takes the same days a month earlier, and whole months whole', () => {
    expect(monthEarlier(range('2026-12-15', '2026-12-21'))).toEqual(range('2026-11-15', '2026-11-21'))
    expect(monthEarlier(range('2026-11-01', '2026-11-30'))).toEqual(range('2026-10-01', '2026-10-31'))
    expect(monthEarlier(range('2026-03-01', '2026-03-31'))).toEqual(range('2026-02-01', '2026-02-28'))
    expect(monthEarlier(range('2026-03-15', '2026-03-31'))).toEqual(range('2026-02-15', '2026-02-28'))
    expect(monthEarlier(range('2026-01-05'))).toEqual(range('2025-12-05'))
  })
  it('knows which of them is chosen', () => {
    expect(againstOf(range('2026-12-08', '2026-12-14'), range('2026-12-15', '2026-12-21'))).toBe('before')
    expect(againstOf(range('2026-11-15', '2026-11-21'), range('2026-12-15', '2026-12-21'))).toBe('month')
    expect(againstOf(range('2026-11-16', '2026-11-21'), range('2026-12-15', '2026-12-21'))).toBeNull()
  })
})

describe('what was looked at last', () => {
  it('starts with the last 7 whole days against the 7 before', () => {
    expect(readChoice()).toEqual({ last7: true, before: range('2026-12-08', '2026-12-14'), now: range('2026-12-15', '2026-12-21'), lens: 'projects', view: 'raw' })
  })
  it('reads what the page of today saved, and that page reads what this one saves', () => {
    localStorage.setItem(KEY, JSON.stringify({ preset: 'custom', rangeA: range('2026-11-01', '2026-11-05'), rangeB: range('2026-11-06', '2026-11-10'), lens: 'models', view: 'perDay' }))
    const choice = readChoice()
    expect(choice).toEqual({ last7: false, before: range('2026-11-01', '2026-11-05'), now: range('2026-11-06', '2026-11-10'), lens: 'models', view: 'perDay' })
    keepChoice({ ...choice, lens: 'branches' })
    expect(readChoice().lens).toBe('branches')
    expect(readPersisted()).toMatchObject({ preset: 'custom', rangeA: choice.before, rangeB: choice.now, view: 'perDay' })
    expect(['projects', 'models']).toContain(readPersisted()!.lens)
  })
  it('lets the last 7 days move on with the date', () => {
    keepChoice(readChoice())
    vi.setSystemTime(new Date(2026, 11, 24, 9))
    expect(readChoice().now).toEqual(range('2026-12-17', '2026-12-23'))
  })
  it('starts fresh where something broken is saved', () => {
    for (const broken of ['{', '3', JSON.stringify({ preset: 'custom', rangeA: 1 })]) { localStorage.setItem(KEY, broken); expect(readChoice()).toMatchObject({ last7: true, lens: 'projects', view: 'raw' }) }
  })
})

describe('what can be held against what', () => {
  it('takes two whole periods of the same length as they are', () => {
    const basis = basisOf(periodSample(), TODAY)
    expect(basis).toMatchObject({ even: true, unsure: null, overlap: null, before: { known: 7, running: false, perDay: 100 / 7 }, now: { known: 7, running: false } })
    expect([holds(basis, 1), holds(basis, -1)]).toEqual([true, true])
  })
  it('leaves today out of the average day, and names only what today can not turn around', () => {
    const basis = basisOf(periodSample({}, { range: ['2026-12-16', TODAY], days: [10, 10, 10, 10, 10, 10, 100] }), TODAY)
    expect(basis).toMatchObject({ even: false, now: { running: true, known: 7, perDay: 10 } })
    expect([holds(basis, 1), holds(basis, -1)]).toEqual([true, false])
    const turned = basisOf(periodSample({ range: ['2026-12-16', TODAY] }, { range: ['2026-12-01', '2026-12-07'] }), TODAY)
    expect([holds(turned, 1), holds(turned, -1)]).toEqual([false, true])
  })
  it('has no average day for a period of today alone', () => { expect(basisOf(periodSample({}, { range: [TODAY, TODAY] }), TODAY).now.perDay).toBeNull() })
  it('counts only days CodeBurn can know, and none still to come', () => {
    const part = basisOf(periodSample({ range: ['2026-05-01', '2026-05-31'] }), TODAY)
    expect(part).toMatchObject({ even: false, unsure: null, before: { known: 14, perDay: 100 / 14 } })
    expect(basisOf(periodSample({}, { range: ['2026-12-15', '2026-12-31'] }), TODAY).now).toMatchObject({ known: 8, running: true })
    // An older command line tool doesn't send the first day.
    expect(basisOf(periodSample({ range: ['2026-05-01', '2026-05-31'] }, {}, { firstDay: undefined }), TODAY).before.known).toBe(31)
  })
  it('names no difference to days without any record, whatever the price of nothing is', () => {
    const basis = basisOf(periodSample({ range: ['2026-04-01', '2026-04-07'], cost: 0, calls: 0, sessions: 0 }, {}, { coverage: { unpricedModelsA: [], unpricedModelsB: [], pricingCoverageA: null, pricingCoverageB: 1 } }), TODAY)
    expect(basis).toMatchObject({ unsure: 'unknown', before: { known: 0, perDay: null, priced: null } })
    expect(holds(basis, 1)).toBe(false)
  })
  it('names no difference when too much of a cost is without sessions or without a price', () => {
    const gone = (A: number) => ({ history: { historyCost: { A: 0, B: 0 }, detailCost: { A: 0, B: 0 }, days: { A: [], B: [] }, aggregateOnly: { A, B: 0 }, basis: '' } })
    expect([basisOf(periodSample({}, {}, gone(11)), TODAY).unsure, basisOf(periodSample({}, {}, gone(12)), TODAY).unsure]).toEqual([null, 'gone'])
    const priced = (B: number) => ({ coverage: { unpricedModelsA: [], unpricedModelsB: [], pricingCoverageA: null, pricingCoverageB: B } })
    expect([basisOf(periodSample({}, {}, priced(0.91)), TODAY).unsure, basisOf(periodSample({}, {}, priced(0.89)), TODAY).unsure]).toEqual([null, 'unpriced'])
  })
  it('finds the days that are in both', () => {
    expect(basisOf(periodSample({ range: ['2026-12-01', '2026-12-10'] }, { range: ['2026-12-08', '2026-12-17'] }), TODAY).overlap).toEqual(range('2026-12-08', '2026-12-10'))
    expect(basisOf(periodSample({ range: ['2026-12-08', '2026-12-17'] }, { range: ['2026-12-17', '2026-12-18'] }), TODAY).overlap).toEqual(range('2026-12-17'))
  })
})

describe('one reason at a time', () => {
  const steps = (...args: Parameters<typeof periodSample>) => stepsOf(basisOf(periodSample(...args), TODAY))
  it('splits all of the difference, and nothing more', () => {
    const { was, is, steps: parts } = steps()!
    expect([was, is]).toEqual([100, 160])
    expect(parts.map(step => step.reason)).toEqual(['sessions', 'length', 'price'])
    expect(parts.reduce((total, step) => total + step.by, 0)).toBeCloseTo(60)
    expect(parts.map(step => [step.from, step.to])).toEqual([[10, 20], [100, 125], [0.1, 0.064]])
    expect(parts.map(step => Math.sign(step.by))).toEqual([1, 1, -1])
  })
  it('gives all of it to the one thing that changed', () => {
    const parts = steps({}, { cost: 200, sessions: 20, calls: 2000 })!.steps
    expect(parts.map(step => Number(step.by.toFixed(6)))).toEqual([100, 0, 0])
  })
  it('splits an average day where lengths differ', () => {
    const { was, is, steps: parts } = steps({ range: ['2026-12-01', '2026-12-14'] })!
    expect([was, is]).toEqual([100 / 14, 160 / 7])
    expect(parts[0]).toMatchObject({ from: 10 / 14, to: 20 / 7 })
    expect(parts.reduce((total, step) => total + step.by, 0)).toBeCloseTo(is - was)
  })
  it('has nothing to split without use, or when an average day can not be known', () => {
    expect(steps({ cost: 0 })).toBeNull()
    expect(steps({}, { sessions: 0 })).toBeNull()
    expect(steps({ range: ['2026-12-01', '2026-12-14'] }, { range: ['2026-12-16', TODAY] })).toBeNull()
    expect(steps({ range: ['2026-12-09', '2026-12-15'] }, { range: ['2026-12-16', TODAY] })).not.toBeNull()
  })
  it('names the one that did the most in the direction the cost went', () => {
    const step = (reason: 'sessions' | 'length' | 'price', by: number) => ({ reason, from: 1, to: 1, by })
    expect(mainReason({ was: 100, is: 110, steps: [step('sessions', 20), step('length', 30), step('price', -40)] })!.reason).toBe('length')
    expect(mainReason({ was: 110, is: 100, steps: [step('sessions', 20), step('length', 10), step('price', -40)] })!.reason).toBe('price')
    expect(mainReason({ was: 100, is: 100.9, steps: [step('sessions', 0.9)] })).toBeNull()
  })
})

describe('day by day', () => {
  it('adds up, without the days nobody knows and the ones still to come', () => {
    const days = ['2026-05-17', '2026-05-18', '2026-05-19'].map(date => ({ date, cost: 2 }))
    expect(runningTotal(days, '2026-05-18', TODAY)).toEqual([null, 4, 6])
    expect(runningTotal(days, undefined, '2026-05-18')).toEqual([2, 4, null])
  })
  it('says on which side it ended, and since when', () => {
    expect(courseOf([1, 2, 3], [2, 4, 6])).toEqual({ kind: 'above' })
    expect(courseOf([1, 2, 3], [0, 3, 6])).toEqual({ kind: 'above', since: 1 })
    expect(courseOf([1, 5, 9, 12], [2, 4, 6, null])).toEqual({ kind: 'below', since: 1 })
    expect(courseOf([1, 2], [1, 2])).toBeNull()
    expect(courseOf([null, 2, 3], [1, 4, 6])).toBeNull()
    expect(courseOf([], [1])).toBeNull()
  })
})

describe('who is behind it', () => {
  const rows = [partOf('small', 5, 6, { callsA: 5, callsB: 1 }), partOf('', 0, 90), partOf('big', 70, 20, { callsA: 700, callsB: 100 }), partOf('new', 0, 30, { callsB: 60 })]
  const show = (view: 'raw' | 'perDay' | 'per100Calls', ...args: Parameters<typeof periodSample>) => moversOf(rows, view, basisOf(periodSample(...args), TODAY)).map(({ key, was, is, by }) => [key, was, is, by])
  it('has the biggest change first and what nobody knows last', () => {
    expect(show('raw')).toEqual([['big', 70, 20, -50], ['new', 0, 30, 30], ['small', 5, 6, 1], ['', 0, 90, 90]])
  })
  it('divides by the days that are known', () => { expect(show('perDay', { range: ['2026-05-01', '2026-05-31'] })[1]).toEqual(['big', 5, 20 / 7, 20 / 7 - 5]) })
  it('has no cost of 100 calls where there were none', () => {
    expect(show('per100Calls')).toEqual([['small', 100, 600, 500], ['big', 10, 20, 10], ['new', null, 50, 0], ['', null, 900, 0]])
  })
  it('has nothing for a period without a record', () => { expect(show('raw', { range: ['2026-04-01', '2026-04-07'] })[0]!.slice(0, 3)).toEqual(['new', null, 30]) })
  it('gives two folders with one name more of their path', () => {
    expect([...placeNames(['/home/me/one/api', '/home/me/two/api', '/home/me/web'], shortenProjectPath).values()]).toEqual(['one/api', 'two/api', 'web'])
  })
})
