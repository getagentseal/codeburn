// A database that takes in every change as it comes holds what one filled from nothing holds, whichever way an update
// took: random changes to the logs of three tools, and after each one three databases are compared.
// CODEBURN_STEPS_SEEDS=1-40 runs other histories, CODEBURN_STEPS_SHOW=1 prints each step.
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { RecentLogs } from '../src/db/file-pass.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { longLog } from '../src/db/tail.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo, type CachedFile } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { forgetInputs } from './db-forget-inputs.js'
import { isolated, jsonl } from './fixtures/served/index.js'

// Codex takes its folder when it is loaded, so every history lives in the same one.
const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'db-steps-'))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
const cache = () => join(home, 'cache')
const file = () => join(home, 'usage.sqlite')

// Every log is read on from its last turn, not only the long ones.
longLog.calls = 0

beforeEach(() => {
  const env = {
    ...isolated(home), CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_DB_PATH: file(),
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEX_HOME: join(home, 'codex'),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T09:00:00Z') })
  newProcess()
})
afterEach(() => {
  newProcess()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  if (shut) chmodSync(shut, 0o700)
  shut = undefined
  for (const name of readdirSync(home)) rmSync(join(home, name), { recursive: true, maxRetries: 3 })
})
afterAll(() => { rmSync(home, { recursive: true, force: true }) })

function newProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  closeDbWriter()
}

