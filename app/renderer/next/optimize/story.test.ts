// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { actSample, currentSample, findingOf, reportSample, sessionOf, sessionsSample, yieldSample } from './sample'
import { changedAgain, firstOf, fixesOf, foundIn, groupsOf, listedIn, outcomeColumns, resultsIn, reworkOf, roughIn, stepText, surenessOf } from './story'

describe('findings', () => {
  it('stand in the group of the largest first, and in each the largest first', () => {
    expect(groupsOf(reportSample().findings).map(group => [group.id, group.findings.map(one => one.id)])).toEqual([['keep', ['long-context-premium']], ['nudge', ['low-cache-hit-sessions']], ['fix', ['unused-mcp', 'unused-skills']]])
  })

  it('without money are ordered by their tokens', () => {
    expect(groupsOf([findingOf('a', { estimatedSavingsUSD: 0, tokensSaved: 1 }), findingOf('b', { estimatedSavingsUSD: 0, tokensSaved: 2 })])[0].findings.map(one => one.id)).toEqual(['b', 'a'])
  })

  it('copy the content of a file and the text of anything else', () => {
    expect(stepText(findingOf('a', { fix: { type: 'file-content', label: 'x', path: '/p', content: 'inside' } }))).toBe('inside')
    expect(stepText(findingOf('a'))).toBe('Text of a')
  })

  it('count what a helper did with the session it worked for', () => {
    const found = foundIn(reportSample().findings[2], listedIn(sessionsSample()))
    expect(found.map(one => [one.row?.sessionId, one.saves])).toEqual([['s1', 2.5], ['s2', 2]])
  })

  it('keep a session that is in no list', () => {
    expect(foundIn(reportSample().findings[3], listedIn(null))).toMatchObject([{ sessionId: 's1', row: undefined, saves: 10 }])
  })

  it('tell two projects with the same session id apart', () => {
    const a = sessionOf('same', '2026-12-16', 1), b = sessionOf('same', '2026-12-17', 1, { project: '-w-site' })
    const listed = listedIn([a, b])
    expect(listed('-w-api', 'same')).toBe(a)
    expect(listed('-w-site', 'same')).toBe(b)
    expect(listedIn([a])('-elsewhere', 'same')).toBe(a)
  })
})

describe('what became of the cost', () => {
  const buckets = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']

  it('stands on the day a session began, one from before on the first day', () => {
    const { columns, earlier, unplaced } = outcomeColumns(yieldSample(), buckets, listedIn(sessionsSample()))
    expect(earlier).toBe(10)
    expect(columns[0]).toEqual([0, 0, 10, 0])
    expect(columns[1]).toEqual([40, 0, 0, 0])
    expect(columns[3]).toEqual([0, 30, 0, 0])
    expect(columns[7]).toEqual([0, 0, 0, 8])
    expect(unplaced).toBe(2)
    expect(columns.flat().reduce((a, b) => a + b, 0) + unplaced).toBe(yieldSample().summary.total.costUSD)
  })

  it('stands in the week that holds the day', () => {
    const { columns } = outcomeColumns(yieldSample(), ['2026-12-08', '2026-12-15', '2026-12-22'], listedIn(sessionsSample()))
    expect(columns.map(column => column.reduce((a, b) => a + b, 0))).toEqual([10, 70, 8])
  })

  it('names its sessions, the costliest first', () => {
    expect(resultsIn(yieldSample(), listedIn(sessionsSample())).map(result => [result.detail.sessionId, result.outcome])).toEqual([['s1', 'committed'], ['s2', 'notShipped'], ['s3', 'reverted'], ['s4', 'unclear'], ['gone', 'unclear']])
  })

  it('counts a helper with the session it worked for, unless it came to something else', () => {
    const one = yieldSample().details[1], details = [{ ...one, sessionId: 'helper', costUSD: 5, commitCount: 9 }, one, { ...one, sessionId: 'helper', category: 'reverted' as const, costUSD: 2, commitCount: 0 }]
    expect(resultsIn(yieldSample({ details }), listedIn(sessionsSample())).map(result => [result.detail.sessionId, result.outcome, result.cost, result.row?.sessionId])).toEqual([['s1', 'committed', 45, 's1'], ['helper', 'reverted', 2, 's1']])
  })

  it('says how commits were tied to sessions by the cost of those that have one', () => {
    expect(surenessOf(yieldSample())).toEqual([{ id: 'proven', share: 0.5 }, { id: 'matched', share: 0.375 }, { id: 'inferred', share: 0.125 }])
    expect(surenessOf(yieldSample({ details: [] }))).toEqual([])
  })
})

