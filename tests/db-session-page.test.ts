// The page of a session from a resident server: every figure as `--why` gives it, whether a helper is a row of the database or read itself.
import { appendFileSync, copyFileSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SessionWhy, WhyAgent, WhyTurn } from '../src/session-why.js'
import { alike, copilot, world, type Server } from './db-route-world.js'
import { jsonl, run, write } from './fixtures/served/index.js'

const MAIN = '0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10'
const FORK = '1d5f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e11'
const GONE = '2e6f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e12'
const LATER = '3f7f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e13'
const OPUS = 'claude-opus-4-6'
const SONNET = 'claude-sonnet-4-5'
type Tool = { id: string; name: string; input: Record<string, unknown> }

/** One log, line after line. `side`: the log of a helper. */
function log(session: string, start: string, side = false) {
  let t = Date.parse(start)
  let n = 0
  const rows: Record<string, unknown>[] = []
  const push = (ms: number, row: Record<string, unknown>) => { t += ms; rows.push({ sessionId: session, cwd: '/work/app', gitBranch: 'main', ...(side && { isSidechain: true }), timestamp: new Date(t).toISOString(), ...row }) }
  const user = (ms: number, content: unknown, more = {}) => push(ms, { type: 'user', message: { role: 'user', content }, ...more })
  const it = {
    rows,
    ask: (text: string) => { user(60_000, text); return it },
    call: (model: string, out: number, ...tools: Tool[]) => {
      const id = `${session.slice(0, 4)}-${start.slice(11, 19)}-${++n}`
      for (const content of [{ type: 'text', text: 'ok' }, ...tools.map(tool => ({ type: 'tool_use', ...tool }))]) push(1500, { type: 'assistant', message: { id, type: 'message', role: 'assistant', model, content: [content], stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 } } } })
      return it
    },
    result: (id: string, text: string, more: { is_error?: boolean } = {}, toolUseResult: unknown = {}) => { user(2000, [{ type: 'tool_result', tool_use_id: id, content: text, ...more }], { toolUseResult }); return it },
    raw: (row: Record<string, unknown>) => { push(10, row); return it },
  }
  return it
}
const agent = (id: string, description: string): Tool => ({ id, name: 'Agent', input: { description, prompt: 'look at ' + description, subagent_type: 'general-purpose' } })
const bash = (id: string, command: string, description = ''): Tool => ({ id, name: 'Bash', input: { command, description } })
const saved = (session: string, output: number) => ({ type: 'cost-state', sessionId: session, totalCostUSD: 1, startTime: 1, modelUsage: Object.fromEntries([OPUS, SONNET].map(model => [model,
  { inputTokens: 5000, outputTokens: output, cacheReadInputTokens: 900_000, cacheCreationInputTokens: 90_000, cacheCreationEphemeral1hInputTokens: 60_000, webSearchRequests: 0, costUSD: 0 }])) })