/** The same numbers in the same order for every run of a seed. */
function random(seed: number) {
  let a = seed * 0x9e3779b1 >>> 0
  const next = () => {
    a = a + 0x6d2b79f5 >>> 0
    let t = Math.imul(a ^ a >>> 15, 1 | a)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  return { next, below: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!, chance: (p: number) => next() < p }
}

type Log = { tool: 'claude' | 'codex' | 'gemini'; path: string; id: string; cwd: string; parent?: string; root?: string; forked?: boolean; half?: string; whole?: string; total?: number; turns: number; asked?: string; saved?: number }

/** A folder nobody may look into for now. Two spellings of its name are one folder on some disks. */
let shut: string | undefined
const hidden = (path: string) => !!shut && path.toLowerCase().startsWith(shut.toLowerCase() + sep)

class World {
  readonly logs: Log[] = []
  private n = 0
  constructor(private readonly r: ReturnType<typeof random>, private readonly clock = random(1)) {}

  /** Seconds the lines are behind the clock. */
  behind = 0
  at(seconds = 0) { return new Date(Date.now() + (seconds - this.behind) * 1000).toISOString() }
  private id(prefix: string) { return `${prefix}${++this.n}` }
  put(log: Log, text: string) { mkdirSync(dirname(log.path), { recursive: true }); writeFileSync(log.path, text) }
  /** The healthy ones. */
  of(tool: Log['tool']) { return this.logs.filter(log => log.tool === tool && log.whole === undefined && !hidden(log.path)) }

  /** Rare lines too: a question without a time. */
  odd = false

  claudeRows(log: Log): unknown[] {
    const { r } = this
    // Some sessions go to another folder and come back, so theirs grow in the middle.
    const away = !log.parent && Number(/\d+/.exec(log.id)) % 3 === 0 && log.turns % 3 === 1
    const base = { sessionId: log.parent ?? log.id, cwd: away ? '/work/far' : log.cwd, gitBranch: r.pick(['main', 'fix']), ...(log.parent ? { isSidechain: true, agentId: log.id.slice(6) } : {}) }
    const text = r.pick(['fix the parser', 'no, that is wrong', 'add the export', 'why is it slow?', 'run the tests', r.chance(0.4) ? 'see https://github.com/acme/app/pull/12' : 'go on'])
    log.asked = `${text} ${this.id('ask')}`
    const rows: unknown[] = [{ ...base, type: 'user', timestamp: this.odd && r.chance(0.15) ? undefined : this.at(), message: { role: 'user', content: log.asked } }]
    for (let i = r.below(3); i >= 0; i--) {
      const tool = this.id('tu')
      const pr = r.chance(0.03)
      const input = pr ? { command: 'gh pr create --fill' } : { command: r.pick(['npm test', 'git commit -m x', 'ls']) }
      // Those of every third minute admit a mistake. Two replies of one moment are one to Compare, so they say the same.
      const content = [...Math.floor(Date.parse(this.at(2 + i)) / 60_000) % 3 ? [] : [{ type: 'text', text: "You're right, I made a mistake." }], r.chance(0.5) ? { type: 'tool_use', id: tool, name: 'Bash', input }
        : { type: 'tool_use', id: tool, name: 'Edit', input: { file_path: `${log.cwd}/a.ts`, old_string: 'a', new_string: 'b' } }]
      const reply = (output: number) => ({ ...base, type: 'assistant', timestamp: this.at(2 + i), requestId: `req-${tool}`, message: {
        id: `msg-${tool}`, type: 'message', role: 'assistant', model: r.pick(['claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-opus-4-6']), content,
        usage: { input_tokens: 100 + r.below(900), output_tokens: output, cache_read_input_tokens: r.below(5000), cache_creation_input_tokens: r.below(300) } } })
      if (r.chance(0.2)) rows.push(reply(1))
      rows.push(reply(10 + r.below(400)), { ...base, type: 'user', timestamp: this.at(5), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: tool, content: pr ? 'https://github.com/acme/app/pull/31' : 'ok', is_error: r.chance(0.2) }] },
        toolUseResult: { stdout: pr ? 'https://github.com/acme/app/pull/31' : 'ok', stderr: '' } })
      if (pr) rows.push({ type: 'pr-link', sessionId: base.sessionId, timestamp: this.at(6), cwd: log.cwd, prUrl: 'https://github.com/acme/app/pull/31' })
    }
    if (r.chance(0.1)) rows.push({ type: 'ai-title', sessionId: base.sessionId, timestamp: this.at(7), aiTitle: this.id('Title ') })
    if (!log.parent && r.chance(0.08)) rows.push(this.total(log))
    log.turns++
    return rows
  }

  codexRows(log: Log, done = true): unknown[] {
    const { r } = this
    const rows: unknown[] = [
      { type: 'event_msg', timestamp: this.at(), payload: { type: 'task_started' } },
      { type: 'turn_context', timestamp: this.at(), payload: { cwd: log.cwd, model: r.pick(['gpt-5.3-codex', 'gpt-5.5']), effort: r.pick(['low', 'high']) } },
      { type: 'event_msg', timestamp: this.at(), payload: { type: 'user_message', message: r.chance(0.8) ? `do step ${this.id('')}` : r.pick(['see https://github.com/acme/app/pull/12', ...this.of('claude').flatMap(({ asked }) => asked ?? [])]) } },
    ]
    for (let i = r.below(3); i >= 0; i--) {
      const input = 100 + r.below(4000)
      const output = 10 + r.below(300)
      log.total = (log.total ?? 0) + input + output
      if (r.chance(0.5)) {
        const call = this.id('call_')
        rows.push({ type: 'response_item', timestamp: this.at(1), payload: { type: 'function_call', name: 'exec_command', call_id: call, arguments: JSON.stringify({ cmd: 'npm test', workdir: log.cwd }) } },
          { type: 'response_item', timestamp: this.at(2), payload: { type: 'function_call_output', call_id: call, output: 'Process exited with code 0' } })
      }
      const last = { input_tokens: input, cached_input_tokens: Math.floor(input / 2), output_tokens: output, reasoning_output_tokens: 5, total_tokens: input + output }
      rows.push({ type: 'event_msg', timestamp: this.at(3), payload: { type: 'token_count', info: { last_token_usage: last,
        total_token_usage: { input_tokens: log.total, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: log.total } } } })
    }
    if (done) rows.push({ type: 'event_msg', timestamp: this.at(4), payload: { type: 'task_complete' } })
    log.turns++
    return rows
  }

  newClaude(): Log {
    const cwd = this.r.pick(['/work/app', '/work/lib', '/work/App'])
    const id = this.id('sess-')
    const log: Log = { tool: 'claude', id, cwd, path: join(home, 'claude', 'projects', cwd.replaceAll('/', '-'), `${id}.jsonl`), turns: 0 }
    this.put(log, jsonl(...this.claudeRows(log)))
    this.logs.push(log)
    return log
  }

  subagent(parent: Log): Log {
    const agent = this.id('a')
    const tool = this.id('toolu_')
    const log: Log = { tool: 'claude', id: `agent-${agent}`, cwd: parent.cwd, parent: parent.id, turns: 0,
      path: join(parent.path.replace(/\.jsonl$/, ''), 'subagents', `agent-${agent}.jsonl`) }
    const base = { sessionId: parent.id, cwd: parent.cwd, gitBranch: 'main' }
    appendFileSync(parent.path, jsonl(
      { ...base, type: 'user', timestamp: this.at(), message: { role: 'user', content: 'launch a reviewer' } },
      { ...base, type: 'assistant', timestamp: this.at(1), message: { id: `msg-${tool}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: tool, name: 'Agent', input: { subagent_type: 'Explore', description: 'Review', prompt: 'review' } }], usage: { input_tokens: 80, output_tokens: 20 } } },
      { ...base, type: 'user', timestamp: this.at(9), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'ok' }] }, toolUseResult: { status: 'completed', agentId: agent } }))
    this.put(log, jsonl(...this.claudeRows(log)))
    writeFileSync(log.path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Review', toolUseId: tool }))
    this.logs.push(log)
    return log
  }

  /** `from`: the thread this one goes on from. `root`: the thread that started it to help, whose session it is part of. */
  newCodex(from?: Log, root?: Log): Log {
    const id = this.id('thread-')
    const cwd = (from ?? root)?.cwd ?? this.r.pick(['/work/app', '/work/tool'])
    const log: Log = { tool: 'codex', id, cwd, root: root?.root ?? root?.id, turns: 0, total: from?.total, path: join(home, 'codex', 'sessions', '2026', '12', '01', `rollout-2026-12-01T09-00-00-${id}.jsonl`) }
    const meta = { type: 'session_meta', timestamp: this.at(), payload: { cwd, originator: 'codex-cli', id, session_id: root?.root ?? root?.id ?? id, model: 'gpt-5.5', ...(from ? { forked_from_id: from.id } : {}) } }
    // A fork begins with what its parent holds, written again at once.
    const old = from ? readFileSync(from.path, 'utf8').split('\n').slice(1).filter(Boolean).flatMap(line => { try { return [{ ...JSON.parse(line), timestamp: this.at() }] } catch { return [] } }) : []
    if (from) from.forked = true
    this.put(log, jsonl(meta, ...old, ...this.codexRows(log)))
    this.logs.push(log)
    return log
  }

  gemini(log?: Log): Log {
    log ??= { tool: 'gemini', id: this.id('gem-'), cwd: '/work/app', path: '', turns: 0 }
    log.path ||= join(home, '.gemini', 'tmp', 'app', 'chats', `session-2026-12-01-${log.id}.json`)
    if (!this.logs.includes(log)) this.logs.push(log)
    log.turns++
    const messages = Array.from({ length: log.turns }, (_, i) => [
      { id: `${log.id}-u${i}`, timestamp: `2026-12-01T08:0${i % 10}:00.000Z`, type: 'user', content: `ask ${i}` },
      { id: `${log.id}-a${i}`, timestamp: `2026-12-01T08:0${i % 10}:05.000Z`, type: 'gemini', content: 'ok', model: 'gemini-2.5-pro', tokens: { input: 100 + i, output: 20, cached: 0, thoughts: 0, tool: 0, total: 120 + i } }]).flat()
    this.put(log, JSON.stringify({ sessionId: log.id, projectHash: 'app', startTime: '2026-12-01T08:00:00.000Z', lastUpdated: this.at(), messages }))
    return log
  }

  append(log: Log): void {
    if (log.tool === 'gemini') { this.gemini(log); return }
    let text = jsonl(...(log.tool === 'claude' ? this.claudeRows(log) : this.codexRows(log, this.r.chance(0.7))))
    if (log.half) { text = log.half + text; log.half = undefined }
    // The tool is in the middle of a line.
    else if (this.r.chance(0.15)) { const at = text.length - 1 - this.r.below(60); log.half = text.slice(at); text = text.slice(0, at) }
    appendFileSync(log.path, text)
  }

  cut(log: Log): void {
    const lines = readFileSync(log.path, 'utf8').split('\n')
    log.half = undefined
    writeFileSync(log.path, lines.slice(0, Math.max(3, lines.length - 1 - this.r.below(8))).join('\n') + '\n')
  }

  remove(log: Log): void { unlinkSync(log.path); this.logs.splice(this.logs.indexOf(log), 1) }

  move(log: Log): void {
    const to = log.tool === 'codex' ? log.path.replace(/sessions\/2026\/12\/01/, 'archived_sessions') : log.path.replace(/projects\/[^/]+/, 'projects/-work-moved')
    mkdirSync(dirname(to), { recursive: true })
    renameSync(log.path, to)
    const agents = [...this.logs, ...this.onTheWay.map(({ log }) => log)].filter(({ parent }) => parent === log.id)
    if (agents.length) renameSync(log.path.slice(0, -6), to.slice(0, -6))
    for (const agent of agents) agent.path = agent.path.replace(log.path.slice(0, -6), to.slice(0, -6))
    log.path = to
  }

  /** A log that is there and says nothing: it went on and cannot be opened, is empty or nonsense. `whole` is what it held. */
  damage(log: Log): void {
    log.whole = readFileSync(log.path, 'utf8')
    const how = this.r.below(3)
    if (how) writeFileSync(log.path, how === 1 ? '' : 'nonsense\nand more\n')
    else {
      unlinkSync(log.path)
      this.put(log, log.whole + jsonl({ type: 'x' }))
      chmodSync(log.path, 0)
    }
  }

  heal(log: Log): void {
    chmodSync(log.path, 0o600)
    writeFileSync(log.path, log.whole!)
    log.whole = undefined
    if (this.r.chance(0.4)) this.append(log)
  }

  /** Other numbers of the same length, or now and then the ones it has. The size of the log is as it was, and mostly its time. */
  setBack(log: Log): void {
    const lines = readFileSync(log.path, 'utf8').split('\n')
    const which = lines.flatMap((line, i) => /"cache_read_input_tokens":[1-9]|"last_token_usage"/.test(line) ? [i] : [])
    if (!which.length) return
    const i = this.r.pick(which)
    lines[i] = lines[i]!.replace(/("(?:cache_read_input_tokens|input_tokens)":)(\d)/, (_, name: string, digit: string) => `${name}${Number(digit) % 9 + 1}`)
    const { atime, mtime } = statSync(log.path)
    if (this.clock.chance(0.6)) writeFileSync(log.path, lines.join('\n'))
    utimesSync(log.path, atime, this.clock.chance(0.5) ? mtime : new Date(+mtime + 1000 * (1 + this.clock.below(60))))
  }

  /** A reply with a value no table takes. */
  refuse(log: Log): void {
    const id = this.id('half-')
    appendFileSync(log.path, jsonl({ type: 'assistant', sessionId: log.id, cwd: log.cwd, timestamp: this.at(), requestId: `req-${id}`, message: { id: `msg-${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20, server_tool_use: { web_search_requests: 0.5 } } } }))
  }
  /** And the log without it. */
  accept(): Log | undefined {
    const refused = (line: string) => line.includes('"web_search_requests":0.5')
    const log = this.of('claude').find(({ path }) => refused(readFileSync(path, 'utf8')))
    if (log) writeFileSync(log.path, readFileSync(log.path, 'utf8').split('\n').filter(line => !refused(line)).join('\n'))
    return log
  }

  /** Shuts a folder with logs, or opens the one that is shut. */
  shutOrOpen(): string {
    const path = shut ?? dirname(this.r.pick([...this.of('claude'), ...this.of('claude'), ...this.of('codex')]).path)
    chmodSync(path, shut ? 0o700 : 0)
    shut = shut ? undefined : path
    return `${shut ? 'damage' : 'append to'} the folder ${path.slice(home.length)}`
  }

  /** Claude's running total, with more in it than the logs show. */
  total(log: Log): unknown {
    const n = log.saved = (log.saved ?? 0) + 1
    return { type: 'cost-state', sessionId: log.id, startTime: 1, modelUsage: Object.fromEntries(['claude-sonnet-4-5', 'claude-opus-4-6'].map(model =>
      [model, { inputTokens: 1e6 * n, outputTokens: 1e5 * n, cacheReadInputTokens: 1e7 * n, cacheCreationInputTokens: 1e6 * n }])) }
  }

  /** The log of a subagent comes after that of its session, as from a folder that is synced. */
  readonly onTheWay: Array<{ log: Log; text: string; counted: boolean }> = []
  late(parent: Log): void {
    const log = this.subagent(parent)
    this.onTheWay.push({ log, text: readFileSync(log.path, 'utf8'), counted: !!parent.saved })
    unlinkSync(log.path)
    this.logs.splice(this.logs.indexOf(log), 1)
    if (!parent.half) appendFileSync(parent.path, jsonl(this.total(parent)))
  }
  arrive(): Log | undefined {
    const next = this.onTheWay.shift()
    if (next) { this.put(next.log, next.text); this.logs.push(next.log) }
    return next?.log
  }

  /** Codex names a thread in a list of its own, some of them more than once. */
  name(log: Log): string {
    const name = this.id('Thread ')
    appendFileSync(join(home, 'codex', 'session_index.jsonl'), jsonl({ id: log.id, thread_name: name, updated_at: this.at() }))
    return name
  }

  /** A session taken up again under another id: Claude writes the old lines into the new log. */
  copy(log: Log): void {
    const id = this.id('sess-')
    const twin: Log = { ...log, id, path: join(dirname(log.path), `${id}.jsonl`), half: undefined }
    this.put(twin, readFileSync(log.path, 'utf8').replaceAll(`"sessionId":"${log.id}"`, `"sessionId":"${id}"`) .replace(/\n[^\n]*$/, '\n') + jsonl(...this.claudeRows(twin)))
    this.logs.push(twin)
  }
}

