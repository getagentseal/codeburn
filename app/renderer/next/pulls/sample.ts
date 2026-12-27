import type { Pull, Pulls } from './rules'

// Invented pull requests for the tests of this folder. Their sessions are those of the Overview's sample.

type Run = NonNullable<Pull['runList']>[number]

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString()
export const runOf = (sessionId: string, costUSD: number, over: Partial<Run> = {}): Run => ({ kind: 'session', description: null, model: 'Opus 5.5', costUSD, at: at(16, 9), link: 'named', sessionId, provider: 'claude', project: 'api', ...over })

export const pullOf = (over: Partial<Pull> = {}): Pull => ({
  url: 'https://github.com/acme/api/pull/9', label: 'acme/api#9', cost: 10, savingsUSD: 0, sessions: 1, calls: 12, firstStarted: at(16, 10), lastEnded: at(16, 11),
  models: ['Opus 5.5'], categories: [{ name: 'Coding', cost: 10 }], runs: 1, linkEvidence: 'explicit', openedAt: null, followUpRounds: null, followUpPushes: 0, oneShot: null, reviewRuns: [], reviewCostUSD: 0, mergedAt: null, timeToMergeMs: null,
  costSplit: { buildUSD: 10, reviewUSD: 0, fixesUSD: 0 }, carriedUSD: 0, runList: [], state: null, followUpAt: [], ...over,
})

/** Merged after a review and two more rounds: two sessions and a helper. */
export const merged = pullOf({
  url: 'https://github.com/acme/api/pull/12', label: 'acme/api#12', cost: 40, sessions: 2, calls: 90, runs: 3, state: 'merged', firstStarted: at(16, 9), lastEnded: at(17, 12),
  models: ['Opus 5.5', 'Sonnet 5'], categories: [{ name: 'Coding', cost: 30 }, { name: 'Testing', cost: 10 }],
  openedAt: at(16, 12), mergedAt: at(17, 14), timeToMergeMs: 26 * 3_600_000, followUpRounds: 2, followUpPushes: 3, oneShot: false, followUpAt: [at(16, 15), at(17, 11)],
  costSplit: { buildUSD: 25, reviewUSD: 5, fixesUSD: 10 }, reviewCostUSD: 5,
  reviewRuns: [
    { kind: 'agent', label: 'code-review', model: 'Opus 5.5', costUSD: 3, at: at(16, 14), evidence: 'reads-pr' },
    { kind: 'agent', label: 'code-review', model: 'Opus 5.5', costUSD: 2, at: at(17, 9), evidence: 'reads-pr' },
    { kind: 'you', label: 'request-changes', model: null, costUSD: 0, at: at(17, 10), evidence: 'gh-pr-review' },
  ],
  runList: [runOf('s1', 20, { link: 'opened', name: 'Fix the login' }), runOf('s1', 8, { kind: 'subagent', description: 'Review the diff', name: 'Fix the login', at: at(16, 10) }), runOf('s2', 12, { link: 'gh-pr', at: at(17, 10, 30) })],
})

/** Opened, and nothing seen after that. */
export const open = pullOf({
  openedAt: at(18, 12), followUpRounds: 0, oneShot: true, sessions: 2, runs: 2, carriedUSD: 8, runList: [runOf('s2', 8, { link: 'carried', at: at(16, 10) }), runOf('s3', 2, { link: 'opened', at: at(18, 11) })],
})

export const closed = pullOf({
  url: 'https://github.com/acme/site/pull/3', label: 'acme/site#3', cost: 18, state: 'closed', openedAt: at(18, 13), closedAt: at(19, 13), costSplit: { buildUSD: 15, reviewUSD: 3, fixesUSD: 0 }, reviewCostUSD: 3, followUpRounds: 0, oneShot: true,
  reviewRuns: [{ kind: 'agent', label: 'code-review', model: 'Sonnet 5', costUSD: 3, at: at(18, 14), evidence: 'reads-pr' }], runList: [runOf('s3', 18, { link: 'pushed-head', at: at(18, 11) })], categories: [{ name: 'Coding', cost: 18 }],
})

/** Three of the six sessions of the Overview's sample, $70 of its $100. Two of them are of two pull requests. */
export const samplePulls = (over: Partial<Pulls> = {}): Pulls => ({ rows: [merged, closed, open], distinctCost: 70, distinctSessions: 3, subagentSessions: 1, attributedCost: 68, unattributedCost: 2, ...over })

/** One that was merged this many hours after it was opened. */
export const mergedAfter = (hours: number, cost: number, n: number, rounds: number | null = 0): Pull => pullOf({
  url: `https://github.com/acme/api/pull/${n}`, label: `acme/api#${n}`, cost, state: 'merged', openedAt: at(1, 8), mergedAt: at(1, 8, hours * 60), followUpRounds: rounds, oneShot: rounds === null ? null : rounds === 0, costSplit: { buildUSD: cost, reviewUSD: 0, fixesUSD: 0 },
})