describe('rework', () => {
  it('adds up to its total by work and by model, with the rest of a capped list', () => {
    const tax = currentSample().retryTax!
    expect(reworkOf(tax, 'work')).toMatchObject({ rest: 0, rows: [{ key: 'coding', name: 'Coding', cost: 10, edits: 32, redone: 7 }, { key: 'debugging', cost: 2 }] })
    expect(reworkOf(tax, 'model')).toMatchObject({ rest: 1, rows: [{ key: 'Opus 5.5', cost: 9, edits: 30, redone: 6 }, { cost: 2 }] })
  })

  it('has nothing by kind of work from an older command line tool', () => {
    expect(reworkOf({ ...currentSample().retryTax!, byWork: undefined }, 'work').rows).toEqual([])
  })
})

describe('fixes', () => {
  const fix = (id: string, verdict: 'worked' | 'partial' | 'no-effect' | 'pending', appliedAt = '2026-12-10T08:00:00Z') => ({ id, kind: 'mcp-remove', findingId: null, appliedAt, verdict, estimatedTokens: 100, realizedTokens: verdict === 'pending' ? 0 : 40, undoCommand: `codeburn act undo ${id}` })
  const action = (id: string, status: 'measured' | 'reverted' | 'not-measurable' | 'pending', confidence: 'normal' | 'low' | null = null) => ({ id, status, confidence, date: '', kind: '', description: `About ${id}` })

  it('say why there is no result yet', () => {
    const act = actSample({ actions: [action('b', 'pending'), action('c', 'reverted'), action('d', 'not-measurable'), action('e', 'measured')] })
    expect(Object.fromEntries(fixesOf(['a', 'b', 'c', 'd', 'e'].map(id => fix(id, 'pending')), act).map(one => [one.id, [one.state, one.saved]]))).toEqual({ a: ['young', null], b: ['waiting', null], c: ['undone', null], d: ['unmeasurable', null], e: ['compared', null] })
  })

  it('carry what was compared', () => {
    const act = actSample({ actions: [{ ...action('a', 'not-measurable'), note: 'not measurable: empty baseline' }, { ...action('b', 'measured'), note: 'one-shot rate 92.0% -> 71.0%' }] })
    expect(fixesOf([fix('a', 'pending'), fix('b', 'pending', '2026-12-09T08:00:00Z')], act).map(one => one.clean)).toEqual([null, [0.92, 0.71]])
  })

  it('leave out what was tried in a temporary folder', () => {
    expect(fixesOf([fix('a', 'worked'), { ...fix('b', 'pending'), temporary: true }], null).map(one => one.id)).toEqual(['a'])
  })

  it('are rough only where something was saved on little use', () => {
    const act = actSample({ actions: [action('a', 'measured', 'low')] })
    expect(roughIn(fixesOf([fix('a', 'worked')], act))).toBe(true)
    expect(roughIn(fixesOf([{ ...fix('a', 'no-effect'), realizedTokens: 0 }], act))).toBe(false)
  })

  it('claim no reason when the report of the fixes is missing', () => {
    expect(fixesOf([fix('a', 'pending')], null)[0]).toMatchObject({ state: 'pending', text: null, saved: null })
    expect(fixesOf([fix('a', 'pending')], { totals: { realizedCostUSD: 0, measuredActions: 0 } })[0].state).toBe('pending')
  })

  it('keep a measured result, the newest first, and say when few sessions stand behind it', () => {
    const act = actSample({ actions: [action('old', 'measured', 'low'), action('new', 'measured', 'normal')] })
    expect(fixesOf([fix('old', 'no-effect'), fix('new', 'partial', '2026-12-12T08:00:00Z')], act).map(one => [one.id, one.state, one.saved, one.few, one.text])).toEqual([['new', 'partial', 40, false, 'About new'], ['old', 'no-effect', 40, true, 'About old']])
  })
})

it('files are shown when they were changed more than once', () => {
  expect(changedAgain(reportSample().topReworkedFiles).map(file => file.path)).toEqual(['src/lib/retry.ts', 'README.md'])
  expect(changedAgain([{ path: 'a', sessions: 1, edits: 2 }])).toHaveLength(1)
  expect(changedAgain(undefined)).toEqual([])
})

it('a list never hides a single row', () => {
  expect(firstOf([1, 2, 3], 2)).toEqual([1, 2, 3])
  expect(firstOf([1, 2, 3, 4], 2)).toEqual([1, 2])
})
