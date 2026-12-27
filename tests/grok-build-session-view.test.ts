import { mkdirSync, rmSync, utimesSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runContextCommand } from '../src/context-tree.js'
import { buildGrokContextTree, findGrokSession, listRecentGrokSessions } from '../src/context-tree-grok.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo, clearShardMemo } from '../src/session-cache.js'
import { getCursorDbPath } from '../src/providers/cursor.js'
import { runSessionWhy, type SessionWhy, type WhyStep } from '../src/session-why.js'
import { aggregateSessions } from '../src/sessions-report.js'
import { bytes, chatDatabase, int, writeAgentHostChat, type Chat, type ChatTurn } from './helpers/agent-host-chat.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

const ROOT = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/grok-view-${process.pid}-${Date.now()}`
  process.env['GROK_HOME'] = `${root}/home/.grok`
  return root
})
const HOME = join(ROOT, 'home')
const HOST = join(HOME, '.grok', 'agent-host-daemon')
const CHAT = '019f0000-0000-7000-8000-00000000000a'
const HELPER = '019f0000-0000-7000-8000-00000000000b'
const OTHER = '019f0000-0000-7000-8000-00000000000c'
const T0 = Date.UTC(2026, 11, 15, 10)
const SECOND = 1000
// Tool kinds by the app's own numbers.
const [BASH, READ, EDIT, AGENT, MCP, MODE] = [1, 8, 12, 19, 15, 25]

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  process.env['HOME'] = HOME
  process.env['USERPROFILE'] = HOME
  process.env['XDG_CONFIG_HOME'] = join(HOME, '.config')
  process.env['APPDATA'] = join(HOME, 'AppData', 'Roaming')
  process.env['GROK_HOME'] = join(HOME, '.grok')
  process.env['CODEBURN_CACHE_DIR'] = join(ROOT, 'cache')
  await loadPricing()
})
afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  rmSync(ROOT, { recursive: true, force: true })
})

const newProcess = () => {
  clearSessionCache()
  clearLoadCacheMemo()
  clearShardMemo()
}

async function printed(run: () => Promise<unknown>): Promise<string> {
  let out = ''
  const add = (text: unknown) => { out += String(text); return true }
  vi.spyOn(process.stdout, 'write').mockImplementation(add)
  vi.spyOn(process.stderr, 'write').mockImplementation(add)
  vi.spyOn(console, 'log').mockImplementation(add)
  vi.spyOn(console, 'error').mockImplementation(add)
  await run()
  vi.restoreAllMocks()
  return out
}

const viewText = async (id = CHAT, format = 'table') => {
  newProcess()
  return printed(() => runSessionWhy(id, format))
}
const view = async (id = CHAT) => {
  const out = await viewText(id, 'json')
  // Past the notice of a database that is locked.
  return JSON.parse(out.slice(out.indexOf('{'))) as SessionWhy
}
type ToolStep = Extract<WhyStep, { kind: 'tool' }>
const toolsOf = (why: SessionWhy, turn = 0) => why.turns[turn]!.steps.filter((s): s is ToolStep => s.kind === 'tool')

const chat = (turns: ChatTurn[], over: Partial<Chat> = {}): Chat => ({ id: CHAT, title: 'Fix the login bug', workspace: '/Users/test/app', createdAt: T0, contextTokens: 60_000, turns, ...over })
const turn = (over: Partial<ChatTurn>): ChatTurn => ({ requestId: 'r1', at: T0, status: 2, model: 'grok-4.7', prompt: 'fix login', ...over })
const step = (tool: number, id: string, at: number, seconds: number, over: { args?: Buffer; result?: Buffer } = {}) =>
  ({ tool, id, at: T0 + at * SECOND, endAt: T0 + (at + seconds) * SECOND, ...over })
const said = (text: string, at: number, seconds = 1) => ({ text, at: T0 + at * SECOND, endAt: T0 + (at + seconds) * SECOND })
// The app holding one of its databases for itself.
async function whileLocked(path: string, run: () => Promise<void>) {
  const db = new DatabaseSync(path)
  db.exec('BEGIN EXCLUSIVE')
  try {
    await run()
  } finally {
    db.exec('ROLLBACK')
    db.close()
  }
}
const shell = (code: number, output: string) => `Exit code: ${code}\n\nCommand output:\n\n\`\`\`\n${output}\n\`\`\`\n\nTook 2s`

