import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { setModelAliases, setPriceOverrides } from '../../src/models.js'
import { filterProjectsByDateRange } from '../../src/parser.js'
import { createOmpProvider } from '../../src/providers/pi.js'
import { aggregateSessions } from '../../src/sessions-report.js'
import type { ParsedApiCall, ProjectSummary } from '../../src/types.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'omp-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionMeta(opts: { id?: string; cwd?: string; timestamp?: string; parentSession?: string } = {}) {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id: opts.id ?? 'sess-001',
    timestamp: opts.timestamp ?? '2026-04-14T10:00:00.000Z',
    cwd: opts.cwd ?? '/Users/test/myproject',
    ...(opts.parentSession !== undefined ? { parentSession: opts.parentSession } : {}),
  })
}

function userMessage(text: string) {
  return JSON.stringify({
    type: 'message',
    id: 'msg-user-1',
    timestamp: '2026-04-14T10:00:10.000Z',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: 1776023210000,
    },
  })
}

function assistantMessage(opts: {
  id?: string
  responseId?: string
  timestamp?: string | null
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: number
  tools?: Array<{ name: string; command?: string }>
}) {
  const content = (opts.tools ?? []).map(t => ({
    type: 'toolCall',
    id: `call-${t.name}`,
    name: t.name,
    arguments: t.command !== undefined ? { command: t.command } : {},
  }))

  return JSON.stringify({
    type: 'message',
    id: opts.id ?? 'msg-asst-1',
    ...(opts.timestamp === null ? {} : { timestamp: opts.timestamp ?? '2026-04-14T10:00:30.000Z' }),
    message: {
      role: 'assistant',
      content,
      provider: 'anthropic',
      model: opts.model ?? 'claude-sonnet-4-5',
      responseId: opts.responseId ?? 'resp-001',
      usage: {
        input: opts.input ?? 1000,
        output: opts.output ?? 200,
        cacheRead: opts.cacheRead ?? 0,
        cacheWrite: opts.cacheWrite ?? 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: opts.cost ?? 0 },
      },
      timestamp: 1776023230000,
    },
  })
}

