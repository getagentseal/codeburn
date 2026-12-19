import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { readLease } from '../src/archive/one-writer.js'
import { HERMES_SESSION_LEDGER_FILENAME } from '../src/hermes-session-ledger.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'

// The notebook writer on tools other than Claude: synthetic Claude, Cursor Agent and Hermes logs only.

const file = archiveFixture()
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
})

const week = ['status', '--format', 'menubar-json', '--period', 'week', '--provider', 'all', '--no-timeline', '--no-optimize']
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const hermesHome = () => join(process.env.HOME!, '.hermes')
const tools = () => ({ HERMES_HOME: hermesHome(), CODEBURN_CURSOR_SYNC: '0' })
const only = () => ({ CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: '1', ...tools() })

function run(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } })
  children.push(child)
  return child
}

async function answer(args: string[], env: Record<string, string> = {}) {
  const child = run(args, env)
  let out = ''
  let err = ''
  child.stdout!.on('data', chunk => { out += chunk })
  child.stderr!.on('data', chunk => { err += chunk })
  const [code] = await once(child, 'exit')
  expect(code, err).toBe(0)
  return JSON.parse(out) as Record<string, unknown>
}

/// The old way, from its own stored sessions. Hermes keeps a ledger of what it observed when, which a fresh read cannot
/// know: `ledger` gives the old way the writer's.
function oldWay(ledger = false) {
  const cache = join(process.env.HOME!, `old-${Date.now()}`)
  if (ledger) {
    mkdirSync(cache, { recursive: true })
    copyFileSync(join(process.env.CODEBURN_CACHE_DIR!, HERMES_SESSION_LEDGER_FILENAME), join(cache, HERMES_SESSION_LEDGER_FILENAME))
  }
  return answer(week, { ...tools(), CODEBURN_ARCHIVE: 'off', CODEBURN_CACHE_DIR: cache })
}
const withoutAsOf = ({ asOf: _asOf, ...rest }: Record<string, unknown>) => rest