describe('a tool step of a Grok Build chat', () => {
  const failing = 'src/login.ts(12,3): error TS2322: Type string is not assignable to type number.'
  const DIFF = '--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n'
  const write = () => writeAgentHostChat(HOST, chat([turn({
    messages: [[
      { id: 'read', toolName: 'Read', args: { path: '/Users/test/app/src/login.ts' }, result: 'one\ntwo\nthree' },
      { id: 'bash', toolName: 'Shell', args: { command: 'npx tsc --noEmit', description: 'Check types' }, result: shell(2, failing) },
      { id: 'edit', toolName: 'StrReplace', args: { path: '/Users/test/app/src/login.ts', old_string: 'a', new_string: 'b' }, result: 'Done' },
      { id: 'mcp', toolName: 'CallDynamicTool', args: { namespace: 'docs', toolName: 'search_docs', arguments: { query: 'login flow' } }, result: 'found it' },
      { id: 'mode', toolName: 'CallDynamicTool', args: { namespace: 'cursor', toolName: 'SwitchMode', arguments: { target_mode_id: 'plan' } }, result: 'ok' },
    ], []],
    steps: [
      step(READ, 'read', 1, 1, { args: bytes(1, '/Users/test/app/src/login.ts'), result: bytes(1, bytes(1, 'one\ntwo\nthree')) }),
      step(BASH, 'bash', 2, 2, { args: bytes(1, 'npx tsc --noEmit'), result: bytes(2, int(3, 2), bytes(5, failing)) }),
      step(EDIT, 'edit', 4, 1, { args: bytes(1, '/Users/test/app/src/login.ts'), result: bytes(1, int(3, 1), int(4, 1), bytes(5, DIFF)) }),
      step(MCP, 'mcp', 5, 1, { args: Buffer.concat([bytes(4, 'docs'), bytes(5, 'search_docs')]), result: bytes(1, bytes(1, 'found it')) }),
      step(MODE, 'mode', 6, 1, { result: bytes(1, '') }),
      said('Done.', 8),
    ],
  })]))

  it('shows what was asked and what came back, with the error of one that failed', async () => {
    write()
    const [read, bash, edit, mcp, mode] = toolsOf(await view())
    expect(read).toMatchObject({ name: 'Read', label: 'login.ts', isError: false, resultChars: 13, detail: { path: '/Users/test/app/src/login.ts', lines: 3 } })
    expect(bash).toMatchObject({ name: 'Bash', label: 'npx tsc --noEmit', isError: true, error: { exitCode: 2, cause: expect.stringContaining('TS2322') } })
    expect(JSON.stringify(bash!.detail)).toContain('npx tsc --noEmit')
    expect(JSON.stringify(bash!.detail)).toContain('TS2322')
    expect(JSON.stringify(bash!.detail)).not.toContain('Command output')
    expect((await viewText()).split('\n')[1]).toMatch(/^app · 019f0000 · /)
    expect(edit).toMatchObject({ name: 'Edit', label: 'login.ts', detail: { path: '/Users/test/app/src/login.ts' } })
    expect(JSON.stringify(edit!.detail!.diff)).toContain('const a = 2')
    expect(mcp).toMatchObject({ name: 'mcp__docs__search_docs', label: 'login flow' })
    expect(mode).toMatchObject({ name: 'SwitchMode', label: 'plan' })
  })

  it('keeps the stored steps when the chat is no longer on disk', async () => {
    const dir = write()
    newProcess()
    await parseAllSessions(undefined, 'cursor')
    const before = await view()
    rmSync(join(dir, 'session.sqlite'))
    const after = await view()
    expect(after.cost).toBe(before.cost)
    expect(toolsOf(after).map(s => s.name)).toEqual(toolsOf(before).map(s => s.name))
    expect(toolsOf(after)[1]).toMatchObject({ isError: true, error: { exitCode: 2, cause: 'non-zero exit' } })
    expect(after).not.toHaveProperty('context')
    expect(after.findings.map(f => f.kind)).not.toContain('failed')
  })
})

