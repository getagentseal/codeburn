// A stored session goes only when its log was read and says something else. A log that cannot be read, holds nothing a
// log holds, or holds a value no table takes, leaves the session as it is stored.
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { databaseHome } from '../src/db/home.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { setAsideSessions } from '../src/db-writer.js'
import { clearSessionCache } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { forgetInputs } from './db-forget-inputs.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'db-damaged-'))
  process.env['CODEX_HOME'] = join(home, '.codex')
  return home
})
const clean = () => { spawnSync('chmod', ['-R', 'u+rwx', home]); rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
afterAll(clean)
beforeEach(() => {
  mkdirSync(home, { recursive: true })
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
    CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T13:00:00Z') })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  restart()
})
afterEach(() => { restart(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); clean() })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }
/// Every update runs as a new process would.
async function update() { restart(); return refreshUsageDatabase() }

type Tool = 'claude' | 'codex' | 'gemini'
const DAY = '2026-09-18'
const at = (minute: number) => `${DAY}T10:${String(minute).padStart(2, '0')}:00.000Z`
const reply = (session: string, id: string, minute: number, usage: Record<string, unknown> = {}, content: unknown[] = [{ type: 'text', text: `reply ${id}` }]) =>
  ({ type: 'assistant', sessionId: session, cwd: '/work/app', timestamp: at(minute), message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content, usage: { input_tokens: 100, output_tokens: 20, ...usage } } })
const ask = (session: string, minute: number) => ({ type: 'user', sessionId: session, cwd: '/work/app', timestamp: at(minute), message: { role: 'user', content: `fix step ${minute}` } })

const log: Record<Tool, (root: string, id: string) => string> = {
  claude: (root, id) => join(root, '.claude', 'projects', '-work-app', `${id}.jsonl`),
  codex: (root, id) => join(root, '.codex', 'sessions', '2026', '09', '18', `rollout-${DAY}T10-00-00-${id}.jsonl`),
  gemini: (root, id) => join(root, '.gemini', 'tmp', id, 'chats', `session-${id}.json`),
}
function text(tool: Tool, id: string, calls: number): string {
  const each = <T>(of: (n: number) => T[]) => Array.from({ length: calls }, (_, n) => of(n)).flat()
  if (tool === 'claude') return jsonl(ask(id, 0), ...each(n => [reply(id, `${id}-m${n}`, n + 1)]))
  if (tool === 'gemini') return JSON.stringify({ sessionId: id, startTime: at(0), messages: each(n => [{ id: `u${n}`, timestamp: at(n + 1), type: 'user', content: 'do it' },
    { id: `g${n}`, timestamp: at(n + 1), type: 'gemini', content: 'ok', model: 'gemini-2.5-pro', tokens: { input: 100, cached: 0, output: 10, thoughts: 0 } }]) }, null, 2)
  const tokens = (k: number) => ({ input_tokens: 100 * k, cached_input_tokens: 0, output_tokens: 10 * k, reasoning_output_tokens: 0, total_tokens: 110 * k })
  return jsonl({ type: 'session_meta', timestamp: at(0), payload: { cwd: '/work/app', originator: 'codex-cli', id, session_id: id, model: 'gpt-5.3-codex' } }, ...each(n => [
    { type: 'event_msg', timestamp: at(n + 1), payload: { type: 'user_message', message: `step ${n}` } },
    { type: 'event_msg', timestamp: at(n + 1), payload: { type: 'token_count', info: { last_token_usage: tokens(1), total_token_usage: tokens(n + 1) } } }]))
}
const put = (tool: Tool, id: string, calls: number, root = home) => write(log[tool](root, id), text(tool, id, calls))

