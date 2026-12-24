// A new line in a large session: only what it adds is read, built and written, and the database says what a full pass says.
// The database starts as an installed one does, by a `db` command and at its own place, not by CODEBURN_DB_PATH.
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { RecentLogs } from '../src/db/file-pass.js'
import { databasePath, useDatabase } from '../src/db/home.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import * as tail from '../src/db/tail.js'
import { clearSessionCache } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { forgetInputs } from './db-forget-inputs.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'codeburn-db-large-'))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), XDG_DATA_HOME: join(home, 'share'), CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: undefined,
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  useDatabase()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T12:00:00Z') })
  restart()
  expect(databasePath().startsWith(home)).toBe(true)
})
afterEach(() => { restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }

const log = join(home, '.claude', 'projects', '-work-app', 'large.jsonl')
let clock = 0, count = 0
const next = () => new Date(clock += 1000).toISOString()
const FOLDERS = ['/work/app', '/work/far', '/work/near']
const ask = (cwd: string) => ({ type: 'user', sessionId: 'large', cwd, timestamp: next(), message: { role: 'user', content: 'go on' } })
const answer = (cwd: string, more: Record<string, unknown> = {}, id = `m${++count}`) => ({ type: 'assistant', sessionId: 'large', cwd, timestamp: next(), requestId: `r-${id}`,
  message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 20 + count % 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    content: [{ type: 'tool_use', id: `t-${id}`, name: 'Bash', input: { command: 'npm test' } }], ...more } })
/** `turns` turns, each in one of `folders`, and a last one that is still open with `open` answers. */
function session(turns: number, open: number, folders = 1) {
  const other = join(home, '.claude', 'projects', '-work-app', 'other.jsonl')
  clock = Date.parse('2026-09-21T08:00:00Z')
  count = 0
  write(other, jsonl({ ...ask(FOLDERS[0]!), sessionId: 'other' }, { ...answer(FOLDERS[0]!), sessionId: 'other' }))
  const lines: object[] = []
  for (let i = 0; i < turns; i++) {
    const cwd = FOLDERS[i % folders]!
    lines.push(ask(cwd), answer(cwd), answer(cwd))
    if (i === turns >> 1) clock = Date.parse('2026-09-22T08:00:00Z')
  }
  lines.push(ask(FOLDERS[0]!), ...Array.from({ length: open }, () => answer(FOLDERS[0]!)))
  write(log, jsonl(...lines))
}

/** The rows an update of this connection changed, and what it was. */
async function update(worker?: WorkerBaseline) {
  const total = () => Number(database().prepare('SELECT total_changes() AS n').get()!['n'])
  const before = total()
  const { pass } = await refreshUsageDatabase(undefined, worker)
  return { pass, rows: total() - before }
}
const OWN = /^(snapshot:(generation|asOf|counts|day)|input-|checkpoint:|kept:|store:)/
const content = () => contentOf(database(), (table, row) => table === 'log_tails' || table === 'state' && OWN.test(String(row['key'])))
/** A full pass over the same logs says the same. */
async function sameAsFullPass() {
  const now = content()
  restart()
  forgetInputs()
  expect((await refreshUsageDatabase()).pass).toBe('all')
  expect(differences(now, content())).toEqual({})
}
/** How many turns the last reading of the large log had, and how many it left out. */
function reading() {
  const spy = vi.spyOn(tail, 'nameRows')
  return () => {
    const [file] = spy.mock.calls.filter(([file]) => file?.turns[0]?.sessionId === 'large' && !file.isSidechain).at(-1)!
    return { read: file!.turns.length, whole: !file!.start }
  }
}

it.each([
  ['many turns', 300, 2, 1], ['many turns in three folders', 300, 2, 3], ['one turn with 400 answers', 0, 400, 1], ['a long turn after many in three folders', 90, 400, 3],
])('a new line in a session of %s', async (_, turns, open, folders) => {
  session(turns, open, folders)
  expect((await update()).pass).toBe('all')
  restart()
  const worker: WorkerBaseline = { recent: new RecentLogs() }
  // The first line after a pause, the next ones, and a new turn.
  for (const lines of [[answer(FOLDERS[0]!)], [answer(FOLDERS[0]!)], [ask(FOLDERS[0]!), answer(FOLDERS[0]!)], [answer(FOLDERS[0]!)]]) {
    appendFileSync(log, jsonl(...lines))
    const { pass, rows } = await update(worker)
    expect(pass).toBe('files')
    // A new turn moves those of the folders behind its own.
    expect(rows).toBeLessThan(lines.length > 1 && folders > 1 ? 1000 : 250)
  }
  await sameAsFullPass()
})

