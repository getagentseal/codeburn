import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { tmpdir } from 'os'

import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { calculateCost, loadPricing, setLocalModelSavings } from '../src/models.js'
import { clearSessionCache, filterProjectsByDays, parseAllSessions } from '../src/parser.js'
import { buildSessionWhy, renderSessionWhyText } from '../src/session-why.js'
import { aggregateSessions } from '../src/sessions-report.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'

const SID = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const AGENT = 'a1234567890abcdef'
const CWD = '/tmp/background-proj'
const OPUS = 'claude-opus-4-8'
const HAIKU = 'claude-haiku-4-5-20251001'
const TIERED = 'claude-haiku-5-5'

type Tokens = { in?: number; out?: number; read?: number; write?: number; write1h?: number; search?: number }

let root: string
let projectDir: string

beforeEach(async () => {
  clearSessionCache()
  await loadPricing()
  root = await mkdtemp(join(tmpdir(), 'claude-background-'))
  projectDir = join(root, 'claude', 'projects', 'background-proj')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(root, 'desktop')
})

afterEach(async () => {
  clearSessionCache()
  delete process.env['CLAUDE_CONFIG_DIR']
  delete process.env['CODEBURN_CACHE_DIR']
  delete process.env['CODEBURN_DESKTOP_SESSIONS_DIR']
  await rm(root, { recursive: true, force: true })
})

const line = (entry: Record<string, unknown>) => JSON.stringify({ sessionId: SID, cwd: CWD, ...entry })
const user = (timestamp: string, text: string, sessionId = SID) =>
  line({ type: 'user', sessionId, timestamp, message: { role: 'user', content: text } })
const reply = (id: string, timestamp: string, model: string, t: Tokens, extra: Record<string, unknown> = {}) => line({
  type: 'assistant', timestamp, ...extra,
  message: {
    id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: {
      input_tokens: t.in ?? 0, output_tokens: t.out ?? 0, cache_read_input_tokens: t.read ?? 0, cache_creation_input_tokens: t.write ?? 0,
      cache_creation: { ephemeral_5m_input_tokens: (t.write ?? 0) - (t.write1h ?? 0), ephemeral_1h_input_tokens: t.write1h ?? 0 },
    },
  },
})
const saved = (models: Record<string, Tokens>, sessionId = SID, startTime = 1_797_138_166_971) => JSON.stringify({
  type: 'cost-state', sessionId, totalCostUSD: 1, startTime,
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, t]) => [model, {
    inputTokens: t.in ?? 0, outputTokens: t.out ?? 0, cacheReadInputTokens: t.read ?? 0, cacheCreationInputTokens: t.write ?? 0,
    cacheCreationEphemeral1hInputTokens: t.write1h ?? 0, webSearchRequests: t.search ?? 0, costUSD: 0,
  }])),
})
const priced = (model: string, t: Tokens) =>
  calculateCost(model, t.in ?? 0, t.out ?? 0, t.write ?? 0, t.read ?? 0, t.search ?? 0, 'standard', t.write1h ?? 0, 'claude')

async function write(lines: string[], file = join(projectDir, `${SID}.jsonl`)): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, lines.join('\n') + '\n')
}
const agentFile = (sessionId = SID) => join(projectDir, sessionId, 'subagents', `agent-${AGENT}.jsonl`)

async function parse(range?: { start: Date; end: Date }): Promise<ProjectSummary[]> {
  clearSessionCache()
  return parseAllSessions(range, 'claude')
}
const sessionOf = (projects: ProjectSummary[], id = SID): SessionSummary =>
  projects.flatMap(p => p.sessions).find(s => s.sessionId === id)!
const background = (projects: ProjectSummary[]) =>
  projects.flatMap(p => p.sessions).reduce((sum, s) => sum + (s.categoryBreakdown.background?.costUSD ?? 0), 0)

