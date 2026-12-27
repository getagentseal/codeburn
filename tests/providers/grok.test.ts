import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { bytes, writeAgentHostChat } from '../helpers/agent-host-chat.js'

import { createGrokProvider } from '../../src/providers/grok.js'
import { calculateCost } from '../../src/models.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

// `chooseAuthoritativeModel` branches on whether a modelUsage id resolves to a
// price, so pin the reporter's real id from #998 as unpriced here rather than
// letting the bundled LiteLLM snapshot decide it: xAI pricing landing upstream
// would otherwise silently flip these assertions. Only this lookup is stubbed,
// so `calculateCost` still prices off the real tables.
vi.mock('../../src/models.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/models.js')>()
  return {
    ...actual,
    getModelCosts: (model: string) => (model === 'grok-4.6-build' ? null : actual.getModelCosts(model)),
  }
})

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'grok-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

// Mirrors the real on-disk layout:
// <sessionsDir>/<url-encoded-cwd>/<uuid>/{summary.json, signals.json, updates.jsonl}
async function writeSession(opts: {
  cwdEncoded?: string
  uuid?: string
  cwd?: string
  model?: string
  turns?: Array<{ promptId: string; totals: number[] }>
  completedTurns?: Array<{ promptId?: string; usage: unknown }>
  toolCalls?: Array<{ title: string; rawInput: Record<string, unknown> }>
  toolsUsed?: string[]
} = {}) {
  const cwdEncoded = opts.cwdEncoded ?? '%2FUsers%2Ftest'
  const uuid = opts.uuid ?? '019edf9c-0000-7000-8000-000000000001'
  const cwd = opts.cwd ?? '/Users/test/myproject'
  const model = opts.model ?? 'grok-build'
  const dir = join(tmpDir, cwdEncoded, uuid)
  await mkdir(dir, { recursive: true })

  await writeFile(join(dir, 'summary.json'), JSON.stringify({
    info: { id: uuid, cwd },
    created_at: '2026-06-19T11:20:40.686261Z',
    updated_at: '2026-06-19T11:31:12.282793Z',
    last_active_at: '2026-06-19T11:31:12.222328Z',
    num_messages: 42,
    current_model_id: model,
    session_summary: 'User asks about the repo',
    generated_title: 'User asks about the repo',
  }))

  await writeFile(join(dir, 'signals.json'), JSON.stringify({
    primaryModelId: model,
    modelsUsed: [model],
    toolsUsed: opts.toolsUsed ?? ['read_file', 'run_terminal_command', 'grep'],
    contextTokensUsed: 40000,
    contextWindowTokens: 512000,
  }))

  const turns = opts.turns ?? [
    { promptId: 'p1', totals: [20000, 25000] },
    { promptId: 'p2', totals: [30000, 35000] },
    { promptId: 'p3', totals: [40000, 45000] },
  ]
  const lines: string[] = []
  for (const turn of turns) {
    for (const total of turn.totals) {
      lines.push(JSON.stringify({
        timestamp: '2026-06-19T11:30:00.000Z',
        method: 'session/update',
        params: {
          sessionId: uuid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
          _meta: { agentTimestampMs: Date.parse('2026-06-19T11:30:00.000Z'), totalTokens: total, promptId: turn.promptId, updateType: 'AgentMessageChunk', modelId: model },
        },
      }))
    }
  }
  for (const completed of opts.completedTurns ?? []) {
    lines.push(JSON.stringify({
      timestamp: 1786724773,
      method: '_x.ai/session/update',
      params: {
        sessionId: uuid,
        update: {
          sessionUpdate: 'turn_completed',
          ...(completed.promptId === undefined ? {} : { prompt_id: completed.promptId }),
          usage: completed.usage,
        },
        _meta: { eventId: 'event-1', agentTimestampMs: 1786724773589 },
      },
    }))
  }
  for (const tc of opts.toolCalls ?? [
    { title: 'read_file', rawInput: { target_directory: '.' } },
    { title: 'grep', rawInput: { pattern: 'x' } },
    { title: 'run_terminal_command', rawInput: { command: 'git status' } },
    { title: 'spawn_subagent', rawInput: { subagent_type: 'general-purpose', prompt: 'x' } },
  ]) {
    lines.push(JSON.stringify({
      timestamp: '2026-06-19T11:30:05.000Z',
      method: 'session/update',
      params: { sessionId: uuid, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: tc.title, rawInput: tc.rawInput } },
    }))
  }
  await writeFile(join(dir, 'updates.jsonl'), lines.join('\n') + '\n')

  return { dir, uuid }
}

function authoritativeUsage(opts: {
  input?: number
  output?: number
  cacheRead?: number
  cacheCreation?: number
  reasoning?: number
  model?: string
  /// What it cost, or null for a record of an older version, which does not say.
  ticks?: number | null
  modelUsage?: Record<string, Record<string, unknown>>
} = {}): Record<string, unknown> {
  const input = opts.input ?? 1000
  const output = opts.output ?? 100
  const cacheRead = opts.cacheRead ?? 0
  const cacheCreation = opts.cacheCreation ?? 0
  const reasoning = opts.reasoning ?? 0
  const model = opts.model ?? 'grok-4.6-build'
  const cost = opts.ticks === null ? {} : { costUsdTicks: opts.ticks ?? 125117780000 }
  const singleModelUsage = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    cachedReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    reasoningTokens: reasoning,
    modelCalls: 1,
    apiDurationMs: 1000,
    ...cost,
  }
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    cachedReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    reasoningTokens: reasoning,
    modelCalls: 1,
    apiDurationMs: 1000,
    ...cost,
    modelUsage: opts.modelUsage ?? { [model]: singleModelUsage },
    numTurns: 1,
  }
}