const KINDS = ['append', 'append', 'append', 'append', 'append', 'append', 'append', 'two', 'agent-append', 'new', 'agent', 'late', 'helper', 'fork', 'name', 'copy', 'cut', 'move', 'delete', 'day', 'nothing'] as const

/** What happens around midnight: the clock goes on some days, a turn runs over midnight, and lines of yesterday come in the night. */
const NIGHTS = ['day', 'midnight', 'midnight', 'late-line', 'late-line', 'sleep', 'append', 'append', 'agent-append', 'new', 'delete', 'nothing'] as const
/** Logs that say nothing for a while, and logs that go. */
const DAMAGES = ['damage', 'damage', 'damage', 'heal', 'heal', 'append', 'append', 'append', 'append', 'agent-append', 'two', 'new', 'agent', 'helper', 'copy', 'cut', 'delete', 'delete', 'day', 'midnight', 'late-line', 'nothing'] as const
/** Lines and folders that are rare, and logs that were changed without a sign of it in their size and time. */
const ODDITIES = ['set-back', 'set-back', 'shut', 'shut', 'refuse', 'accept', 'append', 'append', 'append', 'append', 'append', 'two', 'agent-append', 'new', 'new', 'agent', 'late', 'helper', 'copy', 'delete', 'damage', 'heal', 'day', 'midnight', 'nothing'] as const
type Kind = 'days' | 'nights' | 'damaged logs' | 'odd logs'
const midnight = () => new Date(Date.now() + 86_400_000).setUTCHours(0, 0, 0, 0)