let w: ReturnType<typeof world>
let mine: Server
let folder: string
const at = (session: string, helper?: string) => join(folder, helper ? `${session}/subagents/agent-${helper}.jsonl` : `${session}.jsonl`)
const helper = (session: string, id: string, tool: string, description: string, rows: unknown[]) => {
  write(at(session, id), jsonl(...rows))
  write(at(session, id).replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'general-purpose', description, toolUseId: tool }))
}
/** Three prompts: a failed command, two helpers of which one starts another, and a pull request. */
function session(id: string, day: string) {
  const main = log(id, `${day}T08:00:00.000Z`)
    .ask('Fix the parser').call(OPUS, 400, bash(id + 'b1', 'cd /work/app && npm test', 'Run the tests')).result(id + 'b1', 'Exit code 1\nError: a bad token\n    at parse (/work/app/a.ts:3:1)', { is_error: true })
    .call(OPUS, 300, { id: id + 'e1', name: 'Edit', input: { file_path: '/work/app/a.ts', old_string: 'a', new_string: 'b' } }).result(id + 'e1', 'done', {}, { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] })
    .call(OPUS, 90)
    .ask('Look at both parts').call(OPUS, 700, agent(id + 'a1', 'the first part'), agent(id + 'a2', 'the second part'))
    .result(id + 'a1', 'the first part is fine', {}, { agentId: 'x1' + id.slice(0, 2) }).result(id + 'a2', 'the second part is fine', {}, { agentId: 'x2' + id.slice(0, 2) }).call(OPUS, 200)
    .ask('Open the pull request').call(OPUS, 100, { id: id + 'r1', name: 'Read', input: { file_path: '/work/app/big.log' } }).result(id + 'r1', 'x'.repeat(60_000))
    .call(OPUS, 100, bash(id + 'p1', 'gh pr create --fill --head feature')).result(id + 'p1', 'https://github.com/example/app/pull/12').call(OPUS, 60)
    .raw(saved(id, 9000))
  write(at(id), jsonl(...main.rows))
  const name = (n: number) => `x${n}${id.slice(0, 2)}`
  helper(id, name(1), id + 'a1', 'the first part', log(id, `${day}T08:03:00.000Z`, true).ask('look at the first part').call(SONNET, 3000, agent(id + 'n1', 'a closer look')).result(id + 'n1', 'fine', {}, { agentId: name(3) })
    .call(SONNET, 1000, bash(id + 'v1', 'gh pr view 12')).result(id + 'v1', 'open').call(SONNET, 50).rows)
  helper(id, name(2), id + 'a2', 'the second part', log(id, `${day}T08:03:01.000Z`, true).ask('look at the second part').call(SONNET, 2500, bash(id + 'g1', 'git push -u origin feature')).result(id + 'g1', 'done')
    .call(SONNET, 40, bash(id + 'g2', 'git push')).result(id + 'g2', 'done').rows)
  helper(id, name(3), id + 'n1', 'a closer look', log(id, `${day}T08:03:04.000Z`, true).ask('look closer').call(OPUS, 4000).rows)
  return main
}

const page = (id: string, ...more: string[]) => mine.ask(['sessions', '--id', id, '--why', '--format', 'json', ...more])
const read = async <T>(id: string, ...more: string[]): Promise<T> => {
  const answer = await page(id, ...more)
  expect(answer.source, [id, ...more, answer.error].join(' ')).toBe('database')
  return JSON.parse(answer.output) as T
}
const why = (id: string): SessionWhy => run(w.env, 'sessions', '--id', id, '--why', '--format', 'json')
/** The page, its pull requests and each of its prompts against the answer that reads every log. */
async function like(id: string, full = why(id)) {
  const { turns, prWork, detailsOmitted, ...figures } = await read<SessionWhy>(id, '--by-prompt')
  const { turns: all, prWork: pull, detailsOmitted: _, ...figuresOfAll } = full
  alike(sorted(figures), sorted(figuresOfAll))
  alike(prWork, pull, 'pull requests')
  alike(await read(id, '--pr-work'), pull, 'pull requests by themselves')
  expect(detailsOmitted).toBe(false)
  expect(turns).toHaveLength(all.length)
  for (const [i, turn] of turns.entries()) {
    const { steps: _s, later, ...rest } = turn as WhyTurn & { later?: true }
    const { steps: _t, ...whole } = all[i]!
    expect(later).toBe(true)
    expect(rest.helpers).toEqual([])
    alike(sorted({ ...rest, helpers: 0 }), sorted({ ...whole, helpers: 0 }), 'prompt ' + turn.i)
    alike(sorted(await read(id, '--prompt', String(turn.i))), sorted(all[i]!), 'opened prompt ' + turn.i)
  }
}
/** The keys of an object in one order: the page adds some of them later. */
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : value

const WROTE = new Date('2026-09-20T08:04:00.000Z')
const whys = new Map<string, SessionWhy>()
beforeAll(async () => {
  w = world()
  folder = join(w.home, '.claude', 'projects', '-work-app')
  const main = session(MAIN, '2026-09-20')
  session(GONE, '2026-09-21')
  // A session that goes on from another one repeats its lines, and here a helper repeats those of the prompt that started it.
  const more = log(FORK, '2026-09-20T09:00:00.000Z').ask('Go another way').call(OPUS, 500, agent('fa1', 'the other way')).result('fa1', 'fine', {}, { agentId: 'x9' }).call(OPUS, 80)
  write(at(FORK), jsonl(...main.rows.filter(row => row['type'] !== 'cost-state').map(row => ({ ...row, sessionId: FORK })), ...more.rows))
  helper(FORK, 'x9', 'fa1', 'the other way', [...more.rows.slice(0, 2).map(row => ({ ...row, isSidechain: true })), ...log(FORK, '2026-09-20T09:01:03.000Z', true).ask('go the other way').call(SONNET, 900).rows])
  utimesSync(at(MAIN, 'x20c'), WROTE, WROTE)
  copilot(w.home, ['2026-09-21T12:00:00.000Z'])
  for (const id of [MAIN, FORK, GONE]) whys.set(id, why(id))
  w.refresh()
  // Rows of a log that was read in two pieces: the later calls came first.
  const db = new DatabaseSync(w.file)
  db.exec('PRAGMA foreign_keys = OFF')
  const [first, second] = db.prepare("SELECT c.id FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'agent-x20c' ORDER BY c.id").all().map(row => Number(row['id']))
  for (const [from, to] of [[first!, -1], [second!, first!], [-1, second!]]) {
    db.prepare('UPDATE tool_calls SET call_id = ? WHERE call_id = ?').run(to!, from!)
    db.prepare('UPDATE calls SET id = ? WHERE id = ?').run(to!, from!)
  }
  db.close()
  w.note()
  mine = w.server()
}, 120_000)
afterAll(() => w.end(), 60_000)

