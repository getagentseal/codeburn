import type { LinesReport, YieldEvidence } from '../../lib/types'
import type { Pull } from '../pulls/rules'
import { pullOf } from '../pulls/sample'

// Invented answers for the tests of this folder. It is December 22, 2026.

const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']
const POINTS = ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-22']
const none = { commits: 0, added: 0 }
const evidence = (over: Partial<LinesReport['byEvidence']>): Record<YieldEvidence, typeof none> => ({ recorded: none, confirmed: none, 'commit-call': none, 'edited-files': none, 'time-window': none, family: none, ...over })

/** `written`: by month, the lines and how many of them were left at the end of that month and after. */
export function reportOf(written: Record<string, { added: number; left: number[]; commits?: number }>, over: Partial<LinesReport> = {}): LinesReport {
  const months = MONTHS.map((month, i) => {
    const own = written[month]
    return { month, commits: own ? own.commits ?? 2 : 0, added: own?.added ?? 0, present: POINTS.map((_, at) => own && at >= i ? own.left[at - i]! : 0) }
  })
  const sum = (of: (month: typeof months[number]) => number) => months.reduce((all, month) => all + of(month), 0)
  return {
    period: { start: '2026-01-01T00:00:00.000Z', end: '2026-12-22T12:00:00.000Z' }, points: POINTS, months,
    added: sum(month => month.added), present: sum(month => month.present.at(-1)!), commits: sum(month => month.commits), repositories: 2,
    byEvidence: evidence({ 'commit-call': { commits: 5, added: sum(month => month.added) } }), notOnMain: none,
    leftOut: { lines: 0, commits: { others: 0, 'no-session': 0, mixed: 0, 'no-lines': 0, dropped: 0, 'no-main': 0, 'partial-clone': 0, gone: 0, unreadable: 0, unclear: 0, time: 0 }, sessions: 0 }, ...over,
  }
}

/** 100 lines in October, 300 in December: 60 and 270 of them are left. */
export const sampleReport = (over: Partial<LinesReport> = {}) => reportOf({ '2026-10': { added: 100, left: [90, 70, 60] }, '2026-12': { added: 300, left: [270], commits: 1 } }, over)
export { evidence as evidenceOf }

export const mergedOn = (month: number, day: number, cost: number, n: number, over: Partial<Pull> = {}): Pull =>
  pullOf({ url: `https://github.com/acme/api/pull/${n}`, label: `acme/api#${n}`, cost, state: 'merged', mergedAt: new Date(2026, month - 1, day, 12).toISOString(), ...over })