const all = (sql: string, db = database()) => db.prepare(sql).all().map(row => ({ ...row }))
/// Counted requests by session, and the same out of the stored sums.
const counts = (db = database()) => Object.fromEntries(all('SELECT s.native_id AS id, sum(c.counted) AS n FROM sessions s JOIN calls c ON c.session_id = s.id GROUP BY s.id ORDER BY 1', db).map(row => [row['id'], row['n']]))
const listed = () => all('SELECT DISTINCT s.native_id AS id FROM report_slices r JOIN sessions s ON s.id = r.session_id ORDER BY 1').map(row => row['id'])
const rows = () => all('SELECT id, session_id, turn_id, source_id, parser_id, day, dedup_key, counted, output_tokens, cost_usd FROM calls ORDER BY id')
const saved = () => all('SELECT day, calls, cost_usd FROM saved_whole_days ORDER BY day')
const unread = () => all("SELECT path FROM sources WHERE state = 'failed'").map(row => String(row['path']))
function sound() {
  const n = (sql: string) => Number(Object.values(all(sql)[0]!)[0])
  expect(all('PRAGMA foreign_key_check')).toEqual([])
  expect(n('SELECT sum(calls) FROM day_totals')).toBe(n('SELECT count(*) FROM calls WHERE counted = 1'))
  expect(n('SELECT count(*) FROM (SELECT 1 FROM calls WHERE counted = 1 GROUP BY provider_id, dedup_hash HAVING count(*) > 1)')).toBe(0)
}

const BAD_LINE = [{ type: 'tool_use', id: 'toolu_1', input: {} }]
/// What happens to a log of ten requests. `unread`: it is a file the pass could not read, otherwise a value it refused.
const damages: Array<[string, Tool, (id: string) => void, ('unread' | 'refused')?]> = [
  ...(['claude', 'codex', 'gemini'] as const).flatMap((tool): typeof damages => [
    ['was written anew and locked', tool, id => { put(tool, id, 9); chmodSync(log[tool](home, id), 0) }],
    ['is empty', tool, id => write(log[tool](home, id), '')],
    ['holds blank lines alone', tool, id => write(log[tool](home, id), '\n\n  \n')],
    ['is nonsense', tool, id => write(log[tool](home, id), 'nonsense\nand more of it\n')],
    ['is full of zeros', tool, id => write(log[tool](home, id), '\0'.repeat(400))],
  ]),
  ['was cut in the middle', 'gemini', id => write(log.gemini(home, id), text('gemini', id, 10).slice(0, 500))],
  ['has a line its reader fails on', 'claude', id => write(log.claude(home, id), jsonl(reply(id, 'x', 1, {}, BAD_LINE)))],
  ['has half a web search', 'claude', id => appendFileSync(log.claude(home, id), jsonl(reply(id, 'half', 20, { server_tool_use: { web_search_requests: 0.5 } }))), 'refused'],
]

