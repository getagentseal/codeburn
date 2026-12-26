import type { RecapData, RecapFacts } from '../src/types.js'
import { chance } from '../src/film/math.js'

/** Invented people: a full year, a beginner, and data that is easy to draw wrong. */

const DAY = 864e5
const LAST = Date.parse('2026-12-25')
const dates = (n: number) => Array.from({ length: n }, (_, i) => new Date(LAST - (n - 1 - i) * DAY).toISOString().slice(0, 10))
const calendar = (n: number, steps: (i: number) => number, model: (i: number) => string = () => ''): RecapData['days'] =>
  dates(n).map((date, i) => [date, steps(i), model(i)])
/** The most used tool of each of the last `n` days. */
const mainOf = (n: number, tool: (i: number) => string) => Object.fromEntries(dates(n).map((date, i) => [date, tool(i)]))
const hoursOf = (steps: (hour: number) => number) => Array.from({ length: 24 }, (_, hour) => steps(hour))

const EMPTY: Omit<RecapData, 'days' | 'facts'> = { weeks: [], merges: [], hours: hoursOf(() => 0), roundDays: [], helperDay: null }
const NOTHING: RecapFacts = {
  year: 2026,
  span: 0,
  days: 0,
  streak: 0,
  helpers: 0,
  merged: 0,
  bestMerge: null,
  commands: 0,
  round: 0,
  weekend: 0,
  oneWord: 0,
  tools: { n: 1, top: [], main: {} },
  peak: 14,
  edits: 0,
  firstTime: 0,
  model: '',
}

function year(): RecapData {
  const n = 250
  const all = dates(n)
  const isWeekend = (i: number) => [0, 6].includes(new Date(all[i]).getUTCDay())
  const modelOn = (i: number) => (i < 90 ? 'Sonnet 5' : i % 5 ? 'Opus 5.5' : 'GPT-5.5')
  const days = calendar(
    n,
    i => {
      if (i < n - 45 && chance(i) < (isWeekend(i) ? 0.7 : 0.12)) return 0
      return Math.round((300 + 2600 * (i / n)) * (0.35 + chance(i + 500)) * (isWeekend(i) ? 0.5 : 1))
    },
    modelOn,
  )
  const merges = days
    .slice(60)
    .filter(([, steps], i) => steps && chance(i + 900) > 0.55)
    .map(([date], i): RecapData['merges'][number] => [date, 1 + Math.floor(chance(i) * 4)])
  merges[merges.length - 6][1] = 11
  const roundDays = [all[170], all[201], all[202], all[233]]
  const active = days.filter(([, steps]) => steps)
  const streak = n - 1 - days.findLastIndex(([, steps]) => !steps)
  const total = active.reduce((sum, [, steps]) => sum + steps, 0)
  const weekend = days.reduce((sum, [, steps], i) => sum + (isWeekend(i) ? steps : 0), 0) / total
  const toolOn = (i: number) => (i < 60 ? 'cursor' : i % 6 === 0 ? 'codex' : i % 11 === 0 ? 'gemini' : 'claude')
  return {
    days,
    weeks: Array.from({ length: Math.ceil(n / 7) }, (_, w) => {
      const late = w / (n / 7)
      return [
        all[w * 7],
        {
          'Sonnet 5': Math.round(900 * (1.1 - late) * (0.8 + chance(w))),
          'Opus 5.5': late > 0.35 ? Math.round(2400 * late * (0.8 + chance(w + 50))) : 0,
          'GPT-5.5': Math.round(380 * (0.5 + chance(w + 99))),
          'Gemini 3 Pro': late > 0.2 ? Math.round(160 * chance(w + 7)) : 0,
          Others: Math.round(90 * chance(w + 20)),
        },
      ]
    }),
    merges,
    hours: hoursOf(hour => Math.round(900 * Math.exp(-(((hour - 15) / 5) ** 2)) + 240 * Math.exp(-(((hour - 22) / 2) ** 2)) + 60)),
    roundDays,
    helperDay: all[214],
    facts: {
      ...NOTHING,
      span: n,
      days: active.length,
      streak,
      helpers: 12,
      merged: merges.reduce((sum, [, count]) => sum + count, 0),
      bestMerge: { n: 11, date: merges[merges.length - 6][0] },
      commands: 48_210,
      round: roundDays.length,
      weekend,
      oneWord: 1240,
      word: {
        date: all[221],
        steps: 1240,
        half: Array.from({ length: 22 }, (_, i) => Math.round(110 * Math.sin((Math.PI * (i + 1)) / 24) * (0.5 + chance(i + 3)))),
      },
      tools: {
        n: 7,
        top: [
          ['claude', 'Claude Code', 128],
          ['codex', 'Codex', 46],
          ['cursor', 'Cursor', 41],
          ['gemini', 'Gemini CLI', 17],
          ['opencode', 'OpenCode', 9],
          ['copilot', 'Copilot', 6],
          ['kiro', 'Kiro', 3],
        ],
        main: Object.fromEntries(days.flatMap(([date, steps], i) => (steps ? [[date, toolOn(i)]] : []))),
      },
      peak: 15,
      edits: 5400,
      firstTime: 4620,
      model: 'Opus 5.5',
      modelDays: 118,
      boss: { talk: 'Opus', work: 'Sonnet and Haiku' },
      lastOff: all[n - 1 - streak],
    },
  }
}