describe('a tool step whose text is not all there', () => {
  it('leaves another step\'s text to that step when two of one tool began together', async () => {
    writeAgentHostChat(HOST, chat([turn({
      messages: [[{ id: 'b', toolName: 'Read', args: { path: '/app/b.ts' }, result: 'B1\nB2\nB3' }], []],
      steps: [
        step(READ, 'a', 1, 1, { args: bytes(1, '/app/a.ts'), result: bytes(1, bytes(1, 'only A')) }),
        step(READ, 'b', 1, 1, { args: bytes(1, '/app/b.ts'), result: bytes(1, bytes(1, 'B1\nB2\nB3')) }),
      ],
    })]))
    expect(toolsOf(await view()).map(s => [s.label, s.detail])).toEqual([['a.ts', { path: '/app/a.ts' }], ['b.ts', { path: '/app/b.ts', lines: 3 }]])
  })

  it('keeps a code block inside an output, the size of a result it cannot show, and a refused step apart from a failed one', async () => {
    const output = 'intro\n```\ncode\n```\nTypeError: the real failure at the end'
    writeAgentHostChat(HOST, chat([turn({
      messages: [[
        { id: 'fails', toolName: 'Shell', args: { command: 'node build.js' }, result: shell(1, output) },
        { id: 'gone', toolName: 'Read', args: { path: '/a/gone.ts' } },
        { id: 'deny', toolName: 'Shell', args: { command: 'rm -rf build' }, result: 'The user chose not to run this command.' },
      ], []],
      steps: [
        step(BASH, 'fails', 1, 1, { args: bytes(1, 'node build.js'), result: bytes(2, int(3, 1), bytes(5, output)) }),
        step(READ, 'gone', 3, 1, { args: bytes(1, '/a/gone.ts'), result: bytes(1, bytes(1, 'y'.repeat(7000))) }),
        step(BASH, 'deny', 4, 1, { args: bytes(1, 'rm -rf build'), result: bytes(4, '') }),
        said('Done.', 8),
      ],
    })]))
    const why = await view()
    const [fails, gone] = toolsOf(why)
    expect(fails!.error!.cause).toBe('TypeError: the real failure at the end')
    expect(gone).toMatchObject({ resultChars: 7000, detail: { path: '/a/gone.ts' } })
    expect(gone!.detail).not.toHaveProperty('lines')
    expect(why.findings.flatMap(f => (f.kind === 'failed' ? [f.userStopped] : []))).toEqual([false, true])
    expect(await viewText()).toContain('One step failed along the way.')
  })
})

