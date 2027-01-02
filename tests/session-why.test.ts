import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { calculateCost, getModelCosts, loadPricing } from '../src/models.js'
import { buildSessionWhy, partsOf, errorCause, findingText, fitWhyJson, redact, renderSessionWhyText, runSessionWhy, type SessionWhy, type WhyFinding, type WhyStep } from '../src/session-why.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'
import { CLEARED, REDIRECTED } from './setup/env-isolation-vars.js'

const SID = '0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10'
const FABLE = 'claude-fable-5-1'
const SONNET = 'claude-sonnet-5'
type Usage = { in?: number; out: number; cr: number; cw: number; cw1h?: number }
type Tool = { id: string; name: string; input: Record<string, unknown> }

// A tiny transcript writer: entries in time order, assistant messages streamed
// as one chunk per content block (same id, same usage) the way Claude Code writes them.
function transcript(start: string) {
  let t = Date.parse(start)
  let n = 0
  const lines: string[] = []
  const iso = () => new Date(t).toISOString()
  const push = (e: Record<string, unknown>) => lines.push(JSON.stringify({ sessionId: SID, cwd: '/work/demo', timestamp: iso(), ...e }))
  return {
    lines,
    wait: (ms: number) => { t += ms },
    prompt: (text: string) => push({ type: 'user', message: { role: 'user', content: text } }),
    note: (text: string) => push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }),
    call: (model: string, u: Usage, tools: Tool[] = [], streamMs = 2000) => {
      const id = `msg_${++n}_${Math.random().toString(36).slice(2, 7)}`
      const usage = { input_tokens: u.in ?? 2, output_tokens: u.out, cache_read_input_tokens: u.cr, cache_creation_input_tokens: u.cw, cache_creation: { ephemeral_5m_input_tokens: u.cw - (u.cw1h ?? 0), ephemeral_1h_input_tokens: u.cw1h ?? 0 } }
      t += streamMs
      push({ type: 'assistant', message: { id, role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage } })
      for (const tool of tools) push({ type: 'assistant', message: { id, role: 'assistant', model, content: [{ type: 'tool_use', ...tool }], usage } })
    },
    result: (id: string, text: string, ms: number, opts: { isError?: boolean; tur?: Record<string, unknown> } = {}) => {
      t += ms
      push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: opts.isError === true }] }, toolUseResult: opts.tur ?? {} })
    },
    raw: (e: Record<string, unknown>) => push(e),
  }
}

const TRACEBACK = [
  'Exit code 1',
  'tests/test_parse.py F',
  'error: something earlier looked wrong',
  'Traceback (most recent call last):',
  '  File "/work/demo/tests/test_parse.py", line 9, in test_parse',
  '    parse("x")',
  '  File "/work/demo/src/parse.py", line 41, in parse',
  '    raise ValueError("bad token")',
  'ValueError: bad token',
  '1 failed in 0.20s',
].join('\n')

let home = ''
let why: SessionWhy

