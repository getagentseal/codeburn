import { mkdtemp, mkdir, rm, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearSessionCache, filterProjectsByClaudeConfigSource, parseAllSessions } from '../../src/parser.js'
import { calculateCost, setPriceOverrides } from '../../src/models.js'
import { claude } from '../../src/providers/claude.js'
import type { SessionSource } from '../../src/providers/types.js'
import type { DateRange } from '../../src/types.js'

let root: string
const savedEnv = {
  CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'],
  CLAUDE_CONFIG_DIRS: process.env['CLAUDE_CONFIG_DIRS'],
  CODEBURN_CACHE_DIR: process.env['CODEBURN_CACHE_DIR'],
  CODEBURN_DESKTOP_SESSIONS_DIR: process.env['CODEBURN_DESKTOP_SESSIONS_DIR'],
}

beforeEach(async () => {
  clearSessionCache()
  setPriceOverrides({
    'us.anthropic.claude-sonnet-5': {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheCreation: 4,
    },
  })
  root = await mkdtemp(join(tmpdir(), 'codeburn-claude-cowork-ledger-'))
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude-config')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(root, 'desktop')
  delete process.env['CLAUDE_CONFIG_DIRS']
  await mkdir(process.env['CLAUDE_CONFIG_DIR'], { recursive: true })
})