describe('the page of a session', () => {
  it('says what --why says, prompt by prompt', async () => {
    const full = whys.get(MAIN)!
    expect(full.backgroundCost).toBeGreaterThan(0)
    expect(full.helperCount).toBe(3)
    expect(full.turns.map(t => t.helpers.length)).toEqual([0, 3, 0])
    expect(full.findings.map(f => f.kind)).toEqual(expect.arrayContaining(['helpers', 'failed', 'carry']))
    expect(full.prWork?.opened).toMatchObject([{ followUpPushes: 2, followUpRounds: 1 }])
    await like(MAIN, full)
  }, 60_000)

  it('needs no log of a helper before the prompt is opened', async () => {
    const before = await read<SessionWhy>(MAIN, '--by-prompt')
    const log = at(MAIN, 'x20c')
    const { size } = statSync(log)
    // Other bytes, but the size and time the database knows: whoever opens the log cannot read it.
    copyFileSync(log, log + '.kept')
    write(log, 'x'.repeat(size))
    utimesSync(log, WROTE, WROTE)
    try {
      expect(await read(MAIN, '--by-prompt')).toEqual(before)
      expect((await read<WhyTurn>(MAIN, '--prompt', '1')).steps).toEqual(whys.get(MAIN)!.turns[0]!.steps)
    } finally {
      copyFileSync(log + '.kept', log)
      unlinkSync(log + '.kept')
      utimesSync(log, WROTE, WROTE)
    }
  })

  it('reads a helper itself while the database does not know its last lines', async () => {
    appendFileSync(at(MAIN, 'x20c'), jsonl(...log(MAIN, '2026-09-20T08:03:30.000Z', true).ask('and once more').call(SONNET, 1234).rows))
    const full = why(MAIN)
    expect(full.helperCost).toBeGreaterThan(whys.get(MAIN)!.helperCost)
    await like(MAIN, full)
  }, 60_000)

  it('reads what the main log got since', async () => {
    appendFileSync(at(MAIN), jsonl(...log(MAIN, '2026-09-20T10:00:00.000Z').ask('One more thing').call(OPUS, 321).raw(saved(MAIN, 12_000)).rows))
    const full = why(MAIN)
    expect(full.turns).toHaveLength(4)
    await like(MAIN, full)
  }, 60_000)

  it('opens a prompt as the page shows it while the session goes on', async () => {
    const shown = await read<SessionWhy>(MAIN, '--by-prompt')
    appendFileSync(at(MAIN), jsonl(...log(MAIN, '2026-09-20T10:05:00.000Z').call(OPUS, 55).rows))
    const last = shown.turns.at(-1)!
    expect((await read<WhyTurn>(MAIN, '--prompt', String(last.i))).calls).toBe(last.calls)
    expect((await read<SessionWhy>(MAIN, '--by-prompt')).turns.at(-1)!.calls).toBe(last.calls + 1)
    expect((await read<WhyTurn>(MAIN, '--prompt', String(last.i))).calls).toBe(last.calls + 1)
  })

  it('counts a message that a helper repeats once, as the list of sessions does', async () => {
    const full = whys.get(FORK)!
    const shown = await read<SessionWhy>(FORK, '--by-prompt')
    const { helperCost, findings: _f, turns, ...figures } = shown
    const { helperCost: twice, findings: _g, turns: all, ...figuresOfAll } = full
    alike(sorted({ ...figures, detailsOmitted: false, prWork: 0 }), sorted({ ...figuresOfAll, prWork: 0 }))
    const opened = await read<WhyTurn>(FORK, '--prompt', '4')
    const [once, whole] = [opened.helpers[0]!, all[3]!.helpers[0]!] as [WhyAgent, WhyAgent]
    expect([once.calls, whole.calls]).toEqual([1, 2])
    expect(helperCost).toBeCloseTo(once.cost, 9)
    expect(twice).toBeCloseTo(whole.cost, 9)
    const stored = new DatabaseSync(w.file, { readOnly: true })
    const { cost } = stored.prepare("SELECT sum(cost_usd) cost FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'agent-x9' AND c.counted = 1").get() as { cost: number }
    stored.close()
    expect(helperCost).toBeCloseTo(cost, 9)
    expect(turns.map(t => t.cost)).toEqual(all.map(t => t.cost))
  })

  it('gives stored figures first only for a very long log', async () => {
    expect(await read(MAIN, '--stored')).toBeNull()
  })
})