describe('a chat that is not all in one place', () => {
  it('opens in the folder that holds its turns when an older store has its start', async () => {
    const path = getCursorDbPath()
    expect(path.startsWith(HOME)).toBe(true)
    mkdirSync(dirname(path), { recursive: true })
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)')
    const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)')
    put.run(`composerData:${CHAT}`, JSON.stringify({ promptTokenBreakdown: { totalUsedTokens: 30_000 }, createdAt: T0, modelConfig: { modelName: 'grok-4.7' } }))
    put.run(`bubbleId:${CHAT}:b0`, JSON.stringify({ type: 1, requestId: 'r1', text: 'old prompt', createdAt: new Date(T0).toISOString() }))
    put.run(`bubbleId:${CHAT}:b1`, JSON.stringify({ type: 2, requestId: 'r1', text: 'old answer', createdAt: new Date(T0 + SECOND).toISOString(), tokenCount: { inputTokens: 30000, outputTokens: 50 } }))
    db.close()
    writeAgentHostChat(HOST, chat([turn({ steps: [{ text: 'old answer' }] }), turn({ requestId: 'r2', prompt: 'and now', at: T0 + 200 * SECOND, steps: [said('new answer', 201)] })], { copiedAt: T0 + 100 * SECOND }))
    expect((await view()).turns.map(t => t.prompt.text)).toEqual(['and now'])
  })

  it('reads today\'s folder, not the copy one of the app\'s older folders kept', async () => {
    const first = turn({ steps: [said('Hi.', 1)] })
    writeAgentHostChat(HOST, chat([first, turn({ requestId: 'r2', at: T0 + 60 * SECOND, mode: 3, steps: [said('Hm.', 63)] })], { contextTokens: 90_000 }))
    writeAgentHostChat(join(HOME, '.cursor-agents'), chat([first], { contextTokens: 20_000 }))
    const why = await view()
    expect(why.context!.used).toBe(90_000)
    expect(why.turns[1]!.mode).toBe('plan')
  })

  it('shows what is stored while the app holds its databases', async () => {
    writeAgentHostChat(HOST, chat([turn({ steps: [said('Hi.', 1)] })]))
    writeAgentHostChat(HOST, chat([turn({ requestId: 'h', at: T0 + 2 * SECOND, steps: [said('Hi.', 3)] })], { id: HELPER, parent: CHAT, parentCall: 'c' }))
    newProcess()
    await parseAllSessions(undefined, 'cursor')
    const { cost } = await view()
    await whileLocked(join(HOST, 'data.sqlite'), async () => {
      expect((await view()).cost).toBe(cost)
      expect((await listRecentGrokSessions()).map(s => s.sessionId)).toContain(CHAT)
    })
    await whileLocked(chatDatabase(HOST, CHAT), async () => {
      expect((await view()).cost).toBe(cost)
      expect(await printed(() => runContextCommand(CHAT, { provider: 'grok' }))).toBe('codeburn: could not read Grok Build session 019f0000: database is locked')
      expect(process.exitCode).toBe(1)
    })
  })
})

