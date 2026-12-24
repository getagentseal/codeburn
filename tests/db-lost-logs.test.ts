// A session whose lines stand in several logs: in two or three folders, in a copy, in a fork, in the log of a sub-agent. Some of
// these logs go, one after another or at once, and some come back. What the database counted once it goes on counting, once.
// A known limit: the reader of Codex takes one log of a name, the one in `sessions` first. When that one comes back while the archived
// one went on, what only the archived one holds is no longer read, in the old way either. Codex moves the log and never has both.
// CODEBURN_LOST_SEEDS=1-200 runs other histories, CODEBURN_LOST_SHOW=1 prints each step.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { RecentLogs } from '../src/db/file-pass.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { isolated, jsonl } from './fixtures/served/index.js'

// Codex takes its folder when it is loaded, so every history lives in the same one.
const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'db-lost-logs-'))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
const file = join(home, 'usage.sqlite')
beforeEach(() => {
  const env = { ...isolated(home), CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_DB_PATH: file,
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEX_HOME: join(home, 'codex') }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T09:00:00Z') })
  newProcess()
})
afterEach(() => {
  newProcess()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const name of readdirSync(home)) rmSync(join(home, name), { recursive: true, maxRetries: 3 })
})
afterAll(() => { rmSync(home, { recursive: true, force: true }) })

function newProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  closeDbWriter()
}