describe('a stored session whose log', () => {
  it.each(damages)('%s (%s)', async (_name, tool, damage, how = 'unread') => {
    for (const id of ['bad', 'good']) put(tool, id, 10)
    await update()
    expect(counts()).toEqual({ bad: 10, good: 10 })
    const path = log[tool](home, 'bad')
    const noted = () => expect(how === 'unread' ? unread() : [...setAsideSessions(database()).keys()]).toEqual([how === 'unread' ? path : `${tool}\0bad`])
    for (const round of ['damaged', 'damaged again']) {
      const before = [rows(), saved()]
      damage('bad')
      await update()
      expect([rows(), saved()], round).toEqual(before)
      noted()
      // Another log goes on, and a pass over everything finds the same.
      put(tool, 'good', 10)
      forgetInputs()
      await update()
      expect(counts(), round).toEqual({ bad: 10, good: 10 })
      expect(listed()).toEqual(['bad', 'good'])
      expect(saved()).toEqual(before[1])
      noted()
      sound()
      if (round === 'damaged again') break
      // Whole again, and longer. Then as it was.
      for (const calls of [12, 10]) {
        unlinkSync(path)
        put(tool, 'bad', calls)
        const result = await update()
        expect(counts()).toEqual({ bad: calls, good: 10 })
        expect(result).not.toHaveProperty('unreadFiles')
        expect(result).not.toHaveProperty('setAside')
        expect(all('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL')).toEqual([])
        sound()
      }
    }
    unlinkSync(path)
    for (let pass = 0; pass < 2; pass++) {
      const result = await update()
      expect(counts()).toEqual({ bad: 10, good: 10 })
      expect(listed()).toEqual(['bad', 'good'])
      // Codex does not list a file without a session, so that such a one is gone is seen by the next full pass.
      if (pass || tool !== 'codex') expect(result).not.toHaveProperty('unreadFiles')
      expect(result).not.toHaveProperty('setAside')
      sound()
      forgetInputs()
    }
  })

  it.each(['claude', 'codex', 'gemini'] as const)('opens again with nothing in it changed (%s)', async tool => {
    put(tool, 'bad', 10)
    put(tool, 'good', 10)
    await update()
    put(tool, 'bad', 12)
    chmodSync(log[tool](home, 'bad'), 0)
    await update()
    expect(counts()).toEqual({ bad: 10, good: 10 })
    chmodSync(log[tool](home, 'bad'), 0o600)
    await update()
    expect(counts()).toEqual({ bad: 12, good: 10 })
    expect(unread()).toEqual([])
  })

  it('grew while it was locked is read on once it opens', async () => {
    put('claude', 'bad', 10)
    put('claude', 'good', 10)
    await update()
    appendFileSync(log.claude(home, 'bad'), jsonl(reply('bad', 'bad-m10', 11), reply('bad', 'bad-m11', 12)))
    chmodSync(log.claude(home, 'bad'), 0)
    await update()
    put('claude', 'new', 1)
    await update()
    forgetInputs()
    await update()
    expect(counts()).toEqual({ bad: 10, good: 10, new: 1 })
    chmodSync(log.claude(home, 'bad'), 0o600)
    await update()
    expect(counts()).toEqual({ bad: 12, good: 10, new: 1 })
  })

  it('lies in a folder that cannot be listed', async () => {
    put('claude', 'one', 10)
    write(join(home, '.claude', 'projects', '-other', 'two.jsonl'), text('claude', 'two', 5))
    await update()
    const before = rows()
    for (const folder of [dirname(log.claude(home, 'one')), join(home, '.claude', 'projects')]) for (const mode of [0o300, 0]) {
      chmodSync(folder, mode)
      await update()
      expect(rows()).toEqual(before)
      expect(listed()).toEqual(['one', 'two'])
      chmodSync(folder, 0o700)
      await update()
      expect(rows()).toEqual(before)
      expect(all('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL')).toEqual([])
      expect(unread()).toEqual([])
    }
  })

  it('was read and says something else is followed, at once or after it was damaged', async () => {
    for (const first of [undefined, 'nonsense\n']) {
      put('claude', 'old', 3)
      put('claude', 'good', 2)
      await update()
      const path = log.claude(home, 'old')
      if (first) {
        write(path, first)
        await update()
        expect(counts()).toEqual({ old: 3, good: 2 })
      }
      write(path, jsonl(ask('old', 0)))
      await update()
      expect(counts()).toEqual({ good: 2 })
      expect(listed()).toEqual(['good'])
      expect(unread()).toEqual([])
      sound()
    }
  })

  it('is followed also below a folder that lets nobody list it, outside the home', async () => {
    const outside = join(home, 'outside', 'team')
    vi.stubEnv('HOME', join(home, 'home'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(outside, '.claude'))
    put('claude', 'old', 3, outside)
    put('claude', 'good', 3, outside)
    // Holds the requests of another log and none of its own.
    put('claude', 'first', 2, outside)
    write(log.claude(outside, 'copy'), text('claude', 'first', 2).replaceAll('"sessionId":"first"', '"sessionId":"copy"'))
    chmodSync(dirname(outside), 0o300)
    await update()
    rmSync(log.claude(outside, 'first'))
    write(log.claude(outside, 'old'), jsonl(ask('old', 0)))
    await update()
    put('claude', 'first', 2, outside)
    await update()
    const now = [counts(), listed(), unread()]
    rmSync(join(home, 'usage.sqlite'))
    rmSync(join(home, 'cache'), { recursive: true })
    await update()
    expect(now).toEqual([counts(), listed(), []])
    expect(counts()).not.toHaveProperty('old')
    expect(Object.values(counts()).sort()).toEqual([2, 3])
  })

  it('cannot be read is tried again by every full pass, and asks for none of its own', async () => {
    put('claude', 'bad', 3)
    put('claude', 'good', 2)
    await update()
    put('claude', 'bad', 2)
    chmodSync(log.claude(home, 'bad'), 0)
    await update()
    expect(await update()).toMatchObject({ pass: 'none', unreadFiles: 1 })
    vi.setSystemTime(new Date('2026-09-24T09:00:00Z'))
    expect(await update()).toMatchObject({ pass: 'all', unreadFiles: 1 })
    expect(await update()).toMatchObject({ pass: 'none', unreadFiles: 1 })
    expect(counts()).toEqual({ bad: 3, good: 2 })
  })
})

describe('a request of such a session', () => {
  /// `copy` repeats the requests of `first` under its own name, as a resumed session does.
  const copy = (...more: unknown[]) => jsonl(ask('copy', 0), ...[0, 1, 2].map(n => reply('copy', `first-m${n}`, n + 1)), ask('copy', 30), reply('copy', 'own', 31), ...more)

  it('is not counted again in a copy while the log is locked', async () => {
    put('claude', 'first', 3)
    write(log.claude(home, 'second'), copy().replaceAll('"copy"', '"second"'))
    await update()
    expect(counts()).toEqual({ first: 3, second: 1 })
    put('claude', 'first', 4)
    chmodSync(log.claude(home, 'first'), 0)
    await update()
    expect(counts()).toEqual({ first: 3, second: 1 })
    sound()
    chmodSync(log.claude(home, 'first'), 0o600)
    await update()
    expect(counts()).toEqual({ first: 4, second: 1 })
    sound()
  })

  it('is not counted again where it turns up while the log holds a value no table takes', async () => {
    put('claude', 'first', 3)
    put('claude', 'other', 1)
    await update()
    // The first log gives two of its requests up to a new one, and has a value that is refused.
    const refused = (more: number) => jsonl(ask('first', 0), reply('first', 'first-m2', 3), ...Array.from({ length: more }, (_, n) => reply('first', `half-${n}`, 20 + n, { server_tool_use: { web_search_requests: 0.5 } })))
    write(log.claude(home, 'first'), refused(1))
    write(log.claude(home, 'second'), jsonl(ask('second', 0), reply('second', 'first-m0', 1), reply('second', 'first-m1', 2), reply('second', 'own', 31)))
    await update()
    expect(counts()).toEqual({ first: 3, other: 1, second: 1 })
    sound()
    forgetInputs()
    await update()
    expect(counts()).toEqual({ first: 3, other: 1, second: 1 })
    // Still refused, for another line.
    write(log.claude(home, 'first'), refused(2))
    await update()
    expect(counts()).toEqual({ first: 3, other: 1, second: 1 })
    sound()
    // Healthy, and without the two.
    write(log.claude(home, 'first'), jsonl(ask('first', 0), reply('first', 'first-m2', 3)))
    await update()
    expect(counts()).toEqual({ first: 1, other: 1, second: 3 })
    expect(setAsideSessions(database()).size).toBe(0)
    sound()
  })
})

it('keeps both logs of a Codex session when one of them cannot be read, and goes on in the other', async () => {
  const path = (n: number) => join(home, '.codex', 'sessions', '2026', '09', '18', `rollout-${DAY}T1${n}-00-00-both.jsonl`)
  const meta = { type: 'session_meta', timestamp: at(0), payload: { cwd: '/work/app', originator: 'codex-cli', id: 'both', session_id: 'both', model: 'gpt-5.3-codex' } }
  const tokens = (k: number) => ({ input_tokens: 100 * k, cached_input_tokens: 0, output_tokens: 10 * k, reasoning_output_tokens: 0, total_tokens: 110 * k })
  const call = (k: number) => [{ type: 'event_msg', timestamp: at(k), payload: { type: 'user_message', message: `step ${k}` } },
    { type: 'event_msg', timestamp: at(k), payload: { type: 'token_count', info: { last_token_usage: tokens(1), total_token_usage: tokens(k) } } }]
  write(path(0), jsonl(meta, ...call(1), ...call(2)))
  write(path(1), jsonl(meta, ...call(3)))
  await update()
  expect(counts()).toEqual({ both: 3 })
  write(path(0), 'nonsense\n')
  await update()
  expect(counts()).toEqual({ both: 3 })
  appendFileSync(path(1), jsonl(...call(4)))
  await update()
  expect(counts()).toEqual({ both: 4 })
  sound()
  write(path(0), jsonl(meta, ...call(1), ...call(2)))
  await update()
  expect(counts()).toEqual({ both: 4 })
  expect(all('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL')).toEqual([])
  expect(unread()).toEqual([])
  sound()
})

it('takes what a subagent adds off the Background, also when the session goes on later', async () => {
  const agent = join(home, '.claude', 'projects', '-work-app', 'mother', 'subagents', 'agent-a1.jsonl')
  const byAgent = (from: number, to: number) => jsonl(...from ? [] : [{ ...ask('mother', 1), isSidechain: true, agentId: 'a1' }], ...Array.from({ length: to - from }, (_, k) => ({ ...reply('mother', `a${from + k}`, from + k + 2), isSidechain: true, agentId: 'a1' })))
  write(log.claude(home, 'mother'), jsonl(ask('mother', 0), reply('mother', 'm0', 1), { type: 'cost-state', sessionId: 'mother', startTime: 1,
    modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1000, outputTokens: 200 } } }))
  write(agent, byAgent(0, 2))
  await update()
  const background = () => all("SELECT input_tokens AS n FROM calls WHERE counted = 1 AND CAST(dedup_key AS TEXT) GLOB 'claude-background:*'").map(row => row['n'])
  const seen: unknown[] = [background()]
  appendFileSync(agent, byAgent(2, 3))
  seen.push((await update()).pass, background())
  appendFileSync(log.claude(home, 'mother'), jsonl(ask('mother', 20), reply('mother', 'm1', 21)))
  seen.push((await update()).pass, background())
  forgetInputs()
  seen.push((await update()).pass, background())
  expect(seen).toEqual([[700], 'files', [600], 'files', [600], 'all', [600]])
})

