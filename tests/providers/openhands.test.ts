import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { createOpenHandsProvider, getOpenHandsConversationsDir, openhands } from '../../src/providers/openhands.js'
import { calculateCost } from '../../src/models.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

// Fixtures follow the files openhands-sdk 1.66.0 writes: field names, the
// hex folder name, the event file names and the zone-less event timestamps.

let tmpDir: string

const MODEL = 'openai/gpt-4o-mini'
const CONVERSATION_ID = '3f006496-dbbe-4621-ba6e-f7568a771915'
const CONVERSATION_DIR = CONVERSATION_ID.replaceAll('-', '')

type UsageSpec = {
  responseId?: string
  model?: string
  prompt?: number
  completion?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

type CostSpec = { cost: unknown; timestamp?: unknown; model?: string }

function ledger(usages: UsageSpec[], costs: CostSpec[], modelName = MODEL): Record<string, unknown> {
  return {
    model_name: modelName,
    accumulated_cost: 0,
    costs: costs.map(c => ({ model: c.model ?? modelName, cost: c.cost, timestamp: c.timestamp })),
    response_latencies: [],
    token_usages: usages.map(u => ({
      model: u.model ?? modelName,
      prompt_tokens: u.prompt ?? 0,
      completion_tokens: u.completion ?? 0,
      cache_read_tokens: u.cacheRead ?? 0,
      cache_write_tokens: u.cacheWrite ?? 0,
      reasoning_tokens: u.reasoning ?? 0,
      context_window: 128000,
      per_turn_token: (u.prompt ?? 0) + (u.completion ?? 0),
      response_id: u.responseId ?? '',
    })),
  }
}

type EventSpec = Record<string, unknown> & { kind: string }

async function writeConversation(root: string, dirName: string, opts: {
  id?: string
  ledgers?: Record<string, unknown>
  workingDir?: string | null
  events?: EventSpec[]
  rawState?: string
}): Promise<string> {
  const dir = join(root, dirName)
  await mkdir(join(dir, 'events'), { recursive: true })
  const state: Record<string, unknown> = {
    id: opts.id ?? CONVERSATION_ID,
    agent: { kind: 'Agent', llm: { model: MODEL, usage_id: 'agent' } },
    execution_status: 'finished',
    stats: { usage_to_metrics: opts.ledgers ?? {} },
  }
  if (opts.workingDir !== null) {
    state['workspace'] = { working_dir: opts.workingDir ?? '/home/dev/work/demo-project', kind: 'LocalWorkspace' }
  }
  await writeFile(join(dir, 'base_state.json'), opts.rawState ?? JSON.stringify(state))

  for (const [index, event] of (opts.events ?? []).entries()) {
    const eventId = `078d8957-7184-48b5-84b5-${String(index).padStart(12, '0')}`
    const name = `event-${String(index).padStart(5, '0')}-${eventId}.json`
    await writeFile(join(dir, 'events', name), JSON.stringify({ id: eventId, ...event }))
  }
  return dir
}

function userMessage(text: string, timestamp = '2026-12-08T16:05:18.999610'): EventSpec {
  return {
    kind: 'MessageEvent', source: 'user', timestamp,
    llm_message: { role: 'user', content: [{ type: 'text', text, cache_prompt: false }] },
  }
}

function action(responseId: string, toolName: string, actionBody: Record<string, unknown>, timestamp = '2026-12-08T16:05:19.804878'): EventSpec {
  return {
    kind: 'ActionEvent', source: 'agent', timestamp,
    tool_name: toolName, tool_call_id: `call_${responseId}`, action: actionBody, llm_response_id: responseId,
  }
}

async function collect(root: string, seenKeys = new Set<string>()): Promise<ParsedProviderCall[]> {
  const provider = createOpenHandsProvider(root)
  const calls: ParsedProviderCall[] = []
  for (const source of await provider.discoverSessions()) {
    for await (const call of provider.createSessionParser(source, seenKeys).parse()) calls.push(call)
  }
  return calls
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'openhands-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
  delete process.env['OPENHANDS_CONVERSATIONS_DIR']
  delete process.env['OPENHANDS_PERSISTENCE_DIR']
})