function random(seed: number) {
  let a = seed * 0x9e3779b1 >>> 0
  const next = () => {
    a = a + 0x6d2b79f5 >>> 0
    let t = Math.imul(a ^ a >>> 15, 1 | a)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  return { below: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!, chance: (p: number) => next() < p }
}

type Row = Record<string, unknown>
/** `rows`: turns, each with its lines. */
type Log = { path: string; tool: 'claude' | 'codex'; id: string; cwd: string; turns: Row[][]; head?: Row; total?: number }

const FOLDERS = ['/work/app', '/work/lib', '/work/far']
const HOUR = 3_600_000

class World {
  logs: Log[] = []
  gone: Log[] = []
  private n = 0
  constructor(private readonly r: ReturnType<typeof random>) {}

  save(log: Log): void {
    mkdirSync(dirname(log.path), { recursive: true })
    writeFileSync(log.path, jsonl(...(log.head ? [log.head] : []), ...log.turns.flat()))
    if (!this.logs.includes(log)) this.logs.push(log)
  }

  private claudeTurn(id: string, cwd: string, at: number, agent?: string): Row[] {
    const base = { sessionId: id, cwd, gitBranch: 'main', ...(agent ? { isSidechain: true, agentId: agent } : {}) }
    const time = (seconds: number) => new Date(at + seconds * 1000).toISOString()
    return [{ ...base, type: 'user', timestamp: time(0), message: { role: 'user', content: `do step ${++this.n}` } }, ...Array.from({ length: 1 + this.r.below(3) }, (_, i) => {
      const n = ++this.n
      return { ...base, type: 'assistant', timestamp: time(5 + 40 * i), requestId: `req-${n}`, message: { id: `msg-${n}`, type: 'message', role: 'assistant', model: this.r.pick(['claude-sonnet-4-5', 'claude-opus-4-6']),
        content: [{ type: 'tool_use', id: `tu-${n}`, name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 1000 + n, output_tokens: 100 + n } } }
    })]
  }
  private codexTurn(log: Log, at: number): Row[] {
    const time = (seconds: number) => new Date(at + seconds * 1000).toISOString()
    return [{ type: 'turn_context', timestamp: time(0), payload: { cwd: log.cwd, model: 'gpt-5.5' } },
      { type: 'event_msg', timestamp: time(0), payload: { type: 'user_message', message: `do step ${++this.n}` } }, ...Array.from({ length: 1 + this.r.below(3) }, (_, i) => {
        const input = 1000 + ++this.n, output = 100
        log.total = (log.total ?? 0) + input + output
        return { type: 'event_msg', timestamp: time(5 + 40 * i), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output },
          total_token_usage: { input_tokens: log.total, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: log.total } } } }
      })]
  }

  /** Some turns, some of them around midnight. */
  private times(count: number, from: number): number[] {
    let at = from
    return Array.from({ length: count }, () => {
      at += this.r.chance(0.3) ? new Date(at).setUTCHours(23, 59, 0, 0) - at + 30_000 : HOUR / 6 + this.r.below(9 * HOUR)
      return at
    })
  }
  private pathOf(id: string, cwd: string, agent?: string): string {
    const session = join(home, 'claude', 'projects', cwd.replaceAll('/', '-'), id)
    return agent ? join(session, 'subagents', `agent-${agent}.jsonl`) : `${session}.jsonl`
  }
  /** What another log of the same session, or a copy of it, holds. */
  private part(turns: Row[][]): Row[][] {
    const { r } = this
    const some = () => 1 + r.below(turns.length)
    return r.pick([() => turns, () => turns.slice(0, some()), () => turns.slice(0, some()), () => turns.slice(some() - 1), () => { const from = some() - 1; return turns.slice(from, from + some()) },
      // It ends in the middle of a turn.
      () => { const left = turns.slice(0, some()); return [...left.slice(0, -1), left.at(-1)!.slice(0, 2)] }])()
  }
  begin(): void {
    const { r } = this
    const start = Date.now() - 60 * HOUR
    for (let s = 2 + r.below(2); s > 0; s--) {
      const id = `sess-${s}`, cwds = [...FOLDERS].sort(() => r.below(3) - 1)
      const turns = this.times(2 + r.below(5), start + r.below(20 * HOUR)).map(at => this.claudeTurn(id, cwds[0]!, at))
      this.save({ path: this.pathOf(id, cwds[0]!), tool: 'claude', id, cwd: cwds[0]!, turns })
      for (const cwd of cwds.slice(1)) if (r.chance(0.6)) this.save({ path: this.pathOf(id, cwd), tool: 'claude', id, cwd, turns: this.andOwn(this.part(turns), id, cwd) })
      if (r.chance(0.5)) {
        const agent = `a${s}`
        const own = this.times(1 + r.below(4), start + 21 * HOUR).map(at => this.claudeTurn(id, cwds[0]!, at, agent))
        this.save({ path: this.pathOf(id, cwds[0]!, agent), tool: 'claude', id, cwd: cwds[0]!, turns: own })
        // The same one below the same session in another folder, or below another session that took it along.
        if (r.chance(0.6)) this.save({ path: this.pathOf(id, cwds[1]!, agent), tool: 'claude', id, cwd: cwds[1]!, turns: this.part(own) })
        if (r.chance(0.3)) this.save({ path: this.pathOf(`sess-${1 + r.below(3)}-again`, cwds[0]!, agent), tool: 'claude', id, cwd: cwds[0]!, turns: this.part(own) })
      }
      // Taken up again under another name: with the lines of the first one, under its name or their own.
      if (r.chance(0.5)) {
        const fork = `sess-${s}-fork`, copied = this.part(turns), renamed = r.chance(0.6)
        this.save({ path: this.pathOf(fork, cwds[0]!), tool: 'claude', id: fork, cwd: cwds[0]!, turns: this.andOwn(renamed ? copied.map(rows => rows.map(row => ({ ...row, sessionId: fork }))) : copied, fork, cwds[0]!) })
      }
    }
    for (let s = 1 + r.below(2); s > 0; s--) {
      const id = `0199-${s}`, cwd = r.pick(FOLDERS), at = start + r.below(20 * HOUR)
      const log: Log = { path: join(home, 'codex', 'sessions', '2026', '12', '02', `rollout-${id}.jsonl`), tool: 'codex', id, cwd, turns: [],
        head: { type: 'session_meta', timestamp: new Date(at).toISOString(), payload: { cwd, originator: 'codex-cli', id, session_id: id, model: 'gpt-5.5' } } }
      for (const time of this.times(2 + r.below(4), at)) log.turns.push(this.codexTurn(log, time))
      this.save(log)
      if (r.chance(0.6)) this.save({ ...log, path: join(home, 'codex', 'archived_sessions', `rollout-${id}.jsonl`), turns: this.part(log.turns) })
      if (r.chance(0.4)) {
        const fork: Log = { ...log, id: `${id}-fork`, path: join(dirname(log.path), `rollout-${id}-fork.jsonl`), turns: [...log.turns],
          head: { type: 'session_meta', timestamp: new Date(at + 40 * HOUR).toISOString(), payload: { cwd, originator: 'codex-cli', id: `${id}-fork`, session_id: `${id}-fork`, forked_from_id: id, model: 'gpt-5.5' } } }
        fork.turns.push(this.codexTurn(fork, Date.now() - HOUR))
        this.save(fork)
      }
    }
  }
  private andOwn(turns: Row[][], id: string, cwd: string): Row[][] {
    return this.r.chance(0.4) ? [...turns, this.claudeTurn(id, cwd, Date.now() - HOUR - this.r.below(20 * HOUR))] : turns
  }

  grow(log: Log): void {
    const at = Date.now() - 60_000
    // A copy of a log goes on by itself from here.
    log.turns = [...log.turns, log.tool === 'codex' ? this.codexTurn(log, at) : this.claudeTurn(log.id, log.cwd, at, /agent-(.+)\.jsonl$/.exec(log.path)?.[1])]
    this.save(log)
  }
  remove(logs: readonly Log[]): void {
    for (const log of logs) {
      rmSync(log.path)
      this.logs.splice(this.logs.indexOf(log), 1)
      this.gone.push(log)
    }
  }
  back(log: Log): void {
    this.gone.splice(this.gone.indexOf(log), 1)
    if (this.r.chance(0.3)) this.grow(log)
    else this.save(log)
  }
}

