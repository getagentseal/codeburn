import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { createFreehandProvider } from '../../src/providers/freehand.js'
import { billableOutputTokens, calculateCost } from '../../src/models.js'
import type { ParsedProviderCall, Provider } from '../../src/providers/types.js'

// Fixtures mirror Freehand 0.1.5 on disk: session.json, .state/meta.json and
// log/journal.jsonl under <home>/sessions/<id>/. Timestamps are epoch seconds.

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'freehand-test-'))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

type Event = Record<string, unknown>

const T0 = 1797070993.489

function modelCall(over: Event = {}): Event {
  return {
    ts: T0 + 5, turn: 1, kind: 'model_call', request: 1, model: 'claude-opus-5-5', request_model: 'claude-opus-5-5',
    status: 'completed', input_tokens: 10779, cached_tokens: 9900, cache_write_tokens: 875, output_tokens: 374,
    reasoning_tokens: 0, cost_usd: 0.013851, latency_s: 4.4, incomplete: null, ...over,
  }
}

function user(text: string, ts = T0): Event {
  return { ts, turn: 0, kind: 'user', text }
}

function bash(command: string, ts = T0 + 6): Event {
  return { ts, turn: 1, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command }) }
}

async function writeSession(id: string, opts: {
  events: Array<Event | string>
  info?: Event
  meta?: Event | null
}): Promise<string> {
  const dir = join(home, 'sessions', id)
  await mkdir(join(dir, 'log'), { recursive: true })
  await mkdir(join(dir, '.state'), { recursive: true })
  await writeFile(join(dir, 'session.json'), JSON.stringify({
    id, cwd: '/Users/test/projects/genai', project: '/Users/test/projects/genai',
    created: '2026-12-12T11:23:07+0100', interactive: true, title: 'Fix the gateway', ...opts.info,
  }))
  if (opts.meta !== null) {
    await writeFile(join(dir, '.state', 'meta.json'), JSON.stringify({ session_id: `uuid-${id}`, ...opts.meta }))
  }
  const lines = opts.events.map(e => (typeof e === 'string' ? e : JSON.stringify(e)))
  await writeFile(join(dir, 'log', 'journal.jsonl'), lines.join('\n') + '\n')
  return dir
}

async function parseAll(provider: Provider, seen = new Set<string>()): Promise<ParsedProviderCall[]> {
  const calls: ParsedProviderCall[] = []
  for (const source of await provider.discoverSessions()) {
    for await (const call of provider.createSessionParser(source, seen).parse()) calls.push(call)
  }
  return calls
}

describe('freehand provider - discovery', () => {
  it('finds each session directory with a session.json and names the project from it', async () => {
    await writeSession('20261212-112307-441757', { events: [modelCall()] })
    await mkdir(join(home, 'sessions', 'not-a-session'), { recursive: true })
    await writeFile(join(home, 'sessions', 'stray.txt'), 'x')

    const sources = await createFreehandProvider(home).discoverSessions()
    expect(sources).toEqual([{
      path: join(home, 'sessions', '20261212-112307-441757', 'log', 'journal.jsonl'),
      project: 'genai',
      provider: 'freehand',
    }])
  })

  it('falls back to cwd when the folder is not a project, and skips a corrupt session.json', async () => {
    await writeSession('a', { events: [], info: { project: null, cwd: '/tmp/scratch' } })
    const broken = join(home, 'sessions', 'b')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'session.json'), '{ not json')

    const sources = await createFreehandProvider(home).discoverSessions()
    expect(sources.map(s => s.project)).toEqual(['scratch'])
  })

  it('returns nothing when the home does not exist', async () => {
    expect(await createFreehandProvider(join(home, 'missing')).discoverSessions()).toEqual([])
  })
})