async function writeFixture(root: string): Promise<void> {
  const dir = join(root, '.claude', 'projects', '-work-demo')
  await mkdir(join(dir, SID, 'subagents'), { recursive: true })
  const m = transcript('2026-09-10T10:00:00.000Z')
  m.raw({ type: 'ai-title', aiTitle: 'Fix the parser' })

  // Prompt 1: a failing test (traceback), an edit, the passing re-run.
  m.prompt('Fix the parser bug and run the tests. token=sk-abcdefghijklmnop1234')
  m.wait(1000)
  m.call(FABLE, { out: 400, cr: 20_000, cw: 30_000, cw1h: 30_000 }, [{ id: 'b1', name: 'Bash', input: { command: 'cd /work/demo && pytest -q', description: 'Run the tests' } }])
  m.result('b1', TRACEBACK, 3000, { isError: true })
  m.call(FABLE, { out: 300, cr: 50_000, cw: 1_000, cw1h: 1_000 }, [{ id: 'e1', name: 'Edit', input: { file_path: '/work/demo/src/parse.py' } }])
  m.result('e1', 'updated', 200, { tur: { structuredPatch: [{ oldStart: 40, oldLines: 1, newStart: 40, newLines: 1, lines: ['-    raise ValueError("bad token")', '+    return None'] }] } })
  m.call(FABLE, { out: 100, cr: 51_000, cw: 500, cw1h: 500 }, [{ id: 'b2', name: 'Bash', input: { command: 'pytest -q' } }])
  m.result('b2', '1 passed', 2000)
  m.call(FABLE, { out: 200, cr: 51_500, cw: 300, cw1h: 300 })
  m.raw({ type: 'system', subtype: 'turn_duration', durationMs: 15_000 })

  // Prompt 2: two helpers; helper 1 launches a nested helper. A background
  // result arrives after 90s with nothing running, then a slow call.
  m.wait(30_000)
  m.prompt('Review both modules in parallel.')
  m.wait(1000)
  m.call(FABLE, { out: 600, cr: 51_800, cw: 900, cw1h: 900 }, [
    { id: 'a1', name: 'Agent', input: { description: 'Review module 1', prompt: 'p', subagent_type: 'general-purpose' } },
    { id: 'a2', name: 'Agent', input: { description: 'Review module 2', prompt: 'p', subagent_type: 'general-purpose' } },
  ])
  m.result('a1', 'done', 20_000, { tur: { agentId: 'x1' } })
  m.result('a2', 'done', 1000, { tur: { agentId: 'x2' } })
  m.note('Another Claude session sent a message: review of module 2 is done')
  m.call(FABLE, { out: 100, cr: 52_700, cw: 400, cw1h: 400 }, [{ id: 'b3', name: 'Bash', input: { command: 'sleep 1 &' } }])
  m.result('b3', 'started', 1000)
  m.result('bg', 'background job finished', 90_000)
  m.call(FABLE, { out: 6_000, cr: 53_100, cw: 300, cw1h: 300 }, [], 70_000)

  // Prompt 3: a large read rides along until the compaction.
  m.wait(10_000)
  m.prompt('Summarize the log.')
  m.wait(1000)
  m.call(FABLE, { out: 80, cr: 53_400, cw: 200, cw1h: 200 }, [{ id: 'r1', name: 'Read', input: { file_path: '/work/demo/app.log' } }])
  m.result('r1', 'x'.repeat(60_000), 500, { tur: { file: { numLines: 1 } } })
  m.call(FABLE, { out: 90, cr: 53_600, cw: 15_000, cw1h: 15_000 })
  m.call(FABLE, { out: 90, cr: 68_600, cw: 100, cw1h: 100 })
  m.wait(100)
  m.raw({ type: 'system', subtype: 'compact_boundary' })
  m.wait(1000)
  m.call(FABLE, { out: 90, cr: 10_000, cw: 100, cw1h: 100 })
  await writeFile(join(dir, `${SID}.jsonl`), m.lines.join('\n') + '\n')

  const helper = async (agentId: string, toolUseId: string, description: string, calls: Array<{ u: Usage; tools?: Tool[] }>, start: string) => {
    const h = transcript(start)
    h.raw({ type: 'user', isSidechain: true, message: { role: 'user', content: 'review' } })
    for (const c of calls) { h.wait(1000); h.call(SONNET, c.u, c.tools) }
    await writeFile(join(dir, SID, 'subagents', `agent-${agentId}.jsonl`), h.lines.map(l => l.replace('"sessionId"', '"isSidechain":true,"sessionId"')).join('\n') + '\n')
    await writeFile(join(dir, SID, 'subagents', `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description, toolUseId }))
  }
  await helper('x1', 'a1', 'Review module 1', [
    { u: { out: 3_000, cr: 30_000, cw: 8_000, cw1h: 8_000 } },
    { u: { out: 2_000, cr: 38_000, cw: 4_000, cw1h: 4_000 }, tools: [{ id: 'n1', name: 'Agent', input: { description: 'Deep check' } }] },
    { u: { out: 1_000, cr: 42_000, cw: 1_000, cw1h: 1_000 } },
  ], '2026-09-10T10:00:50.000Z')
  await helper('x2', 'a2', 'Review module 2', [
    { u: { out: 2_500, cr: 30_000, cw: 9_000, cw1h: 9_000 } },
    { u: { out: 1_500, cr: 39_000, cw: 2_000, cw1h: 2_000 } },
  ], '2026-09-10T10:00:51.000Z')
  await helper('x3', 'n1', 'Deep check', [{ u: { out: 4_000, cr: 20_000, cw: 6_000, cw1h: 6_000 } }], '2026-09-10T10:00:58.000Z')
}

function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of CLEARED) delete env[key]
  for (const key of REDIRECTED) env[key] = home
  env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  env.CODEBURN_CACHE_DIR = join(home, '.cache', 'codeburn')
  return env
}
const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env: cliEnv(), encoding: 'utf-8', timeout: 120_000 })
const find = <K extends WhyFinding['kind']>(kind: K) => why.findings.filter((f): f is Extract<WhyFinding, { kind: K }> => f.kind === kind)

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-why-'))
  await writeFixture(home)
  await loadPricing()
  why = await buildSessionWhy(join(home, '.claude', 'projects', '-work-demo', `${SID}.jsonl`))
})
afterAll(async () => { await rm(home, { recursive: true, force: true }) })

describe('session cost diagnosis: reconciliation', () => {
  it('matches `codeburn sessions` for the session, its turns and its helpers', () => {
    const run = cli('sessions', '--format', 'json', '--period', 'lifetime')
    expect(run.status, run.stderr).toBe(0)
    type Row = { sessionId: string; cost: number; calls: number; turns: number }
    const rows = JSON.parse(run.stdout) as Array<Row & { subagents?: Row[] }>
    const row = rows.find(r => r.sessionId === SID)!
    expect(row).toBeDefined()
    // The parent row folds its helpers in and lists them under `subagents`.
    const helperRows = row.subagents ?? []
    expect(helperRows).toHaveLength(3)
    expect(rows.some(r => r.sessionId.startsWith('agent-'))).toBe(false)
    const helpers = (pick: (r: Row) => number) => helperRows.reduce((s, r) => s + pick(r), 0)
    const ownCost = row.cost - helpers(r => r.cost)
    expect(Math.abs(why.cost - ownCost)).toBeLessThan(1e-9)
    expect(Math.abs(why.turns.reduce((s, t) => s + t.cost, 0) - ownCost)).toBeLessThan(1e-9)
    expect(why.calls).toBe(row.calls - helpers(r => r.calls))
    // `sessions` counts the injected hand-back as its own turn; the view folds it into prompt 2.
    expect(why.turns.length).toBe(row.turns - helpers(r => r.turns) - 1)
    expect(Math.abs(why.helperCost - helpers(r => r.cost))).toBeLessThan(1e-9)
  })

  it('reads a Claude session from its transcript, whatever an older reader stored', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, '.cache', 'codeburn-older'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    try {
      clearSessionCache()
      await parseAllSessions(undefined, 'claude')
      clearSessionCache()
      const disk = await readCacheOnDisk()
      const section = disk.providers['claude']!
      for (const file of Object.values(section.files)) for (const t of file.turns) for (const c of t.calls) c.usage.outputTokens += 1000
      section.envFingerprint = '0000000000000000'
      await writeCacheOnDisk(disk)
      clearSessionCache()
      let out = ''
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out += String(chunk); return true })
      const code = await runSessionWhy(SID, 'json')
      write.mockRestore()
      expect(code).toBe(0)
      const payload = JSON.parse(out) as SessionWhy
      expect(payload.cost).toBeCloseTo(why.cost, 12)
      expect(payload.tokens).toEqual(why.tokens)
      expect(payload.calls).toBe(why.calls)
    } finally {
      clearSessionCache()
      vi.unstubAllEnvs()
    }
  })

  it('prints the same payload through `sessions --id <id> --why --format json`, and text by default', () => {
    const json = cli('sessions', '--id', SID.slice(0, 8), '--why', '--format', 'json')
    expect(json.status, json.stderr).toBe(0)
    const payload = JSON.parse(json.stdout) as SessionWhy
    expect(payload.cost).toBeCloseTo(why.cost, 12)
    expect(payload.findings.map(f => f.kind)).toEqual(why.findings.map(f => f.kind))
    const text = cli('sessions', '--id', SID, '--why')
    expect(text.status, text.stderr).toBe(0)
    expect(text.stdout).toContain('Worth a look, ranked by cost')
    expect(cli('sessions', '--why').status).toBe(1)
  })
})

describe('session cost diagnosis: independent recomputation', () => {
  // Hand pricing from the rate table, not calculateCost: 1-hour cache writes at 1.6x.
  const price = (model: string, u: Usage) => {
    const c = getModelCosts(model)!
    const cw1h = u.cw1h ?? 0
    return { input: (u.in ?? 2) * c.inputCostPerToken, output: u.out * c.outputCostPerToken, cacheRead: u.cr * c.cacheReadCostPerToken, cacheWrite: (u.cw - cw1h) * c.cacheWriteCostPerToken + cw1h * c.cacheWriteCostPerToken * 1.6 }
  }
  const total = (p: ReturnType<typeof price>) => p.input + p.output + p.cacheRead + p.cacheWrite
  const prompt1: Usage[] = [
    { out: 400, cr: 20_000, cw: 30_000, cw1h: 30_000 }, { out: 300, cr: 50_000, cw: 1_000, cw1h: 1_000 },
    { out: 100, cr: 51_000, cw: 500, cw1h: 500 }, { out: 200, cr: 51_500, cw: 300, cw1h: 300 },
  ]

  it('turn cost and its parts', () => {
    const parts = prompt1.map(u => price(FABLE, u))
    const t1 = why.turns[0]!
    expect(t1.cost).toBeCloseTo(parts.reduce((s, p) => s + total(p), 0), 12)
    expect(t1.parts.cacheWrite).toBeCloseTo(parts.reduce((s, p) => s + p.cacheWrite, 0), 12)
    expect(t1.parts.cacheRead).toBeCloseTo(parts.reduce((s, p) => s + p.cacheRead, 0), 12)
    const sum = t1.parts.input + t1.parts.output + t1.parts.cacheRead + t1.parts.cacheWrite + t1.parts.webSearch
    expect(Math.abs(sum - t1.cost)).toBeLessThan(1e-12)
  })

  it('helpers, nested ones counted under the prompt that launched their parent, repriced one tier down', () => {
    const helperUsage: Usage[] = [
      { out: 3_000, cr: 30_000, cw: 8_000, cw1h: 8_000 }, { out: 2_000, cr: 38_000, cw: 4_000, cw1h: 4_000 }, { out: 1_000, cr: 42_000, cw: 1_000, cw1h: 1_000 },
      { out: 2_500, cr: 30_000, cw: 9_000, cw1h: 9_000 }, { out: 1_500, cr: 39_000, cw: 2_000, cw1h: 2_000 },
      { out: 4_000, cr: 20_000, cw: 6_000, cw1h: 6_000 },
    ]
    const cost = helperUsage.reduce((s, u) => s + total(price(SONNET, u)), 0)
    const haiku = helperUsage.reduce((s, u) => s + total(price('claude-haiku-4-5', u)), 0)
    expect(why.turns[1]!.helperCost).toBeCloseTo(cost, 12)
    const [f] = find('helpers')
    expect(f).toMatchObject({ turn: 2, direct: 2, nested: 1, loose: 0, models: ['Sonnet 5'], descriptions: ['Review module 1', 'Review module 2'], calls: 6, minCalls: 1, maxCalls: 3 })
    expect(f!.usd).toBeCloseTo(cost, 12)
    expect(f!.share).toBeCloseTo(cost / (why.cost + cost), 12)
    expect(f!.alt!.model).toBe('Haiku 4.5')
    expect(f!.alt!.cost).toBeCloseTo(haiku, 12)
  })
})

describe('session cost diagnosis: long-context parts', () => {
  it('a call above the long-context threshold splits into parts that add up to its cost', () => {
    for (const model of ['claude-haiku-5-5', 'gpt-5.5']) {
      expect(getModelCosts(model)!.longContextTiers).toBeDefined()
      const usage = { inputTokens: 2000, outputTokens: 1000, cacheCreationInputTokens: 3000, cacheReadInputTokens: 280_000, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
      const costUSD = calculateCost(model, 2000, 1000, 3000, 280_000, 0, 'standard', 0, 'claude')
      const p = partsOf({ model, provider: 'claude', speed: 'standard', usage, costUSD } as Parameters<typeof partsOf>[0])
      expect(p.input + p.output + p.cacheRead + p.cacheWrite + p.webSearch).toBeCloseTo(costUSD, 12)
    }
  })

  it('negative token counts do not move the parts to another tier than the call', () => {
    const model = 'claude-haiku-5-5'
    const usage = { inputTokens: -200_000, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 250_001, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
    const costUSD = calculateCost(model, -200_000, 0, 0, 250_001, 0, 'standard', 0, 'claude')
    const p = partsOf({ model, provider: 'claude', speed: 'standard', usage, costUSD } as Parameters<typeof partsOf>[0])
    expect(p.input + p.output + p.cacheRead + p.cacheWrite + p.webSearch).toBeCloseTo(costUSD, 12)
  })

  it('one-hour cache writes count toward the tier the parts are priced at', () => {
    const model = 'claude-haiku-5-5'
    const usage = { inputTokens: 1, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
    const costUSD = calculateCost(model, 1, 0, 0, 0, 0, 'standard', 250_001, 'claude')
    const p = partsOf({ model, provider: 'claude', speed: 'standard', usage, cacheCreationOneHourTokens: 250_001, costUSD } as Parameters<typeof partsOf>[0])
    expect(p.input + p.output + p.cacheRead + p.cacheWrite + p.webSearch).toBeCloseTo(costUSD, 12)
  })
})

describe('session cost diagnosis: rules', () => {
  it('flags the costly prompt with its median multiple and a one-tier-down repricing', () => {
    const [f] = find('hotspot')
    expect(f).toMatchObject({ turn: 1, calls: 4, toolCalls: 3, models: ['Fable 5.1'] })
    expect(f!.share).toBeGreaterThanOrEqual(0.2)
    expect(f!.alt!.model).toBe('Opus 5.5')
    expect(f!.alt!.cost).toBeLessThan(f!.usd!)
  })

  it('names what ended a failed command and the calls up to the next successful Bash', () => {
    const [f] = find('failed')
    expect(f).toMatchObject({ turn: 1, tool: 'Bash', description: 'Run the tests', userStopped: false, afterCalls: 2 })
    expect(f!.error).toMatchObject({ exitCode: 1, cause: 'ValueError: bad token', location: '/work/demo/src/parse.py, line 41' })
    expect(f!.error.secondary).toContain('error: something earlier looked wrong')
    const calls = why.turns[0]!.steps.filter(s => s.kind === 'model')
    expect(f!.usd).toBeCloseTo(calls[1]!.cost + calls[2]!.cost, 12)
  })

  it('keeps time-only findings without dollars', () => {
    const [idle] = find('idle')
    expect(idle).toMatchObject({ turn: 2, usd: null, share: null, endedBy: 'tool' })
    expect(renderSessionWhyText(why)).toContain('with nothing running')
    expect(idle!.timeMs).toBe(90_000)
    const [slow] = find('slowCall')
    expect(slow).toMatchObject({ turn: 2, usd: null, model: 'Fable 5.1', outputTokens: 6_000 })
    expect(slow!.timeMs).toBeGreaterThanOrEqual(70_000)
  })

  it('estimates a large result only until the next compaction', () => {
    const [f] = find('carry')
    expect(f).toMatchObject({ turn: 3, source: 'tool', tool: 'Read', chars: 60_000, tokens: 15_000, calls: 2, estimate: true })
    const c = getModelCosts(FABLE)!
    expect(f!.writeUsd).toBeCloseTo(15_000 * c.cacheWriteCostPerToken * 1.6, 12)
    expect(f!.readUsd).toBeCloseTo(15_000 * c.cacheReadCostPerToken, 12)
    expect(why.turns.map(x => x.compactions.length)).toEqual([0, 0, 1])
  })

  it('estimates the starting context from the first call and the later calls that read at least that much', () => {
    const [f] = find('prefix')
    const c = getModelCosts(FABLE)!
    // Uncached input (2 tokens) is never re-read, so the threshold and re-read size are the cached 50,000.
    expect(f).toMatchObject({ tokens: 50_002, cached: 50_000, uncached: 30_000, laterCalls: why.calls - 1, estimate: true })
    const readers = why.turns.flatMap(t => t.steps).filter(s => s.kind === 'model' && s.tokens.cacheRead >= 50_000).length
    expect(f!.readCalls).toBe(readers)
    expect(f!.writeUsd).toBeCloseTo(30_000 * c.cacheWriteCostPerToken * 1.6, 12)
    expect(f!.readUsd).toBeCloseTo(readers * 50_000 * c.cacheReadCostPerToken, 12)
  })

  it('flags re-reading when cache reads dominate', () => {
    const share = why.parts.cacheRead / why.cost
    expect(find('reread')).toHaveLength(share >= 0.5 ? 1 : 0)
  })

  it('ranks by dollars, time-only last, and the text output names every finding', () => {
    const usd = why.findings.map(f => f.usd ?? -1)
    expect(usd.slice(0, why.findings.filter(f => f.usd !== null).length)).toEqual([...usd.filter(x => x >= 0)].sort((a, b) => b - a))
    const text = renderSessionWhyText(why)
    expect(text).toContain('ValueError: bad token')
    expect(text).toContain('If Haiku 4.5 can do these tasks')
  })
})

describe('session cost diagnosis: request fields', () => {
  type ModelStep = Extract<SessionWhy['turns'][number]['steps'][number], { kind: 'model' }>
  type ToolStep = Extract<SessionWhy['turns'][number]['steps'][number], { kind: 'tool' }>
  const models = (i: number) => why.turns[i]!.steps.filter((s): s is ModelStep => s.kind === 'model')
  const tools = (i: number) => why.turns[i]!.steps.filter((s): s is ToolStep => s.kind === 'tool')

  it('points each tool step at the model step that asked for it', () => {
    expect(tools(0).map(s => [s.name, s.parent])).toEqual([['Bash', 0], ['Edit', 2], ['Bash', 4]])
    expect(tools(1).map(s => [s.name, s.parent, why.turns[1]!.steps[s.parent]!.kind])).toEqual([['Agent', 0, 'model'], ['Agent', 0, 'model'], ['Bash', 3, 'model']])
  })

  it('marks tool calls that one message asked for together', () => {
    expect(tools(1).map(s => s.parallel ?? null)).toEqual([{ index: 1, of: 2 }, { index: 2, of: 2 }, null])
    expect(tools(0).every(s => s.parallel === undefined)).toBe(true)
    expect(tools(2)[0]!.resultChars).toBe(60_000)
    expect(tools(0)[1]!.resultChars).toBe('updated'.length)
  })

  it('gives each model step its cached share and role, and a cost basis only when not calculated', () => {
    const m = models(0)
    expect(m.map(s => [s.toolCalls, s.answer])).toEqual([[1, undefined], [1, undefined], [1, undefined], [0, true]])
    expect(m[0]!.cachedPct).toBe(40)
    expect(m.every(s => !('basis' in s))).toBe(true)
    expect(models(1).map(s => s.toolCalls)).toEqual([2, 1, 0])
    expect(models(1).at(-1)!.answer).toBe(true)
  })
})

describe('session cost diagnosis: payload budget', () => {
  const size = (w: SessionWhy) => Buffer.byteLength(JSON.stringify(w))

  it('leaves a payload under budget alone and keeps the released tool step shape', () => {
    expect(fitWhyJson(structuredClone(why))).toEqual(why)
    const tools = why.turns.flatMap(t => [...t.steps, ...t.helpers.flatMap(h => h.steps)]).filter(s => s.kind === 'tool')
    expect(tools.every(s => typeof s.isError === 'boolean' && 'detail' in s)).toBe(true)
  })

  it('drops whole step lists, cheapest helper first, then prompts, keeping totals and findings', () => {
    const cheapest = why.turns.flatMap(t => t.helpers).filter(h => h.steps.length).sort((a, b) => a.cost - b.cost)[0]!
    const fit = fitWhyJson(structuredClone(why), size(why) - 1)
    expect(fit.turns.flatMap(t => t.helpers).find(h => h.id === cheapest.id)).toMatchObject({ steps: [], truncatedSteps: cheapest.steps.length })
    expect(fit.turns.map(t => t.steps.length)).toEqual(why.turns.map(t => t.steps.length))
    const all = fitWhyJson(structuredClone(why), 0)
    expect(all.turns.every(t => t.steps.length === 0 && t.truncatedSteps && t.helpers.every(h => h.steps.length === 0))).toBe(true)
    expect([all.cost, all.helperCost, all.findings]).toEqual([why.cost, why.helperCost, why.findings])
  })
})

describe('session cost diagnosis: content', () => {
  it('redacts secrets in prompts and output', () => {
    expect(why.turns[0]!.prompt.text).not.toContain('sk-abcdefghijklmnop1234')
    expect(redact('export API_KEY=abc123def456ghi')).toBe('export API_KEY=••••')
    expect(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')).not.toContain('eyJzdWIi')
    expect(redact('ghp_' + 'a'.repeat(36))).toBe('ghp_••••')
    // Fake values assembled at runtime so secret scanners don't flag the fixture.
    const fake = 'x'.repeat(24)
    expect(redact(`key sk_${'live'}_${fake} and rk_${'test'}_${fake}`)).toBe('key sk_live_•••• and rk_test_••••')
    expect(redact(`aws_secret_access_key = ${fake}/${fake}`)).toBe('aws_secret_access_key = ••••')
    expect(redact('git clone https://deploy:hunter2secret@github.com/acme/app.git')).toBe('git clone https://deploy:••••@github.com/acme/app.git')
    expect(redact('postgres://app:pa55w0rd@db.internal:5432/main')).toBe('postgres://app:••••@db.internal:5432/main')
  })

  it('leaves a topic after "secret" or "token", and hides every other word there', () => {
    for (const text of ['Add webhook secret rotation UI', 'Token counting.', '(API token management)', 'Fix authorization middleware', 'Password validation', 'the password strength, again']) expect(redact(text)).toBe(text)
    for (const text of ['Authorization: Bearer mysecrettoken', '--token supersecret', 'gh auth login --with-token abcdefghijkl', 'api_key abcdefghijkl', 'X-Api-Key letmeinplease', 'secret Letmeinplease!', 'token rotationsecret']) expect(redact(text), text).toMatch(/ ••••$/)
    const masked: Array<[string, string]> = [
      ['secret hunter2hunter2', 'secret ••••'], ['token ABCDEFGHIJ', 'token ••••'], ['token aBcDeFgHiJ', 'token ••••'], ['Bearer abcdefghijklmnopq', 'Bearer ••••'], ['token header.payload.signature', 'token ••••'],
      ['password letmeinplease', 'password ••••'], ['Password Validation123', 'Password ••••'], ['secret=rotation', 'secret=••••'], ['token: counting', 'token: ••••'], ['secret rotation token abcd1234efgh', 'secret rotation token ••••'],
    ]
    for (const [text, seen] of masked) expect(redact(text)).toBe(seen)
  })

  it('masks tokens by their well-known beginnings', () => {
    const run = (n: number) => 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYz'.repeat(4).slice(0, n), hex = (n: number) => 'a1b2c3d4'.repeat(9).slice(0, n)
    // Taken apart so that secret scanners don't flag the fixture.
    const tokens: Array<[string, string]> = [
      ['npm', `_${run(36)}`], ['hf', `_${run(34)}`], ['dop', `_v1_${hex(64)}`], ['doo', `_v1_${hex(64)}`], ['gsk', `_${run(52)}`], ['xai', `-${run(80)}`], ['r8', `_${run(37)}`], ['pplx', `-${run(48)}`],
      ['shpat', `_${hex(32)}`], ['lin', `_api_${run(40)}`], ['ntn', `_${run(46)}`], ['rubygems', `_${hex(48)}`], ['sbp', `_${hex(40)}`], ['whsec', `_${run(32)}`], ['dapi', hex(32)],
      ['SG', `.${run(22)}.${run(20)}-${run(22)}`], ['pypi', `-AgEI${run(30)}_${run(60)}`], ['dckr', `_pat_${run(12)}-${run(14)}`], ['figd', `_${run(20)}-${run(19)}`], ['nvapi', `-${run(30)}_${run(33)}`],
      ['hvs', `.CAES${run(20)}-${run(60)}`], ['xapp', `-1-A${hex(8)}-1234567890123-${hex(64)}`], ['PMAK', `-${hex(24)}-${hex(34)}`], ['ya29', `.${run(30)}-${run(60)}`], ['glsa', `_${run(32)}_${hex(8)}`],
    ]
    for (const [start, rest] of tokens) {
      expect(redact(`use ${start}${rest} please`)).toMatch(/^use \S*•••• please$/)
      expect(redact(`{"key":"${start}${rest}"}`), start).not.toMatch(/a1b2|aB3d|7hJ9/)
    }
  })

  it('masks a password or a key that is told in words, in every language of the app', () => {
    const told = {
      'api key: 9f8e7d6c5b4a39281706': 'api key: ••••', 'API key is 9f8e7d6c5b4a39281706, thanks': 'API key is ••••, thanks', 'secret key = 9f8e7d6c5b4a': 'secret key = ••••',
      'my password is hunter2horse': 'my password is ••••', 'the password is: hunter2': 'the password is: ••••', 'password：hunter2horse': 'password：••••',
      'Passwort: hunter2horse': 'Passwort: ••••', 'mein Kennwort ist hunter2horse.': 'mein Kennwort ist ••••', 'mot de passe : hunterhorse': 'mot de passe : ••••', 'mon mot de passe est hunter2horse': 'mon mot de passe est ••••', 'mdp: hunter2horse': 'mdp: ••••',
      'mi contraseña es hunter2horse': 'mi contraseña es ••••', 'contraseña: hunter2horse': 'contraseña: ••••', '密码：hunter2horse，谢谢': '密码：••••，谢谢', '我的密码是hunter2horse': '我的密码是••••', '密碼: hunter2horse': '密碼: ••••',
      'パスワードはhunter2horseです': 'パスワードは••••です', 'パスワード：hunter2horse': 'パスワード：••••', '비밀번호는 hunter2horse': '비밀번호는 ••••', '비밀번호: hunter2horse': '비밀번호: ••••',
    }
    for (const [text, masked] of Object.entries(told)) expect(redact(text)).toBe(masked)
  })

  it('masks a password on the command line of sshpass and mysql', () => {
    const typed = {
      'sshpass -p hunter2horse ssh root@1.2.3.4': 'sshpass -p •••• ssh root@1.2.3.4', 'sshpass -phunterhorse scp a b:': 'sshpass -p•••• scp a b:', "sshpass -v -p 'hunter horse' ssh x": 'sshpass -v -p •••• ssh x', 'sshpass -p hunterhorse ssh x': 'sshpass -p •••• ssh x',
      'mysql -u root -phunterhorse shop': 'mysql -u root -p•••• shop', 'mysqldump --host=db -uroot -p"hunter horse" shop': 'mysqldump --host=db -uroot -p•••• shop', 'mysql -u root -p hunter2horse': 'mysql -u root -p ••••',
    }
    for (const [text, masked] of Object.entries(typed)) expect(redact(text)).toBe(masked)
  })

  it('leaves ordinary prompts alone', () => {
    for (const text of [
      'fix the password reset page', 'my password is not accepted, why?', 'my password is incorrect!', 'the password is case-sensitive and the api key is missing', 'password is base64 encoded', 'Missing API key: OPENAI_API_KEY', 'fix the api key validation',
      'mysql -p flag does not work', 'the mysql -p, -u and -h flags', 'why does `mysql -p` ask twice', 'sshpass -p flag does not work', 'docker run --name mysql -p 3306:3306 -d mysql:8', 'docker run --name mysql -p3306:3306 mysql:8', 'mysql -u root -p$DB_PASS shop', 'mysql -u root -p shop', 'start mysql, then mkdir -p /var/lib/mysql8', 'start mysql && ssh -p 2222222 host',
      'revert 3f2a9c1d8e7b6a5f4c3d2e1f0a9b8c7d6e5f4a3b', 'open session 77777777-0000-4000-8000-000000000012', 'read /Users/alex/projects/api/src/billing/invoice-export.ts', 'rename calculateLocalModelSavingsForEveryProviderOfTheMonth2 please', 'npm_config_registry and hf_transfer_enabled are not read', 'pypi-publish-attestations-and-provenance fails',
      'Passwort zurücksetzen geht nicht', 'mot de passe oublié ne marche pas', 'mon mot de passe est incorrect', 'la contraseña es obligatoria', '密码：请输入新的密码并且确认一次', '密码是必填的', 'パスワードは必須です', '비밀번호는 필수입니다',
    ]) expect(redact(text)).toBe(text)
  })

  it('keeps the edit diff and the command output for the steps', () => {
    const steps = why.turns[0]!.steps.filter(s => s.kind === 'tool')
    expect(steps.map(s => s.kind === 'tool' && s.name)).toEqual(['Bash', 'Edit', 'Bash'])
    const edit = steps[1]!
    expect(edit.kind === 'tool' && edit.detail?.diff).toContain('+    return None')
    const bash = steps[0]!
    expect(bash.kind === 'tool' && bash.detail?.output).toContain('ValueError: bad token')
  })

  it('errorCause skips trailing tallies and uses the last error line', () => {
    expect(errorCause('Exit code 2\nsrc/a.ts(1,2): error TS2339: nope\nFound 1 error.').cause).toBe('src/a.ts(1,2): error TS2339: nope')
    expect(errorCause('Exit code 1\nwarning: x\nfatal: not a git repository').exitCode).toBe(1)
  })
})

describe('session cost diagnosis: prompt boundaries, helpers waiting, dates, rounding', () => {
  const SID2 = '9a1d2c3b-0000-4e43-9d0e-2b1f7a6c9e11'
  let why2: SessionWhy

  beforeAll(async () => {
    const dir = join(home, '.claude', 'projects', '-work-other')
    await mkdir(join(dir, SID2, 'subagents'), { recursive: true })
    const m = transcript('2026-09-10T10:00:00.000Z')
    m.prompt('Run the build and review it.')
    m.wait(1000)
    m.call(FABLE, { out: 100, cr: 1_000, cw: 1_000 }, [{ id: 'f1', name: 'Bash', input: { command: 'npm run build' } }])
    m.result('f1', 'Exit code 1\nerror TS2339: nope', 2000, { isError: true })
    m.call(FABLE, { out: 100, cr: 2_000, cw: 100 }, [{ id: 'h1', name: 'Agent', input: { description: 'Review it' } }])
    m.result('h1', 'started', 1000, { tur: { agentId: 'y1' } })
    m.wait(90_000)
    m.note('Another Claude session sent a message: review done')
    m.call(FABLE, { out: 100, cr: 2_100, cw: 100 })
    m.wait(26 * 3_600_000)
    m.prompt('Try the build again tomorrow.')
    m.wait(1000)
    m.call(FABLE, { out: 100, cr: 2_200, cw: 100 }, [{ id: 'ok1', name: 'Bash', input: { command: 'npm run build' } }])
    m.result('ok1', 'built', 2000)
    m.call(FABLE, { out: 50, cr: 2_300, cw: 50 })
    await writeFile(join(dir, `${SID2}.jsonl`), m.lines.join('\n') + '\n')
    const h = transcript('2026-09-10T10:00:06.000Z')
    h.call(SONNET, { out: 500, cr: 1_000, cw: 500 })
    await writeFile(join(dir, SID2, 'subagents', 'agent-y1.jsonl'), h.lines.join('\n') + '\n')
    await writeFile(join(dir, SID2, 'subagents', 'agent-y1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Review it', toolUseId: 'h1' }))
    why2 = await buildSessionWhy(join(dir, `${SID2}.jsonl`))
  })

  it('does not count calls in a later prompt as recovery from a failure', () => {
    const f = why2.findings.find(x => x.kind === 'failed')
    expect(f).toMatchObject({ turn: 1, usd: null, share: null, afterCalls: null })
    expect(findingText(f!, why2).lines.join(' ')).not.toContain('After it')
  })

  it('calls a gap that ended with a helper reporting back waiting on helpers', () => {
    const f = why2.findings.find(x => x.kind === 'idle')
    expect(f).toMatchObject({ turn: 1, endedBy: 'helper' })
    expect(findingText(f!, why2).title).toContain('waiting on helpers')
  })

  it('prints local dates and the end date when the session spans days', () => {
    const local = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
    const header = renderSessionWhyText(why2).split('\n')[1]!
    expect(header).toContain(local(why2.startedAt))
    expect(header).toContain(local(why2.endedAt))
  })

  it('shows a saving that is the difference of the shown figures', () => {
    const f = { id: 'x', kind: 'hotspot', turn: 1, usd: 1.006, share: 0.5, calls: 2, toolCalls: 0, models: ['Fable 5.1'], median: 0.4, parts: { input: 0, output: 1.006, cacheRead: 0, cacheWrite: 0, webSearch: 0 }, tokens: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 }, alt: { model: 'Opus 5.5', cost: 0.504 } } as WhyFinding
    expect(findingText(f, why2).lines.join(' ')).toContain('the same tokens cost $0.50 (−$0.51)')
  })
})

describe('session cost diagnosis: agents', () => {
  const SID3 = '5e2b7c40-1111-4e43-9d0e-2b1f7a6c9e12'
  const notice = (toolUseId: string, status: string, result: string) =>
    `<task-notification>\n<task-id>t-${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>/tmp/${toolUseId}.output</output-file>\n<status>${status}</status>\n<summary>Agent finished</summary>\n<result>${result}</result>\n<usage><subagent_tokens>1</subagent_tokens></usage>\n</task-notification>`
  const launched = (agentId: string) => ({ tur: { isAsync: true, status: 'async_launched', agentId } })
  let dir = ''
  let why3: SessionWhy
  type Agent = SessionWhy['turns'][number]['helpers'][number]
  const agent = (w: SessionWhy, id: string) => w.turns[0]!.helpers.find(h => h.id === id) as Agent

  beforeAll(async () => {
    dir = join(home, '.claude', 'projects', '-work-agents')
    await mkdir(join(dir, SID3, 'subagents'), { recursive: true })
    const m = transcript('2026-09-10T10:00:00.000Z')
    m.prompt('Scan and document the repo.')
    m.wait(1000)
    m.call(FABLE, { out: 200, cr: 40_000, cw: 2_000 }, [
      { id: 'q1', name: 'Agent', input: { description: 'Scan repo', prompt: 'Scan the repo for dead code.\n' + 'x'.repeat(3_970), subagent_type: 'Explore', run_in_background: true } },
      { id: 'q2', name: 'Agent', input: { description: 'Write docs', prompt: 'y'.repeat(800), subagent_type: 'general-purpose', run_in_background: true } },
      { id: 'q4', name: 'Agent', input: { description: 'Lint', prompt: 'lint', subagent_type: 'general-purpose', run_in_background: true } },
    ])
    m.result('q1', 'Async agent launched successfully.', 5, launched('k1'))
    m.result('q2', 'Async agent launched successfully.', 5, launched('k2'))
    m.result('q4', 'Async agent launched successfully.', 5, launched('k4'))
    m.call(FABLE, { out: 50, cr: 42_000, cw: 300 })
    m.wait(20_000)
    m.raw({ type: 'queue-operation', operation: 'enqueue', content: notice('q4', 'killed', '') })
    m.wait(40_000)
    m.raw({ type: 'queue-operation', operation: 'enqueue', content: notice('q1', 'completed', 'r'.repeat(2_000)) })
    m.raw({ type: 'queue-operation', operation: 'dequeue' })
    m.wait(3_000)
    m.raw({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice('q1', 'completed', 'r'.repeat(2_000)) } })
    m.call(FABLE, { out: 300, cr: 42_300, cw: 600 })
    await writeFile(join(dir, `${SID3}.jsonl`), m.lines.join('\n') + '\n')

    const helper = async (agentId: string, meta: Record<string, string>, start: string, write: (h: ReturnType<typeof transcript>) => void) => {
      const h = transcript(start)
      h.raw({ type: 'user', isSidechain: true, message: { role: 'user', content: 'task' } })
      write(h)
      await writeFile(join(dir, SID3, 'subagents', `agent-${agentId}.jsonl`), h.lines.join('\n') + '\n')
      await writeFile(join(dir, SID3, 'subagents', `agent-${agentId}.meta.json`), JSON.stringify(meta))
    }
    await helper('k1', { agentType: 'Explore', description: 'Scan repo', toolUseId: 'q1' }, '2026-09-10T10:00:03.500Z', h => {
      h.wait(1000); h.call(SONNET, { in: 3_000, out: 1_000, cr: 0, cw: 12_000 })
      h.wait(1000); h.call(SONNET, { out: 400, cr: 15_000, cw: 1_000 }, [{ id: 'nn1', name: 'Agent', input: { description: 'Deep scan', prompt: 'z'.repeat(400), subagent_type: 'Explore', run_in_background: true } }])
      h.result('nn1', 'Async agent launched successfully.', 5, launched('k3'))
      h.wait(20_000)
      h.raw({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice('nn1', 'completed', 'w'.repeat(1_200)) } })
      h.wait(1000); h.call(SONNET, { out: 600, cr: 16_000, cw: 900 })
    })
    await helper('k3', { agentType: 'Explore', description: 'Deep scan', toolUseId: 'nn1' }, '2026-09-10T10:00:10.000Z', h => { h.wait(1000); h.call(SONNET, { out: 700, cr: 0, cw: 9_000 }) })
    await helper('k2', { agentType: 'general-purpose', description: 'Write docs', toolUseId: 'q2' }, '2026-09-10T10:00:04.000Z', h => { h.wait(1000); h.call(SONNET, { out: 300, cr: 0, cw: 6_000 }) })
    await helper('k4', { agentType: 'general-purpose', description: 'Lint', toolUseId: 'q4' }, '2026-09-10T10:00:04.000Z', h => { h.wait(1000); h.call(SONNET, { out: 100, cr: 0, cw: 5_000 }) })
    why3 = await buildSessionWhy(join(dir, `${SID3}.jsonl`))
  })

  it('reads the hand-back from the queued notification and from the notification line, and ends the step there', () => {
    const k1 = agent(why3, 'agent-k1')
    expect(k1).toMatchObject({ parentId: null, agentType: 'Explore', background: true, state: 'done', task: 'Scan the repo for dead code.', taskTokensEst: 1_000, reportTokensEst: 500, handedBackIn: 3 })
    expect([k1.delegatedAt, k1.handedBackAt]).toEqual(['2026-09-10T10:00:03.000Z', '2026-09-10T10:01:05.015Z'])
    const k3 = agent(why3, 'agent-k3')
    expect(k3).toMatchObject({ parentId: 'agent-k1', nested: true, state: 'done', reportTokensEst: 300, handedBackIn: 3, handedBackAt: '2026-09-10T10:00:29.505Z' })
    const spawn = why3.turns[0]!.steps.find(s => s.kind === 'tool' && s.label === 'Scan repo')!
    expect(spawn.end - spawn.start).toBe(62_015)
    const nested = k1.steps.find(s => s.kind === 'tool')!
    expect(nested.end - nested.start).toBe(20_005)
    expect(k1.toolCalls).toBe(1)
  })

  it('marks helpers done, stopped by a kill or by the session ending, or still running', () => {
    expect(['agent-k1', 'agent-k2', 'agent-k3', 'agent-k4'].map(id => agent(why3, id).state)).toEqual(['done', 'stopped', 'done', 'stopped'])
    expect(agent(why3, 'agent-k4').handedBackAt).toBe('2026-09-10T10:00:25.015Z')
    expect(agent(why3, 'agent-k2')).toMatchObject({ handedBackAt: null, handedBackIn: null, handBackCost: 0, reportTokensEst: 0 })
  })

  it('calls a helper with no hand-back running while it was active minutes ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-10T10:05:00.000Z'))
    try {
      const live = await buildSessionWhy(join(dir, `${SID3}.jsonl`))
      expect(agent(live, 'agent-k2').state).toBe('running')
    } finally { vi.useRealTimers() }
  })

  it('gives each request its usage row in order, and splits the cost by kind', () => {
    const k1 = agent(why3, 'agent-k1')
    const rows = k1.steps.filter(s => s.kind === 'model')
    expect(rows.map(s => s.tokens)).toEqual([
      { input: 3_000, output: 1_000, cacheRead: 0, cacheWrite: 12_000 }, { input: 2, output: 400, cacheRead: 15_000, cacheWrite: 1_000 }, { input: 2, output: 600, cacheRead: 16_000, cacheWrite: 900 },
    ])
    expect(rows.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(k1.cost, 12)
    expect(k1.requests).toBe(3)
    expect(k1.firstCallAt).toBe('2026-09-10T10:00:03.500Z')
    const p = k1.parts
    expect(p.input + p.output + p.cacheRead + p.cacheWrite + p.webSearch).toBeCloseTo(k1.cost, 12)
    const c = getModelCosts(SONNET)!
    expect(k1.cacheSaving).toBeCloseTo(31_000 * (c.inputCostPerToken - c.cacheReadCostPerToken), 12)
    expect(k1.handBackCost).toBeCloseTo(500 * getModelCosts(FABLE)!.cacheWriteCostPerToken, 12)
    const t = why3.turns[0]!
    expect(t.helperCost).toBeCloseTo(t.helpers.reduce((s, h) => s + h.cost, 0), 12)
  })
})

describe('session cost diagnosis: many helpers', () => {
  // Holding every helper's tool output until the steps were built ran a
  // 1,900-helper session out of heap in the desktop app.
  // The heap figure is the same on every platform; Windows runners are only too slow
  // to write 2,000 helper transcripts inside a test budget.
  it.skipIf(process.platform === 'win32')('explains a session with 2,000 helpers under a small heap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-why-many-'))
    try {
      const dir = join(root, '.claude', 'projects', '-work-demo')
      await mkdir(join(dir, SID, 'subagents'), { recursive: true })
      const n = 2000
      const m = transcript('2026-09-10T10:00:00.000Z')
      m.prompt('Fan out.')
      m.call(FABLE, { out: 100, cr: 10_000, cw: 1_000 }, Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: 'Agent', input: { description: `Helper ${i}`, prompt: 'p' } })))
      for (let i = 0; i < n; i++) m.result(`a${i}`, 'done', 10)
      await writeFile(join(dir, `${SID}.jsonl`), m.lines.join('\n') + '\n')
      // The check mark makes each output a two-byte string in memory, so half the
      // bytes on disk show the same retention.
      const output = (i: number) => Array.from({ length: 250 }, (_, l) => `✓ helper ${i} line ${l} ${'x'.repeat(80)}`).join('\n')
      for (let i = 0; i < n; i++) {
        const h = transcript('2026-09-10T10:00:05.000Z')
        h.raw({ type: 'user', message: { role: 'user', content: 'go' } })
        h.call(SONNET, { out: 50, cr: 1_000, cw: 100 }, [{ id: `b${i}`, name: 'Bash', input: { command: 'make' } }])
        h.result(`b${i}`, output(i), 100)
        h.call(SONNET, { out: 50, cr: 1_000, cw: 100 })
        await writeFile(join(dir, SID, 'subagents', `agent-x${i}.jsonl`), h.lines.map(l => l.replace('"sessionId"', '"isSidechain":true,"sessionId"')).join('\n') + '\n')
        await writeFile(join(dir, SID, 'subagents', `agent-x${i}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: `Helper ${i}`, toolUseId: `a${i}` }))
      }
      const env = { ...cliEnv(), CLAUDE_CONFIG_DIR: join(root, '.claude'), CODEBURN_CACHE_DIR: join(root, '.cache', 'codeburn') }
      const run = spawnSync(process.execPath, ['--max-old-space-size=128', '--import', 'tsx', 'src/cli.ts', 'sessions', '--id', SID, '--why', '--format', 'json'], { cwd: process.cwd(), env, encoding: 'utf-8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
      expect(run.status, run.stderr.slice(-2000)).toBe(0)
      expect((JSON.parse(run.stdout) as SessionWhy).helperCount).toBe(n)
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 360_000)
})