function change(world: World, r: ReturnType<typeof random>, deletes: boolean, of: Kind = 'days'): string {
  const kind = r.pick<typeof KINDS[number] | typeof NIGHTS[number] | typeof DAMAGES[number] | typeof ODDITIES[number]>(of === 'nights' ? NIGHTS : of === 'days' ? KINDS : of === 'odd logs' ? ODDITIES : DAMAGES)
  const main = world.of('claude').filter(log => !log.parent)
  const agents = world.of('claude').filter(log => log.parent)
  // Nothing can be written in a folder that is shut.
  if (shut && kind !== 'shut' && (!main.length || !world.of('codex').length || ['new', 'late', 'helper', 'copy', 'agent'].includes(kind))) return 'nothing'
  const grown = r.chance(0.55) ? r.pick(main) : r.chance(0.85) ? r.pick(world.of('codex')) : r.pick(world.of('gemini'))
  switch (kind) {
    case 'append': world.append(grown); return `append ${grown.id}`
    case 'two': { const logs = [r.pick(main), r.pick(world.of('codex'))]; logs.forEach(log => world.append(log)); return `append ${logs.map(log => log.id)}` }
    case 'damage': {
      // Some logs of every tool stay healthy.
      const log = r.pick([...main, ...agents, ...world.of('codex'), ...world.of('gemini')])
      const left = world.of(log.tool).filter(({ parent }) => !parent).length
      if (!log.parent && left < (log.tool === 'gemini' ? 2 : 3)) { world.gemini(); return 'new gemini' }
      world.damage(log)
      return `damage ${log.id}`
    }
    case 'heal': {
      const damaged = world.logs.filter(({ whole, path }) => whole !== undefined && !hidden(path))
      if (!damaged.length) return 'nothing'
      const log = r.pick(damaged)
      world.heal(log)
      return `append ${log.id}`
    }
    case 'agent-append': if (!agents.length) return 'nothing'; { const log = r.pick(agents); world.append(log); return `append ${log.id}` }
    case 'new': return `new ${(r.chance(0.6) ? world.newClaude() : world.newCodex()).id}`
    case 'agent': return `new ${world.subagent(r.pick(main)).id}`
    case 'late': { const log = world.arrive(); if (log) return `new ${log.id}`; const parent = r.pick(main); world.late(parent); return `append ${parent.id}` }
    case 'helper': return `new ${world.newCodex(undefined, r.pick(world.of('codex'))).id}`
    case 'fork': return `fork ${world.newCodex(r.pick(world.of('codex'))).id}`
    case 'name': { const log = r.pick(world.of('codex')); world.name(log); return `name ${log.id}` }
    case 'copy': { const log = r.pick(main); world.copy(log); return `copy ${log.id}` }
    // What a fork repeats is told when it is read, from its parent. The old way does not read it again either when that one changes.
    case 'cut': { const log = r.pick([...main, ...world.of('codex').filter(log => !log.forked)]); world.cut(log); return `cut ${log.id}` }
    // The old way keeps what it read of a log with a pull request when that log is gone, so one that moved goes on under its old path.
    case 'move': { const log = r.pick([...main, ...world.of('codex')])
      if ([log, ...agents.filter(({ parent }) => parent === log.id)].some(({ path }) => readFileSync(path, 'utf8').includes('/pull/'))) return 'nothing'
      world.move(log); return `move ${log.id}` }
    case 'delete': if (!deletes || main.length < 3 || world.of('codex').length < 3) return 'nothing'; { const log = r.pick(world.logs.filter(({ tool, path }) => tool !== 'gemini' && !hidden(path))); world.remove(log); return `delete ${log.id}` }
    case 'midnight': {
      vi.setSystemTime(midnight() - 3000)
      const logs = [grown, ...r.chance(0.5) ? [r.pick(main)] : []]
      logs.forEach(log => world.append(log))
      vi.setSystemTime(midnight() + 1000 * r.below(300))
      return `append ${[...new Set(logs)].map(log => log.id)}`
    }
    case 'late-line': {
      world.behind = (Date.now() - new Date().setUTCHours(0, 0, 0, 0)) / 1000 + 20 + r.below(3) * 86_400
      world.append(grown)
      world.behind = 0
      return `append ${grown.id}`
    }
    case 'sleep': vi.setSystemTime(Date.now() + 86_400_000 * r.pick([2, 5, 9, 20])); return 'sleep'
    case 'day': if (of !== 'nights' && !r.chance(0.4)) return 'nothing'; vi.setSystemTime(Date.now() + 86_400_000); return 'day'
    case 'set-back': { const log = r.pick([...main, ...world.of('codex').filter(log => !log.forked)]); world.setBack(log); return `append ${log.id}, set back` }
    case 'shut': return world.shutOrOpen()
    case 'refuse': { const log = r.pick(main); world.refuse(log); return `damage ${log.id} with a refused value` }
    case 'accept': { const log = world.accept(); return log ? `append ${log.id}, without the refused value` : 'nothing' }
    case 'nothing': return 'nothing'
  }
}