describe('a session whose log is deleted', () => {
  it('opens with what the database holds, and says that the text is gone', async () => {
    const full = whys.get(GONE)!
    rmSync(at(GONE))
    rmSync(join(folder, GONE), { recursive: true })
    const shown = await read<SessionWhy & { textGone?: true }>(GONE, '--by-prompt')
    expect(shown.textGone).toBe(true)
    for (const key of ['cost', 'backgroundCost', 'calls', 'parts', 'tokens', 'models', 'helperCost', 'helperCount', 'median', 'startedAt'] as const) alike(shown[key], full[key], key)
    expect(shown.turns.map(t => t.prompt.text)).toEqual(full.turns.map(t => t.prompt.text))
    for (const [i, turn] of shown.turns.entries()) {
      const whole = full.turns[i]!
      for (const key of ['ts', 'cost', 'parts', 'tokens', 'calls', 'models', 'helperCost'] as const) alike(turn[key], whole[key], `${key} of prompt ${turn.i}`)
      alike(turn.helpers.map(h => [h.id, h.description, h.cost, h.calls, h.nested]).sort(), whole.helpers.map(h => [h.id, h.description, h.cost, h.calls, h.nested]).sort(), 'helpers of prompt ' + turn.i)
      expect(turn).not.toHaveProperty('later')
    }
    const first = await read<SessionWhy>(GONE, '--stored')
    for (const key of ['cost', 'backgroundCost', 'calls', 'parts', 'tokens', 'models', 'helperCost', 'helperCount', 'startedAt', 'endedAt'] as const) alike(first[key], shown[key], key)
  })
})

describe('what a process of its own answers', () => {
  it('is a session of another tool or one that is not in the database, and a prompt that does not exist', async () => {
    write(at(LATER), jsonl(...log(LATER, '2026-09-22T08:00:00.000Z').ask('Something new').call(OPUS, 10).rows))
    for (const args of [[LATER, '--by-prompt'], [LATER, '--stored'], ['s1', '--by-prompt'], [MAIN, '--prompt', '99']] as const) expect(await page(...args as [string]), args.join(' ')).toMatchObject({ ok: false, refused: true })
    expect(run(w.env, 'sessions', '--id', 's1', '--why', '--format', 'json', '--by-prompt')).toEqual(why('s1'))
    const full = why(LATER)
    expect(run(w.env, 'sessions', '--id', LATER, '--why', '--format', 'json', '--by-prompt')).toEqual(full)
    expect(run(w.env, 'sessions', '--id', LATER, '--why', '--format', 'json', '--prompt', '1')).toEqual(full.turns[0])
    expect(run(w.env, 'sessions', '--id', LATER, '--why', '--format', 'json', '--stored')).toBeNull()
  }, 60_000)

  it('is every session while the settings are others or the database is off', async () => {
    w.config({ currency: { code: 'EUR', symbol: '€' } })
    expect(await page(MAIN, '--by-prompt')).toMatchObject({ ok: false, refused: true })
    w.config({ usageDatabase: false })
    expect(await page(MAIN, '--by-prompt')).toMatchObject({ ok: false, refused: true })
    rmSync(join(w.home, '.config'), { recursive: true })
    expect((await page(MAIN, '--by-prompt')).source).toBe('database')
  }, 60_000)

  it('is the whole of --why, which stays as it was', async () => {
    expect(await page(MAIN)).toMatchObject({ ok: false, refused: true })
  })
})