async function writeSession(projectDir: string, filename: string, lines: string[]) {
  await mkdir(projectDir, { recursive: true })
  const filePath = join(projectDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

function projectWithCalls(calls: ParsedProviderCall[]): ProjectSummary[] {
  return [{
    project: 'myproject',
    projectPath: '/Users/test/myproject',
    sessions: [{
      sessionId: calls[0]!.sessionId,
      project: 'myproject',
      turns: calls.map(call => {
        const assistantCall: ParsedApiCall = {
          provider: call.provider,
          model: call.model,
          usage: {
            inputTokens: call.inputTokens,
            outputTokens: call.outputTokens,
            cacheCreationInputTokens: call.cacheCreationInputTokens,
            cacheReadInputTokens: call.cacheReadInputTokens,
            cachedInputTokens: call.cachedInputTokens,
            reasoningTokens: call.reasoningTokens,
            webSearchRequests: call.webSearchRequests,
          },
          costUSD: call.costUSD,
          tools: call.tools,
          mcpTools: call.tools.filter(tool => tool.startsWith('mcp__')),
          skills: call.skills ?? [],
          subagentTypes: call.subagentTypes ?? [],
          hasAgentSpawn: call.tools.includes('Agent'),
          hasPlanMode: call.tools.includes('EnterPlanMode'),
          speed: call.speed,
          timestamp: call.timestamp,
          bashCommands: call.bashCommands,
          deduplicationKey: call.deduplicationKey,
        }
        return {
          userMessage: call.userMessage,
          assistantCalls: [assistantCall],
          timestamp: call.timestamp,
          sessionId: call.sessionId,
          category: 'general' as const,
          retries: 0,
          hasEdits: false,
        }
      }),
    }],
  }] as unknown as ProjectSummary[]
}

describe('omp provider - identity', () => {
  it('has correct name and displayName', () => {
    const provider = createOmpProvider(tmpDir)
    expect(provider.name).toBe('omp')
    expect(provider.displayName).toBe('OMP')
  })
})

describe('omp provider - session discovery', () => {
  it('discovers sessions from the omp sessions directory', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, '2026-04-14T10-00-00-000Z_sess-001.jsonl', [
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('omp')
    expect(sessions[0]!.project).toBe('myproject')
  })

  it('discovers title-first sessions', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'title-first.jsonl', [
      JSON.stringify({ type: 'title', title: 'OMP title-first session' }),
      '',
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('omp')
    expect(sessions[0]!.project).toBe('myproject')
  })

  it('discovers nested per-agent sessions with their resolved model and start time', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const agentDir = join(projectDir, '2026-04-14T10-00-00-000Z_parent-001')
    const filePath = await writeSession(agentDir, 'KillSwitch.jsonl', [
      sessionMeta({ id: 'agent-001', timestamp: '2026-04-14T10:00:00.000Z' }),
      JSON.stringify({ type: 'model_change', model: 'openai-codex/gpt-5.6-terra' }),
      assistantMessage({ model: 'gpt-5.6-terra' }),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      path: filePath,
      agentName: 'KillSwitch',
      agentStartedAt: '2026-04-14T10:00:00.000Z',
    })

    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(sessions[0]!, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls[0]!.model).toBe('openai-codex/gpt-5.6-terra')
  })

  it('returns empty for non-existent directory', async () => {
    const provider = createOmpProvider('/nonexistent/omp/path')
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('skips files without a session entry', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'bad.jsonl', [
      JSON.stringify({ type: 'message', id: 'x' }),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })
})

describe('omp provider - JSONL parsing', () => {
  it('extracts token usage from an omp-format assistant message', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta({ id: 'sess-omp-1', cwd: '/Users/test/myproject' }),
      userMessage('write a test'),
      assistantMessage({
        responseId: 'resp-omp-1',
        timestamp: '2026-04-14T10:00:30.000Z',
        model: 'claude-sonnet-4-5',
        input: 1500,
        output: 300,
        cacheRead: 2000,
        cacheWrite: 50,
      }),
    ])

    const provider = createOmpProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'omp' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('omp')
    expect(call.model).toBe('claude-sonnet-4-5')
    expect(call.inputTokens).toBe(1500)
    expect(call.outputTokens).toBe(300)
    expect(call.cacheReadInputTokens).toBe(2000)
    expect(call.cachedInputTokens).toBe(2000)
    expect(call.cacheCreationInputTokens).toBe(50)
    expect(call.sessionId).toBe('sess-omp-1')
    expect(call.userMessage).toBe('write a test')
    expect(call.timestamp).toBe('2026-04-14T10:00:30.000Z')
    expect(call.deduplicationKey).toContain('omp:')
    expect(call.deduplicationKey).toContain('resp-omp-1')
  })

  it('preserves a provider-reported nonzero cost', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 1.234 }),
    ])

    const provider = createOmpProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'omp' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls.map(call => call.costUSD)).toEqual([1.234])
  })

  it('prices a zero reported cost through its alias and price override', async () => {
    setModelAliases({ 'xai-oauth/grok-4.6': 'omp-grok-price-test' })
    setPriceOverrides({ 'omp-grok-price-test': { input: 2, output: 4 } })
    try {
      const projectDir = join(tmpDir, '--Users-test-myproject--')
      const filePath = await writeSession(projectDir, 'session.jsonl', [
        sessionMeta(),
        assistantMessage({
          model: 'xai-oauth/grok-4.6',
          input: 1_000_000,
          output: 1_000_000,
          cost: 0,
        }),
      ])

      const provider = createOmpProvider(tmpDir)
      const source = { path: filePath, project: 'myproject', provider: 'omp' }
      const calls: ParsedProviderCall[] = []
      for await (const call of provider.createSessionParser(source, new Set()).parse()) {
        calls.push(call)
      }

      expect(calls[0]!.costUSD).toBeCloseTo(6, 12)
    } finally {
      setModelAliases({})
      setPriceOverrides({})
    }
  })

  it('uses user attribution timestamps to date-slice records in one OMP session', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const firstTimestamp = '2026-04-15T10:00:00.000Z'
    const secondTimestamp = '2026-04-16T10:00:00.000Z'
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({ id: 'assistant-header', responseId: 'response-header', timestamp: null }),
      JSON.stringify({
        type: 'message',
        id: 'user-first',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'first request' }],
          attribution: { timestamp: Date.parse(firstTimestamp) },
        },
      }),
      assistantMessage({ id: 'assistant-first', responseId: 'response-first', timestamp: null }),
      JSON.stringify({
        type: 'message',
        id: 'user-second',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'second request' }],
          attribution: { timestamp: Date.parse(secondTimestamp) },
        },
      }),
      assistantMessage({ id: 'assistant-second', responseId: 'response-second', timestamp: null }),
    ])

    const provider = createOmpProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'omp' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls.map(call => call.timestamp)).toEqual([
      '2026-04-14T10:00:00.000Z',
      firstTimestamp,
      secondTimestamp,
    ])

    const filtered = filterProjectsByDateRange(projectWithCalls(calls), {
      start: new Date('2026-04-16T00:00:00.000Z'),
      end: new Date('2026-04-16T23:59:59.999Z'),
    })
    const filteredCalls = filtered.flatMap(project =>
      project.sessions.flatMap(session => session.turns.flatMap(turn => turn.assistantCalls)),
    )

    expect(filteredCalls).toHaveLength(1)
    expect(filteredCalls[0]!.timestamp).toBe(secondTimestamp)
    expect(aggregateSessions(filtered)[0]!.startedAt).toBe(secondTimestamp)
  })
  it('collects tool names from toolCall content items', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [{ name: 'read' }, { name: 'edit' }, { name: 'bash', command: 'bun test' }],
      }),
    ])

    const provider = createOmpProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'omp' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.tools).toEqual(['Read', 'Edit', 'Bash'])
    expect(calls[0]!.bashCommands).toEqual(['bun'])
  })

  it('skips assistant messages with zero tokens', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({ input: 0, output: 0 }),
    ])

    const provider = createOmpProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'omp' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(0)
  })
})