it.each(['', 'nonsense\n'])('keeps the Background of a session while the log of its subagent holds %j', async bad => {
  const agent = join(home, '.claude', 'projects', '-work-app', 'mother', 'subagents', 'agent-a1.jsonl')
  const byAgent = (n: number) => jsonl({ ...ask('mother', 1), isSidechain: true, agentId: 'a1' }, ...Array.from({ length: n }, (_, k) => ({ ...reply('mother', `a${k}`, k + 2), isSidechain: true, agentId: 'a1' })))
  write(log.claude(home, 'mother'), jsonl(ask('mother', 0), reply('mother', 'm0', 1), { type: 'cost-state', sessionId: 'mother', startTime: 1,
    modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1000, outputTokens: 200 } } }))
  write(agent, byAgent(2))
  await update()
  // 1000 in all: one reply here, two of the subagent, the rest is Background.
  const background = () => all("SELECT input_tokens AS n FROM calls WHERE counted = 1 AND CAST(dedup_key AS TEXT) GLOB 'claude-background:*'").map(row => row['n'])
  expect(background()).toEqual([700])
  const before = [rows(), saved()]
  write(agent, bad)
  await update()
  expect([rows(), saved()]).toEqual(before)
  expect(unread()).toEqual([agent])
  // The next full pass has nothing of that log in its cache any more, as if it saw it for the first time.
  forgetInputs()
  await update()
  expect([rows(), saved()]).toEqual(before)
  // The session itself goes on.
  appendFileSync(log.claude(home, 'mother'), jsonl(ask('mother', 20), reply('mother', 'm1', 21)))
  expect(await update()).toMatchObject({ pass: 'files' })
  expect(background()).toEqual([700])
  const gone = [rows(), saved()]
  forgetInputs()
  await update()
  expect([rows(), saved()]).toEqual(gone)
  // It is whole again and has gone on: that request was in the total.
  unlinkSync(agent)
  write(agent, byAgent(3))
  await update()
  expect(background()).toEqual([600])
  expect(unread()).toEqual([])
})