const LONG = 'Extraordinarily-Long-Model-Name-5.5-Preview-With-1M-Context'

export const PEOPLE: Record<string, RecapData> = {
  year: year(),
  beginner: {
    ...EMPTY,
    days: calendar(30, i => (i % 2 ? 0 : 20 + ((i * 37) % 60))),
    hours: hoursOf(hour => (hour > 8 && hour < 20 ? hour : 0)),
    weeks: [['2026-12-19', { Sonnet: 40 }]],
    facts: {
      ...NOTHING,
      span: 30,
      days: 15,
      streak: 1,
      model: 'Sonnet',
      edits: 96,
      firstTime: 71,
      tools: {
        n: 2,
        top: [
          ['claude', 'Claude Code', 12],
          ['codex', 'Codex', 4],
        ],
        main: mainOf(30, i => (i % 3 ? 'claude' : 'codex')),
      },
    },
  },
  oneDay: { ...EMPTY, days: calendar(1, () => 12), facts: { ...NOTHING, span: 1, days: 1, streak: 1 } },
  noSteps: { ...EMPTY, days: calendar(3, () => 0), facts: { ...NOTHING, span: 3, peak: -1 } },
  sixteenDays: {
    ...EMPTY,
    days: calendar(16, i => 10 + i, i => 'claude-3-5-sonnet-2024' + (i % 2 ? '0620' : '1022')),
    merges: [
      ['2026-12-20', 0],
      ['2026-12-25', 5],
    ],
    weeks: [
      ['a', { 'claude-3-5-sonnet-20240620': 5 }],
      ['b', { constructor: 4, 'claude-3-5-sonnet-20241022': 5 } as Record<string, number>],
      ['c', { 'claude-3-5-sonnet-20241022': 5 }],
    ],
    facts: { ...NOTHING, span: 16, days: 16, streak: 16, merged: 5, bestMerge: { n: 5, date: '2026-12-25' }, model: 'claude-3-5-sonnet-20241022' },
  },
  nightOwl: {
    ...EMPTY,
    days: calendar(90, i => (i * 31) % 90, () => 'Sonnet'),
    hours: hoursOf(hour => (hour < 5 || hour > 21 ? 90 : 20)),
    weeks: [
      ['a', { Sonnet: 40 }],
      ['b', { Sonnet: 30 }],
    ],
    facts: {
      ...NOTHING,
      span: 90,
      days: 80,
      streak: 6,
      helpers: 4,
      merged: 12,
      bestMerge: { n: 3, date: '2026-12-01' },
      weekend: 0.45,
      model: 'Sonnet',
      tools: { n: 1, top: [['claude', 'Claude Code', 80]], main: mainOf(90, () => 'claude') },
    },
  },
  noModel: {
    ...EMPTY,
    days: calendar(200, i => (i * 31) % 90),
    merges: dates(40).map((date, i) => [date, i % 6]),
    hours: hoursOf(() => 3),
    roundDays: ['2026-12-01', '2026-12-02'],
    facts: {
      ...NOTHING,
      span: 200,
      days: 190,
      streak: 9,
      helpers: 7,
      merged: 95,
      bestMerge: { n: 5, date: '2026-12-01' },
      round: 2,
      tools: {
        n: 3,
        top: [
          ['claude', 'Claude Code', 90],
          ['aider', 'Aider', 30],
          ['grok', 'Grok Build', 1],
        ],
        main: mainOf(200, i => (i < 40 ? 'aider' : 'claude')),
      },
    },
  },
  extreme: {
    days: calendar(366, i => 1000 + ((i * 7919) % 90000) + 500 * i, i => (i % 3 ? LONG : 'constructor')),
    weeks: Array.from({ length: 52 }, (_, i) => ['w' + i, { [LONG]: 50 + i, constructor: 30, '</script>': 9 } as Record<string, number>]),
    merges: dates(366).map((date, i) => [date, (i * 13) % 97]),
    hours: hoursOf(() => 9),
    roundDays: dates(300),
    helperDay: '2026-12-01',
    facts: {
      ...NOTHING,
      span: 366,
      days: 366,
      streak: 366,
      helpers: 200,
      merged: 17_568,
      bestMerge: { n: 96, date: '2026-05-05' },
      commands: 98_765_432,
      round: 300,
      weekend: 0.3,
      oneWord: 1_234_567,
      word: { date: '2026-12-01', steps: 1_234_567, half: Array.from({ length: 48 }, (_, i) => (i * 31) % 50) },
      model: LONG,
      modelDays: 366,
      tools: {
        n: 30,
        top: Array.from({ length: 30 }, (_, i) => ['tool' + i, 'A Very Long Tool Name ' + i, 366 - i]),
        main: mainOf(366, i => (i % 40 ? 'tool' + Math.floor(i / 31) : 'constructor')),
      },
    },
  },  // more helpers than the films can draw one by one, and every day as busy as the others
  crowd: {
    ...EMPTY,
    days: calendar(162, () => 500),
    hours: hoursOf(() => 5),
    facts: {
      ...NOTHING,
      span: 162,
      days: 162,
      streak: 162,
      helpers: 3500,
      edits: 90,
      firstTime: 90,
      boss: { talk: 'Sonnet', work: 'Haiku' },
      tools: { n: 1, top: [['claude', 'Claude-Code-With-A-Very-Long-Name-In-One-Single-Word-For-Testing', 162]], main: mainOf(162, () => 'claude') },
    },
  },
}