describe('session cost diagnosis: masking before the length caps', () => {
  const ghp = 'ghp_' + 'a'.repeat(30)
  const secretText = /AKIA[0-9A-Z]|ghp_a|hunt/
  let n = 0
  const build = async (fill: (m: ReturnType<typeof transcript>) => void, helperOf?: string): Promise<SessionWhy> => {
    const dir = join(home, 'cut')
    const id = `cut-${++n}`
    await mkdir(join(dir, id, 'subagents'), { recursive: true })
    const m = transcript('2026-09-11T10:00:00.000Z')
    fill(m)
    await writeFile(join(dir, `${id}.jsonl`), m.lines.join('\n') + '\n')
    if (helperOf) {
      const h = transcript('2026-09-11T10:00:05.000Z')
      h.raw({ type: 'user', message: { role: 'user', content: 'go' } })
      h.call(SONNET, { out: 10, cr: 1_000, cw: 100 })
      await writeFile(join(dir, id, 'subagents', 'agent-h1.jsonl'), h.lines.map(l => l.replace('"sessionId"', '"isSidechain":true,"sessionId"')).join('\n') + '\n')
      await writeFile(join(dir, id, 'subagents', 'agent-h1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'helper', toolUseId: helperOf }))
    }
    return buildSessionWhy(join(dir, `${id}.jsonl`))
  }
  const toolStep = async (name: string, input: Record<string, unknown>, out: string, isError = false) => {
    const w = await build(m => { m.prompt('go'); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name, input }]); m.result('t1', out, 1000, { isError }) })
    return w.turns[0]!.steps.find((s): s is Extract<WhyStep, { kind: 'tool' }> => s.kind === 'tool')!
  }

  it('masks a prompt secret that crosses the cap, ends at it, or sits behind a long base64 run', async () => {
    const at = (pos: number, secret: string) => '.'.repeat(pos - 1) + ' ' + secret + ' tail'
    const prompts = [at(270, 'AKIAIOSFODNN7EXAMPLE'), at(260, 'AKIAIOSFODNN7EXAMPLE'), 'intro ' + 'QUJD'.repeat(50) + ' ' + '.'.repeat(61) + ' ' + ghp]
    const w = await build(m => { for (const p of prompts) { m.prompt(p); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) } })
    expect(w.turns.map(t => t.prompt.kind)).toEqual(['text', 'text', 'text'])
    for (const t of w.turns) {
      expect(t.prompt.text).not.toMatch(secretText)
      expect(t.prompt.text.length).toBeLessThanOrEqual(280)
    }
    expect(w.turns[0]!.prompt.text).toBe('.'.repeat(269) + ' AKIA••••')
  })

  it('does not read the copies of requests that are most of a long transcript', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const w = await build(m => {
        m.prompt('go')
        m.lines.push(JSON.stringify({ type: 'api-request-blob', sessionId: SID, hash: 'h1', message: { role: 'user', content: [{ type: 'text', text: 'copy '.repeat(9_000) }] } }))
        m.call(FABLE, { out: 10, cr: 1_000, cw: 100 })
      })
      expect([w.turns.length, w.calls]).toEqual([1, 1])
      expect(parse.mock.calls.some(([text]) => String(text).includes('copy copy'))).toBe(false)
    } finally { parse.mockRestore() }
  })

  it('takes a large line of output for no prompt, and one with words of a person for one', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(40_000) } }
    const w = await build(m => {
      m.prompt('look')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name: 'Read', input: { file_path: '/work/demo/a.png' } }])
      m.raw({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'done' }, image] }] } })
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 })
      m.raw({ type: 'user', message: { role: 'user', content: [image, { type: 'text', text: 'and this one' }] } })
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 })
    })
    expect(w.turns.map(turn => [turn.prompt.text, turn.calls])).toEqual([['look', 2], ['and this one', 1]])
    expect(w.turns[0]!.steps).toContainEqual(expect.objectContaining({ kind: 'tool', resultChars: 'done\n'.length }))
  })

  it('masks a system prompt secret that crosses its cap', async () => {
    const w = await build(m => { m.prompt('<system-reminder>' + '.'.repeat(189) + ' token=hunter2hunter2 tail</system-reminder>'); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) })
    expect(w.turns[0]!.prompt).toEqual({ kind: 'system', text: '.'.repeat(189) + ' token=••••' })
  })

  it('masks a helper task secret that crosses its cap', async () => {
    const w = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 'a1', name: 'Agent', input: { description: 'helper', prompt: '.'.repeat(189) + ' token=hunter2hunter2\nmore', subagent_type: 'general-purpose' } }])
      m.result('a1', 'done', 10_000, { tur: { agentId: 'h1' } })
    }, 'a1')
    expect(w.turns[0]!.helpers[0]!.task).toBe('.'.repeat(189) + ' token=••••')
  })

  it('masks a command secret that crosses the label cap or the line cap', async () => {
    const s = await toolStep('Bash', { command: '.'.repeat(89) + ' token=hunter2hunter2\necho ' + '.'.repeat(389) + ' ' + ghp }, 'ok')
    expect(s.label).toBe('.'.repeat(89) + ' token=••••')
    expect(s.detail?.command).not.toMatch(secretText)
  })

  it('masks a secret that crosses the line cap of an error line', async () => {
    const s = await toolStep('Bash', { command: 'make' }, 'Exit code 1\nerror: ' + '.'.repeat(387) + ' ' + ghp, true)
    expect(s.error?.cause).not.toMatch(secretText)
    expect(s.detail?.output).not.toMatch(secretText)
  })

  it('masks private key lines whose header the output tail drops', async () => {
    const body = Array.from({ length: 40 }, () => 'QUJD'.repeat(16))
    const out = ['Exit code 1', ...Array.from({ length: 10 }, (_, i) => `log ${i}`), '-----BEGIN RSA PRIVATE KEY-----', ...body, '-----END RSA PRIVATE KEY-----'].join('\n')
    const s = await toolStep('Bash', { command: 'make' }, out, true)
    expect(s.detail?.output).not.toContain('QUJD')
    expect(s.detail?.output).toContain('[private key omitted]')
    expect(s.error?.cause).not.toContain('QUJD')
  })

  it('masks a secret that crosses the character caps of other tools', async () => {
    const y = '.'.repeat(380)
    const outLines = [...Array.from({ length: 39 }, () => '.'.repeat(99)), '.'.repeat(90) + ' ' + ghp]
    const s = await toolStep('Grep', { a: y, b: y, c: y, d: ghp }, outLines.join('\n'))
    expect(JSON.stringify({ a: y, b: y, c: y, d: ghp }, null, 1).indexOf('ghp_')).toBe(1179)
    expect(outLines.join('\n').indexOf('ghp_')).toBe(3991)
    expect(s.detail?.input).not.toMatch(secretText)
    expect(s.detail?.output).not.toMatch(secretText)
  })

  it('masks an edit diff line as it would be without its + or - in front', async () => {
    const e = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name: 'Edit', input: { file_path: '/w/.env' } }])
      m.result('t1', 'updated', 1000, { tur: { structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' PORT=1', '-SECRET_KEY=oldvalue123', '+SECRET_KEY=newvalue456'] }] } })
    })
    const step = e.turns[0]!.steps.find((x): x is Extract<WhyStep, { kind: 'tool' }> => x.kind === 'tool')!
    expect(step.detail?.diff).toBe('@@ -1,2 +1,2 @@\n PORT=1\n-SECRET_KEY=••••\n+SECRET_KEY=••••')
  })

  it('masks a written line as it would be without its + in front', async () => {
    const s = await toolStep('Write', { file_path: '/w/.env', content: 'SECRET_KEY=abcdefghijk\nPORT=1' }, 'ok')
    expect(s.detail?.diff).toBe('+SECRET_KEY=••••\n+PORT=1')
  })

  it('masks a tool input string as it would be without JSON quotes and escapes', async () => {
    const s = await toolStep('Agent', { description: 'helper', prompt: 'setup:\nSECRET_KEY=abcdefghijk\nrun password="hunter2hunter2"' }, 'done')
    expect(s.detail?.input).toContain('SECRET_KEY=••••')
    expect(s.detail?.input).not.toMatch(/abcdefghijk|hunter2/)
  })

  it('keeps the tail of a key the parser cut out of view when a base64 run before it shrinks', async () => {
    const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
    const head = 'intro ' + 'QUJD'.repeat(450) + ' '
    const p = head + '.'.repeat(2000 - 19 - head.length - 1) + ' ' + key + ' tail'
    const t = (await build(m => { m.prompt(p); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) })).turns[0]!.prompt.text
    expect(t).not.toMatch(/AKIA[0-9A-Z]/)
  })

  it('masks an env line wrapped in a system or pasted-content tag', async () => {
    const w = await build(m => {
      m.prompt('<system-reminder>DB_PWD=hunter2hunter2</system-reminder>')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 })
      m.prompt('<pasted_content>SENTRY_DSN=https://abc123def456@sentry.example/1</pasted_content>')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 })
    })
    expect(w.turns.map(t => t.prompt.text)).toEqual(['DB_PWD=••••', 'SENTRY_DSN=••••'])
  })

  it('finds the cause of a failure with one long env-like line quickly', () => {
    const t0 = performance.now()
    errorCause('Exit code 1\nA' + 'KEY'.repeat(26_667))
    expect(performance.now() - t0).toBeLessThan(300)
  })

  it('masks everything the cut-then-mask order masked, wherever the secret sits', async () => {
    const V = 'AbCdEfGhIjKlMnOpQrSt'
    const secrets: Array<[string, string]> = [
      ['sk-' + V, 'AbCd'], ['ghp_' + V + 'Uv', 'AbCd'], ['github_pat_' + V + '_x', 'AbCd'], ['glpat-' + V, 'AbCd'],
      ['sk_' + 'live_' + V, 'AbCd'], ['aws_secret_access_key=' + V, 'AbCd'], ['https://user:' + V + '@host/x', 'AbCd'],
      ['xoxb-' + V, 'AbCd'], ['AKIA' + 'QWERTYUIOPASDFGH', 'QWER'], ['AIza' + V + V.slice(0, 12), 'AbCd'],
      ['eyJ' + V + '.' + V + '.' + V, 'AbCd'], ['-----BEGIN RSA PRIVATE KEY-----\n' + V + '\n-----END RSA PRIVATE KEY-----', 'AbCd'],
      ['password=' + V, 'AbCd'], ['\nSECRET_KEY=' + V, 'AbCd'], ['DB_PWD=' + V, 'AbCd'], [V + 'x'.repeat(120), 'AbCd'],
    ]
    const fill = (k: number) => (k > 0 ? '.'.repeat(k - 1) + ' ' : '')
    const placed = (cap: number) => secrets.flatMap(([sec, probe]) => [0, cap / 2, cap - Math.floor(sec.length / 2), cap + 10].map(at => ({ text: fill(at) + sec + ' tail', probe })))
    let checked = 0
    const fold = (t: string) => t.replace(/\s+/g, ' ').trim()
    const capLineMain = (l: string) => (l.length > 400 ? l.slice(0, 400) + '…' : l)
    const check = (cases: Array<{ text: string; probe: string }>, main: (t: string) => string, mine: string[]) => {
      cases.forEach(({ text, probe }, i) => { if (!main(text).includes(probe)) { checked++; expect(mine[i], text).not.toContain(probe) } })
    }
    const prompts = placed(280)
    const pw = await build(m => { for (const c of prompts) { m.prompt(c.text); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) } })
    check(prompts, t => redact(fold(t).slice(0, 280)), pw.turns.map(t => t.prompt.text))
    const tagged = placed(200)
    const tw = await Promise.all(tagged.map(c => build(m => { m.prompt(`<system-reminder>${c.text}</system-reminder>`); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) })))
    check(tagged, t => redact(fold(`<system-reminder>${t}</system-reminder>`.replace(/<[^>]+>/g, ' ')).slice(0, 200)), tw.map(w => w.turns[0]!.prompt.text))
    for (const cap of [100, 400]) {
      const cases = placed(cap)
      const w = await build(m => {
        m.prompt('go')
        m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, cases.flatMap((c, i) => [{ id: `b${i}`, name: 'Bash', input: { command: c.text } }, { id: `e${i}`, name: 'Edit', input: { file_path: '/w/x' } }]))
        cases.forEach((c, i) => {
          m.result(`b${i}`, c.text, 10)
          m.result(`e${i}`, 'ok', 10, { tur: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: c.text.split('\n').map(l => '+' + l) }] } })
        })
      })
      const steps = w.turns[0]!.steps.filter((s): s is Extract<WhyStep, { kind: 'tool' }> => s.kind === 'tool')
      check(cases, t => redact(t.split('\n')[0]!.slice(0, 100)), steps.filter(s => s.name === 'Bash').map(s => s.label))
      check(cases, t => redact(t.split('\n').map(capLineMain).join('\n')), steps.filter(s => s.name === 'Bash').map(s => s.detail?.output ?? ''))
      check(cases, t => redact(['@@ -1,1 +1,1 @@', ...t.split('\n').map(l => '+' + l)].map(capLineMain).join('\n')), steps.filter(s => s.name === 'Edit').map(s => s.detail?.diff ?? ''))
    }
    expect(checked).toBeGreaterThan(400)
  })

  it('builds the view for a 5 MB env-like output line, command line and prompt within a second each', async () => {
    const env = 'A' + 'KEY'.repeat(1_666_666)
    const prose = ('lorem ipsum dolor sit amet ').repeat(200_000).slice(0, 5_000_000)
    const runs: Array<(m: ReturnType<typeof transcript>) => void> = [
      m => { m.prompt('go'); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name: 'Bash', input: { command: 'make' } }]); m.result('t1', 'Exit code 1\n' + env, 10, { isError: true }) },
      m => { m.prompt('go'); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name: 'Bash', input: { command: env } }]); m.result('t1', 'ok', 10) },
      m => { m.prompt(prose); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) },
    ]
    for (const fill of runs) {
      const t0 = performance.now()
      await build(fill)
      expect(performance.now() - t0).toBeLessThan(1_000)
    }
  }, 30_000)

  it('masks a private key whose header the output tail drops in linear time', async () => {
    const lines = ['Exit code 1', ...Array.from({ length: 10 }, (_, i) => `log ${i}`), '-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 80_000 }, () => '-----BEGIN ' + 'QUJD'.repeat(15)), '-----END RSA PRIVATE KEY-----']
    const t0 = performance.now()
    const s = await toolStep('Bash', { command: 'make' }, lines.join('\n'), true)
    expect(performance.now() - t0).toBeLessThan(1_000)
    expect(lines.join('\n').length).toBeGreaterThan(5_000_000)
    expect(s.detail?.output).not.toContain('QUJD')
  }, 30_000)

  type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
  // The view as the cut-then-mask order built it, kept as the oracle for text the patterns leave alone.
  const main = (() => {
    const SUMMARY = /^\s*(Found \d+ errors?|\d+ (failed|errors?)\b|npm (ERR!|error) (A complete log|code|path|errno|command|Lifecycle|Failed at|This is probably))/
    const ERR = /\b(error|Error|ERROR|ERR!|No such file|not found|failed|FAIL|Exception|denied|fatal)\b/
    const capLine = (l: string) => (l.length > 400 ? l.slice(0, 400) + '…' : l)
    const capHead = (t: string, n: number) => { const ls = t.split('\n'); return (ls.length > n ? [...ls.slice(0, n), `… ${ls.length - n} more lines`] : ls).map(capLine).join('\n') }
    const capTail = (t: string, n = 40) => { const ls = t.split('\n'); return (ls.length > n ? [...ls.slice(0, 6), `… ${ls.length - n} lines`, ...ls.slice(-(n - 6))] : ls).map(capLine).join('\n') }
    const fold = (t: string) => t.replace(/\s+/g, ' ').trim()
    const cause = (text: string) => {
      const lines = text.split('\n')
      const exit = /Exit code (\d+)/.exec(lines[0] ?? '')
      let c: string | null = null
      let ci = -1
      for (let i = lines.length - 1; i >= (exit ? 1 : 0); i--) if (ERR.test(lines[i]!) && !SUMMARY.test(lines[i]!)) { c = lines[i]!.trim(); ci = i; break }
      if (!c) for (let i = lines.length - 1; i >= (exit ? 1 : 0); i--) if (lines[i]!.trim()) { c = lines[i]!.trim(); ci = i; break }
      const secondary = lines.map((l, i) => ({ l: l.trim(), i })).filter(({ l, i }) => i > (exit ? 0 : -1) && ERR.test(l) && !SUMMARY.test(l) && i !== ci).map(x => redact(capLine(x.l))).slice(-3)
      return { exitCode: exit ? Number(exit[1]) : null, cause: c === null ? null : redact(capLine(c)), location: null, secondary }
    }
    return {
      prompt: (t: string) => redact(fold(t.slice(0, 2000).replace(/<\/?pasted_content[^>]*>/g, ' ')).slice(0, 280)),
      system: (t: string) => redact(fold(t.slice(0, 2000).replace(/<[^>]+>/g, ' ')).slice(0, 200)),
      task: (t: string) => redact(t.split('\n').find(l => l.trim())?.trim().slice(0, 200) ?? ''),
      label: (c: string) => redact(c.split('\n')[0]!.slice(0, 100)),
      command: (c: string) => redact(capHead(c, 40)),
      output: (o: string) => redact(capTail(o)),
      cause,
      edit: (lines: string[]) => redact(capHead(['@@ -1,1 +1,1 @@', ...lines].join('\n'), 60)),
      patch: (hunks: Hunk[]) => redact(capHead(hunks.flatMap(h => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]).join('\n'), 60)),
      patchShown: (hunks: Hunk[]) => capHead(hunks.flatMap(h => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]).join('\n'), 60),
      write: (c: string) => redact(capHead(c.split('\n').slice(0, 14).map(l => '+' + l).join('\n'), 14)),
      input: (i: unknown) => redact(capHead(JSON.stringify(i, null, 1).slice(0, 1200), 30)),
      fallback: (o: string) => redact(capTail(o.slice(0, 4000))),
    }
  })()
  const tools = (w: SessionWhy) => w.turns.flatMap(t => t.steps).filter((s): s is Extract<WhyStep, { kind: 'tool' }> => s.kind === 'tool')

  it('shows text without secrets exactly as the cut-then-mask order did', async () => {
    const cjk = (k: number) => '修复登录错误并添加测试'.repeat(Math.ceil(k / 11)).slice(0, k)
    const url = (k: number) => 'https://example.com/path?' + 'q=1&'.repeat(Math.ceil(k / 4))
    const minJson = (k: number) => JSON.stringify(Object.fromEntries(Array.from({ length: Math.ceil(k / 8) }, (_, i) => [`key${i}`, i]))).slice(0, k)
    const words = (k: number) => 'lorem ipsum dolor '.repeat(Math.ceil(k / 18)).slice(0, k)
    const texts = [cjk(280), cjk(2000), cjk(5000), 'open ' + url(3000), minJson(300), minJson(1000), minJson(5000), 'node-e.' + 'ab-cd.'.repeat(500),
      'line one\r\nline\ttwo\r\n' + words(500) + '\r\n' + minJson(900), words(1999), words(2000), words(2001), 'fix: ' + cjk(1995)]
    const pw = await build(m => { for (const t of texts) { m.prompt(t); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) } })
    expect(pw.turns.map(t => t.prompt.text)).toEqual(texts.map(main.prompt))
    const sys = await Promise.all(texts.map(t => build(m => { m.prompt(`<system-reminder>${t}</system-reminder>`); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) })))
    expect(sys.map(w => w.turns[0]!.prompt.text)).toEqual(texts.map(t => main.system(`<system-reminder>${t}</system-reminder>`)))
    const w = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, texts.flatMap((t, i) => [
        { id: `b${i}`, name: 'Bash', input: { command: t } }, { id: `x${i}`, name: 'Bash', input: { command: 'make' } },
        { id: `e${i}`, name: 'Edit', input: { file_path: '/w/a' } }, { id: `w${i}`, name: 'Write', input: { file_path: '/w/b', content: t } },
        { id: `g${i}`, name: 'Grep', input: { pattern: 'p', q: t } }, { id: `a${i}`, name: 'Agent', input: { description: 'h', prompt: '\n  ' + t } },
      ]))
      texts.forEach((t, i) => {
        m.result(`b${i}`, t, 10)
        m.result(`x${i}`, 'Exit code 1\n' + t, 10, { isError: true })
        m.result(`e${i}`, 'ok', 10, { tur: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: t.split('\n').map(l => '+' + l) }] } })
        m.result(`w${i}`, 'ok', 10)
        m.result(`g${i}`, t, 10)
        m.result(`a${i}`, 'done', 10)
      })
    })
    const got = tools(w)
    const by = (name: string, k: number) => got.filter(s => s.name === name).filter((_, i) => i % k === 0)
    const bash = got.filter(s => s.name === 'Bash')
    expect(bash.filter((_, i) => i % 2 === 0).map(s => [s.label, s.detail?.command, s.detail?.output])).toEqual(texts.map(t => [main.label(t), main.command(t), main.output(t)]))
    expect(bash.filter((_, i) => i % 2 === 1).map(s => [s.error, s.detail?.output])).toEqual(texts.map(t => [main.cause('Exit code 1\n' + t), main.output('Exit code 1\n' + t)]))
    expect(by('Edit', 1).map(s => s.detail?.diff)).toEqual(texts.map(t => main.edit(t.split('\n').map(l => '+' + l))))
    expect(by('Write', 1).map(s => s.detail?.diff)).toEqual(texts.map(main.write))
    expect(by('Grep', 1).map(s => [s.detail?.input, s.detail?.output])).toEqual(texts.map(t => [main.input({ pattern: 'p', q: t }), main.fallback(t)]))
    expect(by('Agent', 1).map(s => s.detail?.input)).toEqual(texts.map(t => main.input({ description: 'h', prompt: '\n  ' + t })))
  })

  it('changes text only where a secret crosses a cut, and masks that secret whole', async () => {
    let seed = 7
    const rand = (k: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % k }
    const ALPHA = 'QWXZ023456789'
    const val = (k: number) => Array.from({ length: k }, () => ALPHA[rand(ALPHA.length)]).join('')
    const gens = [() => 'sk-' + val(20), () => 'ghp_' + val(24), () => 'glpat-' + val(20), () => 'AKIA' + val(16), () => 'AIza' + val(32),
      () => 'eyJ' + val(12) + '.' + val(12) + '.' + val(12), () => 'password=' + val(12), () => 'https://u:' + val(12) + '@h.example', () => 'xoxb-' + val(14), () => val(130)]
    const vocab = ['lorem', 'ipsum', 'dolor', 'sit', 'amet', 'consectetur', 'elit', 'sed', 'do']
    const filler = (k: number) => { let f = ''; while (f.length < k) f += vocab[rand(vocab.length)] + ' '; return f.slice(0, k) }
    const sample = (cap: number) => Array.from({ length: 60 }, () => {
      const sec = gens[rand(gens.length)]!()
      const at = rand(4) === 0 ? rand(cap + 50) : Math.max(0, cap - sec.length + rand(sec.length + 10))
      return filler(at) + ' ' + sec + ' ' + filler(200)
    })
    const near = (r: string, m: string) => {
      let p = 0
      while (p < r.length && r[p] === m[p]) p++
      return /^[•@_-]*(\[base64 omitted\])?…?$/.test(r.slice(p))
    }
    const same = (rs: string[], ms: string[]) => rs.forEach((r, i) => {
      const rl = r.split('\n')
      const ml = ms[i]!.split('\n')
      expect(rl.length).toBe(ml.length)
      rl.forEach((x, k) => expect(near(x, ml[k]!), `${x}\n${ml[k]}`).toBe(true))
      expect(r.replace(/\[base64 omitted\]/g, '').match(/.{0,40}[QWXZ02-9].{0,40}/)?.[0] ?? null, r).toBeNull()
    })
    const prompts = sample(280)
    same((await build(m => { for (const t of prompts) { m.prompt(t); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) } })).turns.map(t => t.prompt.text), prompts.map(main.prompt))
    const labels = sample(100)
    const lines = sample(400)
    const inputs = sample(1190)
    const w = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, labels.flatMap((t, i) => [
        { id: `b${i}`, name: 'Bash', input: { command: t } }, { id: `e${i}`, name: 'Edit', input: { file_path: '/w/a' } }, { id: `g${i}`, name: 'Grep', input: { q: inputs[i] } },
      ]))
      labels.forEach((_, i) => {
        m.result(`b${i}`, lines[i]!, 10)
        m.result(`e${i}`, 'ok', 10, { tur: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+' + lines[i]] }] } })
        m.result(`g${i}`, 'ok', 10)
      })
    })
    const got = tools(w)
    same(got.filter(s => s.name === 'Bash').map(s => s.label), labels.map(main.label))
    same(got.filter(s => s.name === 'Bash').map(s => s.detail?.output ?? ''), lines.map(main.output))
    same(got.filter(s => s.name === 'Edit').map(s => s.detail?.diff ?? ''), lines.map(l => main.edit(['+' + l])))
    same(got.filter(s => s.name === 'Grep').map(s => s.detail?.input ?? ''), inputs.map(q => main.input({ q })))
  })

  it('leaves the kept output alone when a dropped line only mentions a key header', async () => {
    const lines = ['Exit code 1', ...Array.from({ length: 10 }, (_, i) => `log ${i}`), 'grep: docs/keys.md: -----BEGIN RSA PRIVATE KEY----- is the header to look for', ...Array.from({ length: 60 }, (_, i) => `visible line ${i}`)]
    const s = await toolStep('Bash', { command: 'make' }, lines.join('\n'), true)
    expect(s.detail?.output).toContain('visible line 59')
    expect(s.detail?.output).not.toContain('private key omitted')
  })

  it('labels a step with a 1 MB search pattern within a second', async () => {
    const big = 'A' + 'KEY'.repeat(333_333)
    const t0 = performance.now()
    const s = await toolStep('Grep', { pattern: big }, 'ok')
    expect(performance.now() - t0).toBeLessThan(1_000)
    expect(s.label.length).toBeLessThanOrEqual(4_001)
  }, 600_000)

  it('masks a keyword value on the next diff line when the same run adds a private key', async () => {
    const key = ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 5 }, () => 'QUJD'.repeat(16)), '-----END RSA PRIVATE KEY-----']
    const w = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 't1', name: 'Edit', input: { file_path: '/w/k' } }])
      m.result('t1', 'ok', 10, { tur: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 9, lines: [' x', ...key.map(l => '+' + l), '+token:', '+    hunter2hunter2xx'] }] } })
    })
    const diff = tools(w)[0]!.detail?.diff ?? ''
    expect(diff).not.toMatch(/QUJD|hunter2/)
    expect(diff).toBe('@@ -1,1 +1,9 @@\n x\n+[private key omitted]\n+token:\n+    ••••')
  })

  const diffSteps = async (edits: Hunk[][], writes: string[]) => {
    const w = await build(m => {
      m.prompt('go')
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [
        ...edits.map((_, i) => ({ id: `e${i}`, name: i % 2 ? 'MultiEdit' : 'Edit', input: { file_path: '/w/a' } })),
        ...writes.map((c, i) => ({ id: `w${i}`, name: 'Write', input: { file_path: '/w/b', content: c } })),
      ])
      edits.forEach((h, i) => m.result(`e${i}`, 'ok', 1, { tur: { structuredPatch: h } }))
      writes.forEach((_, i) => m.result(`w${i}`, 'ok', 1))
    })
    const got = tools(w)
    return { edits: got.filter(s => s.name !== 'Write').map(s => s.detail?.diff), writes: got.filter(s => s.name === 'Write').map(s => s.detail?.diff) }
  }

  it('shows diff entries holding line breaks exactly as the cut-then-mask order did', async () => {
    const hunks: Hunk[][] = [
      [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 4, lines: [' const a = 1', '-const b = 2', '+const b = 3\nconst c = 4\nconst d = 5', ' end'] }],
      [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line one', '-old\r\nstill old', '+new\r\nstill new\n', '\\ No newline at end of file', ''] }],
    ]
    const got = await diffSteps(hunks, [])
    expect(got.edits).toEqual(hunks.map(main.patch))
  })

  it('builds every generated diff without secrets exactly as the cut-then-mask order did', async () => {
    let seed = 11
    const rand = (k: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % k }
    const vocab = ['const', 'value', 'return', 'if', '(x)', '{', '}', 'foo.bar', 'baz;', '//', 'note', '=>', '"str"', 'café', '修复', '\u0001', 'a\u007fb', '\u00a0', 'x\ry']
    const words = (k: number) => Array.from({ length: k }, () => vocab[rand(vocab.length)]).join(rand(5) ? ' ' : '\t')
    const piece = () => [() => words(1 + rand(8)), () => '', () => words(80 + rand(200)), () => '  ' + words(3), () => words(2) + '\r', () => words(3) + '\n' + words(2), () => words(2) + '\r\n' + words(4) + (rand(2) ? '\n' : ''), () => '\r', () => words(2) + '\n\n']
      [rand(9)]!()
    const entry = () => (rand(15) === 0 ? '\\ No newline at end of file' : rand(20) === 0 ? '' : rand(25) === 0 ? '\u0000' + piece() : [' ', '+', '-'][rand(3)]! + piece())
    const hunk = (): Hunk => ({ oldStart: 1 + rand(500), oldLines: rand(40), newStart: 1 + rand(500), newLines: rand(40), lines: Array.from({ length: rand(4) === 0 ? 40 + rand(60) : rand(12) }, entry) })
    const content = () => Array.from({ length: 1 + rand(30) }, piece).join(rand(3) ? '\n' : '\r\n') + (rand(2) ? '\n' : '')
    const cases = Number(process.env.DIFF_FUZZ_CASES ?? 300)
    const edits = Array.from({ length: cases }, () => Array.from({ length: 1 + rand(3) }, hunk))
    const writes = Array.from({ length: cases }, content)
    const got = { edits: [] as Array<string | undefined>, writes: [] as Array<string | undefined> }
    for (let k = 0; k < cases; k += 300) {
      const part = await diffSteps(edits.slice(k, k + 300), writes.slice(k, k + 300))
      got.edits.push(...part.edits)
      got.writes.push(...part.writes)
    }
    const bad = [...edits.map((h, i) => (got.edits[i] === main.patch(h) ? -1 : i)), ...writes.map((c, i) => (got.writes[i] === main.write(c) ? -1 : cases + i))].filter(i => i >= 0)
    expect(bad).toEqual([])
  }, 120_000)

  // Two real patches with every character but whitespace, prefixes and key fences
  // replaced by x: key fences across lines and runs, one BEGIN with no END.
  const REPRO_PATCHES: Hunk[][] = [[{"oldStart": 615, "oldLines": 6, "newStart": 615, "newLines": 15, "lines": ["   xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", " xxx", " ", "+xxxxxxx xxx xxxx xxx xx xxx xxxxx xxxxx xxx xxxxxx xx xxxxx xxxx xxx xxxxxxx xxx xxx xxxxx xxxxxxxx xxxxx xxxxxx xxxxxxxx xxxxx xx xx x", "+  xxxxx xxxx x xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxx xxx x xxxxx xxxxxxxxxxxxxxxxxxxxxxx-----BEGIN         PRIVATE KEY-----xxx x xxxxx xxxxxxxxxxxxxxxxxxxxxxxx xx xxxxxxx xxxxxxx xxxxxxxxxxxxxxxxxxxxx", "+  xxxxx xxxxxx x xxxxxxxxxxx xx xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+xxx", "+", " xxxxxxxxxxxxxxxxxxxxx xxxxxxxx xx xxxxxx xx xx xxxx xxxx xxx xxxx xx xx xxxxx xxxxx xx xx x", "   xxxxxxxxx xxxxxxxxxxxx xxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxx xxxxxxxxxx xxxxxxxxxxxxxxxxxxxxx xxxxx xxx", "   xxx x"]}], [{"oldStart": 636, "oldLines": 6, "newStart": 636, "newLines": 35, "lines": ["   xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", " xxx", " ", "+xxxxx xxx x xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxxxxxxxxxxx", "+xxxxx xxxxxxxxx x xxxxxxxx xxxxxxx xx xxxxxxxxxxxxxxxxxxxxx xx xxxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxxxxxxxxx", "+", "+xxxxxxx xxxxxxx xxx xxxxx xxxxx xxxx xxxx xxxxxxxxx xxxxxxxx xxxx xx xxxxx xxxxx xxxxxx xx xxxxxxx xxxxx xx xx x", "+  xxxxx xxx x xxxxx xxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxx xxxxxxx xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxxx xxxxxxx x-----END         PRIVATE KEY-----xxxx xxxxxxxxxxxx", "+  xxxxx xxxxxx x xxxxxxxxxxx xx xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+xxx", "+", "+xxxxxxx xxxxxxx xxx xxxxx xxx xxxx xxxx xxxxxxxxx xxxxxxxx xxxx xx xxxxx xxxxx xxxxxx xx xxxxxxx xxxxx xx xx x", "+  xxxxx xxx x xxxxx xxxxxxxxxxxxxxxxxxxxxxxxx x-----BEGIN         PRIVATE KEY-----xxxx xxxxxxx xxxxxxxxx xxxxxxx xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxxx xxxxxxxxxxxx", "+  xxxxx xxxxxx x xxxxxxxxxxx xx xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+xxx", "+", "+xxxxxxx xxxxxxx xxxxx xxxxx xxxx xxx xx xxx xxxxx xxxxxx xxxx xx xxx xxxxxxx xx xxxx xxxx xxxxxxxx xxxxx xx xx x", "+  xxxxx xxxxx x x-----BEGIN         PRIVATE KEY-----xx", "+  xxxxx xxxxx x xxxxxxxxxxxxxxxxxx xx x xxx xxxxxxxxxxxxxxxxxxxxxxx xxxxx xx xxxxxxxxxxxx xxxxxxx xxxxxxxxxxxx x x xx xxx xxx xx xxxxxxxxxxxxxxxxx xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxx xxx x xxxxx xxxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxxxxxxxxxxxxxx xx xxx xxxxxxx x-----END         PRIVATE KEY-----xxxxxx xxxxxxxxxxxx", "+  xxxxx xxxxxx x xxxxxxxxxxx xx xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "+xxx", "+", " xxxxxxxxxxxxxxxxxxxxx xxxxxxxx xx xxxxxx xx xx xxxx xxxx xxx xxxx xx xx xxxxx xxxxx xx xx x", "   xxxxxxxxx xxxxxxxxxxxx xxxxxxxxxxxxxxxxxxxxxxxx xxxxxxxx xxxxxxxxxx xxxxxxxxxxxxxxxxxxxxx xxxxx xxx", "   xxx x"]}]]

  it('masks a key fence across diff runs exactly as the whole-text pass does', async () => {
    const got = await diffSteps(REPRO_PATCHES, [])
    expect(got.edits).toEqual(REPRO_PATCHES.map(main.patch))
    expect(got.edits.map(d => [d!.length, d!.split('\n').length])).toEqual([[324, 7], [1299, 26]])
  })

  it('masks a key that spans three runs, and one with no END followed by other runs', async () => {
    const body = (k: number) => Array.from({ length: k }, () => 'QUJD'.repeat(16))
    const spans: Hunk[] = [{ oldStart: 1, oldLines: 9, newStart: 1, newLines: 9, lines: [' a', ' -----BEGIN RSA PRIVATE KEY-----', ...body(2).map(l => ' ' + l), '-' + body(1)[0], '+' + body(1)[0], ...body(2).map(l => ' ' + l), ' -----END RSA PRIVATE KEY-----', '+after'] }]
    const open: Hunk[] = [{ oldStart: 1, oldLines: 9, newStart: 1, newLines: 9, lines: [' a', '+-----BEGIN EC PRIVATE KEY-----', ...body(2).map(l => '+' + l), ' context', '-gone', '+came'] }]
    const got = await diffSteps([spans, open], [])
    expect(got.edits).toEqual([main.patch(spans), main.patch(open)])
    expect(got.edits.join('\n')).not.toContain('QUJD')
  })

  // Secret values use letters that no mask, fence, key name or filler holds, so the
  // value positions left in a view can be read back from it.
  const SECRET_ALPHA = 'FHLMOQUWXZ'
  const MASKS = /\[base64 omitted\]|\[private key omitted\]/g
  const valuePositions = (out: string, values: string[]) => {
    const seen = new Set<string>()
    for (const run of out.replace(MASKS, ' ').match(new RegExp(`[${SECRET_ALPHA}]+`, 'g')) ?? []) {
      values.forEach((v, k) => { for (let at = v.indexOf(run); at >= 0; at = v.indexOf(run, at + 1)) for (let c = 0; c < run.length; c++) seen.add(`${k}:${at + c}`) })
    }
    return seen
  }
  const expectMasksKept = (mine: string, theirs: string, values: string[], note: string) => {
    const inReference = valuePositions(theirs, values)
    const extra = [...valuePositions(mine, values)].filter(p => !inReference.has(p))
    expect(extra, `${note}\n${mine}\n---\n${theirs}`).toEqual([])
  }
  const secretMaker = (rand: (k: number) => number) => {
    const val = (k: number) => Array.from({ length: k }, () => SECRET_ALPHA[rand(SECRET_ALPHA.length)]).join('')
    const single = [() => 'sk-' + val(20), () => 'ghp_' + val(24), () => 'github_pat_' + val(22), () => 'glpat-' + val(20), () => 'sk_live_' + val(14),
      () => 'aws_secret_access_key=' + val(16), () => 'https://u:' + val(12) + '@h.example', () => 'xoxb-' + val(14), () => 'AKIA' + val(16), () => 'AIza' + val(32),
      () => 'eyJ' + val(12) + '.' + val(12) + '.' + val(12), () => 'password=' + val(12), () => 'Bearer ' + val(16), () => val(130)]
    const key = (end: boolean) => ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 1 + rand(4) }, () => val(64)), ...(end ? ['-----END RSA PRIVATE KEY-----'] : [])]
    return { val, single: () => single[rand(single.length)]!(), key }
  }
  const seeded = (seed: number) => (k: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % k }

  // The old text (context and removed lines) and the new text (context and added
  // lines) of a shown diff, each without prefixes, split where a hunk ends.
  const sidesOf = (shown: string) => {
    const out = { old: [] as string[], new: [] as string[] }
    let cur = { old: [] as string[], new: [] as string[] }
    const flush = () => { out.old.push(cur.old.join('\n')); out.new.push(cur.new.join('\n')); cur = { old: [], new: [] } }
    for (const l of shown.split('\n')) {
      if (l[0] === ' ' || l[0] === '-') cur.old.push(l.slice(1))
      if (l[0] === ' ' || l[0] === '+') cur.new.push(l.slice(1))
      if (l[0] !== ' ' && l[0] !== '-' && l[0] !== '+') flush()
    }
    flush()
    return out
  }

  it('masks the old and the new text of a diff and keeps every mask of the whole-text pass', async () => {
    const rand = seeded(23)
    const mk = secretMaker(rand)
    const vocab = ['const', 'value', 'return', 'if', '(x)', '{', '}', 'foo.bar', 'baz;', '//', 'note', '=>']
    const filler = (k: number) => Array.from({ length: k }, () => vocab[rand(vocab.length)]).join(' ')
    const pre = () => [' ', '+', '-'][rand(3)]!
    const cases = Number(process.env.DIFF_FUZZ_CASES ?? 300)
    const made = Array.from({ length: cases }, () => {
      const mixed = rand(3) === 0
      const lines: string[] = Array.from({ length: rand(30) }, () => pre() + filler(1 + rand(10)))
      for (let n = 1 + rand(3); n > 0; n--) {
        const at = rand(lines.length + 1)
        const kind = rand(mixed ? 6 : 2)
        const one = ['+', '-'][rand(2)]!
        const ins = kind === 0 ? (mixed ? mk.key(rand(2) === 0).map(l => pre() + l) : mk.key(true).map(l => one + l))
          : kind === 1 ? [pre() + filler(rand(4)) + ' ' + mk.single() + ' ' + filler(rand(4))]
            : kind === 2 ? [pre() + filler(60 + rand(20)) + ' ' + mk.single()]
              : kind === 3 ? [pre() + 'API_KEY=' + mk.val(12) + ' ' + mk.single()]
                : kind === 4 ? [pre() + 'token:', pre() + '    ' + mk.val(12) + ' ' + mk.single()]
                  : [pre() + 'password', ' ', pre() + mk.val(12)]
        lines.splice(at, 0, ...ins)
      }
      return { mixed, hunks: [{ oldStart: 1, oldLines: lines.length, newStart: 1, newLines: lines.length, lines }] as Hunk[] }
    })
    const got: Array<string | undefined> = []
    for (let k = 0; k < cases; k += 300) got.push(...(await diffSteps(made.slice(k, k + 300).map(c => c.hunks), [])).edits)
    const valuesIn = (t: string) => [...t.matchAll(new RegExp(`[${SECRET_ALPHA}]{12,}`, 'g'))].map(m => m[0])
    made.forEach((c, i) => {
      const mine = got[i]!
      const theirs = main.patch(c.hunks)
      expect(mine.split('\n').length, `case ${i}`).toBe(theirs.split('\n').length)
      expectMasksKept(mine, theirs, valuesIn(c.hunks[0]!.lines.join('\n')), `case ${i}`)
      const sides = sidesOf(main.patchShown(c.hunks))
      for (const text of [...sides.old, ...sides.new]) expectMasksKept(mine, redact(text), valuesIn(text), `case ${i} side`)
      if (!c.mixed) expect(mine, `case ${i}`).toBe(theirs)
    })
  }, 300_000)

  it('masks a secret the old or the new text holds, whatever else its line holds or its neighbours are', async () => {
    const KEY = ['-----BEGIN RSA PRIVATE KEY-----', 'QUJDQUJDQUJDQUJDQUJDKEYBODY1', '-----END RSA PRIVATE KEY-----']
    const edits: Hunk[][] = [
      ['+DB_PWD=QXZWQXZWQXZW token=JWXJWXJWXJWX', ' ctx'],
      ['+token:', '+    QXZWQXZWQXZWxx AKIAQXZWQXZWQXZWQXZW', ' ctx'],
      ['+MY_KEY=QXZWQXZWQXZW ' + KEY[0], '+' + KEY[1], '+' + KEY[2], '+DB_PWD=JWXJWXJWXJWX'],
      [' token', '-oldvalue', '+QXZWQXZWQXZWxyz'],
    ].map(lines => [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines }])
    const write = ['x', ...KEY, 'DB_PWD=QXZWQXZWQXZW', 'token:', '    JWXJWXJWXJWXxx AKIAQXZWQXZWQXZWQXZW'].join('\n')
    const got = await diffSteps(edits, [write])
    for (const d of [...got.edits, ...got.writes]) expect(d).not.toMatch(/QXZW|JWXJ|KEYBODY/)
    expect(got.edits.map(d => d!.split('\n').length)).toEqual(edits.map(h => main.patch(h).split('\n').length))
    expect(got.writes[0]!.split('\n').length).toBe(main.write(write).split('\n').length)
  })

  it('masks every pattern in the old text, the new text and across a context line boundary', async () => {
    const rand = seeded(5)
    const mk = secretMaker(rand)
    const singles = Array.from({ length: 14 }, (_, k) => k).map(() => mk.single())
    const layouts = (sec: string): string[][] => [['-' + sec, ' c'], ['+' + sec, ' c'], [' ' + sec, '+x'],
      [' token:', '+    ' + mk.val(12)], [' token:', '-    ' + mk.val(12)], ['+API_KEY=' + mk.val(12) + ' ' + sec], ['-password', ' ', '-' + mk.val(12)]]
    const edits = singles.flatMap(sec => layouts(sec).map(lines => [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines }] as Hunk[]))
    const got = await diffSteps(edits, [])
    edits.forEach((h, i) => {
      const text = h[0]!.lines.join('\n')
      expect(got.edits[i]!.replace(/\[base64 omitted\]|\[private key omitted\]/g, '').match(new RegExp(`[${SECRET_ALPHA}]{2,}`)), text).toBeNull()
    })
  })

  it('masks on every path everything the cut-then-mask order masks, with secrets near every cut', async () => {
    const rand = seeded(31)
    const mk = secretMaker(rand)
    const words = (k: number) => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(k / 27)).slice(0, k)
    const around = (cap: number) => {
      const sec = rand(4) === 0 ? mk.key(rand(2) === 0).join('\n') : rand(5) === 0 ? 'token:\n    ' + mk.val(12) : mk.single()
      const at = rand(3) === 0 ? rand(cap) : Math.max(0, cap - rand(sec.length + 20))
      return words(at) + (rand(2) ? ' ' : '\n') + sec + ' ' + words(rand(300))
    }
    const valuesOf = (t: string) => [...t.matchAll(new RegExp(`[${SECRET_ALPHA}]{12,}`, 'g'))].map(m => m[0])
    const n = 60
    for (let round = Number(process.env.PATH_FUZZ_ROUNDS ?? 1); round > 0; round--) {
      const prompts = Array.from({ length: n }, () => around(280))
      const pw = await build(m => { for (const t of prompts) { m.prompt(t); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) } })
      pw.turns.forEach((t, i) => expectMasksKept(t.prompt.text, main.prompt(prompts[i]!), valuesOf(prompts[i]!), 'prompt'))
      const systems = Array.from({ length: Math.min(n, 30) }, () => around(200))
      for (const t of systems) {
        const w = await build(m => { m.prompt(`<system-reminder>${t}</system-reminder>`); m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }) })
        expectMasksKept(w.turns[0]!.prompt.text, main.system(`<system-reminder>${t}</system-reminder>`), valuesOf(t), 'system')
      }
      const pick = (cap: number) => Array.from({ length: n }, () => around(cap))
      const labels = pick(100)
      const lines = pick(400).map(t => t.split('\n').map(l => l + '\n' + words(30)).join('\n'))
      const tails = pick(4000)
      const inputs = pick(1190)
      const writes = pick(400)
      const tasks = pick(200)
      const w = await build(m => {
        m.prompt('go')
        m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, labels.flatMap((t, i) => [
          { id: `b${i}`, name: 'Bash', input: { command: t } }, { id: `x${i}`, name: 'Bash', input: { command: 'make' } },
          { id: `g${i}`, name: 'Grep', input: { q: inputs[i] } }, { id: `w${i}`, name: 'Write', input: { file_path: '/w/b', content: writes[i] } },
          { id: `a${i}`, name: 'Agent', input: { description: 'h', prompt: tasks[i] } },
        ]))
        labels.forEach((_, i) => {
          m.result(`b${i}`, lines[i]!, 10)
          m.result(`x${i}`, 'Exit code 1\nerror: ' + lines[i], 10, { isError: true })
          m.result(`g${i}`, tails[i]!, 10)
          m.result(`w${i}`, 'ok', 10)
          m.result(`a${i}`, 'done', 10)
        })
      })
      const got = tools(w)
      expect(got.every(s => s.detail)).toBe(true)
      const of = (name: string) => got.filter(s => s.name === name)
      const bash = of('Bash')
      labels.forEach((t, i) => {
        const b = bash[2 * i]!
        const x = bash[2 * i + 1]!
        expectMasksKept(b.label, main.label(t), valuesOf(t), 'label')
        expectMasksKept(b.detail?.command ?? '', main.command(t), valuesOf(t), 'command')
        expectMasksKept(b.detail?.output ?? '', main.output(lines[i]!), valuesOf(lines[i]!), 'output')
        expectMasksKept(JSON.stringify(x.error), JSON.stringify(main.cause('Exit code 1\nerror: ' + lines[i])), valuesOf(lines[i]!), 'error')
        expectMasksKept(of('Grep')[i]!.detail?.input ?? '', main.input({ q: inputs[i] }), valuesOf(inputs[i]!), 'input')
        expectMasksKept(of('Grep')[i]!.detail?.output ?? '', main.fallback(tails[i]!), valuesOf(tails[i]!), 'fallback output')
        expectMasksKept(of('Write')[i]!.detail?.diff ?? '', main.write(writes[i]!), valuesOf(writes[i]!), 'write')
        expectMasksKept(of('Agent')[i]!.detail?.input ?? '', main.input({ description: 'h', prompt: tasks[i] }), valuesOf(tasks[i]!), 'agent input')
      })
    }
  }, 300_000)

  it('reads a 5 MB prompt and a 5 MB helper task quickly', async () => {
    const big = ('lorem ipsum dolor sit amet ').repeat(200_000).slice(0, 5_000_000)
    const t0 = performance.now()
    const w = await build(m => {
      m.prompt(big)
      m.call(FABLE, { out: 10, cr: 1_000, cw: 100 }, [{ id: 'a1', name: 'Agent', input: { description: 'helper', prompt: big } }])
      m.result('a1', 'done', 10_000, { tur: { agentId: 'h1' } })
    }, 'a1')
    const ms = performance.now() - t0
    expect(w.turns[0]!.prompt.text).toBe(big.slice(0, 280).trim())
    expect(w.turns[0]!.helpers[0]!.task).toBe(big.slice(0, 200))
    expect(ms).toBeLessThan(5_000)
  })
})