afterEach(async () => {
  clearSessionCache()
  setPriceOverrides({})
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

function range(day: string): DateRange {
  return {
    start: new Date(`${day}T00:00:00.000Z`),
    end: new Date(`${day}T23:59:59.999Z`),
  }
}

function ledgerLine(
  ts: string,
  sessionId: string,
  surface: string,
  costUSD: number,
  overrides: Record<string, unknown> = {},
  model = 'us.anthropic.claude-sonnet-5',
): string {
  return JSON.stringify({
    ts: Date.parse(ts),
    surface,
    sessionId,
    isError: false,
    models: {
      [model]: {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 40,
        webSearchRequests: 0,
        cost: { usd: costUSD, basis: 'list' },
        ...overrides,
      },
    },
  })
}

async function makeLedger(lines: string[], timestamp = '2099-05-10T12:00:00.000Z'): Promise<string> {
  const path = join(
    process.env['CODEBURN_DESKTOP_SESSIONS_DIR']!,
    'app',
    'workspace',
    'usage-ledger',
    '2099-05-10.ndjson',
  )
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${lines.join('\n')}\n`)
  const mtime = new Date(timestamp)
  await utimes(path, mtime, mtime)
  return path
}

async function makeTranscript(timestamp = '2099-05-10T12:00:00.120Z', model = 'claude-sonnet-5'): Promise<string> {
  const projectDir = join(process.env['CLAUDE_CONFIG_DIR']!, 'projects', '-Users-test')
  const path = join(projectDir, 'code-session.jsonl')
  await mkdir(projectDir, { recursive: true })
  await writeFile(path, JSON.stringify({
    type: 'assistant',
    sessionId: 'code-session',
    timestamp,
    cwd: '/Users/test',
    message: {
      id: 'message-code',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 30,
      },
    },
  }) + '\n')
  const mtime = new Date(timestamp)
  await utimes(path, mtime, mtime)
  return path
}

async function makeCoworkTranscript(timestamp = '2099-05-10T12:02:00.120Z', model = 'claude-sonnet-5'): Promise<string> {
  const projectDir = join(
    process.env['CODEBURN_DESKTOP_SESSIONS_DIR']!,
    'app',
    'workspace',
    'local_cowork-session',
    '.claude',
    'projects',
    '-Users-test',
  )
  const path = join(projectDir, 'cowork-session.jsonl')
  await mkdir(projectDir, { recursive: true })
  await writeFile(path, JSON.stringify({
    type: 'assistant',
    sessionId: 'cowork-transcript-session',
    timestamp,
    message: {
      id: 'message-cowork',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 30,
      },
    },
  }) + '\n')
  const mtime = new Date(timestamp)
  await utimes(path, mtime, mtime)
  return path
}

function source(path: string): SessionSource {
  return {
    path,
    project: 'Claude Cowork',
    provider: 'claude',
    sourceId: 'claude-desktop:test',
    sourceLabel: 'Claude Desktop',
    sourcePath: process.env['CODEBURN_DESKTOP_SESSIONS_DIR'],
    sourceKind: 'claude-desktop-ledger',
  }
}

describe('Claude Cowork usage ledger', () => {
  it('discovers usage-ledger NDJSON files as Claude Desktop sources', async () => {
    const path = await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-1', 'cowork', 0.25)])

    const sources = await claude.discoverSessions()

    expect(sources).toContainEqual(expect.objectContaining({
      path,
      provider: 'claude',
      sourceKind: 'claude-desktop-ledger',
      sourceLabel: 'Claude Desktop',
    }))
  })

  it('parses Cowork and Code records with surface labels and CodeBurn pricing', async () => {
    const path = await makeLedger([
      ledgerLine('2099-05-10T12:00:00.000Z', 'session-1', 'cowork', 0.25),
      ledgerLine('2099-05-10T12:01:00.000Z', 'session-2', 'code', 0.99),
      'not-json',
    ])

    const calls = []
    const parser = claude.createSessionParser(source(path), new Set(), range('2099-05-10'))
    for await (const call of parser.parse()) calls.push(call)

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({
      provider: 'claude',
      model: 'us.anthropic.claude-sonnet-5',
      sessionId: 'session-1',
      project: 'Claude Cowork',
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 40,
      costUSD: calculateCost('us.anthropic.claude-sonnet-5', 10, 20, 40, 30, 0, 'standard', 0, 'claude'),
    })
    expect(calls[0]).not.toHaveProperty('costFromBilling')
    expect(calls[1]).toMatchObject({
      sessionId: 'session-2',
      project: 'Claude Code',
      costUSD: calls[0]!.costUSD,
    })
    expect(calls[1]).not.toHaveProperty('costFromBilling')
  })

  it('merges ledger usage into the normal Claude report', async () => {
    await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-1', 'cowork', 0.25)])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    const cowork = projects.find(project => project.project === 'Claude Cowork')

    expect(cowork).toMatchObject({
      totalCostUSD: calculateCost('us.anthropic.claude-sonnet-5', 10, 20, 40, 30, 0, 'standard', 0, 'claude'),
      totalApiCalls: 1,
      sessions: [{ sessionId: 'session-1', totalCostUSD: calculateCost('us.anthropic.claude-sonnet-5', 10, 20, 40, 30, 0, 'standard', 0, 'claude') }],
    })
  })

  it('counts a matching transcript and ledger request once, then keeps it after transcript deletion', async () => {
    const transcriptPath = await makeTranscript()
    await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-code', 'code', 0.99)])

    const expectedCost = calculateCost('us.anthropic.claude-sonnet-5', 10, 20, 40, 30, 0, 'standard', 0, 'claude')
    const first = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(first.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(1)
    expect(first.flatMap(project => project.sessions.map(session => session.sessionId))).toEqual(['code-session'])

    await rm(transcriptPath)
    clearSessionCache()

    const afterDeletion = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(afterDeletion.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(1)
    expect(afterDeletion).toContainEqual(expect.objectContaining({
      project: 'Claude Code',
      totalApiCalls: 1,
      totalCostUSD: expectedCost,
    }))
  })

  it('keeps ledger usage in Claude Desktop source-filtered views', async () => {
    await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-code', 'code', 0.99)])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    const ledgerSource = (await claude.discoverSessions()).find(source =>
      source.sourceKind === 'claude-desktop-ledger'
    )
    expect(ledgerSource?.sourceId).toBeTruthy()

    const filtered = filterProjectsByClaudeConfigSource(projects, ledgerSource!.sourceId!)
    const code = filtered.find(project => project.project === 'Claude Code')
    expect(code).toMatchObject({
      totalApiCalls: 1,
      sessions: [{
        source: {
          id: ledgerSource!.sourceId,
          kind: 'claude-desktop-ledger',
        },
      }],
    })
  })

  it('deduplicates a matching Cowork transcript and ledger request', async () => {
    await makeCoworkTranscript()
    await makeLedger([ledgerLine('2099-05-10T12:02:00.000Z', 'session-cowork', 'cowork', 0.99)])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(1)
    expect(projects.flatMap(project => project.sessions.map(session => session.sessionId))).toEqual(['cowork-session'])
  })

  it('caches the whole ledger file even when the first parse is range-limited', async () => {
    await makeLedger([
      ledgerLine('2099-05-10T12:00:00.000Z', 'session-1', 'cowork', 0.25),
      ledgerLine('2099-05-11T12:00:00.000Z', 'session-2', 'cowork', 0.25),
    ])

    await parseAllSessions(range('2099-05-10'), 'claude')
    clearSessionCache()
    const nextDay = await parseAllSessions(range('2099-05-11'), 'claude')

    expect(nextDay.flatMap(project => project.sessions.map(session => session.sessionId))).toEqual(['session-2'])
  })

  it('does not deduplicate calls more than 30 seconds apart', async () => {
    await makeTranscript('2099-05-10T12:00:30.001Z')
    await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-code', 'code', 0.99)])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(2)
  })

  it('keeps different explicit model routes separate during deduplication', async () => {
    await makeTranscript('2099-05-10T12:00:00.120Z', 'us.anthropic.claude-sonnet-5')
    await makeLedger([
      ledgerLine(
        '2099-05-10T12:00:00.000Z',
        'session-code',
        'code',
        0.99,
        {},
        'global.anthropic.claude-sonnet-5',
      ),
    ])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(2)
  })

  it('reprices cached ledger usage when CodeBurn overrides change', async () => {
    await makeLedger([ledgerLine('2099-05-10T12:00:00.000Z', 'session-code', 'code', 0.99)])

    const first = await parseAllSessions(range('2099-05-10'), 'claude')
    const firstCost = first.find(project => project.project === 'Claude Code')!.totalCostUSD

    setPriceOverrides({
      'us.anthropic.claude-sonnet-5': {
        input: 10,
        output: 20,
        cacheRead: 30,
        cacheCreation: 40,
      },
    })
    clearSessionCache()

    const second = await parseAllSessions(range('2099-05-10'), 'claude')
    const expectedCost = calculateCost('us.anthropic.claude-sonnet-5', 10, 20, 40, 30, 0, 'standard', 0, 'claude')
    expect(second.find(project => project.project === 'Claude Code')!.totalCostUSD).toBe(expectedCost)
    expect(second.find(project => project.project === 'Claude Code')!.totalCostUSD).toBeGreaterThan(firstCost)
  })

  async function writeTranscriptEntries(entries: Array<Record<string, unknown>>): Promise<string> {
    const projectDir = join(process.env['CLAUDE_CONFIG_DIR']!, 'projects', '-Users-test')
    const path = join(projectDir, 'code-session.jsonl')
    await mkdir(projectDir, { recursive: true })
    await writeFile(path, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`)
    const mtime = new Date('2099-05-10T12:01:00.000Z')
    await utimes(path, mtime, mtime)
    return path
  }

  const userMsg = (text: string, timestamp: string) => ({
    type: 'user', sessionId: 'code-session', timestamp, cwd: '/Users/test', message: { role: 'user', content: text },
  })

  const assistantMsg = (
    id: string,
    timestamp: string,
    [input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, web = 0]: [number, number, number, number, number?],
    model = 'claude-sonnet-5',
  ) => ({
    type: 'assistant',
    sessionId: 'code-session',
    timestamp,
    cwd: '/Users/test',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      usage: {
        input_tokens,
        output_tokens,
        cache_creation_input_tokens,
        cache_read_input_tokens,
        ...(web ? { server_tool_use: { web_search_requests: web } } : {}),
      },
    },
  })

  it('deduplicates a multi-call turn against a single aggregated usage-ledger row and retains it after transcript deletion', async () => {
    const transcriptPath = await writeTranscriptEntries([
      userMsg('fix the failing tests', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-1', '2099-05-10T12:00:02.000Z', [100, 40, 50, 200, 1]),
      assistantMsg('msg-2', '2099-05-10T12:00:25.000Z', [150, 60, 30, 400]),
      assistantMsg('msg-3', '2099-05-10T12:00:50.000Z', [50, 100, 20, 600, 2]),
    ])
    await makeLedger([JSON.stringify({
      ts: Date.parse('2099-05-10T12:00:50.250Z'),
      surface: 'code',
      origin: 'turn',
      sessionId: 'desktop-code-session',
      isError: false,
      models: {
        'us.anthropic.claude-sonnet-5': {
          inputTokens: 300, outputTokens: 200, cacheReadTokens: 1200, cacheWriteTokens: 100, webSearchRequests: 3,
          cost: { usd: 1.25, basis: 'list' },
        },
      },
    })])

    const first = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(first.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(3)
    expect(first.flatMap(project => project.sessions.map(session => session.sessionId))).toEqual(['code-session'])
    expect(first.find(project => project.project === 'Claude Code')).toBeUndefined()

    await rm(transcriptPath)
    clearSessionCache()

    const expectedCost = calculateCost('us.anthropic.claude-sonnet-5', 300, 200, 100, 1200, 3, 'standard', 0, 'claude')
    const afterDeletion = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(afterDeletion.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(1)
    expect(afterDeletion).toContainEqual(expect.objectContaining({
      project: 'Claude Code', totalApiCalls: 1, totalCostUSD: expectedCost,
    }))
  })

  it('does not deduplicate a multi-call turn when the aggregated ledger row is more than 30 seconds after the turn', async () => {
    await writeTranscriptEntries([
      userMsg('run checks', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-1', '2099-05-10T12:00:05.000Z', [10, 20, 40, 30]),
      assistantMsg('msg-2', '2099-05-10T12:00:10.000Z', [15, 25, 10, 20]),
    ])
    await makeLedger([ledgerLine('2099-05-10T12:00:40.001Z', 'session-code', 'code', 0.99, {
      inputTokens: 25, outputTokens: 45, cacheReadTokens: 50, cacheWriteTokens: 50,
    })])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(3)
    expect(projects.find(project => project.project === 'Claude Code')?.totalApiCalls).toBe(1)
  })

  it('keeps different explicit model routes separate during multi-call turn deduplication', async () => {
    await writeTranscriptEntries([
      userMsg('turn 1', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-1', '2099-05-10T12:00:05.000Z', [10, 20, 40, 30], 'us.anthropic.claude-sonnet-5'),
      assistantMsg('msg-2', '2099-05-10T12:00:10.000Z', [15, 25, 10, 20], 'us.anthropic.claude-sonnet-5'),
      userMsg('turn 2 mixed routes', '2099-05-10T12:02:00.000Z'),
      assistantMsg('msg-3', '2099-05-10T12:02:05.000Z', [100, 10, 0, 0], 'us.anthropic.claude-sonnet-5'),
      assistantMsg('msg-4', '2099-05-10T12:02:10.000Z', [200, 20, 0, 0], 'global.anthropic.claude-sonnet-5'),
    ])
    await makeLedger([
      ledgerLine('2099-05-10T12:00:10.200Z', 'session-1', 'code', 0.99, {
        inputTokens: 25, outputTokens: 45, cacheReadTokens: 50, cacheWriteTokens: 50,
      }, 'global.anthropic.claude-sonnet-5'),
      ledgerLine('2099-05-10T12:02:10.200Z', 'session-2', 'code', 0.99, {
        inputTokens: 300, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0,
      }, 'us.anthropic.claude-sonnet-5'),
    ])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(6)
    expect(projects.find(project => project.project === 'Claude Code')?.totalApiCalls).toBe(2)
  })

  it('does not double-consume a multi-call turn for two identical ledger rows and handles mixed single/multi-call turns', async () => {
    await writeTranscriptEntries([
      userMsg('single-call turn', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-single', '2099-05-10T12:00:01.000Z', [10, 20, 40, 30]),
      userMsg('multi-call turn', '2099-05-10T12:01:00.000Z'),
      assistantMsg('msg-a', '2099-05-10T12:01:02.000Z', [50, 15, 20, 100]),
      assistantMsg('msg-b', '2099-05-10T12:01:08.000Z', [70, 25, 10, 200]),
    ])
    const summed = { inputTokens: 120, outputTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 30 }
    await makeLedger([
      ledgerLine('2099-05-10T12:00:01.100Z', 'session-single', 'code', 0.25),
      ledgerLine('2099-05-10T12:01:08.100Z', 'session-multi-1', 'code', 0.50, summed),
      ledgerLine('2099-05-10T12:01:08.400Z', 'session-multi-2', 'code', 0.50, summed),
    ])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(4)
    expect(projects.find(project => project.project === 'Claude Code')?.totalApiCalls).toBe(1)
  })

  it('deduplicates a multi-model multi-call turn even when one model finishes earlier in the turn', async () => {
    await writeTranscriptEntries([
      userMsg('investigate and patch', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-h1', '2099-05-10T12:00:05.000Z', [30, 10, 0, 50], 'claude-haiku-4-5'),
      assistantMsg('msg-h2', '2099-05-10T12:00:10.000Z', [40, 20, 0, 60], 'claude-haiku-4-5'),
      assistantMsg('msg-s1', '2099-05-10T12:00:45.000Z', [100, 30, 20, 300], 'claude-sonnet-5'),
      assistantMsg('msg-s2', '2099-05-10T12:01:00.000Z', [120, 50, 10, 400], 'claude-sonnet-5'),
    ])
    await makeLedger([JSON.stringify({
      ts: Date.parse('2099-05-10T12:01:00.200Z'),
      surface: 'code',
      origin: 'turn',
      sessionId: 'desktop-multimodel',
      isError: false,
      models: {
        'us.anthropic.claude-haiku-4-5': { inputTokens: 70, outputTokens: 30, cacheReadTokens: 110, cacheWriteTokens: 0, webSearchRequests: 0, cost: { usd: 0.05, basis: 'list' } },
        'us.anthropic.claude-sonnet-5': { inputTokens: 220, outputTokens: 80, cacheReadTokens: 700, cacheWriteTokens: 30, webSearchRequests: 0, cost: { usd: 0.40, basis: 'list' } },
      },
    })])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(4)
    expect(projects.find(project => project.project === 'Claude Code')).toBeUndefined()
  })

  it('matches each aggregated ledger row to the closest multi-call turn when multiple turns share the same summed usage', async () => {
    await writeTranscriptEntries([
      userMsg('first identical multi-call turn', '2099-05-10T12:00:00.000Z'),
      assistantMsg('msg-1a', '2099-05-10T12:00:02.000Z', [40, 10, 0, 100]),
      assistantMsg('msg-1b', '2099-05-10T12:00:05.000Z', [60, 20, 0, 150]),
      userMsg('second identical multi-call turn', '2099-05-10T12:00:20.000Z'),
      assistantMsg('msg-2a', '2099-05-10T12:00:22.000Z', [40, 10, 0, 100]),
      assistantMsg('msg-2b', '2099-05-10T12:00:25.000Z', [60, 20, 0, 150]),
    ])
    const summed = { inputTokens: 100, outputTokens: 30, cacheReadTokens: 250, cacheWriteTokens: 0 }
    await makeLedger([
      ledgerLine('2099-05-10T12:00:25.100Z', 'session-2', 'code', 0.50, summed),
      ledgerLine('2099-05-10T11:59:50.000Z', 'session-1', 'code', 0.50, summed),
    ])

    const projects = await parseAllSessions(range('2099-05-10'), 'claude')
    expect(projects.reduce((total, project) => total + project.totalApiCalls, 0)).toBe(4)
    expect(projects.find(project => project.project === 'Claude Code')).toBeUndefined()
  })
})