describe('openhands provider - identity', () => {
  it('has the expected name and display name', () => {
    expect(openhands.name).toBe('openhands')
    expect(openhands.displayName).toBe('OpenHands')
  })

  it('maps the SDK tool names and leaves unknown ones alone', () => {
    expect(openhands.toolDisplayName('terminal')).toBe('Bash')
    expect(openhands.toolDisplayName('file_editor')).toBe('Edit')
    expect(openhands.toolDisplayName('grep')).toBe('Grep')
    expect(openhands.toolDisplayName('task_tracker')).toBe('TodoWrite')
    expect(openhands.toolDisplayName('browser_navigate')).toBe('browser_navigate')
    expect(openhands.toolDisplayName('constructor')).toBe('constructor')
  })
})

describe('openhands provider - conversations dir resolution', () => {
  it('defaults to ~/.openhands/conversations', () => {
    expect(getOpenHandsConversationsDir().replaceAll('\\', '/')).toMatch(/\/\.openhands\/conversations$/)
  })

  it('honors OPENHANDS_PERSISTENCE_DIR', () => {
    process.env['OPENHANDS_PERSISTENCE_DIR'] = join(tmpDir, 'state')
    expect(getOpenHandsConversationsDir()).toBe(join(tmpDir, 'state', 'conversations'))
  })

  it('lets OPENHANDS_CONVERSATIONS_DIR win over the persistence dir', () => {
    process.env['OPENHANDS_PERSISTENCE_DIR'] = join(tmpDir, 'state')
    process.env['OPENHANDS_CONVERSATIONS_DIR'] = join(tmpDir, 'elsewhere')
    expect(getOpenHandsConversationsDir()).toBe(join(tmpDir, 'elsewhere'))
  })

  it('reports the resolved dir from probeRoots, even when it does not exist', async () => {
    process.env['OPENHANDS_CONVERSATIONS_DIR'] = join(tmpDir, 'missing')
    expect(await openhands.probeRoots?.()).toEqual([
      { path: join(tmpDir, 'missing'), label: 'OpenHands conversations' },
    ])
    expect(await openhands.discoverSessions()).toEqual([])
  })
})

describe('openhands provider - discovery', () => {
  it('finds each conversation folder and names the project after its working dir', async () => {
    await writeConversation(tmpDir, 'aaaa', { workingDir: '/home/dev/work/alpha/' })
    await writeConversation(tmpDir, 'bbbb', { workingDir: 'C:\\Users\\dev\\beta' })
    await writeConversation(tmpDir, 'cccc', { workingDir: null })

    const sources = await createOpenHandsProvider(tmpDir).discoverSessions()
    expect(sources.map(s => s.project)).toEqual(['alpha', 'beta', 'OpenHands'])
    expect(sources.map(s => s.provider)).toEqual(['openhands', 'openhands', 'openhands'])
    expect(sources[0]!.path).toBe(join(tmpDir, 'aaaa', 'base_state.json'))
  })

  it('skips folders without a readable base_state.json and plain files', async () => {
    await mkdir(join(tmpDir, 'empty'), { recursive: true })
    await writeConversation(tmpDir, 'corrupt', { rawState: '{not json' })
    await writeConversation(tmpDir, 'array', { rawState: '[1, 2]' })
    await writeFile(join(tmpDir, 'stray.json'), '{}')
    await writeConversation(tmpDir, 'good', {})

    const sources = await createOpenHandsProvider(tmpDir).discoverSessions()
    expect(sources.map(s => s.path)).toEqual([join(tmpDir, 'good', 'base_state.json')])
  })
})