describe('a prompt of a Grok Build chat', () => {
  it('says its mode and that the app ran it again, and not when neither applies', async () => {
    writeAgentHostChat(HOST, chat([
      turn({ mode: 3, attempts: 2, steps: [said('A plan.', 1)] }),
      turn({ requestId: 'r2', at: T0 + 60 * SECOND, mode: 1, attempts: 1, steps: [said('Done.', 61)] }),
    ]))
    const why = await view()
    expect(why.turns[0]).toMatchObject({ mode: 'plan', attempts: 2 })
    expect(why.turns[1]).not.toHaveProperty('mode')
    expect(why.turns[1]).not.toHaveProperty('attempts')
    expect(await viewText()).toContain('[plan mode] [run 2 times] fix login')
  })

  it('shows the goal of the chat', async () => {
    writeAgentHostChat(HOST, chat([turn({ steps: [said('Done.', 1)] })], { goal: { objective: 'Ship\nthe login fix', status: 3, activeMs: 90_000, continuations: 2 } }))
    expect((await view()).goal).toEqual({ objective: 'Ship\nthe login fix', status: 'complete', activeMs: 90_000, continuations: 2 })
    expect(await viewText()).toContain('Goal (complete, 1m 30s active, continued 2 times): Ship the login fix')
  })

  it('counts what a large result cost to send again, as new input where the app saves no cache writes', async () => {
    const log = 'x'.repeat(120_000)
    const later = Array.from({ length: 6 }, (_, i) => turn({ requestId: `n${i}`, at: T0 + (60 + i) * SECOND, steps: [said('Done.', 60 + i)] }))
    writeAgentHostChat(HOST, chat([turn({
      messages: [[{ id: 'bash', toolName: 'Shell', args: { command: 'npm test' }, result: shell(0, log) }], []],
      steps: [step(BASH, 'bash', 1, 1, { args: bytes(1, 'npm test'), result: bytes(1, int(3, 0), bytes(5, log)) }), said('Done.', 3)],
    }), ...later]))
    const carry = (await view()).findings.find(f => f.kind === 'carry')
    expect(carry).toMatchObject({ asInput: true, turn: 1 })
    expect(carry!.usd).toBeGreaterThan(0)
  })

  it('counts it only until a summary, and not at all once an edited message took it out', async () => {
    const log = 'x'.repeat(120_000)
    const bash = { id: 'bash', toolName: 'Shell', args: { command: 'npm test' }, result: shell(0, log) }
    const ran = (at: number) => step(BASH, 'bash', at, 1, { args: bytes(1, 'npm test'), result: bytes(1, int(3, 0), bytes(5, log)) })
    const read = (id: string) => ({ id, toolName: 'Read', args: { path: 'a.ts' }, result: 'ok' })
    const later = Array.from({ length: 6 }, (_, i) => turn({ requestId: `n${i}`, at: T0 + (60 + i) * SECOND, steps: [said('Done.', 60 + i)] }))
    const carried = async () => (await view()).findings.flatMap(f => (f.kind === 'carry' ? [f.calls] : []))

    writeAgentHostChat(HOST, chat([turn({
      messages: [[bash], [read('q')], [read('q2')], []], cutBefore: 2,
      steps: [ran(1), said('Read it.', 4), step(READ, 'q', 5, 1), said('After the summary.', 10), step(READ, 'q2', 12, 1), said('Done.', 14)],
    }), ...later]))
    expect((await view()).turns[0]!.compactions).toEqual([new Date(T0 + 10 * SECOND).toISOString()])
    expect(await carried()).toEqual([1])

    writeAgentHostChat(HOST, chat([turn({ requestId: 'r0', steps: [said('Hi.', 0.5)] }), turn({ at: T0 + SECOND, dropped: true, messages: [[bash], []], steps: [ran(2), said('Done.', 4)] }), ...later]))
    expect(await carried()).toEqual([])
  })

  it('keeps the mode, the runs and the size of a prompt with that prompt when the next one was already waiting', async () => {
    writeAgentHostChat(HOST, chat([
      turn({ prompt: 'first', steps: [said('ok', 10)] }),
      turn({ requestId: 'r2', at: T0 + 5 * SECOND, prompt: `second ${'p'.repeat(60_000)}`, mode: 3, attempts: 3, steps: [said('ok', 20)] }),
      ...Array.from({ length: 4 }, (_, i) => turn({ requestId: `n${i}`, at: T0 + (60 + i) * SECOND, steps: [said('Done.', 61 + i)] })),
    ]))
    const why = await view()
    expect(why.turns.slice(0, 2).map(t => [t.mode, t.attempts])).toEqual([[undefined, undefined], ['plan', 3]])
    expect(why.findings.flatMap(f => (f.kind === 'carry' ? [f.turn] : []))).toEqual([2])
  })
})