describe('grok provider - discovery', () => {
  it('discovers each session dir and derives project from cwd', async () => {
    await writeSession({ cwd: '/Users/test/myproject' })
    const sessions = await createGrokProvider(tmpDir).discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('grok')
    expect(sessions[0]!.project).toBe('myproject')
    expect(sessions[0]!.path).toMatch(/updates\.jsonl$/)
  })

  it('returns empty for a non-existent sessions dir', async () => {
    const sessions = await createGrokProvider('/nope/does/not/exist').discoverSessions()
    expect(sessions).toEqual([])
  })

  it('skips directories without a summary.json', async () => {
    await mkdir(join(tmpDir, '%2Ftmp', 'not-a-session'), { recursive: true })
    const sessions = await createGrokProvider(tmpDir).discoverSessions()
    expect(sessions).toEqual([])
  })
})

describe('grok provider - parsing', () => {
  // What the calls of a session add up to; each turn has its own.
  const total = (calls: ParsedProviderCall[]) => calls.reduce((sum, call) => ({
    ...sum,
    inputTokens: sum.inputTokens + call.inputTokens,
    outputTokens: sum.outputTokens + call.outputTokens,
    reasoningTokens: sum.reasoningTokens + call.reasoningTokens,
    cacheReadInputTokens: sum.cacheReadInputTokens + call.cacheReadInputTokens,
    cacheCreationInputTokens: sum.cacheCreationInputTokens + call.cacheCreationInputTokens,
    costUSD: sum.costUSD + call.costUSD,
    costIsEstimated: sum.costIsEstimated || call.costIsEstimated,
  }))

  async function parse(seen = new Set<string>()) {
    const provider = createGrokProvider(tmpDir)
    const [source] = await provider.discoverSessions()
    const calls: ParsedProviderCall[] = []
    if (!source) return calls
    for await (const call of provider.createSessionParser(source, seen).parse()) {
      calls.push(call)
    }
    return calls
  }

  it('emits one estimated call per session from the totalTokens fallback curve', async () => {
    await writeSession()
    const calls = await parse()
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.model).toBe('grok-build')
    // input = peak context (max totalTokens across the session)
    expect(call.inputTokens).toBe(45000)
    // cache reads = re-sent context (sum of per-turn starts 90000 minus peak 45000)
    expect(call.cacheReadInputTokens).toBe(45000)
    // output = sum of per-turn growth (3 turns x 5000)
    expect(call.outputTokens).toBe(15000)
    expect(call.costIsEstimated).toBe(true)
    expect(call.costUSD).toBeGreaterThan(0)
    expect(call.tools).toEqual(['Read', 'Grep', 'Bash', 'Agent'])
    expect(call.bashCommands).toContain('git')
    expect(call.subagentTypes).toEqual(['general-purpose'])
    expect(call.project).toBe('myproject')
    expect(call.deduplicationKey).toContain('grok:')
  })

  it('uses one turn_completed usage record as authoritative and splits cache subsets from input', async () => {
    await writeSession({
      turns: [],
      completedTurns: [{
        promptId: 'real-prompt-1',
        usage: authoritativeUsage({
          input: 12851663,
          output: 36633,
          cacheRead: 12092032,
          cacheCreation: 0,
          reasoning: 29077,
        }),
      }],
    })

    const calls = await parse()
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.model).toBe('grok-4.6')
    expect(call.inputTokens).toBe(759631) // 12851663 - 12092032 - 0
    expect(call.cacheReadInputTokens).toBe(12092032)
    expect(call.cacheCreationInputTokens).toBe(0)
    // Grok reports reasoning inside outputTokens; the repo contract wants them
    // split, so output is emitted exclusive of reasoning and the two sum back
    // to the 36633 the record reported.
    expect(call.outputTokens).toBe(7556) // 36633 - 29077
    expect(call.reasoningTokens).toBe(29077)
    expect(call.outputTokens + call.reasoningTokens).toBe(36633)
    expect(call.costIsEstimated).toBe(false)
    expect(call.costUSD).toBe(12.511778) // what the record says it cost
  })

  it('sums distinct turn_completed prompt ids exactly once each', async () => {
    await writeSession({
      turns: [],
      completedTurns: [
        { promptId: 'p1', usage: authoritativeUsage({ input: 1000, output: 100, cacheRead: 600, cacheCreation: 50, reasoning: 10 }) },
        { promptId: 'p2', usage: authoritativeUsage({ input: 2000, output: 200, cacheRead: 1000, cacheCreation: 100, reasoning: 20 }) },
      ],
    })

    const call = total(await parse())
    expect(call).toMatchObject({
      inputTokens: 1250,
      cacheReadInputTokens: 1600,
      cacheCreationInputTokens: 150,
      outputTokens: 270, // 300 reported - 30 reasoning
      reasoningTokens: 30,
    })
  })

  it('gives each model of a turn what it used', async () => {
    await writeSession({
      turns: [],
      completedTurns: [{
        promptId: 'multi-model',
        usage: authoritativeUsage({
          input: 3000,
          output: 300,
          cacheRead: 600,
          cacheCreation: 100,
          reasoning: 30,
          modelUsage: {
            'grok-build-0.1': {
              inputTokens: 1000,
              outputTokens: 100,
              cachedReadTokens: 100,
              cacheCreationTokens: 0,
              reasoningTokens: 10,
              costUsdTicks: 25117780000,
            },
            'grok-latest': {
              inputTokens: 2000,
              outputTokens: 200,
              cachedReadTokens: 500,
              cacheCreationTokens: 100,
              reasoningTokens: 20,
              costUsdTicks: 100000000000,
            },
          },
        }),
      }],
    })

    const calls = await parse()
    expect(calls.map(c => [c.model, c.inputTokens, c.cacheReadInputTokens, c.cacheCreationInputTokens, c.outputTokens, c.reasoningTokens])).toEqual([
      ['grok-build-0.1', 900, 100, 0, 90, 10],
      ['grok-latest', 1400, 500, 100, 180, 20],
    ])
    expect(total(calls).costUSD).toBeCloseTo(12.511778, 9)
    expect(calls.map(c => c.turnId)).toEqual(['multi-model', 'multi-model'])
  })

  it('uses the last turn_completed record for a duplicate prompt id', async () => {
    await writeSession({
      turns: [],
      completedTurns: [
        { promptId: 'same-prompt', usage: authoritativeUsage({ input: 500, output: 50, cacheRead: 100, reasoning: 5 }) },
        { promptId: 'same-prompt', usage: authoritativeUsage({ input: 800, output: 80, cacheRead: 200, cacheCreation: 25, reasoning: 8 }) },
      ],
    })

    const call = total(await parse())
    expect(call).toMatchObject({
      inputTokens: 575,
      cacheReadInputTokens: 200,
      cacheCreationInputTokens: 25,
      outputTokens: 72, // 80 reported - 8 reasoning
      reasoningTokens: 8,
    })
  })

  it('uses unique fallback keys when completed records omit prompt_id', async () => {
    await writeSession({
      turns: [],
      completedTurns: [
        { usage: authoritativeUsage({ input: 100, output: 10 }) },
        { usage: authoritativeUsage({ input: 200, output: 20 }) },
      ],
    })

    const call = total(await parse())
    expect(call).toMatchObject({ inputTokens: 300, outputTokens: 30, reasoningTokens: 0 })
  })

  it('ignores a still-streaming turn but marks mixed coverage estimated', async () => {
    await writeSession({
      turns: [{ promptId: 'still-streaming', totals: [10000, 15000] }],
      completedTurns: [{ promptId: 'completed', usage: authoritativeUsage({ input: 900, output: 90, cacheRead: 300, reasoning: 20 }) }],
    })

    const call = total(await parse())
    expect(call).toMatchObject({
      inputTokens: 600,
      cacheReadInputTokens: 300,
      outputTokens: 70, // 90 reported - 20 reasoning
      reasoningTokens: 20,
      costIsEstimated: true,
    })
  })

  it('treats malformed authoritative fields as absent without throwing or corrupting totals', async () => {
    await writeSession({
      turns: [],
      completedTurns: [{
        promptId: 'malformed',
        usage: {
          inputTokens: -1,
          outputTokens: 4,
          totalTokens: 'not-a-number',
          cachedReadTokens: Number.NaN,
          cacheCreationTokens: 'not-a-number',
          reasoningTokens: -2,
          modelUsage: {},
        },
      }],
    })

    const call = total(await parse())
    expect(call).toBeDefined()
    expect(call!.inputTokens).toBe(0)
    expect(call!.outputTokens).toBe(4)
    expect(call!.cacheReadInputTokens).toBe(0)
    expect(call!.cacheCreationInputTokens).toBe(0)
    expect(call!.reasoningTokens).toBe(0)
    expect(Number.isFinite(call!.costUSD)).toBe(true)
    expect(call!.costUSD).toBeGreaterThanOrEqual(0)
  })

  it('keeps the heuristic when a completed record reports all-zero usage', async () => {
    await writeSession({
      turns: [
        { promptId: 'streaming-1', totals: [20000, 25000] },
        { promptId: 'streaming-2', totals: [30000, 35000] },
      ],
      completedTurns: [{
        promptId: 'zero-usage',
        usage: authoritativeUsage({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, reasoning: 0 }),
      }],
    })

    const call = total(await parse())
    expect(call).toBeDefined()
    expect(call!.inputTokens).toBe(35000)
    expect(call!.cacheReadInputTokens).toBe(15000)
    expect(call!.outputTokens).toBe(10000)
    expect(call!.costIsEstimated).toBe(true)
  })

  it('clamps cache-exclusive input per completed record before summing', async () => {
    await writeSession({
      turns: [],
      completedTurns: [
        { promptId: 'inconsistent', usage: authoritativeUsage({ input: 100, output: 10, cacheRead: 80, cacheCreation: 50 }) },
        { promptId: 'consistent', usage: authoritativeUsage({ input: 100, output: 20 }) },
      ],
    })

    const call = total(await parse())
    expect(call).toMatchObject({
      inputTokens: 100,
      cacheReadInputTokens: 80,
      cacheCreationInputTokens: 50,
      outputTokens: 30,
    })
  })

  it('does not add reasoning tokens on top of provider-reported output for cost', async () => {
    await writeSession({
      turns: [],
      model: 'grok-build',
      completedTurns: [{
        promptId: 'reasoning-subset',
        usage: authoritativeUsage({
          input: 1000,
          output: 200,
          cacheRead: 500,
          cacheCreation: 100,
          reasoning: 150,
          model: 'grok-build',
          ticks: null,
        }),
      }],
    })

    const call = total(await parse())
    expect(call).toBeDefined()
    expect(call!.inputTokens).toBe(400)
    // Output is emitted exclusive of reasoning, and the two sum to the 200 the
    // record reported. The cost prices that full 200 once - the downstream
    // `outputTokens + reasoningTokens` recompute lands on the same number.
    expect(call!.outputTokens).toBe(50) // 200 - 150
    expect(call!.reasoningTokens).toBe(150)
    expect(call!.outputTokens + call!.reasoningTokens).toBe(200)
    expect(call!.costUSD).toBe(calculateCost('grok-build', 400, 200, 100, 500, 0))
    expect(call!.costUSD).not.toBe(calculateCost('grok-build', 400, 350, 100, 500, 0))
  })

  it('skips a session with no token growth', async () => {
    await writeSession({ turns: [{ promptId: 'p1', totals: [0, 0] }] })
    expect(await parse()).toHaveLength(0)
  })

  it('deduplicates across repeated parses', async () => {
    await writeSession()
    const seen = new Set<string>()
    expect(await parse(seen)).toHaveLength(1)
    expect(await parse(seen)).toHaveLength(0)
  })

  it('sums fresh input across a compaction instead of only the last peak', async () => {
    await writeSession({ turns: [
      { promptId: 'p1', totals: [100000, 400000] },
      { promptId: 'p2', totals: [20000, 50000] },
    ] })
    const calls = await parse()
    expect(calls).toHaveLength(1)
    // 400k (segment 1 peak) + 50k (post-compaction segment), not just the 400k global peak
    expect(calls[0]!.inputTokens).toBe(450000)
  })
})