function traced(): Record<string, unknown>[] {
  const path = join(process.env.CODEBURN_CACHE_DIR!, 'logs', 'notebook-trace.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

async function until<T>(what: string, check: () => T | undefined | false, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

async function startWriter(env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--notebook-writer'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ...only(), ...env },
  })
  children.push(child)
  await until('the first writer step', () => traced().some(line => line.ev === 'writer.step' && line.pid === child.pid))
  return child
}

const CONVERSATION = '1031d227-0c67-4e17-8954-0b6e2b3322f0'
const transcript = () => join(process.env.HOME!, '.cursor', 'projects', 'proj', 'agent-transcripts', CONVERSATION, `${CONVERSATION}.jsonl`)
const cursorTurn = (n: number) => jsonl(
  { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\nquestion ${n}\n</user_query>` }] } },
  { role: 'assistant', message: { content: [{ type: 'text', text: `answer ${n} `.repeat(20) }] } },
)

function logs() {
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1r', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2r', 20, at(0, 0, 2))))
  mkdirSync(join(transcript(), '..'), { recursive: true })
  writeFileSync(transcript(), cursorTurn(0) + cursorTurn(1))
}

function hermesDb() {
  mkdirSync(join(hermesHome(), 'logs'), { recursive: true })
  const db = new DatabaseSync(join(hermesHome(), 'state.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, cwd TEXT, git_repo_root TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, cost_source TEXT,
      api_call_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, started_at REAL, ended_at REAL, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_calls TEXT, timestamp REAL NOT NULL)`)
  const started = Date.parse(at(1, 10)) / 1000
  for (let n = 0; n < 5; n++) {
    db.prepare(`INSERT INTO sessions (id, source, model, input_tokens, output_tokens, estimated_cost_usd, cost_status, cost_source, api_call_count, started_at)
      VALUES (?, 'cli', 'claude-opus-4-6', ?, ?, ?, 'estimated', 'official_docs_snapshot', 1, ?)`).run(`h${n}`, 1000 + n, 100 + n, 0.1 + n / 100, started)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(`h${n}`, 'user', `session ${n}`, started)
  }
  return db
}

/// When each step of `tool` began, from the step lines of the writer.
const toolSteps = (pid: number, tool: string, since: number) => traced()
  .filter(line => line.ev === 'step' && line.pid === pid && line.only === tool && Date.parse(String(line.t)) > since)
  .map(line => Date.parse(String(line.t)) - Number(line.ms))

it('steps a tool other than Claude at most every 15 s while its log moves every second, Claude at its own pace, and ends equal to a full recount', async () => {
  logs()
  const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000' })
  const started = Date.now()
  for (let n = 2; n < 36; n++) {
    appendFileSync(transcript(), cursorTurn(n))
    appendFileSync(file('a'), jsonl(prompt(`p${n}`, at(0, 0, 3)), reply(`r${n}`, 10 + n, at(0, 0, 4))))
    await sleep(1000)
  }
  const ended = Date.now()
  // The last turns are stepped within the gap.
  await until('the last turns stepped', () => toolSteps(writer.pid!, 'cursor-agent', ended).length > 0, 30_000)
  const steps = toolSteps(writer.pid!, 'cursor-agent', started)
  expect(steps.length).toBeGreaterThanOrEqual(2)
  for (let at = 1; at < steps.length; at++) expect(steps[at]! - steps[at - 1]!).toBeGreaterThanOrEqual(14_900)
  const claude = traced().filter(line => line.ev === 'writer.step' && line.pid === writer.pid && Date.parse(String(line.t)) > started
    && Date.parse(String(line.t)) <= ended && Array.isArray(line.scope) && line.scope.includes('claude'))
  expect(claude.length).toBeGreaterThanOrEqual(10)
  const old = rounded(await oldWay())
  expect(alignNumbers(old, rounded(withoutAsOf(await answer(week, only()))))).toEqual(old)
}, 300_000)

it('takes no step for a tool whose folder moved while the files its step reads did not, steps it once they move, and ends equal to a full recount', async () => {
  logs()
  const db = hermesDb()
  try {
    const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000', CODEBURN_NOTEBOOK_WRITER_TOOL_GAP_MS: '1' })
    const log = join(hermesHome(), 'logs', 'agent.log')
    // The first event steps the tool and notes what it read.
    appendFileSync(log, 'started\n')
    await until('a first Hermes step', () => toolSteps(writer.pid!, 'hermes', 0).length > 0, 20_000)
    await sleep(1500)
    const quiet = Date.now()
    for (let n = 0; n < 6; n++) {
      appendFileSync(log, `line ${n}\n`)
      await sleep(700)
    }
    await sleep(2000)
    expect(toolSteps(writer.pid!, 'hermes', quiet)).toEqual([])
    expect(traced().filter(line => line.ev === 'writer.skip' && line.pid === writer.pid && line.tool === 'hermes' && Date.parse(String(line.t)) > quiet).length).toBeGreaterThan(0)
    const moved = Date.now()
    db.prepare('UPDATE sessions SET input_tokens=input_tokens+500, output_tokens=output_tokens+50, api_call_count=api_call_count+1 WHERE id=?').run('h0')
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('h0', 'assistant', 'more', Date.now() / 1000)
    await until('a Hermes step after its database moved', () => toolSteps(writer.pid!, 'hermes', moved).length > 0, 20_000)
    const old = rounded(await oldWay(true))
    expect(alignNumbers(old, rounded(withoutAsOf(await answer(week, only()))))).toEqual(old)
  } finally {
    db.close()
  }
}, 300_000)

/// A serve helper as a surface runs one; `ask` resolves with the request's final frame.
async function serveHelper(env: Record<string, string>) {
  const helper = run(['serve'], env)
  let buffer = ''
  let ready = false
  const waiting = new Map<number, (frame: Record<string, unknown>) => void>()
  helper.stdout!.on('data', chunk => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      if (frame.ready) ready = true
      if ('ok' in frame) waiting.get(frame.id)?.(frame)
    }
  })
  await until('serve ready', () => ready)
  let id = 0
  const ask = (args: string[]) => new Promise<Record<string, unknown>>(resolve => {
    const at = ++id
    waiting.set(at, resolve)
    helper.stdin!.write(JSON.stringify({ id: at, args }) + '\n')
  })
  const close = async () => {
    helper.stdin!.end()
    await once(helper, 'exit')
  }
  return { ask, close }
}

const payload = (frame: Record<string, unknown>) => rounded(withoutAsOf(JSON.parse(String(frame.output))))

it('hands over to a fresh writer once a collection leaves it above the memory cap, and the next answer is equal', async () => {
  logs()
  const helper = await serveHelper({
    ...only(), CODEBURN_NOTEBOOK_WRITER: '1', CODEBURN_NOTEBOOK_WRITER_CHECK_MS: '500',
    CODEBURN_NOTEBOOK_WRITER_RSS_CAP_MB: '1', CODEBURN_NOTEBOOK_WRITER_RECYCLE_AFTER_MS: '3000',
  })
  try {
    const first = await until('a writer', () => { const lease = readLease(); return lease && traced().some(line => line.ev === 'writer.step' && line.pid === lease.pid) ? lease : undefined })
    const before = await helper.ask(week.slice())
    expect(before.asOf).toBeDefined()
    const recycled = await until('the recycle', () => traced().find(line => line.ev === 'writer' && line.state === 'recycle' && line.pid === first.pid), 30_000)
    expect(Number(recycled.rssMB)).toBeGreaterThan(1)
    await until('the next writer', () => { const lease = readLease(); return lease && lease.pid !== first.pid && traced().some(line => line.ev === 'writer.step' && line.pid === lease.pid) ? lease : undefined }, 20_000)
    expect(traced().find(line => line.ev === 'writer' && line.state === 'stop' && line.pid === first.pid)).toBeDefined()
    const after = await helper.ask(week.slice())
    expect(after.ok).toBe(true)
    expect(after.asOf).toBeDefined()
    expect(payload(after)).toEqual(payload(before))
  } finally {
    await helper.close()
  }
}, 180_000)

