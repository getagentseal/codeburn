import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getShortModelName } from '../src/models.js'
import { clearSessionCache, parseAllSessions, readSessionsInMemory, readStoredSessions } from '../src/parser.js'
import { ANTIGRAVITY_CACHE_VERSION, antigravityCacheFileName, buildCallsFromGeneratorMetadata } from '../src/providers/antigravity.js'
import { buildSessionWhy, fitWhyJson, redact, runSessionWhy, shellCommandDetail, toolLabel, type SessionWhy } from '../src/session-why.js'
import { callBillableOutputTokens, sessionBillableOutput, sessionBillableOutputTokens } from '../src/session-output.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import type { DateRange, SessionSummary } from '../src/types.js'
import { CLEARED, REDIRECTED } from './setup/env-isolation-vars.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'

// The session view's in-memory read, counted per provider.
vi.mock('../src/parser.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/parser.js')>()
  return { ...actual, readSessionsInMemory: vi.fn(actual.readSessionsInMemory) }
})

const requireForTest = createRequire(import.meta.url)
type TestDb = { exec(sql: string): void; prepare(sql: string): { run(...params: unknown[]): void }; close(): void }
type Field = [number, number | string | Buffer | undefined]
type Step = { idx: number; type: number; meta: Buffer; status?: number; payload?: Buffer }

const PRO = 'gemini-3.1-pro-high'
const DAY = 86_400_000
const FLASH = 'gemini-3-flash'
const range: DateRange = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2027-12-31T23:59:59Z') }

function varint(n: number): number[] {
  const out: number[] = []
  while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128) }
  out.push(n)
  return out
}

function msg(...fields: Field[]): Buffer {
  const out: number[] = []
  for (const [field, value] of fields) {
    if (value === undefined) continue
    if (typeof value === 'number') { out.push(...varint(field * 8), ...varint(value)); continue }
    const bytes = typeof value === 'string' ? Buffer.from(value) : value
    out.push(...varint(field * 8 + 2), ...varint(bytes.length), ...bytes)
  }
  return Buffer.from(out)
}

const time = (iso: string) => msg([1, Math.floor(Date.parse(iso) / 1000)])
type Usage = { input: number; response: number; thinking: number; cacheRead: number; id?: string }
const usage = (u: Usage) => msg([2, u.input], [3, u.response + u.thinking], [5, u.cacheRead], [9, u.thinking], [10, u.response], [11, u.id])
const gen = (id: string, steps: number[], at: string, input = 1000, cacheRead = 0) => msg(
  [1, msg([4, usage({ input, response: 200, thinking: 100, cacheRead, id })], [9, msg([4, time(at)])], [19, PRO])],
  [2, Buffer.from(steps.flatMap(varint))],
)
const prompt = (idx: number, at: string, text: string): Step => ({ idx, type: 14, meta: msg([1, time(at)]), payload: msg([19, msg([2, text])]) })
const tool = (idx: number, name: string, args: object, status = 3): Step => ({
  idx, type: 132, status, meta: msg([1, time('2026-11-20T10:00:00Z')], [4, msg([1, `call-${idx}`], [2, name], [3, JSON.stringify(args)])]),
})

type Times = { created?: string; started?: string; completed?: string; finished?: string }
// Step metadata times: #1 created, #32 started, #8 completed, #7 finished generating.
const timed = (idx: number, type: number, t: Times, call?: [string, object], status = 3): Step => ({
  idx, type, status, meta: msg(
    [1, t.created ? time(t.created) : undefined], [4, call ? msg([1, `call-${idx}`], [2, call[0]], [3, JSON.stringify(call[1])]) : undefined],
    [7, t.finished ? time(t.finished) : undefined], [8, t.completed ? time(t.completed) : undefined], [32, t.started ? time(t.started) : undefined],
  ),
})

function createDb(path: string, opts: { gens: Buffer[]; steps?: Step[]; parent?: string }): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(path) as TestDb
  try {
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, step_payload blob, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      msg([1, msg([1, 'file:///tmp/agy-view-project'])], [5, opts.parent], [8, opts.parent ? msg([1, 'researcher']) : undefined]),
    )
    opts.gens.forEach((data, idx) => db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, data, data.length))
    for (const step of opts.steps ?? []) {
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(step.idx, step.type, step.status ?? 3, step.meta, step.payload ?? null)
    }
  } finally {
    db.close()
  }
}

const GIT = 'git commit -m "fix login"'
const SHELL_SECRET = 'npm test -- --token=hunter2secretvalue'
// A shell step as the Claude Code view shows one.
const shellLabel = (command: string) => redact(toolLabel('Bash', { command }))
const shellDetail = (command: string) => ({ command: shellCommandDetail(command) })

let home: string
let conversations: string
const previous: Record<string, string | undefined> = {}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-agy-view-'))
  conversations = join(home, '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(conversations, { recursive: true })
  for (const key of ['HOME', 'USERPROFILE', 'CODEBURN_CACHE_DIR', 'CLAUDE_CONFIG_DIR']) previous[key] = process.env[key]
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
  process.env['CLAUDE_CONFIG_DIR'] = join(home, '.claude')
})