function modelUsage(opts: {
  id: string
  purpose?: string
  provider?: string
  model?: string
  input?: number
  output?: number
  cost?: number
  stopReason?: string
}) {
  return JSON.stringify({
    type: 'model_usage',
    id: opts.id,
    parentId: 'parent',
    timestamp: '2026-04-14T10:01:00.000Z',
    purpose: opts.purpose ?? 'find',
    role: 'typesafe',
    api: 'openrouter-decisions',
    provider: opts.provider ?? 'openrouter',
    model: opts.model ?? '~typesafe/jev-latest',
    usage: {
      input: opts.input ?? 6244,
      output: opts.output ?? 1220,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: (opts.input ?? 6244) + (opts.output ?? 1220),
      cost: { input: opts.cost ?? 0.000262248, output: 0, cacheRead: 0, cacheWrite: 0, total: opts.cost ?? 0.000262248 },
    },
    stopReason: opts.stopReason ?? 'stop',
  })
}

async function parseLines(lines: string[], seen = new Set<string>()): Promise<ParsedProviderCall[]> {
  const filePath = await writeSession(join(tmpDir, '--Users-test-myproject--'), 'session.jsonl', lines)
  const provider = createOmpProvider(tmpDir)
  const source = { path: filePath, project: 'myproject', provider: 'omp' }
  const calls: ParsedProviderCall[] = []
  for await (const call of provider.createSessionParser(source, seen).parse()) calls.push(call)
  return calls
}

