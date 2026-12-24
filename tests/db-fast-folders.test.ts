// Folders the way the reports put them together: one path in two spellings, names without a path, logs that do not say where they ran, and folders that cost
// nearly the same. The stored sums answer all of it, and every answer must be the one the logs give.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { both, claude, codex, copilot, world, type Reply } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

let w: ReturnType<typeof world>
afterEach(() => w.end(), 60_000)
const at = (day: number, hour: number, minute = 0) => `2026-09-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`
const on = (from: number, to = from) => ['--from', at(from, 0).slice(0, 10), '--to', at(to, 0).slice(0, 10)]
const all = ['--period', 'all']
const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3 })

/** What every screen that lists folders, or puts rows in the order of its folders, asks for. */
const screens = {
  flow: ['spend', '--format', 'flow-json'], branches: ['spend', '--format', 'branch-json'], cohort: ['compare', '--format', 'cohort-json'], compare: ['compare', '--format', 'json'],
  models: ['models', '--format', 'json', '--min-cost', '0'], tasks: ['models', '--format', 'json', '--min-cost', '0', '--by-task'], audit: ['audit', '--format', 'json'],
  sessions: ['sessions', '--format', 'json'],
  timeline: ['status', '--format', 'menubar-json', '--no-optimize', '--no-pull-requests'], pulls: ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline'], overview: ['status', '--format', 'menubar-json', '--no-optimize', '--provider', 'all'],
}
const lists = ['flow', 'branches', 'cohort', 'compare', 'models', 'tasks', 'audit', 'sessions'] as const
/** The screens the database did not answer, with the reason. The answers of both ways are held against each other. */
async function missed(range: string[], only: ReadonlyArray<keyof typeof screens> = Object.keys(screens) as Array<keyof typeof screens>) {
  w.refresh()
  w.note()
  const [mine, logs] = [w.server(), w.logs()]
  const left: string[] = []
  for (const name of only) {
    const from = await both(mine, logs, [...screens[name], ...range])
    if (from !== 'database') left.push(`${name}: ${from}`)
  }
  return left
}