describe('a helper of a Grok Build chat', () => {
  const task = 'Read every file.\nThen report.'
  const parent = (over: { result?: Buffer; steps?: ChatTurn['steps'] } = {}) => chat([
    turn({ requestId: 'r0', at: T0 - 60 * SECOND, steps: [said('Hello.', -59)] }),
    turn({
      messages: [[{ id: 'task', toolName: 'CallDynamicTool', args: { namespace: 'cursor', toolName: 'Task', arguments: { description: 'Survey the code', subagent_type: 'explore', prompt: task } }, result: 'All files read.' }], []],
      steps: over.steps ?? [step(AGENT, 'task', 2, 20, { result: over.result ?? bytes(1, bytes(1, '')) }), said('Done.', 24)],
    }),
  ])
  const helper = (parentCall?: string, over: Partial<ChatTurn> = {}) => chat(
    [turn({ requestId: 'h1', at: T0 + 3 * SECOND, endAt: T0 + 20 * SECOND, prompt: task, steps: [said('All files read.', 4, 10)], ...over })],
    { id: HELPER, title: 'Survey', parent: CHAT, ...(parentCall ? { parentCall } : {}) },
  )
  const readHelper = async () => {
    const why = await view()
    expect(why.turns.map(t => t.helpers.length)).toEqual([0, 1])
    return { why, agent: why.turns[1]!.helpers[0]!, task: toolsOf(why, 1).find(s => s.name === 'Agent') }
  }

  it('sits on the step that started it, with its task and when its report was read', async () => {
    writeAgentHostChat(HOST, parent())
    writeAgentHostChat(HOST, helper('task'))
    const { agent, task: started } = await readHelper()
    expect(agent).toMatchObject({
      id: HELPER, description: 'Survey the code', agentType: 'explore', task: 'Read every file.', state: 'done', background: false, loose: false,
      delegatedAt: new Date(T0 + 2 * SECOND).toISOString(), handedBackAt: new Date(T0 + 22 * SECOND).toISOString(), handedBackIn: 2,
    })
    expect(agent.taskTokensEst).toBeGreaterThan(0)
    expect(agent.handBackCost).toBeGreaterThan(0)
    expect(started).toMatchObject({ label: 'Survey the code', helperCost: agent.cost, detail: { helper: { id: HELPER } } })
  })

  it('reports nothing read back from one left running in the background', async () => {
    writeAgentHostChat(HOST, parent({ result: bytes(1, int(3, 1)) }))
    writeAgentHostChat(HOST, helper('task'))
    expect((await readHelper()).agent).toMatchObject({ background: true, loose: false, handedBackAt: null, handedBackIn: null, handBackCost: 0, state: 'done' })
  })

  it('keeps its task when the app dropped the step, and says only how it ended', async () => {
    writeAgentHostChat(HOST, parent({ steps: [said('Looking.', 1), said('Done.', 24)] }))
    writeAgentHostChat(HOST, helper('task', { status: 4, reason: 1 }))
    const { agent, task: started } = await readHelper()
    expect(started).toBeUndefined()
    expect(agent).toMatchObject({ description: 'Survey the code', agentType: 'explore', loose: true, handedBackAt: null, state: 'stopped' })
  })

  it('is stopped when it failed or was cut off, and reports nothing back when its start failed', async () => {
    writeAgentHostChat(HOST, parent({ result: bytes(1, int(3, 1)) }))
    for (const status of [3, 4]) {
      writeAgentHostChat(HOST, helper('task', { status }))
      expect((await readHelper()).agent.state).toBe('stopped')
    }
    writeAgentHostChat(HOST, parent({ result: bytes(2, bytes(1, 'Subagent failed')) }))
    writeAgentHostChat(HOST, helper('task', { status: 4, reason: 1 }))
    expect((await readHelper()).agent).toMatchObject({ state: 'stopped', handedBackAt: null, handBackCost: 0 })
  })

  it('brings the helpers it started itself', async () => {
    writeAgentHostChat(HOST, parent())
    writeAgentHostChat(HOST, helper('task', {
      messages: [[{ id: 'deeper', toolName: 'CallDynamicTool', args: { namespace: 'cursor', toolName: 'Task', arguments: { description: 'Look deeper', subagent_type: 'explore', prompt: 'Dig.' } }, result: 'ok' }], []],
      steps: [step(AGENT, 'deeper', 5, 5, { result: bytes(1, bytes(1, '')) }), said('All files read.', 12)],
    }))
    writeAgentHostChat(HOST, chat([turn({ requestId: 'g1', at: T0 + 6 * SECOND, endAt: T0 + 9 * SECOND, steps: [said('Dug.', 7)] })], { id: OTHER, title: 'Deeper', parent: HELPER, parentCall: 'deeper' }))
    const why = await view()
    const helpers = why.turns[1]!.helpers
    expect(helpers.map(h => [h.id, h.parentId, h.nested, h.loose, h.description])).toEqual([[HELPER, null, false, false, 'Survey the code'], [OTHER, HELPER, true, false, 'Look deeper']])
    expect(why.helperCost).toBeCloseTo(helpers[0]!.cost + helpers[1]!.cost, 12)
    expect(helpers[1]!.cost).toBe((await view(OTHER)).cost)
  })

  it('goes with the prompt before it when the app did not record its call', async () => {
    writeAgentHostChat(HOST, parent())
    writeAgentHostChat(HOST, helper())
    expect((await readHelper()).agent).toMatchObject({ description: 'Survey', agentType: '', task: '', loose: true })
  })
})