const name = (log: Log) => log.path.slice(home.length + 1).replace(/^claude\/projects\//, '')
/** The logs that hold a line of the same request. */
const kin = (world: World, log: Log) => world.logs.filter(other => basename(other.path) === basename(log.path))

function change(world: World, r: ReturnType<typeof random>): string {
  const kind = r.pick(['fuller', 'fuller', 'fuller', 'shorter', 'older', 'any', 'all', 'session', 'folder', 'grow', 'grow', 'back', 'back', 'day', 'move', 'nothing'])
  const several = world.logs.filter(log => kin(world, log).length > 1)
  const logs = several.length && r.chance(0.8) ? several : world.logs
  const drop = (logs: Log[]) => { if (!logs.length) return 'nothing'; world.remove(logs); return `delete ${logs.map(name)}` }
  if (!logs.length && !['back', 'day'].includes(kind)) return 'nothing'
  const size = (log: Log) => log.turns.flat().length
  switch (kind) {
    case 'fuller': return drop([kin(world, r.pick(logs)).sort((a, b) => size(b) - size(a))[0]!])
    case 'shorter': return drop([kin(world, r.pick(logs)).sort((a, b) => size(a) - size(b))[0]!])
    case 'older': return drop([r.pick(logs)])
    case 'any': return drop(world.logs.filter(() => r.chance(0.3)))
    case 'all': return drop(kin(world, r.pick(logs)))
    case 'session': { const { id } = r.pick(logs); return drop(world.logs.filter(log => log.id === id)) }
    case 'folder': { const folder = dirname(r.pick(logs).path); return drop(world.logs.filter(log => log.path.startsWith(folder))) }
    case 'grow': { const log = r.pick(logs); world.grow(log); return `grow ${name(log)}` }
    case 'back': { if (!world.gone.length) return 'nothing'; const came = world.gone.filter(() => r.chance(0.5)).filter(log => !existsSync(log.path) && !(log.tool === 'codex' && kin(world, log).length) && (world.back(log), true)); return came.length ? `back ${came.map(name)}` : 'nothing' }
    case 'day': vi.setSystemTime(Date.now() + 24 * HOUR); return 'day'
    // Another folder has it now, with all or a part of it.
    case 'move': {
      const log = r.pick(logs)
      const path = log.tool === 'codex' ? join(home, 'codex', 'archived_sessions', basename(log.path)) : log.path.replace(/projects\/[^/]+/, 'projects/-work-moved')
      if (existsSync(path)) return 'nothing'
      const turns = r.chance(0.6) ? log.turns : log.turns.slice(0, 1 + r.below(log.turns.length))
      world.remove([log])
      world.gone.pop()
      world.save({ ...log, path, turns })
      return `move ${name(log)}${turns === log.turns ? '' : ', cut'}`
    }
    default: return 'nothing'
  }
}

type Counted = { tool: string; key: string; n: number; usd: number; day: number }
const counted = () => new Map((database().prepare(`SELECT p.name AS tool, CAST(c.dedup_key AS TEXT) AS key, count(*) AS n, sum(c.cost_usd) AS usd, min(c.day) AS day
  FROM calls c JOIN providers p ON p.id = c.provider_id WHERE c.counted = 1 GROUP BY 1, 2`).all() as unknown as Counted[]).map(row => [`${row.tool} ${row.key}`, row]))
const sessionsWithUsage = () => database().prepare('SELECT DISTINCT s.native_id AS id FROM sessions s JOIN calls c ON c.session_id = s.id WHERE c.counted = 1').all().map(row => String(row['id']))
const rounded = (rows: Row[]) => rows.map(row => ({ ...row, usd: Number(Number(row['usd']).toFixed(9)) }))

const [from, to] = (process.env['CODEBURN_LOST_SEEDS'] ?? '1-12').split('-').map(Number)
const show = process.env['CODEBURN_LOST_SHOW'] === '1'
it.each(Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i))('goes on counting what stood in a log that is gone, once, history %i', async seed => {
  const r = random(seed)
  const world = new World(r)
  world.begin()
  const worker: WorkerBaseline | undefined = seed % 2 ? undefined : { recent: new RecentLogs() }
  const steps = [`begin ${world.logs.map(name)}`]
  const seen = new Map<string, Counted>()
  for (let step = 0; step < 12; step++) {
    const before = steps.length
    if (step) {
      vi.setSystemTime(Date.now() + 120_000)
      do { steps.push(change(world, r)) } while (r.chance(0.25))
      if (r.chance(0.3)) {
        // The menu bar is first to see it.
        vi.stubEnv('CODEBURN_DB_PATH', '')
        await parseAllSessions()
        vi.stubEnv('CODEBURN_DB_PATH', file)
        steps.push('the menu bar asks')
      }
      if (show) console.log(seed, step, steps.slice(before).join(' | '))
    }
    if (!worker) newProcess()
    const sessions = step ? sessionsWithUsage() : []
    const { pass } = await refreshUsageDatabase(undefined, worker)
    const say = `history ${seed}, step ${step}, ${pass}: ${steps.join(' | ')}`
    const now = counted()
    const live = new Set(world.logs.filter(({ tool }) => tool === 'claude').flatMap(({ turns }) => turns.flat()).flatMap(row => (row['message'] as Row)['id'] ?? []).map(id => `claude ${id}`))
    expect([...now.values()].filter(({ n }) => n > 1), `${say}: counted twice`).toEqual([])
    expect([...live].filter(key => !now.has(key)), `${say}: stands in a log and is not counted`).toEqual([])
    expect([...now.keys()].filter(key => key.startsWith('claude') && !seen.has(key) && !live.has(key)), `${say}: from nowhere`).toEqual([])
    for (const [key, row] of now) if (!seen.has(key)) seen.set(key, row)
    expect([...seen].filter(([key]) => !now.has(key)).map(([key]) => key), `${say}: lost`).toEqual([])
    expect(rounded([...now.values()] as unknown as Row[]), `${say}: another price or day`).toEqual(expect.arrayContaining(rounded([...seen.values()] as unknown as Row[])))
    if (step && steps.slice(before).every(what => /^(delete|day|nothing|the menu)/.test(what))) expect(sessionsWithUsage(), `${say}: sessions`).toEqual(expect.arrayContaining(sessions))
    // The stored sums and the lists of the reports say the same.
    const sums = (sql: string) => rounded(database().prepare(sql).all())
    expect(sums('SELECT day, sum(calls) AS n, sum(cost_usd) AS usd FROM session_day GROUP BY day HAVING sum(calls) > 0 ORDER BY day'), `${say}: days`).toEqual(sums('SELECT day, count(*) AS n, sum(cost_usd) AS usd FROM calls WHERE counted = 1 GROUP BY day ORDER BY day'))
    expect(database().prepare('SELECT s.native_id, count(*) AS n FROM turns t JOIN sessions s ON s.id = t.session_id GROUP BY s.id ORDER BY 1').all(), `${say}: lists`)
      .toEqual(database().prepare('SELECT s.native_id, sum(r.turn_count) AS n FROM report_slices r JOIN sessions s ON s.id = r.session_id GROUP BY s.id ORDER BY 1').all())
  }
}, 120_000)