describe('omp provider - model_usage side calls', () => {
  it('counts a side call beside the assistant turn, with its reported cost and purpose', async () => {
    const calls = await parseLines([
      sessionMeta(),
      userMessage('find the parser'),
      assistantMessage({ cost: 0.5 }),
      modelUsage({ id: 'mu-1' }),
    ])

    expect(calls).toHaveLength(2)
    const side = calls.find(call => call.tools.includes('omp:find'))!
    expect(side.model).toBe('openrouter/~typesafe/jev-latest')
    expect(side.inputTokens).toBe(6244)
    expect(side.outputTokens).toBe(1220)
    expect(side.costUSD).toBeCloseTo(0.000262248, 12)
    expect(side.userMessage).toBe('')
    expect(side.timestamp).toBe('2026-04-14T10:01:00.000Z')
    expect(calls.find(call => !call.tools.includes('omp:find'))!.userMessage).toBe('find the parser')
  })

  it('prices a zero reported cost through the price table', async () => {
    setPriceOverrides({ 'openrouter/~typesafe/jev-latest': { input: 0.042, output: 0 } })
    try {
      const calls = await parseLines([sessionMeta(), modelUsage({ id: 'mu-2', input: 1_000_000, output: 5, cost: 0 })])
      expect(calls[0]!.costUSD).toBeCloseTo(0.042, 12)
    } finally {
      setPriceOverrides({})
    }
  })

  it('skips an errored side call that consumed no tokens', async () => {
    const calls = await parseLines([
      sessionMeta(),
      modelUsage({ id: 'mu-3', input: 0, output: 0, cost: 0, stopReason: 'error' }),
    ])
    expect(calls).toHaveLength(0)
  })

  it('counts a repeated side call once across parses that share dedup keys', async () => {
    const seen = new Set<string>()
    const first = await parseLines([sessionMeta(), modelUsage({ id: 'mu-4' })], seen)
    const second = await parseLines([sessionMeta(), modelUsage({ id: 'mu-4' })], seen)
    expect(first).toHaveLength(1)
    expect(second).toHaveLength(0)
  })

  it('counts a cloned session\'s inherited turns and side calls once (#1986)', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const inherited = [
      userMessage('find the parser'),
      assistantMessage({ id: 'msg-asst-1', responseId: 'resp-1', input: 1000, cost: 0.5 }),
      modelUsage({ id: 'mu-5', input: 6244 }),
    ]
    const parentPath = await writeSession(projectDir, 'parent.jsonl', [sessionMeta({ id: 'sess-parent' }), ...inherited])
    const clonePath = await writeSession(projectDir, 'clone.jsonl', [
      sessionMeta({ id: 'sess-clone', parentSession: parentPath }),
      ...inherited,
      assistantMessage({ id: 'msg-asst-2', responseId: 'resp-2', timestamp: '2026-04-14T11:00:00.000Z', input: 3000, cost: 0.25 }),
      modelUsage({ id: 'mu-6', input: 100 }),
    ])

    const provider = createOmpProvider(tmpDir)
    const seen = new Set<string>()
    const parse = async (path: string) => {
      const calls: ParsedProviderCall[] = []
      for await (const call of provider.createSessionParser({ path, project: 'myproject', provider: 'omp' }, seen).parse()) calls.push(call)
      return calls
    }
    const parentCalls = await parse(parentPath)
    const cloneCalls = await parse(clonePath)

    expect(parentCalls.map(c => c.inputTokens)).toEqual([1000, 6244])
    expect(cloneCalls.map(c => c.inputTokens)).toEqual([3000, 100])
  })
})