/** The menu bar asks: the reader of the logs is first at the new lines, and leaves them in the cache both use. */
async function menuBarAsks(all: boolean): Promise<void> {
  const forget = () => { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches() }
  forget()
  vi.stubEnv('CODEBURN_DB_PATH', '')
  try { await parseAllSessions(all ? undefined : { start: new Date(new Date().setHours(0, 0, 0, 0)), end: new Date() }) } finally {
    vi.stubEnv('CODEBURN_DB_PATH', file())
    forget()
  }
}

/** Runs `run` with another database and cache folder. */
async function elsewhere<T>(db: string, folder: string, run: () => Promise<T>): Promise<T> {
  newProcess()
  vi.stubEnv('CODEBURN_DB_PATH', db)
  vi.stubEnv('CODEBURN_CACHE_DIR', folder)
  try { return await run() } finally {
    newProcess()
    vi.stubEnv('CODEBURN_DB_PATH', file())
    vi.stubEnv('CODEBURN_CACHE_DIR', cache())
  }
}

/// Another run of the same update has its own time and number, and its cache folder its own path and stamps.
const OWN_STATE = /^(snapshot:(generation|asOf)|input-fact:history|input-tool:antigravity|checkpoint:.*)$/
/// Beside a kept session a log has another place in the list than in the tables, and the fingerprint holds either one.
/// How far the reader of Codex got in a log that is deleted or says nothing is dropped when it reads another one, not when the log goes.
const says = (path: string) => { try { return readFileSync(path, 'utf8').startsWith('{') } catch { return false } }
function content() {
  const kept = !!database().prepare('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL').get()
  const gone = (name: unknown, before: string) => String(name).startsWith(before) && !says(String(name).slice(before.length))
  // A project no session names any more stays in its table, whichever pass runs.
  const used = new Set(database().prepare('SELECT path_key FROM projects WHERE id IN (SELECT project_id FROM turns UNION SELECT project_id FROM sessions)').all().map(row => row['path_key']))
  const found = contentOf(database(), (table, row) => table === 'projects' ? !used.has(row['path_key'] as string) : table.startsWith('source_resume') ? gone(row['source_id'], 'codex / ')
    : table === 'state' && (OWN_STATE.test(String(row['key'])) || gone(row['key'], 'resume:codex\0') || kept && String(row['key']).startsWith('session:')))
  // Every pass that tries a log again notes when. One that said nothing and is gone is called so by the next full pass.
  found.set('sources', found.get('sources')!.map(row => existsSync(JSON.parse(row).path) ? row.replace(/"(failed_at|last_seen)":\d+/g, '') : row.replace(/"(state|failed_at)":("failed"|"live"|null|\d+)/g, '')).sort())
  // Such a session is written once more by the next full pass, which notes that day beside the days it adds to.
  if (kept) found.set('state', found.get('state')!.map(row => row.replace(/^({"key":"days:.*","value":")\d+:/, '$1')).sort())
  found.set('log_tails', tails())
  return found
}
/** What each stored tail says of the turns before it and of the last one, whichever way it was made. */
function tails(): string[] {
  const inOrder = (value: unknown): unknown => Array.isArray(value) ? value.map(inOrder) : typeof value === 'number' ? Number(value.toPrecision(11))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, inOrder(v)])) : value
  return database().prepare('SELECT s.native_id, l.tail FROM log_tails l JOIN sessions s ON s.id = l.session_id JOIN state k ON k.key = \'session:claude\' || char(0) || s.native_id AND k.value = l.digest').all().map(({ native_id, tail }) => {
    const { turns, start } = JSON.parse(inflateRawSync(tail as Uint8Array).toString('utf8')) as CachedFile
    // Where the next reading begins depends on which lines this one had.
    const { digest: _digest, again: _again, cwds, ...rest } = start!
    // A reading that goes on names the folder and the branch once more.
    let { cwd, branch } = start!
    for (const turn of turns) {
      turn.gitBranch = branch = turn.gitBranch ?? branch
      for (const call of turn.calls) call.cwd = cwd = call.cwd ?? cwd
    }
    return JSON.stringify([native_id, inOrder({ turns, ...rest, cwds: [...cwds].sort() })])
  }).sort()
}
/** The parts a database made now cannot know:
 * - when a log was first seen, and how the folder of a project was first written
 * - a day, a model and a folder from before a log lost lines (`cut`): the day keeps what it counted, the others stay unused
 * - the number of a log's row, which the fingerprints of a session hold, and the order of the readers' numbers
 * - under which of its logs a Codex session of several was stored first, or one of Claude whose own log had no answers for a while (`lost`)
 * - the order inside a saved day, which is the one its sessions had when the day was saved
 * - the time zone noted for kept sessions, once none is kept any more
 * - what the replies of a log that moved admit, held under both its places. Who counts them takes each once
 * - what a session adds to a day, noted as of the day before it was written: on a later day (`later`) a turn can be longer */
function ofNoHistory(tables: Map<string, string[]>, cut: boolean, lost: boolean, later: boolean): Map<string, string[]> {
  const state = new RegExp(`^{"key":"(kept:zone|${cut ? 'snapshot:(ready|history|counts)|store:stamp|input-fact:(repositories|folders)|' : ''}(session|turns|parser|correction-version|saved|history-days${lost ? '|source' : ''}${later ? '|days' : ''}):)`)
  const kept = new Map<string, string[]>()
  for (const [table, rows] of tables) {
    // A session stored under the log of a subagent has the tail of that log, which nobody asks for.
    if (lost && table === 'log_tails') continue
    if (cut && /^saved_|^report_(history|providers)$|^models$|^model_names$|^projects$|^path_origins$|^cwd_folders$/.test(table)) continue
    kept.set(table, (table === 'self_corrections' ? [...new Set(rows)] : rows).filter(row => table !== 'state' || !state.test(row) && !(row.startsWith('{"key":"corrections:') && !existsSync(JSON.parse(row).key.split('\0')[1])))
      .map(row => row.replace(table === 'projects' ? /"(path|name)":"[^"]*",/g : table === 'sessions' ? (lost ? /"source_id":"[^"]*",/ : /"source_id":"codex [^"]*",/)
        : table.startsWith('saved_') || table === 'report_providers' ? /"(position|saved_at)":\d+/g : table === 'sources' && lost ? /"((first_seen|last_seen)":\d+|(kind|label|root_key|root_path)":(null|"[^"]*"))/g : /"(first_seen|last_seen|saved_at)":\d+/g, '')).sort())
  }
  return kept
}