/** Droid writes the path of a folder without its first slash. */
function droid(id: string, cwd: string, time: string, tokens: number, model = 'gpt-5') {
  const base = join(w.home, '.factory', 'sessions', cwd.replaceAll('/', '-'), id)
  write(`${base}.jsonl`, jsonl({ type: 'session_start', id, cwd, title: 't' }, { type: 'message', id: 'u', timestamp: time, message: { role: 'user', content: [{ type: 'text', text: 'build this' }] } },
    { type: 'message', id: 'a', timestamp: time, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }))
  write(`${base}.settings.json`, JSON.stringify({ model, tokenUsage: { inputTokens: tokens, outputTokens: tokens / 10, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 } }))
}
/** Qwen Code knows its folder only by the last word of a name. */
function qwen(id: string, folder: string, time: string, tokens: number, model = 'gpt-5') {
  write(join(w.home, '.qwen', 'projects', folder, 'chats', id + '.jsonl'), jsonl({ type: 'user', uuid: 'u', sessionId: id, timestamp: time, message: { role: 'user', parts: [{ text: 'build this' }] } },
    { type: 'assistant', uuid: 'a', sessionId: id, timestamp: time, model, message: { role: 'model', parts: [{ text: 'done' }] },
      usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: 30, thoughtsTokenCount: 0, totalTokenCount: tokens + 30, cachedContentTokenCount: 0 } }))
}
/** `folder`: undefined when it does not say where it worked. */
function cline(id: string, folder: string | undefined, time: string, tokens: number) {
  const base = join(w.home, '.cline', 'data', 'sessions', id, id)
  write(`${base}.json`, JSON.stringify({ version: 1, session_id: id, source: 'cli', status: 'completed', model: 'gpt-5', ...(folder && { workspace_root: folder }), started_at: time, metadata: {} }))
  write(`${base}.messages.json`, JSON.stringify({ version: 1, sessionId: id, messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: 'go' }], ts: Date.parse(time) },
    { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'ok' }], ts: Date.parse(time), metrics: { inputTokens: tokens, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, cost: tokens / 1e6 } }] }))
}
/** A log of Claude without its folder. */
function lost(file: string, session: string, times: string[], first: number, cwd?: string) {
  write(join(file, session + '.jsonl'), jsonl(...times.flatMap((timestamp, i) => [
    { sessionId: session, cwd, type: 'user', timestamp, message: { role: 'user', content: 'fix the parser' } },
    { sessionId: session, cwd, type: 'assistant', timestamp, message: { id: session + i, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: usage(first + i) } },
  ])))
}
/** A session that names a pull request at its end. */
function pull(session: string, number: number) {
  const file = join(w.home, '.claude', 'projects', '-work-' + session, session + '.jsonl')
  appendFileSync(file, jsonl({ type: 'pr-link', sessionId: session, prNumber: number, prUrl: `https://github.com/acme/app/pull/${number}`, prRepository: 'acme/app', timestamp: at(20, 23) }))
}
const reply = (id: string, day: number, hour: number, n: number, more: Partial<Reply> = {}): Reply => ({ id, at: at(day, hour), usage: usage(n), ...more })
const desktop = () => join(w.home, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions', 'app', 'space')
/** A log of Claude Desktop, which names its folder after the space. */
function inSpace(id: string, space: string) {
  write(join(desktop(), `local_${id}.json`), JSON.stringify({ title: space }))
  return join(desktop(), `local_${id}`, '.claude', 'projects', `-sessions-${id}`)
}

it('puts a folder together that one tool writes with a slash and another without', async () => {
  w = world()
  claude(w.home, 'app', [reply('a1', 18, 10, 3), reply('a2', 20, 10, 4)])
  claude(w.home, 'lib', [reply('l1', 19, 10, 9, { model: 'claude-opus-4-6' })], '/work/lib')
  droid('d1', '/work/app', at(20, 11), 9000)
  droid('d2', '/projects/tool', at(20, 12), 4000)
  copilot(w.home, [at(19, 12), at(20, 15)])
  // Models without a price stand in the order of the folders that used them.
  droid('d3', '/projects/tool', at(20, 16), 300, 'house-b')
  droid('d4', '/work/app', at(20, 17), 200, 'house-a')
  droid('d5', '/work/lib', at(20, 18), 100, 'house-c')
  claude(w.home, 'tool', [reply('t1', 20, 13, 2)], '/projects/tool')
  expect(await missed(all)).toEqual([])
  expect(await missed(on(20))).toEqual([])
}, 120_000)

it('puts a folder that has only a name where the reports put it', async () => {
  w = world()
  claude(w.home, 'shop', [reply('a1', 18, 10, 3), reply('a2', 20, 10, 4)], '/work/shop')
  claude(w.home, 'one', [reply('o1', 20, 8, 5)], '/one/two')
  claude(w.home, 'two', [reply('w1', 19, 8, 6), reply('w2', 20, 9, 1)], '/two/two')
  // One of a folder in the list, one of a folder nobody knows, and one that could be of two folders.
  qwen('q1', '-work-shop', at(20, 11), 70_000)
  qwen('q2', '-work-shop', at(17, 11), 60_000)
  qwen('q3', '-work-alone', at(20, 12), 50_000)
  qwen('q4', '-two-two', at(20, 14), 40_000)
  // Models without a price stand in the order of the folders that used them.
  qwen('q5', '-work-alone', at(20, 15), 300, 'house-b')
  qwen('q6', '-work-shop', at(20, 16), 200, 'house-a')
  qwen('q7', '-two-two', at(20, 17), 100, 'house-c')
  expect(await missed(all, lists)).toEqual([])
  // Without the folder it belongs to, the name stands alone.
  expect(await missed(on(17), lists)).toEqual([])
  expect(await missed(on(20), lists)).toEqual([])
}, 120_000)

it('puts the folder of one tool together that it lists by its path and by its name', async () => {
  w = world()
  cline('c1', '/work/deep/tool', at(20, 8), 7000)
  cline('c2', 'tool', at(20, 9), 5000)
  // Without a folder its work goes by the name of the tool, and here a folder is called like it.
  cline('c3', undefined, at(20, 10), 3000)
  cline('c4', '/work/deep/Cline CLI', at(20, 11), 2000)
  claude(w.home, 'app', [reply('a1', 18, 10, 3), reply('a2', 20, 10, 4)])
  expect(await missed(all, lists)).toEqual([])
  expect(await missed(on(20), lists)).toEqual([])
}, 120_000)

it('leaves a log that does not say where it worked alone while its directory has no other one', async () => {
  w = world()
  claude(w.home, 'app', [reply('a1', 18, 10, 3), reply('a2', 20, 10, 4)])
  lost(join(w.home, '.claude', 'projects', '-work-gone'), 'gone', [at(18, 11), at(20, 11)], 5)
  lost(inSpace('one', 'My space'), 'cowork', [at(19, 11), at(20, 12)], 7)
  lost(inSpace('two', 'My space'), 'again', [at(20, 13)], 9)
  // Its space is called like the directory of another log, and the folder it names is one of its own machine.
  lost(inSpace('three', '-work-gone'), 'same', [at(20, 14)], 2, '/work/desk')
  expect(await missed(all)).toEqual([])
  expect(await missed(on(20))).toEqual([])
}, 120_000)

it('leaves it to the logs when another log of its directory worked in a folder', async () => {
  w = world()
  claude(w.home, 'app', [reply('a1', 18, 10, 3), reply('a2', 20, 10, 4)])
  lost(join(w.home, '.claude', 'projects', '-work-gone'), 'gone', [at(18, 11), at(20, 11)], 5)
  claude(w.home, 'known', [reply('k1', 19, 10, 2)], '/work/gone')
  expect(await missed(all, ['flow', 'branches', 'sessions'])).toEqual(['flow: question', 'branches: question', 'sessions: question'])
}, 120_000)

it('ranks folders of nearly one cost by what their calls add up to', async () => {
  w = world()
  // The same calls in another order add up to another last digit, and which folder comes first hangs on it.
  const tokens = [3, 17, 5, 41, 7, 29, 11, 2, 23, 13, 37, 19]
  const orders = { p: tokens, q: [...tokens].reverse(), r: [...tokens].sort((a, b) => a - b), s: [...tokens].sort((a, b) => b - a) }
  for (const [name, order] of Object.entries(orders)) claude(w.home, name, order.map((n, i) => reply(name + i, 15 + Math.floor(i / 2), 8 + i % 2, n, { edit: true, ...(n > 20 && { model: 'claude-opus-4-6' }) })), '/work/' + name)
  for (const name of Object.keys(orders)) pull(name, 7)
  // The overview has short lists of the dearest folders and sessions, which want a clear order of their own.
  for (let i = 1; i <= 12; i++) claude(w.home, 'big' + i, [reply('big' + i, 18, 12, 1000 * i)], '/work/big' + i)
  expect(await missed(all)).toEqual([])
  expect(await missed(on(16, 19))).toEqual([])
}, 120_000)

it('ranks folders of one cost as they are met, and leaves them to the logs when that is not known', async () => {
  w = world()
  // Of Codex, which lists its folders as it meets them.
  for (const id of ['x', 'y', 'z']) codex(join(w.home, '.codex'), id, [at(20, 10)])
  codex(join(w.home, '.codex'), 'v', [at(16, 10), at(21, 10)])
  codex(join(w.home, '.codex'), 'u', [at(17, 10), at(21, 11)])
  claude(w.home, 'app', [reply('a1', 20, 9, 3)])
  expect(await missed(on(20), ['flow', 'branches', 'cohort'])).toEqual([])
  expect(await missed(on(21), ['flow', 'branches', 'cohort'])).toEqual(['branches: question', 'cohort: question'])
}, 120_000)