describe('openhands provider - parsing', () => {
  it('emits one call per token_usages entry with the recorded cost and time', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [
            { responseId: 'resp-0', prompt: 1200, completion: 40 },
            { responseId: 'resp-1', prompt: 1350, completion: 41, cacheRead: 1024 },
          ],
          [
            { cost: 0.000204, timestamp: 1796726119.8043194 },
            { cost: 0.0001503, timestamp: 1796726119.864079 },
          ],
        ),
      },
      events: [
        userMessage('Print hello in the terminal.'),
        action('resp-0', 'terminal', { command: 'echo hello', kind: 'TerminalAction' }),
        action('resp-1', 'finish', { message: 'Done', kind: 'FinishAction' }),
      ],
    })

    const calls = await collect(tmpDir)
    expect(calls).toHaveLength(2)

    const [first, second] = calls as [ParsedProviderCall, ParsedProviderCall]
    expect(first.provider).toBe('openhands')
    expect(first.model).toBe(MODEL)
    expect(first.inputTokens).toBe(1200)
    expect(first.outputTokens).toBe(40)
    expect(first.costUSD).toBe(0.000204)
    expect(first.costIsEstimated).toBe(false)
    expect(first.costFromBilling).toBe(true)
    expect(first.timestamp).toBe(new Date(1796726119804.3194).toISOString())
    expect(first.sessionId).toBe(CONVERSATION_ID)
    expect(first.deduplicationKey).toBe(`openhands:${CONVERSATION_ID}:resp-0`)
    expect(first.turnId).toBe(`${CONVERSATION_ID}:resp-0`)
    expect(first.project).toBe('demo-project')
    expect(first.projectPath).toBe('/home/dev/work/demo-project')
    expect(first.userMessage).toBe('Print hello in the terminal.')
    expect(first.tools).toEqual(['Bash'])
    expect(first.bashCommands).toEqual(['echo'])
    expect(first.toolSequence).toEqual([[{ tool: 'Bash', command: 'echo hello' }]])

    // prompt_tokens holds the cached part too; it must not be billed twice.
    expect(second.inputTokens).toBe(326)
    expect(second.cacheReadInputTokens).toBe(1024)
    // `finish` is not a tool call worth counting.
    expect(second.tools).toEqual([])
    expect(second.toolSequence).toBeUndefined()
  })

  it('takes cache writes out of the prompt and splits reasoning from the output', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [{ responseId: 'r', prompt: 5000, completion: 900, cacheRead: 3000, cacheWrite: 1500, reasoning: 600 }],
          [{ cost: 0.01, timestamp: 1796726119 }],
        ),
      },
    })

    const [call] = await collect(tmpDir)
    expect(call!.inputTokens).toBe(500)
    expect(call!.cacheReadInputTokens).toBe(3000)
    expect(call!.cacheCreationInputTokens).toBe(1500)
    expect(call!.reasoningTokens).toBe(600)
    expect(call!.outputTokens).toBe(300)
  })

  it('keeps a recorded cost of zero instead of re-pricing it', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: { agent: ledger([{ responseId: 'r', prompt: 1000, completion: 100 }], [{ cost: 0, timestamp: 1796726119 }]) },
    })

    const [call] = await collect(tmpDir)
    expect(call!.costUSD).toBe(0)
    expect(call!.costIsEstimated).toBe(false)
    expect(call!.costFromBilling).toBe(true)
  })

  it('prices from tokens when the cost list does not line up with the calls', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [
            { responseId: 'a', prompt: 1000, completion: 100 },
            { responseId: 'b', prompt: 2000, completion: 200, cacheRead: 500 },
          ],
          [{ cost: 9.99, timestamp: 1796726119 }],
        ),
      },
      events: [
        userMessage('hi'),
        { kind: 'MessageEvent', source: 'agent', timestamp: '2026-12-08T16:05:19.909563', llm_response_id: 'b' },
      ],
    })

    const calls = await collect(tmpDir)
    expect(calls.map(c => c.costIsEstimated)).toEqual([true, true])
    expect(calls.every(c => c.costFromBilling === undefined)).toBe(true)
    expect(calls[0]!.costUSD).toBe(calculateCost(MODEL, 1000, 100, 0, 0, 0))
    expect(calls[1]!.costUSD).toBe(calculateCost(MODEL, 1500, 200, 0, 500, 0))
    // No cost entry to date the call: the matching event's local time is used,
    // and a call with no event falls back to the conversation's first event.
    expect(calls[1]!.timestamp).toBe(new Date('2026-12-08T16:05:19.909563').toISOString())
    expect(calls[0]!.timestamp).toBe(new Date('2026-12-08T16:05:18.999610').toISOString())
  })

  it('prices from tokens when a cost entry is negative or not a number', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [{ responseId: 'a', prompt: 1000, completion: 100 }, { responseId: 'b', prompt: 1000, completion: 100 }],
          [{ cost: -1, timestamp: 1796726119 }, { cost: 'free', timestamp: 1796726120 }],
        ),
      },
    })

    const calls = await collect(tmpDir)
    expect(calls.map(c => c.costIsEstimated)).toEqual([true, true])
    expect(calls[0]!.costUSD).toBe(calculateCost(MODEL, 1000, 100, 0, 0, 0))
  })

  it('counts a response once when two ledgers hold it', async () => {
    const usage = { responseId: 'shared', prompt: 1000, completion: 100 }
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger([usage], [{ cost: 0.5, timestamp: 1796726119 }]),
        'agent-own': ledger([usage, { responseId: 'other', prompt: 10, completion: 1 }], [
          { cost: 0.5, timestamp: 1796726119 }, { cost: 0.25, timestamp: 1796726120 },
        ]),
      },
    })

    const calls = await collect(tmpDir)
    expect(calls.map(c => c.deduplicationKey)).toEqual([
      `openhands:${CONVERSATION_ID}:shared`,
      `openhands:${CONVERSATION_ID}:other`,
    ])
    expect(calls.reduce((sum, c) => sum + c.costUSD, 0)).toBe(0.75)
  })

  it('does not emit a conversation twice across parses that share seen keys', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: { agent: ledger([{ responseId: 'a', prompt: 1000, completion: 100 }], [{ cost: 0.5, timestamp: 1796726119 }]) },
    })
    const seen = new Set<string>()
    expect(await collect(tmpDir, seen)).toHaveLength(1)
    expect(await collect(tmpDir, seen)).toHaveLength(0)
  })

  it('keys a response without an id by ledger and position', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: { condenser: ledger([{ prompt: 800, completion: 80 }], [{ cost: 0.1, timestamp: 1796726119 }]) },
    })
    const [call] = await collect(tmpDir)
    expect(call!.deduplicationKey).toBe(`openhands:${CONVERSATION_ID}:condenser:0`)
  })

  it('uses the per-call model, so a second model in one conversation is kept apart', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger([{ responseId: 'a', prompt: 1000, completion: 100 }], [{ cost: 0.5, timestamp: 1796726119 }]),
        condenser: ledger(
          [{ responseId: 'b', prompt: 500, completion: 50, model: 'anthropic/claude-haiku-4-5' }],
          [{ cost: 0.1, timestamp: 1796726120 }],
          'anthropic/claude-haiku-4-5',
        ),
      },
    })
    const calls = await collect(tmpDir)
    expect(calls.map(c => c.model)).toEqual([MODEL, 'anthropic/claude-haiku-4-5'])
  })

  it('reads the file editor view command as a read and other commands as an edit', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [{ responseId: 'a', prompt: 1000, completion: 100 }, { responseId: 'b', prompt: 1000, completion: 100 }],
          [{ cost: 0.1, timestamp: 1796726119 }, { cost: 0.1, timestamp: 1796726120 }],
        ),
      },
      events: [
        action('a', 'file_editor', { command: 'view', path: '/repo/src/app.ts' }),
        action('b', 'file_editor', { command: 'str_replace', path: '/repo/src/app.ts' }),
        action('b', 'terminal', { command: 'npm test && git status' }),
      ],
    })

    const calls = await collect(tmpDir)
    expect(calls[0]!.tools).toEqual(['Read'])
    expect(calls[0]!.toolSequence).toEqual([[{ tool: 'Read', file: '/repo/src/app.ts' }]])
    // Two tool calls from one response stay in one turn.
    expect(calls[1]!.tools).toEqual(['Edit', 'Bash'])
    expect(calls[1]!.bashCommands).toEqual(['npm', 'git'])
    expect(calls[1]!.toolSequence).toEqual([[
      { tool: 'Edit', file: '/repo/src/app.ts' },
      { tool: 'Bash', command: 'npm test && git status' },
    ]])
  })

  it('promotes nothing implausible: a broken cost time falls back to the event time', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        agent: ledger(
          [{ responseId: 'a', prompt: 1000, completion: 100 }, { responseId: 'b', prompt: 1000, completion: 100 }],
          [{ cost: 0.1, timestamp: 12 }, { cost: 0.1, timestamp: 1796726119864 }],
        ),
      },
      events: [action('a', 'terminal', { command: 'ls' }, '2026-12-08T16:05:19.804878')],
    })

    const calls = await collect(tmpDir)
    expect(calls[0]!.timestamp).toBe(new Date('2026-12-08T16:05:19.804878').toISOString())
    // A millisecond value is taken as it is.
    expect(calls[1]!.timestamp).toBe(new Date(1796726119864).toISOString())
  })
})