describe('freehand provider - parsing', () => {
  it('turns each model_call into one call, splitting the cache out of input_tokens', async () => {
    await writeSession('s1', { events: [user('<context>\nenv\n</context>\n\nfix the gateway'), modelCall()] })
    const [call, ...rest] = await parseAll(createFreehandProvider(home))

    expect(rest).toEqual([])
    expect(call).toMatchObject({
      provider: 'freehand',
      model: 'claude-opus-5-5',
      inputTokens: 4,
      cacheReadInputTokens: 9900,
      cacheCreationInputTokens: 875,
      outputTokens: 374,
      reasoningTokens: 0,
      timestamp: new Date((T0 + 5) * 1000).toISOString(),
      sessionId: 's1',
      project: 'genai',
      projectPath: '/Users/test/projects/genai',
      workingDirectory: '/Users/test/projects/genai',
      userMessage: 'fix the gateway',
      turnId: 's1:1',
      deduplicationKey: `freehand:uuid-s1:${Math.round((T0 + 5) * 1000)}`,
    })
    expect(call!.costUSD).toBeCloseTo(calculateCost('claude-opus-5-5', 4, 374, 875, 9900, 0), 10)
    expect(call!.costUSD).toBeGreaterThan(0)
    expect(call!.costIsEstimated).toBeUndefined()
  })

  it('attaches the bash calls that follow a model call to it', async () => {
    await writeSession('s1', {
      events: [
        user('run it'),
        modelCall({ ts: T0 + 1 }),
        bash('git status && npm test', T0 + 2),
        { ts: T0 + 3, turn: 1, kind: 'tool_result', tool: 'bash', exit_code: 0 },
        modelCall({ ts: T0 + 4, turn: 2 }),
      ],
    })
    const calls = await parseAll(createFreehandProvider(home))

    expect(calls).toHaveLength(2)
    expect(calls[0]!.tools).toEqual(['Bash'])
    expect(calls[0]!.bashCommands).toEqual(['git', 'npm'])
    expect(calls[0]!.toolSequence).toEqual([[{ tool: 'Bash', command: 'git status && npm test' }]])
    expect(calls[1]!.tools).toEqual([])
    expect(calls[1]!.toolSequence).toBeUndefined()
  })

  it('groups calls into turns by user message', async () => {
    await writeSession('s1', {
      events: [user('first'), modelCall({ ts: T0 + 1 }), user('second', T0 + 2), modelCall({ ts: T0 + 3 })],
    })
    const calls = await parseAll(createFreehandProvider(home))

    expect(calls.map(c => [c.turnId, c.userMessage])).toEqual([['s1:1', 'first'], ['s1:2', 'second']])
  })

  it('keeps reasoning inside output instead of adding it on top', async () => {
    await writeSession('s1', { events: [modelCall({ model: 'gpt-5.5', output_tokens: 500, reasoning_tokens: 300 })] })
    const [call] = await parseAll(createFreehandProvider(home))

    expect(call!.outputTokens).toBe(500)
    expect(call!.reasoningTokens).toBe(300)
    expect(billableOutputTokens('freehand', call!.outputTokens, call!.reasoningTokens)).toBe(500)
  })

  it('prices tokens itself and uses Freehand\'s cost only for a model it cannot price', async () => {
    await writeSession('s1', {
      events: [
        modelCall({ ts: T0 + 1, cost_usd: 99 }),
        modelCall({ ts: T0 + 2, model: 'in-house-model-x', cost_usd: 0.42 }),
        modelCall({ ts: T0 + 3, model: 'in-house-model-x', cost_usd: null }),
      ],
    })
    const [known, unknownWithCost, unknownWithout] = await parseAll(createFreehandProvider(home))

    expect(known!.costUSD).toBeCloseTo(calculateCost('claude-opus-5-5', 4, 374, 875, 9900, 0), 10)
    expect(known!.fallbackCostUSD).toBeUndefined()
    expect(unknownWithCost!.costUSD).toBe(0.42)
    expect(unknownWithCost!.fallbackCostUSD).toBe(0.42)
    expect(unknownWithout!.costUSD).toBe(0)
    expect(unknownWithout!.fallbackCostUSD).toBeUndefined()
  })

  it('skips corrupt lines, non-record lines and calls with no tokens', async () => {
    await writeSession('s1', {
      events: ['{ truncated', '[1,2]', 'null', modelCall({ ts: T0 + 1, input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 0 }), modelCall({ ts: T0 + 2, input_tokens: -5, output_tokens: 'x' })],
    })
    const calls = await parseAll(createFreehandProvider(home))

    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens).toBe(0)
    expect(calls[0]!.outputTokens).toBe(0)
    expect(calls[0]!.cacheReadInputTokens).toBe(9900)
  })

  it('promotes epoch seconds and falls back to the session start for a missing ts', async () => {
    await writeSession('s1', { events: [modelCall({ ts: T0 }), modelCall({ ts: undefined })] })
    const calls = await parseAll(createFreehandProvider(home))

    expect(calls[0]!.timestamp).toBe(new Date(T0 * 1000).toISOString())
    expect(calls[1]!.timestamp).toBe(new Date('2026-12-12T11:23:07+0100').toISOString())
  })

  it('counts a forked session\'s copied calls once, and its own calls as its own', async () => {
    const parentCalls = [modelCall({ ts: T0 + 1 }), modelCall({ ts: T0 + 2 })]
    await writeSession('a-parent', { events: parentCalls, meta: { session_id: 'shared-uuid' } })
    await writeSession('b-fork', {
      events: [...parentCalls, user('branch work', T0 + 3), modelCall({ ts: T0 + 4 })],
      meta: { session_id: 'shared-uuid' },
      info: { title: 'Fix the gateway (branch)' },
    })
    const calls = await parseAll(createFreehandProvider(home))

    expect(calls.map(c => c.sessionId)).toEqual(['a-parent', 'a-parent', 'b-fork'])
  })

  it('keys calls by directory name when meta.json is missing', async () => {
    await writeSession('s1', { events: [modelCall()], meta: null })
    const [call] = await parseAll(createFreehandProvider(home))

    expect(call!.deduplicationKey.startsWith('freehand:s1:')).toBe(true)
  })

  it('reads the title from session.json', async () => {
    await writeSession('s1', { events: [] })
    await writeSession('s2', { events: [], info: { title: null } })
    const provider = createFreehandProvider(home)
    const [s1, s2] = await provider.discoverSessions()

    expect(provider.sessionTitle!(s1!.path)).toBe('Fix the gateway')
    expect(provider.sessionTitle!(s2!.path)).toBeUndefined()
  })
})

describe('freehand provider - roots', () => {
  it('probeRoots reports the sessions dir under the override', async () => {
    expect(await createFreehandProvider(home).probeRoots!()).toEqual([
      { path: join(home, 'sessions'), label: 'Freehand sessions' },
    ])
  })

  it('FREEHAND_HOME relocates discovery; an empty value is treated as unset', async () => {
    await writeSession('s1', { events: [modelCall()] })
    process.env['FREEHAND_HOME'] = home
    expect(await createFreehandProvider().discoverSessions()).toHaveLength(1)

    process.env['FREEHAND_HOME'] = '  '
    const [root] = await createFreehandProvider().probeRoots!()
    expect(root!.path.endsWith(join('.freehand', 'sessions'))).toBe(true)
  })
})