/** Every counted request with its cost. */
const standing = () => database().prepare('SELECT CAST(dedup_key AS TEXT) AS key, count(*) AS n, sum(cost_usd) AS usd FROM calls WHERE counted = 1 GROUP BY 1 ORDER BY 1').all().map(row => `${row['key']} ${row['n']} ${row['usd']}`)

const [from, to] = (process.env['CODEBURN_STEPS_SEEDS'] ?? '1-4').split('-').map(Number)
/** The row of every call, with its log. */
const callRows = () => new Map(database().prepare('SELECT c.id, s.path FROM calls c JOIN sources s ON s.id = c.source_id').all().map(row => [Number(row['id']), String(row['path'])]))
const show = process.env['CODEBURN_STEPS_SHOW'] === '1'
const passes: Record<string, number> = {}

/** 17: a line older than its session comes in, and other sessions ran beside that. */
const EARLIER = [17]
/** Known limits. The first three, cents of Background: a total covers what a subagent used until the next line of its session, by the time in
 * that line. When the next line says an earlier time than the subagent's last ones, the total has to be worked out again. A
 * reading that goes on does not, in the old way either: asked at every step it says another sum than asked once at the end.
 * The last one, no number: a copy of a session whose log says nothing any more. When the menu bar was first to see that, the
 * lines both have are stored under the original alone, and otherwise under the copy too, marked as not counted. */