describe('grok provider - unified log', () => {
  const SID_A = '019f0000-0000-7000-8000-00000000000a'
  const SID_B = '019f0000-0000-7000-8000-00000000000b'

  function logLine(msg: string, sid: string | undefined, ts: string, ctx?: Record<string, unknown>) {
    return JSON.stringify({ ts, src: 'shell', pid: 4242, lvl: 'info', msg, ...(sid ? { sid } : {}), ...(ctx ? { ctx } : {}) })
  }

  function inferenceDone(sid: string, ts: string, loopIndex: number, prompt: number, cached: number, completion: number, reasoning: number) {
    return logLine('shell.turn.inference_done', sid, ts, {
      loop_index: loopIndex, model_elapsed_ms: 1000, attempts: 1,
      prompt_tokens: prompt, cached_prompt_tokens: cached, completion_tokens: completion, reasoning_tokens: reasoning,
    })
  }

  async function writeLog(lines: string[]) {
    await mkdir(join(tmpDir, 'logs'), { recursive: true })
    await writeFile(join(tmpDir, 'logs', 'unified.jsonl'), [
      logLine('AuthManager::new', undefined, '2026-07-28T09:59:59.000Z', { result: 'ok' }),
      'null',
      ...lines,
    ].join('\n') + '\n')
  }

  async function parseAll() {
    const provider = createGrokProvider(join(tmpDir, 'sessions'))
    const calls: ParsedProviderCall[] = []
    const seen = new Set<string>()
    for (const source of await provider.discoverSessions()) {
      for await (const call of provider.createSessionParser(source, seen).parse()) calls.push(call)
    }
    return calls
  }

  it('reads each inference as a call with cached and reasoning split out', async () => {
    await writeLog([
      logLine('session created', SID_A, '2026-07-28T10:00:00.000Z', { cwd: '/Users/test/grok-cwd' }),
      logLine('model changed', SID_A, '2026-07-28T10:00:00.100Z', { model: 'grok-4.5' }),
      logLine('shell.handle_prompt.start', SID_A, '2026-07-28T10:00:01.000Z', { prompt_id: 'p1', block_count: 1 }),
      inferenceDone(SID_A, '2026-07-28T10:00:18.000Z', 1, 36828, 21888, 1522, 903),
      inferenceDone(SID_A, '2026-07-28T10:00:30.000Z', 2, 40000, 36000, 500, 100),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    const [first] = calls
    expect(first).toMatchObject({
      model: 'grok-4.5',
      inputTokens: 36828 - 21888,
      cacheReadInputTokens: 21888,
      cachedInputTokens: 21888,
      outputTokens: 1522 - 903,
      reasoningTokens: 903,
      cacheCreationInputTokens: 0,
      costIsEstimated: false,
      timestamp: '2026-07-28T10:00:18.000Z',
      sessionId: SID_A,
      project: 'grok-cwd',
      projectPath: '/Users/test/grok-cwd',
    })
    expect(first!.costUSD).toBeCloseTo((14940 * 2 + 21888 * 0.3 + 1522 * 6) / 1e6, 10)
    expect(first!.costUSD).toBeCloseTo(calculateCost('grok-4.5', 14940, 1522, 0, 21888, 0), 10)
    expect(new Set(calls.map(c => c.deduplicationKey)).size).toBe(2)
  })

  it('reads a session dir by the requests the log has of it, and keeps session-only sessions', async () => {
    const SID_C = '019f0000-0000-7000-8000-00000000000c'
    const sessionsCwd = join('sessions', '%2FUsers%2Ftest')
    await writeSession({ cwdEncoded: sessionsCwd, uuid: SID_A, turns: [], completedTurns: [{ promptId: 'p1', usage: authoritativeUsage() }] })
    await writeSession({ cwdEncoded: sessionsCwd, uuid: SID_C, turns: [], completedTurns: [{ promptId: 'p1', usage: authoritativeUsage() }] })
    await writeLog([
      logLine('model changed', SID_A, '2026-07-28T10:00:00.000Z', { model: 'grok-4.5' }),
      inferenceDone(SID_A, '2026-07-28T10:00:18.000Z', 1, 1000, 0, 100, 0),
      inferenceDone(SID_A, '2026-07-28T10:00:30.000Z', 2, 1200, 1000, 50, 0),
      logLine('model changed', SID_B, '2026-07-28T11:00:00.000Z', { model: 'grok-4.5' }),
      inferenceDone(SID_B, '2026-07-28T11:00:18.000Z', 1, 2000, 500, 200, 50),
    ])
    const calls = await parseAll()
    const a = calls.filter(c => c.sessionId === SID_A)
    // The log keeps its own copy, which stands once the folder is gone.
    const requests = a.map(c => c.deduplicationKey.replace(/^grok:(session|unified):/, ''))
    expect(a.map(c => c.deduplicationKey.split(':')[1])).toEqual(['session', 'session', 'unified', 'unified'])
    expect(requests.slice(0, 2)).toEqual(requests.slice(2))
    expect(a.slice(0, 2).map(c => c.inputTokens)).toEqual([1000, 200])
    const c = calls.filter(c => c.sessionId === SID_C)
    expect(c).toHaveLength(1)
    expect(c[0]!.deduplicationKey).not.toContain('unified')
    expect(calls.filter(c => c.sessionId === SID_B)).toHaveLength(1)
    expect(calls.find(c => c.sessionId === SID_B)!.project).toBe('No folder')
  })

  it('prices the long-context tier per request, not on the session total', async () => {
    await writeLog([
      logLine('model changed', SID_B, '2026-07-28T11:00:00.000Z', { model: 'grok-4.6' }),
      inferenceDone(SID_B, '2026-07-28T11:00:18.000Z', 1, 150000, 0, 1000, 0),
      inferenceDone(SID_B, '2026-07-28T11:01:18.000Z', 1, 150000, 0, 1000, 0),
    ])
    const calls = await parseAll()
    const total = calls.reduce((sum, c) => sum + c.costUSD, 0)
    expect(total).toBeCloseTo(2 * calculateCost('grok-4.6', 150000, 1000, 0, 0, 0), 10)
    expect(total).toBeLessThan(calculateCost('grok-4.6', 300000, 2000, 0, 0, 0))
  })

  it('takes the model from the process when the session never names one', async () => {
    await writeLog([
      logLine('model catalog: notifying clients', undefined, '2026-07-28T11:00:00.000Z', { current_model_id: 'grok-4.5', model_count: 3 }),
      inferenceDone(SID_B, '2026-07-28T11:00:18.000Z', 1, 2000, 0, 200, 0),
    ])
    const [call] = await parseAll()
    expect(call!.model).toBe('grok-4.5')
  })

  it('falls back to grok-build, marked estimated, when nothing names the model', async () => {
    await writeLog([inferenceDone(SID_B, '2026-07-28T11:00:18.000Z', 1, 2000, 0, 200, 0)])
    const [call] = await parseAll()
    expect(call!.model).toBe('grok-build')
    expect(call!.costIsEstimated).toBe(true)
  })

  it('discovers nothing extra when there is no unified log', async () => {
    expect(await createGrokProvider(join(tmpDir, 'sessions')).discoverSessions()).toEqual([])
  })
})

describe('grok provider - display names', () => {
  const provider = createGrokProvider('/tmp')

  it('has the right name and displayName', () => {
    expect(provider.name).toBe('grok')
    expect(provider.displayName).toBe('Grok Build')
  })

  it('labels grok-build', () => {
    expect(provider.modelDisplayName('grok-build')).toBe('Grok Build')
  })

  // Two distinct ids, so two rows; identical names made them look like one row
  // printed twice (#1029).
  it('distinguishes the build variant of a model from the model itself', () => {
    expect(provider.modelDisplayName('grok-4.5')).toBe('Grok 4.5')
    expect(provider.modelDisplayName('grok-4.5-build')).toBe('Grok 4.5 (build)')
  })

  it('normalizes tool names', () => {
    expect(provider.toolDisplayName('run_terminal_command')).toBe('Bash')
    expect(provider.toolDisplayName('mystery_tool')).toBe('mystery_tool')
  })
})

describe('grok provider - agent-host usage record', () => {
  const SID_A = '019f0000-0000-7000-8000-00000000000a'
  const SID_B = '019f0000-0000-7000-8000-00000000000b'

  type UsageTurn = {
    turnId?: string
    endedAt?: string
    model?: string
    modelCalls?: number
    input?: number
    output?: number
    cachedRead?: number
    cacheCreation?: number
    reasoning?: number
  }

  // One `turns[]` entry as the current CLI writes it. `usage.json` is what
  // `grok usage <uuid>` prints.
  function turnRecord(turn: UsageTurn, number: number) {
    const inputTokens = turn.input ?? 1000
    const outputTokens = turn.output ?? 100
    const cachedReadTokens = turn.cachedRead ?? 0
    const cacheCreationTokens = turn.cacheCreation ?? 0
    const reasoningTokens = turn.reasoning ?? 0
    const modelCalls = turn.modelCalls ?? 1
    const model = turn.model ?? 'grok-4.7'
    const usage = { inputTokens, outputTokens, cachedReadTokens, cacheCreationTokens, reasoningTokens, totalTokens: inputTokens + outputTokens, modelCalls }
    return {
      turnNumber: number,
      endedAt: turn.endedAt ?? '2026-12-13T13:46:47.093193+00:00',
      turnId: turn.turnId ?? `turn-${number}`,
      ...usage,
      turnCount: 1,
      primaryModelId: model,
      modelUsage: { [model]: usage },
    }
  }

  // Mirrors the real on-disk layout:
  // <grok-home>/agent-host/sessions/<uuid>/{usage.json, meta.json}
  async function writeUsage(opts: {
    uuid?: string
    workspace?: string
    title?: string
    sessionModel?: string
    turns?: UsageTurn[]
    raw?: string
  } = {}) {
    const uuid = opts.uuid ?? SID_A
    const dir = join(tmpDir, 'agent-host', 'sessions', uuid)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      sessionId: uuid,
      origin: 'host-native',
      createdAtMs: 1797863116992,
      updatedAtMs: 1797864118252,
      title: opts.title ?? 'Park the spike and wait for review',
      isArchived: false,
      workspacePaths: [opts.workspace ?? '/Users/test/myproject'],
    }))
    if (opts.raw !== undefined) {
      await writeFile(join(dir, 'usage.json'), opts.raw)
      return { dir, uuid }
    }

    const turns = (opts.turns ?? [{ modelCalls: 2 }]).map((turn, i) => turnRecord(turn, i + 1))
    const sum = (field: 'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cacheCreationTokens' | 'reasoningTokens' | 'modelCalls') =>
      turns.reduce((total, turn) => total + turn[field], 0)
    const session = {
      inputTokens: sum('inputTokens'),
      outputTokens: sum('outputTokens'),
      cachedReadTokens: sum('cachedReadTokens'),
      cacheCreationTokens: sum('cacheCreationTokens'),
      reasoningTokens: sum('reasoningTokens'),
      totalTokens: sum('inputTokens') + sum('outputTokens'),
      modelCalls: sum('modelCalls'),
      turnCount: turns.length,
      primaryModelId: opts.sessionModel ?? turns[0]?.primaryModelId ?? 'grok-4.7',
      modelUsage: {},
    }
    await writeFile(join(dir, 'usage.json'), JSON.stringify({ sessionId: uuid, updatedAt: '2026-12-13T14:01:58.054104+00:00', session, turns }))
    return { dir, uuid }
  }

  function inferenceDone(sid: string, ts: string, prompt: number, cached: number, completion: number, reasoning: number) {
    return JSON.stringify({
      ts, src: 'shell', pid: 4242, lvl: 'info', sid, msg: 'shell.turn.inference_done',
      ctx: { loop_index: 1, model_elapsed_ms: 1000, attempts: 1, prompt_tokens: prompt, cached_prompt_tokens: cached, completion_tokens: completion, reasoning_tokens: reasoning },
    })
  }

  async function writeLog(lines: string[]) {
    await mkdir(join(tmpDir, 'logs'), { recursive: true })
    await writeFile(join(tmpDir, 'logs', 'unified.jsonl'), lines.join('\n') + '\n')
  }

  function provider() {
    return createGrokProvider(join(tmpDir, 'sessions'))
  }

  async function parseAll(seen = new Set<string>()) {
    const calls: ParsedProviderCall[] = []
    for (const source of await provider().discoverSessions()) {
      for await (const call of provider().createSessionParser(source, seen).parse()) calls.push(call)
    }
    return calls
  }

  it('discovers one source per session that has a usage record, named by its workspace', async () => {
    await writeUsage({ uuid: SID_A, workspace: '/Users/test/myproject' })
    await writeUsage({ uuid: SID_B, workspace: '/Users/test/other' })
    // A session that never made a model call has a dir but no usage.json.
    await mkdir(join(tmpDir, 'agent-host', 'sessions', '019f0000-0000-7000-8000-00000000000c'), { recursive: true })

    const sessions = await provider().discoverSessions()
    expect(sessions.map(s => s.path)).toEqual([
      join(tmpDir, 'agent-host', 'sessions', SID_A, 'usage.json'),
      join(tmpDir, 'agent-host', 'sessions', SID_B, 'usage.json'),
    ])
    expect(sessions.map(s => s.project)).toEqual(['myproject', 'other'])
    expect(sessions.every(s => s.provider === 'grok')).toBe(true)
  })

  it('reports the agent-host dir as a probe root', async () => {
    expect(await provider().probeRoots!()).toEqual([
      { path: join(tmpDir, 'sessions'), label: 'sessions' },
      { path: join(tmpDir, 'logs', 'unified.jsonl'), label: 'unified log' },
      { path: join(tmpDir, 'agent-host', 'sessions'), label: 'agent-host usage' },
    ])
  })

  it('emits one call per model call, splitting the turn evenly with reasoning inside output', async () => {
    await writeUsage({
      title: 'Park the spike',
      turns: [{ turnId: '7f439ca9', endedAt: '2026-12-13T13:46:47.093193+00:00', model: 'grok-4.7', modelCalls: 3, input: 3000, output: 300, cachedRead: 600, cacheCreation: 300, reasoning: 30 }],
    })

    const calls = await parseAll()
    expect(calls).toHaveLength(3)
    for (const call of calls) {
      // 3000 reported input = 2100 fresh + 600 cached read + 300 cache creation.
      expect(call).toMatchObject({
        provider: 'grok',
        model: 'grok-4.7',
        inputTokens: 700,
        cacheReadInputTokens: 200,
        cachedInputTokens: 200,
        cacheCreationInputTokens: 100,
        outputTokens: 90, // 100 reported - 10 reasoning
        reasoningTokens: 10,
        costIsEstimated: false,
        timestamp: '2026-12-13T13:46:47.093Z',
        turnId: '7f439ca9',
        sessionId: SID_A,
        project: 'myproject',
        projectPath: '/Users/test/myproject',
        tools: [],
      })
      expect(call.outputTokens + call.reasoningTokens).toBe(100)
      expect(call.costUSD).toBe(calculateCost('grok-4.7', 700, 100, 100, 200, 0))
    }
    expect(calls[0]!.userMessage).toBe('Park the spike')
    expect(calls.slice(1).map(c => c.userMessage)).toEqual(['', ''])
    expect(new Set(calls.map(c => c.deduplicationKey)).size).toBe(3)
    expect(calls.every(c => c.deduplicationKey.startsWith(`grok:usage:7f439ca9@${Date.parse('2026-12-13T13:46:47.093Z')}:`))).toBe(true)
  })

  it('puts the remainder on the last call so the parts sum to the provider total', async () => {
    await writeUsage({ turns: [{ modelCalls: 3, input: 1000, output: 10, reasoning: 0 }] })

    const calls = await parseAll()
    expect(calls.map(c => c.inputTokens)).toEqual([333, 333, 334])
    expect(calls.map(c => c.outputTokens)).toEqual([3, 3, 4])
    expect(calls.reduce((sum, c) => sum + c.costUSD, 0)).toBeCloseTo(calculateCost('grok-4.7', 1000, 10, 0, 0, 0), 12)
  })

  it('never splits a turn into negative output or into more calls than a turn can have', async () => {
    await writeUsage({ turns: [{ modelCalls: 4, input: 1000, output: 12, reasoning: 11 }] })
    expect((await parseAll()).map(c => [c.outputTokens, c.reasoningTokens])).toEqual([[0, 2], [0, 2], [0, 2], [1, 5]])
    await writeUsage({ turns: [{ modelCalls: 200_000_000, input: 1000, output: 10, reasoning: 0 }] })
    expect(await parseAll()).toHaveLength(10_000)
  })

  it('skips turns without usage or without a time, and reads nothing from a malformed record', async () => {
    await writeUsage({
      turns: [
        { turnId: 'empty', input: 0, output: 0 },
        { turnId: 'undated', endedAt: 'yesterday' },
        { turnId: 'real', modelCalls: 1 },
      ],
    })
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.turnId).toBe('real')

    await rm(join(tmpDir, 'agent-host'), { recursive: true, force: true })
    await writeUsage({ raw: '{"sessionId":"' + SID_A + '","turns":[' })
    expect(await parseAll()).toEqual([])
    await writeUsage({ raw: JSON.stringify({ sessionId: SID_A, session: { inputTokens: 5 } }) })
    expect(await parseAll()).toEqual([])
  })

  it('falls back from the turn model to the session model, then to grok-build', async () => {
    await writeUsage({ turns: [{}, { endedAt: '2026-12-13T13:47:47.093193+00:00' }] })
    // Turn records carry a model by default; drop it to exercise the fallbacks.
    const path = join(tmpDir, 'agent-host', 'sessions', SID_A, 'usage.json')
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { session: { primaryModelId: string }; turns: Array<{ primaryModelId: string }> }
    for (const turn of parsed.turns) delete turn.primaryModelId
    parsed.session.primaryModelId = 'grok-4.7'
    await writeFile(path, JSON.stringify(parsed))
    expect((await parseAll()).map(c => c.model)).toEqual(['grok-4.7', 'grok-4.7'])

    delete parsed.session.primaryModelId
    await writeFile(path, JSON.stringify(parsed))
    expect((await parseAll()).map(c => c.model)).toEqual(['grok-build', 'grok-build'])
  })

  it('numbers a turn without an id by its position', async () => {
    await writeUsage({ turns: [{ turnId: '' }, {}] })
    const calls = await parseAll()
    expect(calls.map(c => c.turnId)).toEqual(['turn-1', 'turn-2'])
  })

  const TURN = '019f1111-0000-7000-8000-000000000001'
  const T0 = Date.UTC(2026, 11, 13, 13, 40)
  const usageOf = (input: number, output: number, modelCalls: number, more: Record<string, unknown> = {}) => ({
    inputTokens: input, outputTokens: output, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls, ...more,
  })
  const writeTurns = (turns: Array<Record<string, unknown>>, uuid = SID_A) => writeUsage({
    uuid,
    raw: JSON.stringify({ sessionId: uuid, session: {}, turns: turns.map(turn => ({ turnId: TURN, endedAt: new Date(T0 + 60_000).toISOString(), primaryModelId: 'grok-4.7', ...turn })) }),
  })
  const total = (calls: ParsedProviderCall[]) => calls.reduce((sum, c) => sum + c.costUSD, 0)

  it('takes the recorded cost as billed and splits it over the calls', async () => {
    await writeTurns([{ ...usageOf(1000, 100, 3), costUsdTicks: 126_890_501 }])
    const calls = await parseAll()
    expect(calls.every(c => c.costFromBilling === true && c.costIsEstimated === false)).toBe(true)
    expect(total(calls)).toBeCloseTo(0.0126890501, 12)
  })

  it.each([
    ['partial', { costIsPartial: true }, false],
    ['incomplete', { usageIsIncomplete: true }, true],
    ['unreported', { costUsdTicks: 0 }, false],
  ])('prices the tokens when the cost is %s', async (_, flags, estimated) => {
    await writeTurns([{ ...usageOf(1000, 100, 1), costUsdTicks: 5, ...flags }])
    const [call] = await parseAll()
    expect(call!.costFromBilling).toBeUndefined()
    expect(call!.costIsEstimated).toBe(estimated)
    expect(call!.costUSD).toBe(calculateCost('grok-4.7', 1000, 100, 0, 0, 0))
  })

  it('splits a turn by model only when the parts add up to it', async () => {
    const modelUsage = { 'gpt-5.6-sol': usageOf(400, 40, 1, { costUsdTicks: 4e9, apiDurationMs: 900 }), 'grok-4.7': usageOf(600, 60, 2, { costUsdTicks: 6e9, apiDurationMs: 2000 }) }
    await writeTurns([{ ...usageOf(1000, 100, 3), costUsdTicks: 1e10, modelUsage }])
    let calls = await parseAll()
    expect(calls.map(c => [c.model, c.inputTokens, c.costUSD, c.activeDurationMs])).toEqual([['grok-4.7', 300, 0.3, 1000], ['grok-4.7', 300, 0.3, 1000], ['gpt-5.6-sol', 400, 0.4, 900]])

    await writeTurns([{ ...usageOf(1001, 100, 3), costUsdTicks: 1e10, modelUsage }])
    calls = await parseAll()
    expect(calls.map(c => c.model)).toEqual(['grok-4.7', 'grok-4.7', 'grok-4.7'])
    expect(total(calls)).toBeCloseTo(1, 12)
  })

  it('takes prompts, tools, times and branch from the chat beside the record', async () => {
    await writeTurns([{ ...usageOf(1000, 100, 2) }])
    writeAgentHostChat(join(tmpDir, 'agent-host'), {
      id: SID_A, title: 'Ship it', workspace: '/Users/test/myproject', branch: 'main', requested: { model: 'grok-4.7', options: { reasoning_effort: 'high' } },
      turns: [
        { requestId: TURN, prompt: 'ship it', at: T0, status: 2, model: 'grok-4.7', steps: [
          { text: 'Testing.', at: T0 + 1000, endAt: T0 + 2000 },
          { tool: 1, args: bytes(1, 'npm test && git push'), result: bytes(1, ''), at: T0 + 2000, endAt: T0 + 5000 },
          { text: 'One.', at: T0 + 6000, endAt: T0 + 7000 },
          { tool: 8, args: bytes(1, '/Users/test/myproject/a.ts') },
          { text: 'Two.', at: T0 + 9000, endAt: T0 + 9500 },
        ] },
        { requestId: 'later', prompt: 'again', at: T0 + 90_000, status: 3 },
      ],
    })
    const calls = await parseAll()
    expect(calls).toHaveLength(3)
    expect(calls[0]).toMatchObject({ userMessage: 'ship it', tools: ['Bash'], bashCommands: ['npm', 'git'], effort: 'high', gitBranch: 'main', timestamp: new Date(T0 + 1000).toISOString() })
    // A reply past the recorded call count joins the last call.
    expect(calls[1]).toMatchObject({ userMessage: '', tools: ['Read'], timestamp: new Date(T0 + 6000).toISOString() })
    expect(calls[2]).toMatchObject({ failure: 'API error', costUSD: 0, inputTokens: 0, userMessage: 'again' })
    expect(calls.reduce((sum, c) => sum + c.inputTokens, 0)).toBe(1000)
    expect(provider().sessionTitle?.(join(tmpDir, 'agent-host', 'sessions', SID_A, 'usage.json'))).toBe('Ship it')
  })

  it('takes the tools from the session dir when no chat database is there', async () => {
    await writeSession({ cwdEncoded: join('sessions', '%2FUsers%2Ftest'), uuid: SID_A, toolCalls: [{ title: 'run_terminal_command', rawInput: { command: 'ls -la' } }] })
    await writeTurns([{ ...usageOf(1000, 100, 2) }])
    const recorded = (await parseAll()).filter(c => c.deduplicationKey.startsWith('grok:usage:'))
    expect(recorded.map(c => [c.tools, c.bashCommands])).toEqual([[['Bash'], ['ls']], [[], []]])
  })

  it('keeps the usage when the chat database cannot be read', async () => {
    await writeTurns([{ ...usageOf(1000, 100, 1) }])
    await writeFile(join(tmpDir, 'agent-host', 'sessions', SID_A, 'session.sqlite'), 'not a database')
    expect((await parseAll()).map(c => c.inputTokens)).toEqual([1000])
  })

  it('reads tools, speed, prompts and failed requests from the log', async () => {
    const line = (ts: string, msg: string, ctx: Record<string, unknown>) => JSON.stringify({ ts, src: 'shell', pid: 1, lvl: 'info', sid: SID_B, msg, ctx })
    await writeLog([
      line('2026-07-01T10:00:00.000Z', 'shell.handle_prompt.start', { prompt_id: 'p1' }),
      inferenceDone(SID_B, '2026-07-01T10:00:05.000Z', 1000, 0, 100, 0),
      line('2026-07-01T10:00:07.000Z', 'shell.tool.exec_done', { tool_name: 'read_file', elapsed_ms: 1500, success: true }),
      line('2026-07-01T10:00:08.000Z', 'shell.tool.exec_done', { tool_name: 'StrReplace', elapsed_ms: 10, success: false }),
      inferenceDone(SID_B, '2026-07-01T10:00:09.000Z', 1000, 0, 100, 0),
      line('2026-07-01T10:00:09.500Z', 'shell.turn.inference_failed', { message: 'request cancelled', status_code: null }),
      line('2026-07-01T10:01:00.000Z', 'shell.handle_prompt.start', { prompt_id: 'p2' }),
      line('2026-07-01T10:01:01.000Z', 'shell.turn.inference_failed', { message: 'out of credits', status_code: 402 }),
      // Nothing was served in this session, so its failure adds no session.
      JSON.stringify({ ts: '2026-07-01T10:02:00.000Z', pid: 1, sid: SID_A, msg: 'shell.turn.inference_failed', ctx: { status_code: 402 } }),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(3)
    expect(calls[0]).toMatchObject({
      turnId: 'p1', tools: ['Read', 'Edit'], toolErrors: 1, editFailed: 1, activeDurationMs: 1000,
      toolSteps: [{ at: Date.UTC(2026, 6, 1, 10, 0, 5, 500), ms: 1500 }, { ms: 10, cause: 'failure' }],
    })
    expect(calls[1]).toMatchObject({ turnId: 'p1', tools: [], interrupted: true })
    expect(calls[2]).toMatchObject({ turnId: 'p2', failure: 'quota', costUSD: 0, sessionId: SID_B })
  })
})