it('reads a long log from its last turn on, also in a new process', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  session(300, 2, 3)
  await update()
  for (const worker of [undefined, { recent: new RecentLogs() }]) {
    restart()
    for (const more of [[answer(FOLDERS[0]!)], [ask(FOLDERS[0]!), answer(FOLDERS[0]!)]]) {
      appendFileSync(log, jsonl(...more))
      expect((await update(worker)).pass).toBe('files')
      expect(last()).toEqual({ read: more.length, whole: false })
    }
  }
  await sameAsFullPass()
})

it('reads on from the last message when more of it comes and when its tools answer, also in a new process', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  session(300, 2, 2)
  await update()
  const [cwd] = FOLDERS as [string]
  const part = (id: string, n: number) => answer(cwd, { usage: { input_tokens: 10, output_tokens: 9 * n, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    content: [{ type: 'tool_use', id: `t-${id}-${n}`, name: n % 2 ? 'Bash' : 'Read', input: n % 2 ? { command: 'git commit -m x' } : { file_path: `/work/app/${n}.ts` } }] }, id)
  const told = (tool: string, is_error: boolean, content = 'ok') => ({ type: 'user', sessionId: 'large', cwd, timestamp: next(), toolUseResult: { stdout: content, stderr: '' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${tool}`, is_error, content }] } })
  for (const [i, worker] of [undefined, { recent: new RecentLogs() }].entries()) {
    const [a, b, c] = [`a${i}`, `b${i}`, `c${i}`]
    for (const line of [
      // In a turn that has answers, in one that has none yet, and the errors of a message after another one began.
      () => part(a, 1), () => part(a, 2), () => told(`${a}-1`, false, '[main 1234567] x'), () => told(`${a}-2`, true), () => part(a, 3), () => told(`${a}-3`, true),
      () => ask(cwd), () => part(b, 1), () => part(b, 2), () => told(`${b}-2`, true), () => part(c, 1), () => told(`${c}-1`, true), () => part(c, 2), () => answer(cwd), () => ask(cwd),
    ]) {
      if (!worker) restart()
      appendFileSync(log, jsonl(line()))
      expect((await update(worker)).pass).toBe('files')
      expect(last().whole).toBe(false)
    }
  }
  await sameAsFullPass()
})

it('reads the whole log once when a saved total comes', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  session(300, 2)
  await update()
  // As much as the log shows, so nothing of it is Background.
  const total = { type: 'cost-state', sessionId: 'large', startTime: 1, modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1, cacheCreationInputTokens: 1 } } }
  for (const [line, whole] of [[total, true], [ask(FOLDERS[0]!), false], [answer(FOLDERS[0]!), false]] as const) {
    restart()
    appendFileSync(log, jsonl(line))
    await update()
    expect(last().whole).toBe(whole)
  }
  await sameAsFullPass()
})

it('reads the whole log for a new subagent of a session with Background, and not again while both go on', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  const [cwd] = FOLDERS as [string]
  session(300, 2)
  const usage = { inputTokens: 1e6, outputTokens: 1e6, cacheReadInputTokens: 1e6, cacheCreationInputTokens: 1e6 }
  appendFileSync(log, jsonl({ type: 'cost-state', sessionId: 'large', startTime: 1, modelUsage: { 'claude-sonnet-4-5': usage } }, ask(cwd), answer(cwd)))
  await update()
  const background = () => database().prepare("SELECT count(*) AS n, sum(input_tokens) AS input FROM calls WHERE CAST(dedup_key AS TEXT) LIKE 'claude-background:%'").get()
  const told = background()
  expect(told!['n']).toBe(1)
  // The second one begins after the first one ended.
  for (const agent of ['one', 'two']) {
    const agentLog = join(log.slice(0, -6), 'subagents', `agent-${agent}.jsonl`)
    const line = () => ({ ...answer(cwd), isSidechain: true, agentId: agent })
    restart()
    appendFileSync(log, jsonl(answer(cwd, { content: [{ type: 'tool_use', id: `t-${agent}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'Review', prompt: 'review' } }] })))
    // Its prompt comes first and then an answer. The first one was empty before that.
    for (const [text, whole] of [...agent === 'one' ? [['', true] as const] : [], [jsonl({ ...ask(cwd), isSidechain: true, agentId: agent }), true], [jsonl(line()), false]] as const) {
      restart()
      mkdirSync(dirname(agentLog), { recursive: true })
      appendFileSync(agentLog, text)
      appendFileSync(log, jsonl(answer(cwd)))
      expect((await update()).pass).toBe('files')
      expect(last().whole).toBe(whole)
      expect(background()).toEqual(told)
    }
    const result = { type: 'user', sessionId: 'large', cwd, timestamp: next(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${agent}`, content: 'ok' }] }, toolUseResult: { status: 'completed', agentId: agent } }
    for (const lines of [[answer(cwd)], [result], [answer(cwd)], [ask(cwd), answer(cwd)]]) {
      restart()
      appendFileSync(log, jsonl(...lines))
      appendFileSync(agentLog, jsonl(line()))
      expect((await update()).pass).toBe('files')
      expect(last().whole, JSON.stringify(lines.at(-1)).slice(0, 80)).toBe(false)
      expect(background()).toEqual(told)
    }
  }
  await sameAsFullPass()
})

it('takes in a fork of the session, which begins with a message of it, without a full pass', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const [cwd] = FOLDERS as [string]
  session(300, 2)
  await update()
  const launch = answer(cwd, { content: [{ type: 'tool_use', id: 't-fork', name: 'Agent', input: { subagent_type: 'fork', description: 'Go on', prompt: 'go on' } }] })
  const agentLog = join(log.slice(0, -6), 'subagents', 'agent-fork.jsonl')
  const line = (row: object) => jsonl({ ...row, isSidechain: true, agentId: 'fork' })
  const calls = () => database().prepare('SELECT s.native_id AS id, count(*) AS n FROM calls c JOIN sessions s ON s.id = c.session_id GROUP BY 1 ORDER BY 1').all().map(({ id, n }) => `${id} ${n}`)
  // It begins with its session, goes on alone and goes on again when the message is one of an earlier turn.
  for (const [own, fork, expected] of [
    [jsonl(launch), line(launch) + line(ask(cwd)) + line(answer(cwd)), ['agent-fork 1', 'large 603', 'other 1']],
    ['', line(answer(cwd)), ['agent-fork 2', 'large 603', 'other 1']],
    [jsonl(ask(cwd), answer(cwd)), '', ['agent-fork 2', 'large 604', 'other 1']],
    ['', line(answer(cwd)), ['agent-fork 3', 'large 604', 'other 1']],
  ] as const) {
    restart()
    mkdirSync(dirname(agentLog), { recursive: true })
    appendFileSync(log, own)
    if (fork) appendFileSync(agentLog, fork)
    expect(await update()).toMatchObject({ pass: 'files' })
    expect(calls()).toEqual(expected)
  }
  await sameAsFullPass()
})

it.each([
  ['a message of an earlier turn comes once more', () => [answer(FOLDERS[0]!, {}, 'm5')]],
  ['a folder is new', () => [ask('/work/new'), answer('/work/new')]],
  ['a message comes once more after another one of its turn', () => [answer(FOLDERS[0]!, {}, 'm601')]],
  ['an earlier tool call gets its error', () => [{ type: 'user', sessionId: 'large', cwd: FOLDERS[0]!, timestamp: next(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-m5', is_error: true, content: 'failed' }] } }]],
])('reads the whole log when %s', async (_, lines) => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  session(300, 2, 2)
  await update()
  restart()
  appendFileSync(log, jsonl(...lines()))
  await update()
  expect(last().whole).toBe(true)
  await sameAsFullPass()
})

it('reads the whole log once when a turn went on after midnight since its days were added up', async () => {
  vi.spyOn(tail.longLog, 'calls', 'get').mockReturnValue(500)
  const last = reading()
  session(300, 2)
  vi.setSystemTime('2026-09-22T23:58:00Z')
  clock = Date.parse('2026-09-22T23:57:00Z')
  appendFileSync(log, jsonl(ask(FOLDERS[0]!), answer(FOLDERS[0]!)))
  await update()
  // It goes on after midnight and another turn follows on the same day.
  vi.setSystemTime('2026-09-23T00:10:00Z')
  clock = Date.parse('2026-09-23T00:01:00Z')
  for (const lines of [[answer(FOLDERS[0]!)], [ask(FOLDERS[0]!), answer(FOLDERS[0]!)]]) {
    restart()
    appendFileSync(log, jsonl(...lines))
    await update()
    expect(last().whole).toBe(false)
  }
  vi.setSystemTime('2026-09-24T09:00:00Z')
  clock = Date.parse('2026-09-24T08:59:00Z')
  for (const whole of [true, false]) {
    restart()
    appendFileSync(log, jsonl(answer(FOLDERS[0]!)))
    await update()
    expect(last().whole).toBe(whole)
  }
  await sameAsFullPass()
})