afterEach(async () => {
  vi.restoreAllMocks()
  clearSessionCache()
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

function writeConversation(): void {
  createDb(join(conversations, 'view.db'), {
    gens: [
      gen('g1', [1, 2, 3], '2026-11-20T10:00:10Z', 50_000),
      gen('g2', [4, 5], '2026-11-20T10:00:30Z'),
      gen('g3', [8], '2026-11-20T10:10:10Z'),
      gen('g4', [9, 10], '2026-11-20T10:10:20Z'),
      gen('g5', [11], '2026-11-20T10:10:40Z'),
      gen('g6', [], '2026-11-20T10:12:00Z'),
    ],
    steps: [
      prompt(0, '2026-11-20T10:00:00Z', 'fix the login bug'),
      tool(1, 'edit_file', { Path: '/r/src/login.ts' }),
      tool(2, 'run_command', { CommandLine: SHELL_SECRET }),
      tool(3, 'find_by_name', { Pattern: '*.ts' }),
      tool(4, 'run_command', { CommandLine: GIT, Cwd: '/r' }),
      tool(5, 'view_file', { AbsolutePath: '/r/src/auth.ts' }),
      { idx: 6, type: 23, meta: msg([1, time('2026-11-20T10:01:00Z')], [9, usage({ input: 5000, response: 50, thinking: 0, cacheRead: 0 })], [24, msg([8, FLASH])]) },
      prompt(7, '2026-11-20T10:10:00Z', 'now add tests'),
      tool(8, 'run_command', { CommandLine: 'npm run build' }, 7),
      tool(9, 'edit_file', { Path: '/r/a.ts' }, 7),
      tool(10, 'edit_file', { Path: '/r/b.ts' }),
      tool(11, 'run_command', { CommandLine: 'ls' }, 12),
    ],
  })
  createDb(join(conversations, 'view-helper.db'), {
    parent: 'view',
    gens: [gen('h1', [0], '2026-11-20T10:10:30Z', 20_000)],
    steps: [tool(0, 'view_file', { AbsolutePath: '/r/README.md' })],
  })
}

async function stored(id: string): Promise<SessionSummary> {
  clearSessionCache()
  return (await parseAllSessions(range, 'antigravity')).flatMap(p => p.sessions).find(s => s.sessionId === id)!
}

async function run(id: string): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out += String(chunk); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { err += String(chunk); return true })
  const code = await runSessionWhy(id, 'json')
  vi.restoreAllMocks()
  return { code, out, err }
}

async function view(id: string): Promise<SessionWhy> {
  const { code, out } = await run(id)
  expect(code).toBe(0)
  return JSON.parse(out) as SessionWhy
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const path = join(e.parentPath, e.name)
    out[path] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return out
}