// OMP's `fork`, `forkFrom` (`--fork`, `/fork pane`, transfers, `/tan` clones)
// and a move to a sibling file name the parent by session id, not by path, in
// files named `<time>_<id>.jsonl` (#1986).
describe('omp provider - forks that name the parent by session id', () => {
  const PARENT_ID = '019b2c3d-0000-7000-8000-00000000aaaa'
  const FORK_ID = '019b2c3d-0000-7000-8000-00000000bbbb'
  const projectDir = () => join(tmpDir, '--Users-test-myproject--')
  const inherited = [
    userMessage('find the parser'),
    assistantMessage({ id: 'a1b2c3d4', responseId: 'resp-1', input: 1000, cost: 0.5 }),
    modelUsage({ id: 'e5f6a7b8', input: 6244 }),
  ]
  const ownTurn = assistantMessage({ id: 'c9d0e1f2', responseId: 'resp-2', timestamp: '2026-04-14T11:00:00.000Z', input: 3000, cost: 0.25 })

  async function parseInOrder(paths: string[]): Promise<number[][]> {
    const provider = createOmpProvider(tmpDir)
    const seen = new Set<string>()
    const results: number[][] = []
    for (const path of paths) {
      const tokens: number[] = []
      for await (const call of provider.createSessionParser({ path, project: 'myproject', provider: 'omp' }, seen).parse()) tokens.push(call.inputTokens)
      results.push(tokens)
    }
    return results
  }

  async function writeParent(): Promise<string> {
    return writeSession(projectDir(), `2026-04-14T10-00-00-000Z_${PARENT_ID}.jsonl`, [sessionMeta({ id: PARENT_ID }), ...inherited])
  }

  async function writeFork(dir: string, filename: string): Promise<string> {
    return writeSession(dir, filename, [sessionMeta({ id: FORK_ID, parentSession: PARENT_ID }), ...inherited, ownTurn])
  }

  it('counts a fork\'s copied history once in either parse order', async () => {
    const parentPath = await writeParent()
    const forkPath = await writeFork(projectDir(), `2026-04-14T11-00-00-000Z_${FORK_ID}.jsonl`)

    expect(await parseInOrder([parentPath, forkPath])).toEqual([[1000, 6244], [3000]])
    expect(await parseInOrder([forkPath, parentPath])).toEqual([[3000], [1000, 6244]])
  })

  it('finds the parent of a fork written into another project folder', async () => {
    const parentPath = await writeParent()
    const forkPath = await writeFork(join(tmpDir, '--Users-test-other--'), `2026-04-14T11-00-00-000Z_${FORK_ID}.jsonl`)

    expect(await parseInOrder([forkPath, parentPath])).toEqual([[3000], [1000, 6244]])
  })

  it('counts a /tan clone nested below its parent once, though its copy has zeroed costs', async () => {
    const parentPath = await writeParent()
    const zeroed = inherited.map(line => {
      const entry = JSON.parse(line)
      const usage = entry.type === 'model_usage' ? entry.usage : entry.message.usage
      if (usage) usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      return JSON.stringify(entry)
    })
    const clonePath = await writeSession(parentPath.slice(0, -'.jsonl'.length), 'TanWorker.jsonl', [
      sessionMeta({ id: FORK_ID, parentSession: PARENT_ID }),
      ...zeroed,
      JSON.stringify({ type: 'custom', id: 'b0b0b0b0', customType: 'tan-fork-boundary', timestamp: '2026-04-14T10:59:00.000Z' }),
      ownTurn,
    ])

    expect(await parseInOrder([clonePath, parentPath])).toEqual([[3000], [1000, 6244]])
  })

  it('counts everything when no session file carries the parent id', async () => {
    const forkPath = await writeFork(projectDir(), `2026-04-14T11-00-00-000Z_${FORK_ID}.jsonl`)

    expect(await parseInOrder([forkPath])).toEqual([[1000, 6244, 3000]])
  })

  it('counts an unrelated session\'s entry whose id the parent also has at another time', async () => {
    const parentPath = await writeParent()
    const childPath = await writeSession(parentPath.slice(0, -'.jsonl'.length), 'Explorer.jsonl', [
      sessionMeta({ id: FORK_ID, parentSession: parentPath }),
      assistantMessage({ id: 'a1b2c3d4', responseId: 'resp-9', timestamp: '2026-04-14T12:00:00.000Z', input: 4000 }),
    ])

    expect(await parseInOrder([parentPath, childPath])).toEqual([[1000, 6244], [4000]])
  })

  it('counts a fork of a fork once in every parse order', async () => {
    const GRANDCHILD_ID = '019b2c3d-0000-7000-8000-00000000cccc'
    const parentPath = await writeParent()
    const forkPath = await writeFork(projectDir(), `2026-04-14T11-00-00-000Z_${FORK_ID}.jsonl`)
    const grandchildTurn = assistantMessage({ id: 'd3e4f5a6', responseId: 'resp-3', timestamp: '2026-04-14T12:00:00.000Z', input: 5000 })
    const grandchildPath = await writeSession(projectDir(), `2026-04-14T12-00-00-000Z_${GRANDCHILD_ID}.jsonl`, [
      sessionMeta({ id: GRANDCHILD_ID, parentSession: FORK_ID }),
      ...inherited,
      ownTurn,
      grandchildTurn,
    ])
    const expected = new Map([[parentPath, [1000, 6244]], [forkPath, [3000]], [grandchildPath, [5000]]])
    const paths = [...expected.keys()]
    const orders = paths.flatMap(a => paths.filter(b => b !== a).map(b => [a, b, paths.find(c => c !== a && c !== b)!]))

    for (const order of orders) {
      const results = await parseInOrder(order)
      expect(results, order.join(' > ')).toEqual(order.map(path => expected.get(path)))
    }
  })
})