it('polls for marked days only while a commit left some', async () => {
  logs()
  const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000' })
  const started = Date.now()
  for (let n = 0; n < 4; n++) {
    const appended = Date.now()
    appendFileSync(file('a'), jsonl(prompt(`f${n}`, at(0, 0, 5)), reply(`g${n}`, 10 + n, at(0, 0, 6))))
    await until('the commit', () => traced().some(line => line.ev === 'writer.step' && line.pid === writer.pid && line.committed === true && Date.parse(String(line.t)) > appended), 20_000)
  }
  await sleep(1500)
  const lines = traced().filter(line => line.pid === writer.pid && Date.parse(String(line.t)) > started)
  // Each commit summed every day it marked.
  expect(lines.filter(line => line.ev === 'daySums').every(line => line.left === 0)).toBe(true)
  expect(lines.filter(line => line.ev === 'writer.fill')).toEqual([])
}, 180_000)

/// A Cursor Agent turn whose prompt carries its time, as current transcripts do.
const promptedTurn = (n: number) => jsonl(
  { role: 'user', message: { content: [{ type: 'text', text: `<timestamp>Friday, Dec 18, 2026, 9:${String(10 + n).padStart(2, '0')} AM (UTC+1)</timestamp>\n<user_query>\nstep ${n}\n</user_query>` }] } },
  { role: 'assistant', message: { content: [{ type: 'text', text: `done ${n} `.repeat(30) }, { type: 'tool_use', name: 'Read', input: { path: `/x/${n}.ts` } }] } },
)

it('reads only the bytes appended to a transcript that only grew, the whole file once it was rewritten, and ends equal to a full recount', async () => {
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1r', 30, at(3, 10))))
  mkdirSync(join(transcript(), '..'), { recursive: true })
  writeFileSync(transcript(), promptedTurn(0) + promptedTurn(1) + promptedTurn(2))
  const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000', CODEBURN_NOTEBOOK_WRITER_TOOL_GAP_MS: '1' })
  const appendedLines = (since: number) => traced().filter(line => line.ev === 'feed.append' && line.pid === writer.pid && Date.parse(String(line.t)) > since)
  for (const n of [3, 4]) {
    const since = Date.now()
    const turn = promptedTurn(n)
    appendFileSync(transcript(), turn)
    await until('the appended turn stepped', () => toolSteps(writer.pid!, 'cursor-agent', since).length > 0, 20_000)
    expect(appendedLines(since)).toMatchObject([{ provider: 'cursor-agent', bytes: Buffer.byteLength(turn), calls: 1 }])
  }
  const old = rounded(await oldWay())
  expect(alignNumbers(old, rounded(withoutAsOf(await answer(week, only()))))).toEqual(old)
  // Rewritten in place, larger: its first turns changed, so it is read whole.
  const rewritten = Date.now()
  writeFileSync(transcript(), promptedTurn(7) + promptedTurn(1) + promptedTurn(2) + promptedTurn(3) + promptedTurn(4) + promptedTurn(5))
  await until('the rewrite stepped', () => toolSteps(writer.pid!, 'cursor-agent', rewritten).length > 0, 20_000)
  expect(appendedLines(rewritten)).toEqual([])
  // The period's totals only: a transcript rewritten in place leaves its day in the notebook's daily history as it
  // was, read whole or not (as on the commit this branch starts from).
  const period = ({ current, periodTotals }: Record<string, unknown>) => ({ current, periodTotals })
  const recount = rounded(period(await oldWay())) as Record<string, unknown>
  expect(alignNumbers(recount, rounded(period(await answer(week, only()))))).toEqual(recount)
  expect(recount).not.toEqual(rounded(period(old as Record<string, unknown>)))
}, 300_000)

it('reads again only the Hermes sessions whose rows moved when their shared database did, and ends equal to a full recount', async () => {
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1r', 30, at(3, 10))))
  const db = hermesDb()
  try {
    const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000', CODEBURN_NOTEBOOK_WRITER_TOOL_GAP_MS: '1' })
    for (const id of ['h0', 'h3']) {
      const moved = Date.now()
      db.prepare('UPDATE sessions SET input_tokens=input_tokens+500, output_tokens=output_tokens+50, api_call_count=api_call_count+1 WHERE id=?').run(id)
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(id, 'assistant', 'more', Date.now() / 1000)
      await until('a Hermes step after its database moved', () => toolSteps(writer.pid!, 'hermes', moved).length > 0, 20_000)
      expect(traced().filter(line => line.ev === 'feed.unmoved' && line.pid === writer.pid && Date.parse(String(line.t)) > moved))
        .toMatchObject([{ provider: 'hermes', kept: 4, read: 1 }])
    }
    const old = rounded(await oldWay(true))
    expect(alignNumbers(old, rounded(withoutAsOf(await answer(week, only()))))).toEqual(old)
  } finally {
    db.close()
  }
}, 300_000)