it.each([
  ['grew and is locked', (path: string) => { appendFileSync(path, admits(5)); chmodSync(path, 0) }],
  ['was written anew and locked', (path: string) => { unlinkSync(path); write(path, admits(1) + admits(5)); chmodSync(path, 0) }],
  ['is empty', (path: string) => write(path, '')],
  ['is nonsense', (path: string) => write(path, 'nonsense\n')],
])('keeps what the replies of a session admitted while its log %s', async (_, damage) => {
  const path = log.claude(home, 'bad')
  const admitted = () => all('SELECT session_native_id AS id, count(*) AS n FROM self_corrections GROUP BY 1')
  write(path, admits(1))
  put('claude', 'good', 2)
  await update()
  expect(admitted()).toEqual([{ id: 'bad', n: 1 }])
  damage(path)
  await update()
  // Every full pass tries the log again.
  forgetInputs()
  await update()
  expect(admitted()).toEqual([{ id: 'bad', n: 1 }])
  chmodSync(path, 0o600)
  if (statSync(path).size < 100) write(path, admits(1) + admits(5))
  await update()
  expect(admitted()).toEqual([{ id: 'bad', n: 2 }])
  write(path, '')
  await update()
  unlinkSync(path)
  await update()
  expect(admitted()).toEqual([{ id: 'bad', n: 2 }])
})
const admits = (minute: number) => jsonl(ask('bad', minute), reply('bad', `sorry-${minute}`, minute + 1, {}, [{ type: 'text', text: 'You are right, my mistake.' }]))