describe('openhands provider - defensive reads', () => {
  it('yields nothing for a conversation with no usage', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, { events: [userMessage('hello')] })
    expect(await collect(tmpDir)).toEqual([])
  })

  it('skips empty and malformed usage entries without throwing', async () => {
    await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: {
        broken: 'not a ledger',
        listless: { model_name: MODEL, token_usages: 'nope', costs: null },
        agent: {
          model_name: MODEL,
          costs: [],
          token_usages: [
            null,
            'text',
            { model: MODEL, prompt_tokens: 0, completion_tokens: 0, response_id: 'zero' },
            { model: MODEL, prompt_tokens: -5, completion_tokens: 'many', response_id: 'bad' },
            { prompt_tokens: 700.9, completion_tokens: 70, response_id: 'ok' },
          ],
        },
      },
    })

    const calls = await collect(tmpDir)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens).toBe(700)
    expect(calls[0]!.model).toBe(MODEL)
    expect(calls[0]!.deduplicationKey).toBe(`openhands:${CONVERSATION_ID}:ok`)
  })

  it('ignores corrupt and stray event files', async () => {
    const dir = await writeConversation(tmpDir, CONVERSATION_DIR, {
      ledgers: { agent: ledger([{ responseId: 'a', prompt: 1000, completion: 100 }], [{ cost: 0.1, timestamp: 1796726119 }]) },
      events: [userMessage('real prompt'), action('a', 'terminal', { command: 'pwd' })],
    })
    await writeFile(join(dir, 'events', 'event-00002-078d8957-7184-48b5-84b5-000000000002.json'), '{broken')
    await writeFile(join(dir, 'events', '.eventlog-len-3.marker'), '')
    await writeFile(join(dir, 'events', 'notes.json'), JSON.stringify(userMessage('not an event')))

    const [call] = await collect(tmpDir)
    expect(call!.userMessage).toBe('real prompt')
    expect(call!.tools).toEqual(['Bash'])
  })

  it('falls back to the folder name when the state has no id', async () => {
    await writeConversation(tmpDir, 'folder-id', {
      rawState: JSON.stringify({
        stats: { usage_to_metrics: { agent: ledger([{ responseId: 'a', prompt: 10, completion: 1 }], [{ cost: 0.1, timestamp: 1796726119 }]) } },
      }),
    })
    const [call] = await collect(tmpDir)
    expect(call!.sessionId).toBe('folder-id')
    expect(call!.projectPath).toBeUndefined()
  })
})