describe('the context of a Grok Build chat', () => {
  const parts = [{ id: 'system', label: 'System prompt', tokens: 2000 }, { id: 'tools', label: 'Tool definitions', tokens: 1000 }, { id: 'rules', label: 'Rules', tokens: 0 }, { id: 'conversation', label: 'Conversation', tokens: 57_000 }]
  const tools = [{ label: 'Read', tokens: 300 }, { label: 'Shell', tokens: 900 }]
  const withContext = (limit: number, turns = [turn({ steps: [said('Done.', 1)] })]) => chat(turns, { context: { limit, parts, tools } })

  it('is what the app counted, against its limit unless it is past that', async () => {
    writeAgentHostChat(HOST, withContext(200_000))
    expect((await view()).context).toEqual({ used: 60_000, window: 200_000, parts: parts.filter(p => p.tokens > 0) })
    expect(await viewText()).toMatch(/Context at the last call: 60K tokens of 200K \(30%\)\n\s+2K\s+3%\s+System prompt/)
    writeAgentHostChat(HOST, withContext(50_000))
    expect((await view()).context!.window).toBeNull()
  })

  it('splits by role and tool what is in it, and what an edited message took out', async () => {
    writeAgentHostChat(HOST, withContext(200_000, [
      turn({ steps: [said('Hi.', 1)] }),
      turn({ requestId: 'r2', dropped: true, prompt: 'x'.repeat(4000), steps: [said('Dropped.', 2)] }),
      turn({
        requestId: 'r3', prompt: 'go on',
        messages: [[{ id: 'read', toolName: 'Read', args: { path: 'a.ts' }, result: 'y'.repeat(400) }], []],
        steps: [step(READ, 'read', 3, 1), said('Done.', 5)],
      }),
    ]))
    const tree = await buildGrokContextTree((await findGrokSession(CHAT.slice(0, 30)))!)
    expect(tree).toMatchObject({ session: { sessionId: CHAT, project: 'app' }, model: 'grok-4.7', compactions: 0, reported: { context: 60_000, window: 200_000 } })
    expect(tree.parts).toEqual([
      { label: 'System prompt', tokens: 2000 },
      { label: 'Tool definitions', tokens: 1000, items: [{ label: 'Shell', tokens: 750 }, { label: 'Read', tokens: 250 }] },
      { label: 'Conversation', tokens: 57_000 },
    ])
    expect(tree.full.tokens - tree.effective.tokens).toBe(1000)
    expect(tree.effective.assistant.byTool).toEqual([{ tool: 'Read', count: 1, tokens: expect.any(Number) }])
    expect(tree.effective.toolResult).toEqual({ count: 1, tokens: 100 })
    expect(tree.effective.user.count).toBe(2)
  })

  it('says whose count it is when the app kept only the total', async () => {
    writeAgentHostChat(HOST, chat([turn({ steps: [said('Done.', 1)] })]))
    expect((await buildGrokContextTree((await findGrokSession(CHAT))!)).parts).toEqual([])
    const out = await printed(() => runContextCommand(CHAT, { provider: 'grok' }))
    expect(out).toContain("is the app's own count")
    expect(out).not.toContain('What fills it')
    expect(out).not.toContain('(derived)')
    expect(out).toMatch(/tool\s+0x\s+0 tokens/)
  })

  it('counts a summary as one, and what it replaced only in the whole chat', async () => {
    writeAgentHostChat(HOST, withContext(200_000, [turn({ steps: [said('Hi.', 1)], messages: [[], []], cutBefore: 1 }), turn({ requestId: 'r2', summarized: true, steps: [said('Done.', 5)] })]))
    const tree = await buildGrokContextTree((await findGrokSession(CHAT))!)
    expect(tree.compactions).toBeGreaterThan(0)
    expect(tree.effective.user.compactSummary.count).toBe(1)
    expect(tree.full.messages).toBeGreaterThan(tree.effective.messages)
  })

  it('counts a message each time it was sent, and a chat summarized last as summarized', async () => {
    const same = (requestId: string, at: number) => turn({ requestId, prompt: 'again', at: T0 + at * SECOND, steps: [said('Done.', at)] })
    writeAgentHostChat(HOST, chat([same('r1', 1), same('r1', 2), same('r1', 3)]))
    expect((await buildGrokContextTree((await findGrokSession(CHAT))!)).effective).toMatchObject({ messages: 6, user: { count: 3 } })
    writeAgentHostChat(HOST, chat([turn({ messages: [[], []], cutBefore: 1, steps: [said('Hi.', 1)] })]))
    expect((await buildGrokContextTree((await findGrokSession(CHAT))!)).compactions).toBe(1)
  })

  it('hides a secret in the name of a part', async () => {
    writeAgentHostChat(HOST, chat([turn({ steps: [said('Done.', 1)] })], { context: { limit: 200_000, parts: [{ id: 'mcp', label: 'password=hunter2hunter2', tokens: 10 }] } }))
    expect(await viewText()).not.toContain('hunter2')
  })

  it('opens the chat, not its helper, by the start of an id they share', async () => {
    const [own, its] = ['019f1234-5678-7abc-8000-00000000000a', '019f1234-9999-7abc-8000-00000000000b']
    writeAgentHostChat(HOST, chat([turn({ steps: [said('x', 1)] })], { id: own }))
    const older = new Date(Date.now() - 60_000)
    utimesSync(chatDatabase(HOST, own), older, older)
    writeAgentHostChat(HOST, chat([turn({ requestId: 'h', steps: [said('x', 3)] })], { id: its, parent: own }))
    expect((await findGrokSession('019f1234'))!.sessionId).toBe(own)
    expect((await findGrokSession('019f1234-9'))!.sessionId).toBe(its)
  })

  it('lists chats a person started, newest first, and finds a helper\'s by its id', async () => {
    writeAgentHostChat(HOST, withContext(200_000))
    writeAgentHostChat(HOST, { ...withContext(200_000), id: HELPER, parent: CHAT })
    writeAgentHostChat(join(HOME, '.grok', 'agent-host'), { ...withContext(200_000), id: OTHER, title: 'From the terminal' })
    expect((await listRecentGrokSessions()).map(s => s.title).sort()).toEqual(['Fix the login bug', 'From the terminal'])
    expect(await listRecentGrokSessions(1)).toHaveLength(1)
    expect((await findGrokSession(HELPER))!.sessionId).toBe(HELPER)
    expect(await findGrokSession('nope')).toBeNull()
  })

  it('prints both from the command, and says when there is no such chat', async () => {
    writeAgentHostChat(HOST, withContext(200_000))
    const out = await printed(() => runContextCommand(CHAT.slice(0, 30), { provider: 'grok' }))
    expect(out).toContain('What fills it')
    expect(out).toMatch(/Shell\s+750/)
    expect(out).not.toContain('system prompt, tools & memory (derived)')
    expect(await printed(() => runContextCommand(undefined, { provider: 'grok', list: true }))).toContain('Recent Grok Build sessions')
    expect(await printed(() => runContextCommand('nope', { provider: 'grok' }))).toContain('No grok session matching "nope".')
  })
})

it('marks the sessions a view can be opened for', async () => {
  writeAgentHostChat(HOST, chat([turn({ steps: [said('Done.', 1)] })]))
  newProcess()
  expect(aggregateSessions(await parseAllSessions(undefined, 'cursor')).map(row => row.hasView)).toEqual([true])
})