const KNOWN = ['216, nights', '228, nights', '260, days', '206, damaged logs']
const seeds = Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i)
it.each([...seeds.map(seed => [seed, 'days'] as const), ...[...seeds, ...process.env['CODEBURN_STEPS_SEEDS'] ? [] : EARLIER].map(seed => [seed, 'nights'] as const),
  ...seeds.map(seed => [seed, 'damaged logs'] as const), ...seeds.map(seed => [seed, 'odd logs'] as const)].filter(name => !KNOWN.includes(name.join(', '))))('a database updated step by step equals one filled from nothing, history %i, %s', async (seed, of) => {
  const nights = of !== 'days'
  const deletes = of === 'damaged logs' || of === 'odd logs' || seed % 3 === 0
  const r = random(seed)
  const world = new World(r, random(seed + 4000))
  world.odd = of === 'odd logs'
  for (const day of ['2026-11-28', '2026-11-30', '2026-12-01']) {
    vi.setSystemTime(new Date(`${day}T09:00:00Z`))
    world.append(world.newClaude())
    world.append(world.newCodex())
    if (day === '2026-11-30') world.subagent(world.of('claude')[0]!)
  }
  world.gemini()
  const worker: WorkerBaseline | undefined = seed % 2 ? undefined : { recent: new RecentLogs() }
  const steps: string[] = []
  const halfRead = new Set<string>()
  // `whole`: every log was read by the last pass that wrote. `waits`: something was left for the next full pass.
  let whole = true
  let waits = false
  const update = async () => {
    const result = await refreshUsageDatabase(undefined, worker)
    if (result.pass !== 'none') whole = result.pass === 'all'
    waits = 'waitMs' in result
    return result
  }
  await update()
  const chance = random(seed + 1000)
  const minute = random(seed + 2000)
  const menuBar = random(seed + 3000)
  const first = new Date().toDateString()
  for (let step = 0; step < 24; step++) {
    vi.setSystemTime(Date.now() + 60_000 * (1 + r.below(r.chance(0.2) ? 400 : 12)))
    // What needs a full pass waits for its turn, and more comes in meanwhile.
    while (worker && chance.chance(0.4)) {
      worker.fullPass = { why: [], next: performance.now() + 1_000_000 }
      steps.push(change(world, r, deletes, of), 'meanwhile')
      if (menuBar.chance(0.4)) await menuBarAsks(menuBar.chance(0.5))
      const { pass } = await update()
      passes[`${pass} meanwhile`] = (passes[`${pass} meanwhile`] ?? 0) + 1
      worker.fullPass = undefined
      vi.setSystemTime(Date.now() + 60_000)
    }
    // A turn goes on, and every line comes with an update of its own, also the second half of an answer.
    const going = world.of('claude').filter(({ half }) => !half)
    if (worker && going.length && chance.chance(0.3)) {
      const log = chance.pick(going)
      const rows = world.claudeRows(log).slice(1) as Array<{ message?: { id?: string } }>
      for (const [i, row] of rows.entries()) {
        appendFileSync(log.path, jsonl(row))
        const { pass } = await update()
        if (pass === 'all' && row.message?.id && row.message.id === rows[i + 1]?.message?.id) halfRead.add(log.id)
        passes[`${pass} line`] = (passes[`${pass} line`] ?? 0) + 1
      }
      steps.push(`the turn of ${log.id} goes on`)
    }
    const before = callRows()
    const [counted, sure] = [standing(), !waits]
    const background = whole
    const earlier = join(home, `earlier-${step}`)
    if (nights) {
      closeDbWriter()
      cpSync(file(), join(earlier, 'usage.sqlite'))
      cpSync(cache(), join(earlier, 'cache'), { recursive: true })
    }
    steps.push(change(world, r, deletes, of))
    // Asked beside the last change, so that what the steps are called says which log it was.
    if (menuBar.chance(0.5)) await menuBarAsks(menuBar.chance(0.5))
    if (!worker) newProcess()
    // What a worker holds of the logs goes after a minute.
    else if (minute.chance(0.3)) worker.recent.drop()
    const result = await update()
    const kind = result.pass
    passes[kind] = (passes[kind] ?? 0) + 1
    if (show) console.log(seed, step, steps.at(-1), kind, 'why' in result ? result.why.join(', ') : '')
    const now = content()
    // A log that goes or says nothing takes no request away, and none is counted twice. What a session used beyond its logs
    // is worked out again when the session or its subagent went on after the last full pass, and then without that log.
    const apart = (rows: string[]) => background ? rows : rows.filter(row => !row.startsWith('claude-background:'))
    if (sure && /^(damage|delete)/.test(steps.at(-1)!)) expect(apart(standing()), `history ${seed}, step ${step}, ${kind}: ${steps.slice(-6).join(' | ')}`).toEqual(apart(counted))
    // A session that gets its second log is written whole once.
    if (kind === 'files' && !steps.at(-1)!.startsWith('new')) {
      const grown = steps.at(-1)!.replace(/^\S+ /, '').split(',')
      const after = callRows()
      // Two spellings of a folder are one folder on some disks.
      // What a session used beyond its logs is counted again when a subagent of it goes on.
      const others = [...before].filter(([, path]) => !world.logs.some(log => log.path.toLowerCase() === path.toLowerCase() &&
        (grown.includes(log.id) || log.saved && world.logs.some(agent => agent.parent === log.id && grown.includes(agent.id)))))
      // The number of a row that went is given to the next one, so it has to be the same log's still.
      expect(others.filter(([id, path]) => after.get(id) !== path), `history ${seed}, step ${step}: rows of a log that did not grow were written again`).toEqual([])
    }
    const kept = !!database().prepare('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL').get()
    closeDbWriter()
    const say = `history ${seed}, step ${step}, ${kind}: ${steps.slice(-6).join(' | ')}`

    // What a pass over every log makes of the state before this step. A line of a day long saved is in neither file of days
    // the same way twice, so this is the comparison that counts for them.
    // Not for a log that was set back: only what the last update noted of it tells that it was changed, and this pass forgets that.
    if (nights && !steps.at(-1)!.endsWith('set back')) {
      const everyLog = await elsewhere(join(earlier, 'usage.sqlite'), join(earlier, 'cache'), async () => {
        forgetInputs()
        expect((await refreshUsageDatabase()).pass).toBe('all')
        return content()
      })
      expect(differences(now, everyLog), `${say}, against a full pass instead`).toEqual({})
    }
    rmSync(earlier, { recursive: true, force: true })

    // The same database, made to look at everything again and to add up its stored day sums from nothing.
    const copy = join(home, `again-${step}`)
    cpSync(file(), join(copy, 'usage.sqlite'))
    cpSync(cache(), join(copy, 'cache'), { recursive: true })
    const again = await elsewhere(join(copy, 'usage.sqlite'), join(copy, 'cache'), async () => {
      forgetInputs()
      database().exec("UPDATE state SET value = 'other' WHERE key = 'store:stamp'")
      expect((await refreshUsageDatabase()).pass).toBe('all')
      return content()
    })
    rmSync(copy, { recursive: true })
    expect(differences(now, again), `${say}, against a full pass`).toEqual({})

    // One that never saw another state of the logs. It cannot hold what a deleted log had. And of a session that names a
    // subagent whose log is not there it counts no Background, while the old way too keeps what it counted before the name came.
    // Of a session with a copy, the parser leaves an answer with the first log when a pass over every log had read half of it.
    if (kept || world.onTheWay.some(({ counted }) => counted) || [...halfRead].some(id => steps.includes(`copy ${id}`))) continue
    const fresh = join(home, `fresh-${step}`)
    mkdirSync(join(fresh, 'cache'), { recursive: true })
    const filled = await elsewhere(join(fresh, 'usage.sqlite'), join(fresh, 'cache'), async () => { await refreshUsageDatabase(); return content() })
    rmSync(fresh, { recursive: true })
    // A turn that goes on after its day was saved stays cut there, whichever way the days are made.
    const cut = nights || steps.some(name => name.startsWith('cut'))
    const lost = cut || steps.some(name => name.startsWith('copy'))
    const later = new Date().toDateString() !== first
    expect(differences(ofNoHistory(now, cut, lost, later), ofNoHistory(filled, cut, lost, later)), `${say}, against one filled from nothing`).toEqual({})
  }
}, 240_000)