const CLEAR = '<command-name>/clear</command-name>\n<command-message>clear</command-message>'
const FIRST = { in: 100, out: 50, read: 1000, write: 200, write1h: 200 }
const oneReply = [user('2026-12-01T10:00:00.000Z', 'fix the parser'), reply('m1', '2026-12-01T10:00:05.000Z', OPUS, FIRST)]

describe('Claude background calls', () => {
  it('adds nothing when the saved total equals the transcript', async () => {
    await write([...oneReply, saved({ [`${OPUS}[1m]`]: FIRST })])
    const session = sessionOf(await parse())
    expect(session.categoryBreakdown.background).toBeUndefined()
    expect(session.totalCostUSD).toBeCloseTo(priced(OPUS, FIRST), 10)
  })

  it('adds nothing when the total may include a message only another session holds in full', async () => {
    const real = { in: 120, out: 480, read: 294_000, write: 300, write1h: 300 }
    const total = saved({ [OPUS]: { in: 220, out: 530, read: 295_000, write: 500, write1h: 500 } })
    for (const other of ['00000000-0000-4000-8000-000000000000', OTHER]) {
      for (const copyOf of [SID, other]) {
        const copy = JSON.parse(reply('mx', '2026-12-01T09:59:05.000Z', OPUS, {}, { sessionId: copyOf }))
        copy.message.usage.cache_creation.ephemeral_1h_input_tokens = 300
        await write([JSON.stringify(copy), ...oneReply, total])
        await write([user('2026-12-01T09:59:00.000Z', 'start', other), reply('mx', '2026-12-01T09:59:05.000Z', OPUS, real, { sessionId: other })], join(projectDir, `${other}.jsonl`))
        const projects = await parse()
        expect(background(projects)).toBe(0)
        expect(projects.reduce((sum, p) => sum + p.totalCostUSD, 0)).toBeCloseTo(priced(OPUS, real) + priced(OPUS, FIRST), 10)
        await rm(join(projectDir, `${other}.jsonl`))
      }
    }
  })

  it('adds nothing when only an empty copy shows that the total is of another session', async () => {
    const copy = JSON.parse(reply('m1', '2026-12-01T10:00:09.000Z', OPUS, {}, { sessionId: OTHER }))
    copy.message.usage.cache_creation.ephemeral_1h_input_tokens = 200
    await write([...oneReply, JSON.stringify(copy), saved({ [OPUS]: { ...FIRST, out: 900 } })])
    expect(background(await parse())).toBe(0)
  })

  it('adds nothing for a message a subagent file holds and the session holds only an empty copy of', async () => {
    const real = { in: 120, out: 480, read: 294_000, write: 300, write1h: 300 }
    const copy = JSON.parse(reply('mx', '2026-12-01T09:59:05.000Z', OPUS, {}))
    copy.message.usage.cache_creation.ephemeral_1h_input_tokens = 300
    await write([user('2026-12-01T09:59:00.000Z', 'start'), JSON.stringify(copy), ...oneReply, saved({ [OPUS]: { in: 220, out: 530, read: 295_000, write: 500, write1h: 500 } })])
    await write([reply('mx', '2026-12-01T09:59:05.000Z', OPUS, real)], agentFile())
    const projects = await parse()
    expect(background(projects)).toBe(0)
    expect(projects.reduce((sum, p) => sum + p.totalCostUSD, 0)).toBeCloseTo(priced(OPUS, real) + priced(OPUS, FIRST), 10)
  })

  // Auto-compact writes its marker first, then the copies, each with the time of its message.
  const compactedAt = (timestamp: string, copyOf: string, sentAt: string) => {
    const copy = JSON.parse(reply(copyOf, sentAt, OPUS, {}))
    copy.message.usage.cache_creation.ephemeral_1h_input_tokens = 300
    return [line({ type: 'system', subtype: 'compact_boundary', timestamp }), JSON.stringify(copy)]
  }
  const nextDay = [user('2026-12-02T10:00:00.000Z', 'continue'), ...compactedAt('2026-12-02T10:05:00.000Z', 'mx', '2026-12-02T10:00:05.000Z')]

  it('keeps hidden usage saved before a message that is left only as an empty copy', async () => {
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }), ...nextDay])
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
  })

  it('leaves out only the totals saved after such a message, read at once or as the file grows', async () => {
    const file = join(projectDir, `${SID}.jsonl`)
    const later = [...nextDay, saved({ [OPUS]: { in: 220, out: 530, read: 295_000, write: 500, write1h: 500 }, [HAIKU]: { in: 8000 } })]
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })])
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
    await appendFile(file, later.join('\n') + '\n')
    const grown = sessionOf(await parse())
    await rm(join(root, 'cache'), { recursive: true, force: true })
    const full = sessionOf(await parse())
    expect(full.categoryBreakdown.background!.costUSD).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
    expect(grown.categoryBreakdown).toEqual(full.categoryBreakdown)
    expect(grown.totalCostUSD).toBeCloseTo(full.totalCostUSD, 10)
    expect((await buildSessionWhy(file)).backgroundCost).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
  })

  it('leaves out a total saved between such a message and its copy, read at once or as the file grows', async () => {
    const file = join(projectDir, `${SID}.jsonl`)
    const real = { in: 120, out: 480, read: 294_000, write: 300, write1h: 300 }
    await write([user('2026-12-01T10:01:00.000Z', 'start', OTHER), reply('mx', '2026-12-01T10:01:05.000Z', OPUS, real, { sessionId: OTHER })], join(projectDir, `${OTHER}.jsonl`))
    await write([...oneReply, saved({ [OPUS]: { in: 220, out: 530, read: 295_000, write: 500, write1h: 500 } })])
    await parse()
    await appendFile(file, compactedAt('2026-12-01T10:05:00.000Z', 'mx', '2026-12-01T10:01:05.000Z').join('\n') + '\n')
    const grown = await parse()
    await rm(join(root, 'cache'), { recursive: true, force: true })
    for (const projects of [grown, await parse()]) {
      expect(background(projects)).toBe(0)
      expect(projects.reduce((sum, p) => sum + p.totalCostUSD, 0)).toBeCloseTo(priced(OPUS, real) + priced(OPUS, FIRST), 10)
    }
  })

  it.each([
    ['is followed by a row older than the one before it', (total: string, [, copy]: string[]) => [total, user('2026-12-01T09:58:00.000Z', 'start'), copy!]],
    ['stands after the copy, before a row the clock was set back for', (total: string, copied: string[]) => [...copied, total, user('2026-12-01T10:00:40.000Z', 'more')]],
    ['was saved at the time the message was sent', (total: string, copied: string[]) => [total, user('2026-12-01T10:01:05.000Z', 'more'), ...copied]],
  ])('leaves out a total that %s', async (_why, order) => {
    const total = saved({ [OPUS]: { ...FIRST, out: 900 } })
    await write([...oneReply, ...order(total, compactedAt('2026-12-01T10:00:30.000Z', 'mx', '2026-12-01T10:01:05.000Z'))])
    expect(background(await parse())).toBe(0)
  })

  it('counts a model the transcript never names, web search fees included', async () => {
    const hidden = { in: 90_000, out: 900, search: 3 }
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: hidden })])
    const projects = await parse()
    const session = sessionOf(projects)
    expect(session.categoryBreakdown.background).toMatchObject({ turns: 0, editTurns: 0 })
    expect(background(projects)).toBeCloseTo(priced(HAIKU, hidden), 10)
    expect(session.totalCostUSD).toBeCloseTo(priced(OPUS, FIRST) + priced(HAIKU, hidden), 10)
    expect(session.apiCalls).toBe(1)
    expect(aggregateSessions(projects)[0]).toMatchObject({ calls: 1, turns: 1 })
  })

  it('keeps the 1-hour cache write share of hidden calls on the main model', async () => {
    const hidden = { in: 506, out: 12, read: 60_000, write: 400, write1h: 400 }
    await write([...oneReply, saved({ [OPUS]: { in: 606, out: 62, read: 61_000, write: 600, write1h: 600 } })])
    expect(background(await parse())).toBeCloseTo(priced(OPUS, hidden), 10)
  })

  it('leaves the prompt its own category and cost', async () => {
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })])
    const session = sessionOf(await parse())
    const [prompt, hidden] = session.turns
    expect(session.turns).toHaveLength(2)
    expect(prompt).toMatchObject({ userMessage: 'fix the parser' })
    expect(prompt!.category).not.toBe('background')
    expect(prompt!.assistantCalls).toHaveLength(1)
    expect(hidden).toMatchObject({ userMessage: '', category: 'background', timestamp: '2026-12-01T10:00:05.000Z' })
  })

  it('subtracts subagent calls, which the saved total includes', async () => {
    const sub = { in: 700, out: 80, read: 9000 }
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { ...sub, in: 1700 } })])
    await write([reply('s1', '2026-12-01T10:00:03.000Z', HAIKU, sub, { isSidechain: true })], agentFile())
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 1000 }), 10)
  })

  it('subtracts a message two subagent files repeat only once', async () => {
    const sub = reply('s1', '2026-12-01T10:00:03.000Z', HAIKU, { in: 700 }, { isSidechain: true })
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 1000 } })])
    await write([sub], agentFile())
    await write([sub], agentFile().replace(AGENT, 'a00000000000000ff'))
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 300 }), 10)
  })

  it('does not count output it already estimated for a subagent', async () => {
    const text = 'x'.repeat(4000)
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 700, out: 900 } })])
    await write([line({
      type: 'assistant', timestamp: '2026-12-01T10:00:03.000Z', isSidechain: true, version: '2.1.260',
      message: { id: 's1', type: 'message', role: 'assistant', model: HAIKU, content: [{ type: 'text', text }], stop_reason: null, usage: { input_tokens: 700, output_tokens: 1 } },
    })], agentFile())
    const projects = await parse()
    const estimated = sessionOf(projects, `agent-${AGENT}`).totalOutputTokens
    expect(estimated).toBeGreaterThan(1)
    expect(background(projects)).toBeCloseTo(priced(HAIKU, { out: Math.max(0, 900 - estimated) }), 10)
  })

  it.each([
    ['is lower than the transcript', { [OPUS]: { ...FIRST, read: 10 }, [HAIKU]: { in: 5000 } }],
    ['does not name a model the transcript used', { [`us.anthropic.${OPUS}-v1:0`]: FIRST, [HAIKU]: { in: 5000 } }],
  ])('skips a session whose saved total %s', async (_why, models) => {
    await write([...oneReply, saved(models)])
    expect(background(await parse())).toBe(0)
  })

  it('skips a session when a subagent it started left no file', async () => {
    await write([
      user('2026-12-01T10:00:00.000Z', 'go'),
      reply('m1', '2026-12-01T10:00:05.000Z', OPUS, FIRST),
      line({ type: 'user', timestamp: '2026-12-01T10:00:06.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] }, toolUseResult: { agentId: AGENT, content: 'done' } }),
      saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }),
    ])
    expect(background(await parse())).toBe(0)
  })

  it.each([
    ['copied rows', [user('2026-12-01T09:00:00.000Z', 'older', OTHER)]],
    ['a fork row', [JSON.stringify({ type: 'derived-from', sessionId: SID, sessions: [{ type: 'claude_code_session', id: OTHER, via: 'fork' }] })]],
  ])('skips a session with %s from another session', async (_why, foreign) => {
    await write([...foreign, ...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })])
    expect(background(await parse())).toBe(0)
  })

  it.each([
    ['skips', 'started before it', 60_000, 0, false],
    ['skips', 'started before it (block content)', 60_000, 0, true],
    ['counts', 'started with it', 1, 5000, false],
  ])('%s a session opened by /clear whose saved total %s', async (_what, _when, early, input, blocks) => {
    const clear = '2026-12-01T09:59:00.000Z'
    await write([
      line({ type: 'user', timestamp: clear, message: { role: 'user', content: blocks ? [{ type: 'text', text: CLEAR }] : CLEAR } }),
      ...oneReply,
      saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }, SID, Date.parse(clear) - early),
    ])
    expect(background(await parse())).toBeCloseTo(input ? priced(HAIKU, { in: input }) : 0, 10)
  })

  it('skips a session in a Claude Desktop folder, whose ledger may hold the same calls', async () => {
    process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(root, 'claude')
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })])
    const projects = await parse()
    expect(sessionOf(projects).apiCalls).toBe(1)
    expect(background(projects)).toBe(0)
  })

  it('keeps counting a session that was compacted into itself', async () => {
    const compacted = JSON.stringify({ type: 'derived-from', sessionId: SID, sessions: [{ type: 'claude_code_session', id: SID, via: 'compact' }] })
    await write([...oneReply, compacted, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } })])
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
  })

  it('puts each later saved total only on what it adds, on its own day', async () => {
    const second = { in: 10, out: 5, read: 1200 }
    await write([
      ...oneReply,
      saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }),
      saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }),
      user('2026-12-03T10:00:00.000Z', 'continue'),
      reply('m2', '2026-12-03T10:00:05.000Z', OPUS, second),
      saved({ [OPUS]: { in: 110, out: 55, read: 2200, write: 200, write1h: 200 }, [HAIKU]: { in: 8000 } }),
    ])
    const projects = await parse()
    expect(background(projects)).toBeCloseTo(priced(HAIKU, { in: 8000 }), 10)
    const days = aggregateProjectsIntoDays(projects)
    expect(days.map(d => d.categories['background']?.cost ?? 0)).toEqual([
      expect.closeTo(priced(HAIKU, { in: 5000 }), 10), expect.closeTo(priced(HAIKU, { in: 3000 }), 10),
    ])
    expect(days.map(d => d.calls)).toEqual([1, 1])
    expect(background(filterProjectsByDays(projects, new Set([days[1]!.date])))).toBeCloseTo(priced(HAIKU, { in: 3000 }), 10)
  })

  it('reads the same after an append as after a full parse', async () => {
    const file = join(projectDir, `${SID}.jsonl`)
    await write(oneReply)
    expect(background(await parse())).toBe(0)
    await appendFile(file, saved({ [OPUS]: FIRST, [HAIKU]: { in: 5000 } }) + '\n')
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
    await appendFile(file, [user('2026-12-01T11:00:00.000Z', 'more'), reply('m2', '2026-12-01T11:00:05.000Z', OPUS, FIRST)].join('\n') + '\n')
    const appended = sessionOf(await parse())
    await rm(join(root, 'cache'), { recursive: true, force: true })
    const full = sessionOf(await parse())
    expect(appended.totalCostUSD).toBeCloseTo(full.totalCostUSD, 10)
    expect(appended.categoryBreakdown).toEqual(full.categoryBreakdown)
    expect(appended.categoryBreakdown.background!.costUSD).toBeCloseTo(priced(HAIKU, { in: 5000 }), 10)
  })

  it('shows the same total in the session view, outside the prompt list', async () => {
    const hidden = { in: 90_000, out: 900 }
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: hidden })])
    const why = await buildSessionWhy(join(projectDir, `${SID}.jsonl`))
    expect(why.cost).toBeCloseTo(sessionOf(await parse()).totalCostUSD, 10)
    expect(why.backgroundCost).toBeCloseTo(priced(HAIKU, hidden), 10)
    expect(why.calls).toBe(1)
    expect(why.turns).toHaveLength(1)
    expect(why.turns[0]!.cost).toBeCloseTo(priced(OPUS, FIRST), 10)
    expect(renderSessionWhyText(why)).toContain('Background calls')
  })

  it('takes back hidden usage that a subagent file arriving later accounts for', async () => {
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 1000 } })])
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 1000 }), 10)
    await write([reply('s1', '2026-12-01T10:00:03.000Z', HAIKU, { in: 700 }, { isSidechain: true })], agentFile())
    const late = await parse()
    expect(background(late)).toBeCloseTo(priced(HAIKU, { in: 300 }), 10)
    expect(late.reduce((sum, p) => sum + p.totalCostUSD, 0)).toBeCloseTo(priced(OPUS, FIRST) + priced(HAIKU, { in: 1000 }), 10)
  })

  it('counts hidden usage once the file of a subagent it started arrives', async () => {
    await write([
      ...oneReply,
      line({ type: 'user', timestamp: '2026-12-01T10:00:06.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] }, toolUseResult: { agentId: AGENT, content: 'done' } }),
      saved({ [OPUS]: FIRST, [HAIKU]: { in: 1000 } }),
    ])
    expect(background(await parse())).toBe(0)
    await write([reply('s1', '2026-12-01T10:00:03.000Z', HAIKU, { in: 700 }, { isSidechain: true })], agentFile())
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 300 }), 10)
  })

  it('takes back hidden usage that a subagent adds while nothing follows the total, and not after that', async () => {
    const file = join(projectDir, `${SID}.jsonl`)
    const agent = (id: string, at: string, input: number) => reply(id, at, HAIKU, { in: input }, { isSidechain: true })
    await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 1000 } })])
    await write([agent('s1', '2026-12-01T10:00:03.000Z', 200)], agentFile())
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 800 }), 10)
    await appendFile(agentFile(), agent('s2', '2026-12-01T10:00:30.000Z', 500) + '\n')
    expect(background(await parse())).toBeCloseTo(priced(HAIKU, { in: 300 }), 10)
    await appendFile(file, [user('2026-12-01T11:00:00.000Z', 'more'), reply('m2', '2026-12-01T11:00:05.000Z', OPUS, FIRST)].join('\n') + '\n')
    await appendFile(agentFile(), agent('s3', '2026-12-01T11:00:30.000Z', 100) + '\n')
    const grown = await parse()
    expect(background(grown)).toBeCloseTo(priced(HAIKU, { in: 300 }), 10)
    await rm(join(root, 'cache'), { recursive: true, force: true })
    expect(grown).toEqual(await parse())
  })

  it('charges nothing for hidden usage of a model the user runs locally', async () => {
    setLocalModelSavings({ [HAIKU]: OPUS })
    try {
      await write([...oneReply, saved({ [OPUS]: FIRST, [HAIKU]: { in: 90_000 } })])
      const why = await buildSessionWhy(join(projectDir, `${SID}.jsonl`))
      const session = sessionOf(await parse())
      expect(session.totalCostUSD).toBeCloseTo(priced(OPUS, FIRST), 10)
      expect(session.totalSavingsUSD).toBeCloseTo(priced(OPUS, { in: 90_000 }), 10)
      expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    } finally {
      setLocalModelSavings({})
    }
  })

  it('prices the parts of hidden usage without a long-context tier, like its cost', async () => {
    const hidden = { in: 900_000, out: 900, read: 900_000 }
    expect(calculateCost(TIERED, hidden.in, 0, 0, 0, 0, 'standard', 0, 'claude')).not.toBe(calculateCost(TIERED, hidden.in, 0, 0, 0, 0, 'standard', 0, 'claude', false, 0))
    await write([...oneReply, saved({ [OPUS]: FIRST, [TIERED]: hidden })])
    const why = await buildSessionWhy(join(projectDir, `${SID}.jsonl`))
    expect(Object.values(why.parts).reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(why.cost, 10)
  })
})