it('does so in a real install, which names no file', () => {
  const root = mkdtempSync(join(tmpdir(), 'db-damaged-install-'))
  try {
    const env = { PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', HOME: root, USERPROFILE: root, TZ: 'UTC', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1' }
    const step = () => {
      const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'db', 'refresh'], { env, encoding: 'utf8', timeout: 60_000 })
      expect(status, stderr).toBe(0)
      const db = new DatabaseSync(databaseHome(process.platform, env, root), { readOnly: true })
      try { return counts(db) } finally { db.close() }
    }
    const tools: Tool[] = ['claude', 'codex', 'gemini']
    for (const tool of tools) for (const kind of ['locked', 'empty', 'whole']) put(tool, `${tool}-${kind}`, 10, root)
    const whole = Object.fromEntries(tools.flatMap(tool => ['empty', 'locked', 'whole'].map(kind => [`${tool}-${kind}`, 10])))
    expect(step()).toEqual(whole)
    for (const tool of tools) {
      write(log[tool](root, `${tool}-empty`), '')
      put(tool, `${tool}-locked`, 12, root)
      chmodSync(log[tool](root, `${tool}-locked`), 0)
    }
    expect(step()).toEqual(whole)
    for (const tool of tools) {
      const locked = log[tool](root, `${tool}-locked`), { atime, mtime } = statSync(locked)
      chmodSync(locked, 0o600)
      utimesSync(locked, atime, mtime)
      unlinkSync(log[tool](root, `${tool}-empty`))
    }
    expect(step()).toEqual({ ...whole, ...Object.fromEntries(tools.map(tool => [`${tool}-locked`, 12])) })
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 120_000)