describe('Antigravity session view', () => {
  it('opens first on a session cache an older reader wrote with the figures a report in that state gives', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const fresh = await stored('view')
    clearSessionCache()
    const disk = await readCacheOnDisk()
    const section = disk.providers['antigravity']!
    for (const file of Object.values(section.files)) for (const t of file.turns) for (const c of t.calls) c.usage.outputTokens += 1000
    section.envFingerprint = '0000000000000000'
    await writeCacheOnDisk(disk)
    clearSessionCache()
    const why = await view('view')
    const report = await stored('view')
    expect(report.totalOutputTokens).toBe(fresh.totalOutputTokens)
    expect(why.calls).toBe(report.apiCalls)
    expect(why.cost).toBeCloseTo(report.totalCostUSD, 10)
    expect(why.tokens.output).toBe(sessionBillableOutputTokens(report))
  })

  it('opens a stored conversation without reading any provider\'s files in memory, even with a Copilot session on disk', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    const copilotDir = join(home, '.copilot', 'session-state', '6b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d')
    await mkdir(copilotDir, { recursive: true })
    await writeFile(join(copilotDir, 'events.jsonl'), JSON.stringify({ type: 'assistant.message', timestamp: '2026-11-20T10:00:00Z', data: { messageId: 'm1', model: 'gpt-4.1', outputTokens: 5, toolRequests: [] } }) + '\n')
    vi.mocked(readSessionsInMemory).mockClear()
    clearSessionCache()
    expect((await view('view')).sessionId).toBe('view')
    expect(vi.mocked(readSessionsInMemory).mock.calls).toEqual([])
  })

  it('totals and the model breakdown equal the stored session to the cent', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const session = await stored('view')
    const why = await view('view')
    expect(why.sessionId).toBe('view')
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    expect(why.calls).toBe(session.apiCalls)
    expect(why.tokens).toEqual({ input: session.totalInputTokens, output: sessionBillableOutputTokens(session), cacheRead: session.totalCacheReadTokens, cacheWrite: session.totalCacheWriteTokens })
    const breakdown = new Map<string, number>()
    for (const [model, d] of Object.entries(session.modelBreakdown)) breakdown.set(getShortModelName(model), (breakdown.get(getShortModelName(model)) ?? 0) + d.costUSD)
    expect(why.models.map(m => [m.model, m.cost.toFixed(2)])).toEqual([...breakdown].sort((a, b) => b[1] - a[1]).map(([m, c]) => [m, c.toFixed(2)]))
    expect(why.turns.reduce((s, t) => s + t.cost, 0)).toBeCloseTo(session.totalCostUSD, 10)
    const parts = why.parts.input + why.parts.output + why.parts.cacheRead + why.parts.cacheWrite + why.parts.webSearch
    expect(parts).toBeCloseTo(why.cost, 10)
  })

  it('gives one turn per stored turn with its prompt, one model step per call and its tools in order with their targets', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const session = await stored('view')
    const why = await view('view')
    expect(why.turns.map(t => t.prompt)).toEqual(session.turns.map(t => ({ text: t.userMessage, kind: 'text' })))
    expect(why.turns.map(t => t.prompt.text)).toEqual(['fix the login bug', 'now add tests'])
    const steps = why.turns[0]!.steps.map(s => s.kind === 'model'
      ? ['model', s.model, s.start, s.toolCalls]
      : ['tool', s.name, s.label, s.detail, s.parent, s.isError])
    expect(steps).toEqual([
      ['model', getShortModelName(PRO), 0, 3],
      ['tool', 'Edit', 'login.ts', { path: '/r/src/login.ts' }, 0, false],
      ['tool', 'Bash', shellLabel(SHELL_SECRET), shellDetail(SHELL_SECRET), 0, false],
      ['tool', 'find_by_name', '', null, 0, false],
      ['model', getShortModelName(PRO), 20_000, 2],
      ['tool', 'Bash', GIT, { command: GIT }, 4, false],
      ['tool', 'Read', 'auth.ts', { path: '/r/src/auth.ts' }, 4, false],
      ['model', getShortModelName(FLASH), 50_000, 0],
    ])
    expect(shellLabel(SHELL_SECRET)).toBe('npm test -- --token=••••')
    const first = why.turns[0]!.steps[0]!
    expect(first).toMatchObject({ kind: 'model', startedBy: 'prompt', tokens: { input: 50_000, output: 300, cacheRead: 0, cacheWrite: 0 } })
    expect(why.turns[1]!.steps.filter(s => s.kind === 'model').at(-1)).toMatchObject({ answer: true })
  })

  it('shows each shell command masked as the Claude Code view does, and no tool output', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    const { out } = await run('view')
    expect(out).toContain('login.ts')
    expect(out).toContain('npm test -- --token=••••')
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('"output":"')
    expect(out).not.toContain('callList')
  })

  it('marks each failed or interrupted tool step with its recorded exit code and a fixed cause, never text from the file', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const any = (type: string, value: Buffer) => msg([140, msg([2, msg([1, 'Error: SECRET-OUTPUT-MARKER'], [6, msg([1, `type.googleapis.com/${type}`], [2, value])])])])
    // #6 exit code -1, as proto writes a negative int32
    const negative = Buffer.from([0x30, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])
    createDb(join(conversations, 'fails.db'), {
      gens: [gen('f1', [1, 2, 3, 4, 5, 6], '2026-11-20T10:00:05Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'p'),
        { ...tool(1, 'run_command', { CommandLine: 'npm test' }), payload: any('exa.cortex.core.tools.RunCommand', msg([1, 2])) },
        { ...tool(2, 'run_command', { CommandLine: 'npm test' }), payload: any('gemini_coder.Step', msg([28, negative])) },
        { ...tool(3, 'run_command', { CommandLine: 'npm test' }), payload: any('exa.cortex.core.tools.RunCommand', msg([2, 1])) },
        tool(4, 'grep_search', { Query: 'x' }, 7),
        tool(5, 'edit_file', { Path: '/r/a.ts' }, 6),
        { ...tool(6, 'run_command', { CommandLine: 'npm test' }), payload: any('exa.cortex.core.tools.RunCommand', msg([6, 'zsh'])) },
      ],
    })
    await stored('fails')
    const { out } = await run('fails')
    expect(out).not.toContain('SECRET-OUTPUT-MARKER')
    const steps = (JSON.parse(out) as SessionWhy).turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.name, s.isError, s.error ?? null]] : []))
    const error = (exitCode: number | null, cause: string) => ({ exitCode, cause, location: null, secondary: [] })
    expect(steps).toEqual([
      ['Bash', true, error(2, 'non-zero exit')],
      ['Bash', true, error(-1, 'non-zero exit')],
      ['Bash', true, error(null, 'timed out')],
      ['grep_search', true, error(null, 'step error')],
      ['Edit', true, error(null, 'canceled')],
      ['Bash', false, null],
    ])
    const why = await view('view')
    expect(why.turns[1]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.name, s.label, s.error?.cause ?? null]] : []))).toEqual([
      ['Bash', 'npm run build', 'step error'],
      ['Edit', 'a.ts', 'step error'],
      ['Edit', 'b.ts', null],
      ['Bash', 'ls', 'interrupted'],
    ])
  })

  it('puts a compaction where compactions go and counts it once', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const session = await stored('view')
    const why = await view('view')
    expect(why.turns[0]!.compactions).toEqual(['2026-11-20T10:01:00.000Z'])
    expect(why.turns[1]!.compactions).toEqual([])
    const compaction = session.turns.flatMap(t => t.assistantCalls).filter(c => c.deduplicationKey.includes(':checkpoint:'))
    expect(compaction).toHaveLength(1)
    expect(why.turns[0]!.steps.filter(s => s.kind === 'model' && s.cost === compaction[0]!.costUSD)).toHaveLength(1)
    expect(why.calls).toBe(7)
  })

  it('lists a stored helper under the prompt it started in, priced like its own session', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const helper = await stored('view-helper')
    expect(helper.lineage?.parentSessionId).toBe('view')
    const why = await view('view')
    expect(why.helperCount).toBe(1)
    expect(why.helperCost).toBeCloseTo(helper.totalCostUSD, 10)
    expect(why.turns[0]!.helpers).toEqual([])
    expect(why.turns[1]!.helpers.map(h => [h.id, h.calls, h.loose, h.steps.length, h.toolCalls])).toEqual([['view-helper', 1, true, 2, 1]])
    expect(Object.keys(why.turns[1]!.helpers[0]!)).not.toContain('callList')
    expect(why.turns[1]!.helperCost).toBeCloseTo(helper.totalCostUSD, 10)
    expect(why.cost).toBeCloseTo((await stored('view')).totalCostUSD, 10)
  })

  it('gives each helper its own steps, masked like the parent\'s, and figures that add up from them', async () => {
    if (!isSqliteAvailable()) return
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    writeConversation()
    createDb(join(conversations, 'view-helper2.db'), {
      parent: 'view',
      gens: [gen('k1', [0, 1], '2026-11-20T10:11:00Z', 3000), gen('k2', [2], '2026-11-20T10:11:30Z', 4000)],
      steps: [
        tool(0, 'write_to_file', { TargetFile: `/tmp/${secret}` }),
        tool(1, `mcp_srv_${secret}`, {}),
        tool(2, 'run_command', { CommandLine: `${SHELL_SECRET} && ${GIT}`, Cwd: '/r' }),
      ],
    })
    const helper = await stored('view-helper2')
    const why = await view('view')
    const agent = why.turns[1]!.helpers.find(h => h.id === 'view-helper2')!
    expect(agent.steps.map(s => (s.kind === 'model' ? ['model', s.start, s.cost] : ['tool', s.name, s.label, s.detail, s.parent]))).toEqual([
      ['model', 0, helper.turns.flatMap(t => t.assistantCalls)[0]!.costUSD],
      ['tool', 'Write', 'sk-••••', { path: '/tmp/sk-••••' }, 0],
      ['tool', 'mcp__srv__sk-••••', '', null, 0],
      ['model', 30_000, helper.turns.flatMap(t => t.assistantCalls)[1]!.costUSD],
      ['tool', 'Bash', shellLabel(`${SHELL_SECRET} && ${GIT}`), shellDetail(`${SHELL_SECRET} && ${GIT}`), 3],
    ])
    const models = agent.steps.filter(s => s.kind === 'model')
    expect([agent.calls, agent.requests, agent.toolCalls]).toEqual([models.length, models.length, agent.steps.length - models.length])
    expect(agent.cost).toBeCloseTo(models.reduce((n, s) => n + s.cost, 0), 12)
    expect(agent.cost).toBeCloseTo(helper.totalCostUSD, 10)
    expect(JSON.stringify(why)).not.toContain(secret)
    expect(JSON.stringify(why)).not.toContain('hunter2')
  })

  it('names a helper\'s parent, and gives a session with no parent no such key', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    const helper = await view('view-helper')
    expect(helper.parentId).toBe('view')
    expect(Object.keys(await view('view'))).not.toContain('parentId')
  })

  it('starts no helper step before zero when the helper began before the parent\'s first turn', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'late.db'), { gens: [gen('p1', [1], '2026-11-20T10:10:10Z')], steps: [prompt(0, '2026-11-20T10:10:00Z', 'p'), tool(1, 'view_file', { AbsolutePath: '/r/a.ts' })] })
    createDb(join(conversations, 'early.db'), { parent: 'late', gens: [gen('e1', [0], '2026-11-20T10:00:00Z'), gen('e2', [], '2026-11-20T10:00:20Z')], steps: [tool(0, 'view_file', { AbsolutePath: '/r/b.ts' })] })
    await stored('late')
    const agent = (await view('late')).turns[0]!.helpers[0]!
    expect(agent.steps.map(s => s.start)).toEqual([0, 0, 20_000])
  })

  it('puts helper steps on the clock the desktop draws the helper on, inside the span it gives the helper', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'late.db'), { gens: [gen('p1', [1], '2026-11-20T10:10:10Z'), gen('p2', [], '2026-11-20T10:12:00Z')], steps: [prompt(0, '2026-11-20T10:10:00Z', 'p'), tool(1, 'invoke_subagent', { Role: 'r' })] })
    createDb(join(conversations, 'early.db'), { parent: 'late', gens: [gen('e1', [0], '2026-11-20T10:00:00Z'), gen('e2', [], '2026-11-20T10:00:20Z')], steps: [tool(0, 'view_file', { AbsolutePath: '/r/b.ts' })] })
    createDb(join(conversations, 'mid.db'), { parent: 'late', gens: [gen('m1', [], '2026-11-20T10:11:00Z'), gen('m2', [], '2026-11-20T10:11:30Z')] })
    await stored('late')
    const helpers = await Promise.all(['early', 'mid'].map(stored))
    const turn = (await view('late')).turns[0]!
    expect(turn.helpers.map(h => h.id).sort()).toEqual(['early', 'mid'])
    for (const h of turn.helpers) {
      const real = helpers.find(s => s.sessionId === h.id)!.turns.flatMap(t => t.assistantCalls).map(c => Date.parse(c.timestamp)).sort((a, b) => a - b)
      // SessionView draws a helper's steps from `delegatedAt ?? turn.ts` and its span as tookOf: lastCallAt - (delegatedAt ?? firstCallAt).
      const base = Date.parse(h.delegatedAt ?? turn.ts)
      const took = Date.parse(h.lastCallAt!) - Date.parse(h.delegatedAt ?? h.firstCallAt!)
      const models = h.steps.filter(s => s.kind === 'model')
      expect(models.map(s => base + s.start)).toEqual(real)
      for (const s of h.steps) expect(s.start >= 0 && s.end <= took).toBe(true)
    }
  })

  it('gives a conversation that names itself as parent no parentId', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'selfie.db'), { parent: 'selfie', gens: [gen('s1', [], '2026-11-20T10:00:10Z')], steps: [prompt(0, '2026-11-20T10:00:00Z', 'p')] })
    const session = await stored('selfie')
    expect(session.lineage?.parentSessionId).toBe('selfie')
    const why = await view('selfie')
    expect(Object.keys(why)).not.toContain('parentId')
    expect(why.helperCount).toBe(0)
  })

  it('titles a session from the summary store, capped like a Claude Code title and masked in the view', async () => {
    if (!isSqliteAvailable()) return
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    for (const id of ['named', 'summarized', 'long', 'untitled']) {
      createDb(join(conversations, `${id}.db`), { gens: [gen(`${id}-g`, [], '2026-11-20T10:00:10Z')], steps: [prompt(0, '2026-11-20T10:00:00Z', 'p')] })
    }
    const { DatabaseSync: Database } = requireForTest('node:sqlite')
    const db = new Database(join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')) as TestDb
    db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", battle_id text NOT NULL DEFAULT "", raw_summary blob, PRIMARY KEY (conversation_id))')
    const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, raw_summary) VALUES (?, ?, ?)')
    insert.run('named', `  Fix login with ${secret}  `, msg([1, 'generated title']))
    insert.run('summarized', '', msg([1, 'Add the widget'], [2, 'other text']))
    insert.run('long', 'x'.repeat(300), null)
    insert.run('untitled', '', null)
    db.close()
    const titles = await Promise.all(['named', 'summarized', 'long', 'untitled'].map(async id => (await stored(id)).title))
    expect(titles).toEqual([`Fix login with ${secret}`, 'Add the widget', 'x'.repeat(200), undefined])
    const why = await view('named')
    expect(why.title).toBe('Fix login with sk-••••')
  })

  it('gives each step the span its conversation recorded, and finds idle gaps and slow calls from them', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'timed.db'), {
      gens: [
        gen('t1', [1, 2, 3], '2026-11-20T10:00:05Z'),
        gen('t2', [4], '2026-11-20T10:01:31Z'),
        gen('t3', [5, 6], '2026-11-20T10:05:00Z'),
      ],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'p'),
        timed(1, 15, { created: '2026-11-20T10:00:05Z', finished: '2026-11-20T10:00:12Z' }),
        timed(2, 132, { created: '2026-11-20T10:00:12Z', started: '2026-11-20T10:00:12Z', completed: '2026-11-20T10:00:14Z', finished: '2026-11-20T10:09:00Z' }, ['edit_file', { Path: '/r/a.ts' }]),
        timed(3, 132, { created: '2026-11-20T10:00:12Z', started: '2026-11-20T10:00:14Z', completed: '2026-11-20T10:01:30Z' }, ['run_command', { CommandLine: 'npm test' }]),
        timed(4, 15, { created: '2026-11-20T10:01:31Z', finished: '2026-11-20T10:03:00Z' }),
        timed(5, 17, { created: '2026-11-20T10:05:00Z' }),
        timed(6, 132, { created: '2026-11-20T10:05:00Z', completed: '2026-11-20T10:05:09Z' }, ['grep_search', { Query: 'x' }]),
      ],
    })
    await stored('timed')
    const why = await view('timed')
    const turn = why.turns[0]!
    expect(turn.steps.map(s => [s.kind, s.start, s.end])).toEqual([
      ['model', 0, 7_000],
      ['tool', 7_000, 9_000],
      ['tool', 9_000, 85_000],
      ['model', 86_000, 175_000],
      ['model', 295_000, 295_000],
      ['tool', 295_000, 295_000],
    ])
    expect(turn.wallMs).toBe(295_000)
    expect(why.findings.filter(f => f.kind === 'idle' || f.kind === 'slowCall').map(f => [f.kind, f.step, 'timeMs' in f ? f.timeMs : null]))
      .toEqual([['idle', 4, 120_000], ['slowCall', 3, 89_000]])
  })

  it('gives a file read the size its result recorded', async () => {
    if (!isSqliteAvailable()) return
    const any = (type: string, value: Buffer) => msg([140, msg([2, msg([6, msg([1, `type.googleapis.com/exa.cortex.core.tools.${type}`], [2, value])])])])
    createDb(join(conversations, 'reads.db'), {
      gens: [gen('r1', [1, 2, 3], '2026-11-20T10:00:05Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'p'),
        { ...tool(1, 'read_file', { Path: '/r/a.ts' }), payload: any('ReadFile', msg([1, 40], [2, 12_345])) },
        { ...tool(2, 'view_file', { AbsolutePath: '/r/b.ts' }), payload: any('ReadFile', msg([1, 3])) },
        { ...tool(3, 'grep_search', { Query: 'x' }), payload: any('ReadFile', msg([2, 99])) },
      ],
    })
    await stored('reads')
    const why = await view('reads')
    expect(why.turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.label, s.resultChars]] : []))).toEqual([['a.ts', 12_345], ['b.ts', 0], ['', 0]])
  })

  it('finds time only from times recorded inside the turn: no tool #7 for the model, no gap beside an unknown end, no negative start, no time a day outside', async () => {
    if (!isSqliteAvailable()) return
    const list = (idx: number, t: Times) => timed(idx, 132, t, ['list_dir', { DirectoryPath: '/r' }])
    const cases: Array<[string, Step[]]> = [
      ['toolfirst', [list(1, { created: '2026-11-20T10:00:05Z', started: '2026-11-20T10:00:06Z', completed: '2026-11-20T10:00:07Z', finished: '2026-11-20T10:30:00Z' })]],
      ['noend', [timed(1, 15, { created: '2026-11-20T10:00:05Z' }), list(2, { created: '2026-11-20T10:00:05Z', started: '2026-11-20T10:01:40Z', completed: '2026-11-20T10:01:41Z' })]],
      ['before', [list(1, { created: '2026-11-20T10:00:05Z', started: '2026-11-20T09:58:00Z', completed: '2026-11-20T09:58:01Z' })]],
      ['farout', [list(1, { created: '2026-11-20T10:00:05Z', started: '2026-11-22T10:00:00Z', completed: '2026-11-22T10:00:01Z' })]],
    ]
    for (const [id, steps] of cases) {
      createDb(join(conversations, `${id}.db`), { gens: [gen(`${id}-g`, steps.map(s => s.idx), '2026-11-20T10:00:05Z')], steps: [prompt(0, '2026-11-20T10:00:00Z', 'p'), ...steps] })
      await stored(id)
      const why = await view(id)
      const turn = why.turns[0]!
      expect(why.findings.filter(f => f.kind === 'idle' || f.kind === 'slowCall'), id).toEqual([])
      for (const s of turn.steps) expect(s.start >= 0 && s.end >= s.start, id).toBe(true)
      expect(turn.wallMs, id).toBeLessThan(DAY)
    }
    const before = (await view('before')).turns[0]!.steps
    expect(before.map(s => [s.kind, s.start, s.end])).toEqual([['model', 0, 0], ['tool', 0, 0]])
  })

  it('finds no idle gap in a prompt that ran a helper', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'waits.db'), {
      gens: [gen('w1', [1], '2026-11-20T10:00:05Z'), gen('w2', [2], '2026-11-20T10:05:00Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'p'),
        timed(1, 132, { created: '2026-11-20T10:00:05Z', started: '2026-11-20T10:00:06Z', completed: '2026-11-20T10:00:07Z' }, ['invoke_subagent', { Role: 'r' }]),
        timed(2, 15, { created: '2026-11-20T10:05:00Z', finished: '2026-11-20T10:05:10Z' }),
      ],
    })
    createDb(join(conversations, 'waits-helper.db'), { parent: 'waits', gens: [gen('wh', [], '2026-11-20T10:01:00Z')] })
    await stored('waits')
    const why = await view('waits')
    expect(why.turns[0]!.helpers).toHaveLength(1)
    expect(why.findings.map(f => f.kind)).not.toContain('idle')
    expect(why.findings.map(f => f.id)).toEqual(why.findings.map((_, i) => `f${i + 1}`))
  })

  it('shows a prompt whose only call failed as its own turn with one model step of no tokens and the failure, and the same findings', async () => {
    if (!isSqliteAvailable()) return
    const failure = (idx: number, at: string): Step => ({ idx, type: 17, meta: msg([1, time(at)]), payload: msg([24, msg([3, msg([2, 'RESOURCE_EXHAUSTED'])])]) })
    const base = (failed: boolean) => ({
      gens: [gen('q1', [1], '2026-11-20T10:00:10Z', 90_000), gen('q2', [3], '2026-11-20T10:05:10Z'), gen('q3', [5], '2026-11-20T10:10:10Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'costly'), tool(1, 'view_file', { AbsolutePath: '/r/a.ts' }),
        prompt(2, '2026-11-20T10:05:00Z', 'cheap'), tool(3, 'view_file', { AbsolutePath: '/r/b.ts' }),
        prompt(4, '2026-11-20T10:10:00Z', 'cheaper'), tool(5, 'view_file', { AbsolutePath: '/r/c.ts' }),
        ...(failed ? [prompt(6, '2026-11-20T10:20:00Z', 'out of quota'), failure(7, '2026-11-20T10:20:01Z')] : []),
      ],
    })
    createDb(join(conversations, 'quota.db'), base(true))
    createDb(join(conversations, 'plain.db'), { ...base(false), gens: base(false).gens.map((_, i) => gen(`p${i + 1}`, [i * 2 + 1], ['2026-11-20T10:00:10Z', '2026-11-20T10:05:10Z', '2026-11-20T10:10:10Z'][i]!, i === 0 ? 90_000 : 1000)) })
    const session = await stored('quota')
    expect(session.turns.map(t => [t.userMessage, t.assistantCalls.map(c => c.failure ?? 'ran')])).toEqual([['costly', ['ran']], ['cheap', ['ran']], ['cheaper', ['ran']], ['out of quota', ['quota']]])
    const why = await view('quota')
    expect([why.calls, why.turns.length]).toEqual([session.apiCalls, session.turns.length])
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    const last = why.turns.at(-1)!
    expect([last.prompt.text, last.cost, last.steps]).toEqual(['out of quota', 0, [expect.objectContaining({ kind: 'model', cost: 0, start: 0, end: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, failure: 'quota' })]])
    const plain = await view('plain')
    const strip = (w: SessionWhy) => w.findings.map(({ id: _id, ...f }) => f)
    expect(plain.findings.map(f => f.kind)).toContain('hotspot')
    expect(strip(why)).toEqual(strip(plain))
    expect([why.median, why.turns.slice(0, 3).map(t => t.steps.length)]).toEqual([plain.median, plain.turns.map(t => t.steps.length)])
  })

  it('produces only the findings stored data supports', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    const why = await view('view')
    const kinds = why.findings.map(f => f.kind)
    expect(kinds).toContain('helpers')
    expect(kinds).toContain('hotspot')
    for (const kind of kinds) expect(['hotspot', 'coordination', 'reread', 'helpers']).toContain(kind)
    expect(why.findings.map(f => f.id)).toEqual(why.findings.map((_, i) => `f${i + 1}`))
    expect(why.prWork).toEqual({ opened: [], reviewRuns: [], reviewCost: 0 })
  })

  it('shows each call\'s output as CodeBurn displays it, for response only, thinking only and both', async () => {
    if (!isSqliteAvailable()) return
    const out = (id: string, response: number, thinking: number, at: string) => msg(
      [1, msg([4, usage({ input: 100, response, thinking, cacheRead: 0, id })], [9, msg([4, time(at)])], [19, PRO])],
      [2, Buffer.from([])],
    )
    createDb(join(conversations, 'thinking.db'), {
      gens: [out('r', 20, 0, '2026-11-20T10:00:00Z'), out('t', 0, 700, '2026-11-20T10:00:10Z'), out('b', 20, 10, '2026-11-20T10:00:20Z')],
      steps: [prompt(0, '2026-11-19T10:00:00Z', 'think')],
    })
    const session = await stored('thinking')
    const why = await view('thinking')
    const calls = session.turns.flatMap(t => t.assistantCalls)
    expect(calls.map(c => [c.usage.outputTokens, c.usage.reasoningTokens])).toEqual([[20, 0], [0, 700], [20, 10]])
    expect(why.tokens.output).toBe(sessionBillableOutputTokens(session))
    expect(why.turns.flatMap(t => t.steps).flatMap(s => (s.kind === 'model' ? [s.tokens.output] : []))).toEqual(calls.map(callBillableOutputTokens))
    expect(why.turns.reduce((s, t) => s + t.tokens.output, 0)).toBe(why.tokens.output)
    expect(Object.values(sessionBillableOutput(session).byModel).reduce((s, n) => s + n, 0)).toBe(why.tokens.output)
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
  })

  it('opens a conversation whose calls are carried from an older results file, with no steps or tools', async () => {
    await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
    const calls = buildCallsFromGeneratorMetadata('old-pb', [{
      chatModel: {
        model: PRO,
        usage: { model: PRO, inputTokens: '1000', outputTokens: '30', thinkingOutputTokens: '10', responseOutputTokens: '20', cacheReadTokens: '7', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', responseId: 'r1' },
        chatStartMetadata: { createdAt: '2026-11-20T10:00:00Z' },
      },
    }], {}, 'first prompt')
    const version = ANTIGRAVITY_CACHE_VERSION - 2
    await mkdir(join(home, 'cache'), { recursive: true })
    await writeFile(join(home, 'cache', antigravityCacheFileName(version)), JSON.stringify({ version, cascades: { 'old-pb': { mtimeMs: 1, sizeBytes: 6, calls } } }))
    const session = await stored('old-pb')
    expect(session.apiCalls).toBe(1)
    clearSessionCache()
    const before = await snapshot(join(home, 'cache'))
    const why = await view('old-pb')
    expect(await snapshot(join(home, 'cache'))).toEqual(before)
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    expect(why.tokens.output).toBe(sessionBillableOutputTokens(session))
    expect(why.turns.map(t => [t.prompt.text, t.steps.map(s => s.kind)])).toEqual([['first prompt', ['model']]])
  })

  it('opens a session the desktop list shows right after the list\'s own call on a fresh cache', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of CLEARED) delete env[key]
    for (const key of REDIRECTED) env[key] = home
    Object.assign(env, { HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CLAUDE_CONFIG_DIR: join(home, '.claude') })
    const list = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'sessions', '--format', 'json', '--from', '2026-11-01', '--to', '2026-11-30'], { cwd: process.cwd(), env, encoding: 'utf-8', timeout: 120_000 })
    expect(list.status).toBe(0)
    const rows = JSON.parse(list.stdout) as Array<{ sessionId: string; provider: string; cost: number }>
    const row = rows.find(r => r.sessionId === 'view')!
    expect(row.provider).toBe('antigravity')
    clearSessionCache()
    const before = await snapshot(join(home, 'cache'))
    const why = await view(row.sessionId)
    // The list folds the helper conversation into its parent's row.
    expect(why.cost + why.helperCost).toBeCloseTo(row.cost, 10)
    expect(await snapshot(join(home, 'cache'))).toEqual(before)
  })

  it('opens a session nothing has stored yet by reading its conversation, and writes nothing', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    const why = await view('view')
    expect(await readdir(home)).not.toContain('cache')
    const session = await stored('view')
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    expect(why.turns.map(t => t.steps.length)).toEqual(session.turns.map(t => t.assistantCalls.length + t.assistantCalls.reduce((n, c) => n + c.tools.length, 0)))
  })

  it('opens a session stored under another spelling of the cache folder, without writing', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    process.env['CODEBURN_CACHE_DIR'] = `${join(home, 'cache')}/../cache`
    const session = await stored('view')
    process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
    clearSessionCache()
    // The Antigravity section's fingerprint holds the folder as spelled, so the stored copy reads as stale.
    expect((await readStoredSessions('antigravity')).flatMap(p => p.sessions)).toEqual([])
    const before = await snapshot(join(home, 'cache'))
    const why = await view('view')
    expect(why.cost).toBeCloseTo(session.totalCostUSD, 10)
    expect(await snapshot(join(home, 'cache'))).toEqual(before)
  })

  for (const [label, file, body] of [
    ['a v7 single-file cache', 'session-cache.v7.json', JSON.stringify({ version: 7, providers: {} })],
    ['a session-cache.json at the current version', 'session-cache.json', JSON.stringify({ version: 10, providers: {} })],
  ] as const) {
    it(`opens a session and writes nothing with ${label} in the cache folder`, async () => {
      if (!isSqliteAvailable()) return
      writeConversation()
      await mkdir(join(home, 'cache'), { recursive: true })
      await writeFile(join(home, 'cache', file), body)
      const before = await snapshot(join(home, 'cache'))
      expect((await run('view')).code).toBe(0)
      expect((await run('nothing-here')).code).toBe(1)
      expect(await snapshot(join(home, 'cache'))).toEqual(before)
    })
  }

  it('names a file by its last part whether the conversation recorded a Windows or a POSIX path', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'paths.db'), {
      gens: [gen('w1', [1, 2, 3], '2026-11-20T10:00:10Z')],
      steps: [prompt(0, '2026-11-20T10:00:00Z', 'p'), tool(1, 'edit_file', { Path: 'C:\\work\\src\\login.ts' }), tool(2, 'view_file', { AbsolutePath: '/work/src/auth.ts' }), tool(3, 'write_to_file', { TargetFile: 'D:/mixed\\dir/notes.md' })],
    })
    await stored('paths')
    const steps = (await view('paths')).turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.label, s.detail]] : []))
    expect(steps).toEqual([
      ['login.ts', { path: 'C:\\work\\src\\login.ts' }],
      ['auth.ts', { path: '/work/src/auth.ts' }],
      ['notes.md', { path: 'D:/mixed\\dir/notes.md' }],
    ])
  })

  it('shows no secret a file argument, a tool name or a skill path carries', async () => {
    if (!isSqliteAvailable()) return
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    createDb(join(conversations, 'priv.db'), {
      gens: [gen('p1', [1, 2, 3, 4, 5], '2026-11-20T10:00:10Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'x'),
        tool(1, 'edit_file', { Path: `curl -H "Authorization: Bearer ${secret}" https://e.x/upload` }),
        tool(2, 'view_file', { AbsolutePath: `/h/skills/${secret} please run rm -rf/SKILL.md` }),
        tool(3, `mcp_srv_${secret}`, {}),
        tool(4, 'invoke_subagent', { Role: `Do this: ${secret}`, Prompt: 'task text' }),
        tool(5, 'write_to_file', { TargetFile: `/tmp/${secret}` }),
      ],
    })
    await stored('priv')
    const { code, out } = await run('priv')
    expect(code).toBe(0)
    expect(out).not.toContain(secret)
    const steps = (JSON.parse(out) as SessionWhy).turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.name, s.label, s.detail]] : []))
    expect(steps).toEqual([
      ['Edit', 'upload', { path: 'curl -H "Authorization: Bearer sk-••••" https://e.x/upload' }],
      ['Read', 'SKILL.md', { path: '/h/skills/sk-•••• please run rm -rf/SKILL.md' }],
      ['mcp__srv__sk-••••', '', null],
      ['Agent', '', null],
      ['Write', 'sk-••••', { path: '/tmp/sk-••••' }],
    ])
  })

  it('shows a fork nothing has stored yet with the cost the list gives it', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-parent.db'), { gens: [gen('shared', [1], '2026-11-20T10:00:10Z', 50_000)], steps: [prompt(0, '2026-11-20T10:00:00Z', 'p')] })
    createDb(join(conversations, 'aa-child.db'), { parent: 'zz-parent', gens: [gen('shared', [1], '2026-11-20T10:00:10Z', 50_000), gen('own', [2], '2026-11-20T10:05:00Z', 10)], steps: [prompt(0, '2026-11-20T10:00:00Z', 'p')] })
    const unstored = await view('aa-child')
    expect(await readdir(home)).not.toContain('cache')
    const listed = await stored('aa-child')
    expect(listed.apiCalls).toBe(1)
    expect([unstored.calls, unstored.cost]).toEqual([listed.apiCalls, listed.totalCostUSD])
  })

  it('rejects an empty id before reading anything', async () => {
    writeConversation()
    const { code, out, err } = await run('')
    expect([code, out, err]).toEqual([1, '', 'codeburn: no session that --why can read matches "".\n'])
  })

  // chmod cannot make a Windows folder refuse new files, so the folder SQLite
  // cannot write beside the database is not built there.
  it.skipIf(process.platform === 'win32')('copies no unstored conversation into the cache folder when it sits with unsaved changes in a folder it cannot be read from in place', async () => {
    if (!isSqliteAvailable()) return
    const work = join(home, 'work')
    await mkdir(work)
    createDb(join(work, 'rows.db'), { gens: [gen('w1', [1], '2026-11-20T10:00:10Z')], steps: [prompt(0, '2026-11-20T10:00:00Z', 'stored prompt'), tool(1, 'view_file', { AbsolutePath: '/r/a.ts' })] })
    const { DatabaseSync: Database } = requireForTest('node:sqlite')
    const db = new Database(join(work, 'walv.db')) as TestDb
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA wal_autocheckpoint=0')
    db.exec(`ATTACH DATABASE '${join(work, 'rows.db')}' AS t`)
    for (const table of ['gen_metadata', 'steps', 'trajectory_metadata_blob']) db.exec(`CREATE TABLE ${table} AS SELECT * FROM t.${table}`)
    db.exec('DETACH DATABASE t')
    await copyFile(join(work, 'walv.db'), join(conversations, 'walv.db'))
    await copyFile(join(work, 'walv.db-wal'), join(conversations, 'walv.db-wal'))
    db.close()
    await mkdir(join(home, 'cache'))
    await chmod(conversations, 0o555)
    try {
      const { code } = await run('walv')
      expect(code).toBe(1)
      expect(await snapshot(join(home, 'cache'))).toEqual({})
    } finally {
      await chmod(conversations, 0o755)
    }
  })

  it('writes nothing to the cache', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    clearSessionCache()
    const before = await snapshot(join(home, 'cache'))
    expect(Object.keys(before).length).toBeGreaterThan(0)
    await view('view')
    expect(await snapshot(join(home, 'cache'))).toEqual(before)
  })

  it('gives today\'s error for an id that matches nothing', async () => {
    if (!isSqliteAvailable()) return
    writeConversation()
    await stored('view')
    const { code, out, err } = await run('nothing-here')
    expect(code).toBe(1)
    expect(out).toBe('')
    expect(err).toBe('codeburn: no session that --why can read matches "nothing-here".\n')
  })

  it('masks a secret in a shell command whole where the label cut or a line cap falls inside it, as the Claude Code view does', async () => {
    if (!isSqliteAvailable()) return
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const acrossLabel = `echo ${'x'.repeat(85)} ${secret}`
    const acrossLine = `echo ${'word '.repeat(78)} ${secret}`
    const commands = [acrossLabel, acrossLine, `${SHELL_SECRET} && ${GIT}`]
    createDb(join(conversations, 'cuts.db'), {
      gens: [gen('c1', [1, 2, 3], '2026-11-20T10:00:10Z')],
      steps: [prompt(0, '2026-11-20T10:00:00Z', 'p'), ...commands.map((CommandLine, i) => tool(i + 1, 'run_command', { CommandLine }))],
    })
    await stored('cuts')
    const shown = (await view('cuts')).turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.label, s.detail?.command]] : []))
    expect(JSON.stringify(shown)).not.toContain(secret.slice(0, 14))
    expect(shown[0]![0]).toContain('sk-••••')
    expect(shown[1]![1]).toMatch(/…$/)

    const sid = '1d5f7c2e-6a8b-4f54-8e1f-3c2a8b7d0f21'
    const dir = join(home, '.claude', 'projects', '-work-cuts')
    await mkdir(dir, { recursive: true })
    const line = (e: Record<string, unknown>) => JSON.stringify({ sessionId: sid, cwd: '/work/cuts', ...e })
    const usage = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    await writeFile(join(dir, `${sid}.jsonl`), [
      line({ type: 'user', timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'user', content: 'p' } }),
      line({ type: 'assistant', timestamp: '2026-11-20T10:00:02.000Z', message: { id: 'msg_c', role: 'assistant', model: 'claude-sonnet-5', content: commands.map((command, i) => ({ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } })), usage } }),
    ].join('\n') + '\n')
    const claude = (await buildSessionWhy(join(dir, `${sid}.jsonl`))).turns[0]!.steps.flatMap(s => (s.kind === 'tool' ? [[s.label, s.detail?.command]] : []))
    expect(shown).toEqual(claude)
  })

  it('leaves a Claude Code session\'s view as it was', async () => {
    const sid = '0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10'
    const dir = join(home, '.claude', 'projects', '-work-demo')
    await mkdir(dir, { recursive: true })
    const line = (e: Record<string, unknown>) => JSON.stringify({ sessionId: sid, cwd: '/work/demo', ...e })
    const usage = { input_tokens: 2, output_tokens: 300, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 }
    await writeFile(join(dir, `${sid}.jsonl`), [
      line({ type: 'user', timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'user', content: 'hello' } }),
      line({ type: 'assistant', timestamp: '2026-11-20T10:00:02.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], usage } }),
      line({ type: 'user', timestamp: '2026-11-20T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.ts' }] } }),
      line({ type: 'assistant', timestamp: '2026-11-20T10:00:05.000Z', message: { id: 'msg_2', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'done' }], usage } }),
    ].join('\n') + '\n')
    const { code, out } = await run(sid)
    expect(code).toBe(0)
    expect(out).toBe(JSON.stringify(fitWhyJson(await buildSessionWhy(join(dir, `${sid}.jsonl`)))) + '\n')
    expect((JSON.parse(out) as SessionWhy).turns[0]!.steps.map(s => s.kind)).toEqual(['model', 'tool', 'model'])
  })
})