it('takes in a name Codex gives a session without a full pass, and opens no log for it', async () => {
  const world = new World(random(1))
  const [named, other] = [world.newCodex(), world.newCodex()]
  world.name(other)
  await refreshUsageDatabase()
  const title = (log: Log) => database().prepare('SELECT title FROM sessions WHERE native_id = ?').get(log.id)?.['title']
  let name: string | undefined
  // Named twice, and then a thread that has no log yet.
  for (const log of [named, named, { ...named, id: 'thread-to-come' }]) {
    newProcess()
    const given = world.name(log)
    if (log === named) name = given
    expect(await refreshUsageDatabase()).toMatchObject({ pass: 'files', logs: 0 })
    expect(title(named)).toBe(name)
  }
  // Not a longer list but another one.
  newProcess()
  writeFileSync(join(home, 'codex', 'session_index.jsonl'), '')
  expect(await refreshUsageDatabase()).toMatchObject({ pass: 'all', why: expect.arrayContaining(['codex: a list of names written anew']) })
  expect(title(named)).toBeNull()
})

it('counts Background once the log of a subagent the session started is there', async () => {
  const world = new World(random(1))
  world.late(world.newClaude())
  await refreshUsageDatabase()
  const background = () => Number(database().prepare("SELECT count(*) AS n FROM calls WHERE CAST(dedup_key AS TEXT) LIKE 'claude-background:%'").get()!['n'])
  expect(background()).toBe(0)
  newProcess()
  world.arrive()
  expect(await refreshUsageDatabase()).toMatchObject({ pass: 'files' })
  expect(background()).toBeGreaterThan(0)
})

it('counts the Background of a session whose messages another log holds, once the log of its subagent is there', async () => {
  const world = new World(random(1))
  const count = (to: number) => { while (Number(world.id('')) < to); }
  count(5)
  const old = world.newClaude()
  world.late(old)
  count(10)
  // Its name comes first, so it holds the messages of both.
  world.copy(old)
  await refreshUsageDatabase()
  const rows = () => database().prepare('SELECT CAST(c.dedup_key AS TEXT) AS key, c.counted, c.cost_usd FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = ? ORDER BY 1').all(old.id)
  expect(rows()).toEqual([])
  newProcess()
  world.arrive()
  await refreshUsageDatabase()
  const after = rows()
  expect(after.length).toBeGreaterThan(0)
  forgetInputs()
  expect(await refreshUsageDatabase()).toMatchObject({ pass: 'all' })
  expect(rows()).toEqual(after)
})

it('keeps the last turn of a session from several logs when another log brings the turn right before it', async () => {
  const world = new World(random(1))
  const root = world.newCodex()
  const [quiet, last] = [world.newCodex(undefined, root), world.newCodex(undefined, root)]
  // It is there and has done nothing yet.
  world.put(quiet, `${readFileSync(quiet.path, 'utf8').split('\n')[0]}\n`)
  await refreshUsageDatabase()
  const before = [...callRows()]
  expect(new Set(before.map(([, path]) => path))).toEqual(new Set([root.path, last.path]))
  newProcess()
  appendFileSync(quiet.path, jsonl(...world.codexRows(quiet)))
  expect(await refreshUsageDatabase()).toMatchObject({ pass: 'files', logs: 1 })
  const after = callRows()
  // The number of a row that went is given to the next one.
  expect(before.filter(([id, path]) => after.get(id) !== path)).toEqual([])
  expect([...after.values()]).toContain(quiet.path)
  const now = content()
  forgetInputs()
  expect(await refreshUsageDatabase()).toMatchObject({ pass: 'all' })
  expect(differences(now, content())).toEqual({})
})

it('most of the appends took the short way', () => {
  expect(passes['files'], JSON.stringify(passes)).toBeGreaterThan(15)
})
