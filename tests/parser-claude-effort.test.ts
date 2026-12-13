import { describe, expect, it } from 'vitest'

import { compactEntry, groupIntoTurns, parseApiCall, parseJsonlLine } from '../src/parser.js'
import { aggregateSessions, sessionEffortLabel } from '../src/sessions-report.js'
import type { JournalEntry, ParsedApiCall, ProjectSummary } from '../src/types.js'

function assistant(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    type: 'assistant',
    timestamp: '2026-07-01T10:00:00Z',
    sessionId: 'session-1',
    message: {
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-20250514',
      id: 'msg-1',
      content: [],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    ...overrides,
  }
}

function user(timestamp: string, content: string): JournalEntry {
  return {
    type: 'user',
    timestamp,
    sessionId: 'session-1',
    message: { role: 'user', content },
  }
}

describe('Claude recorded effort', () => {
  it('reads the base effort recorded on the entry', () => {
    const call = parseApiCall(assistant({ effort: 'high' }))
    expect(call?.effort).toBe('high')
  })

  it('lets a non-null per-turn override win over the base effort', () => {
    const call = parseApiCall(assistant({ effort: 'low', perTurnEffort: 'max' }))
    expect(call?.effort).toBe('max')
  })

  it('falls back to the base effort when the override is null', () => {
    const call = parseApiCall(assistant({ effort: 'xhigh', perTurnEffort: null }))
    expect(call?.effort).toBe('xhigh')
  })

  it('treats a malformed non-null override as unrecorded, never as the base', () => {
    expect(parseApiCall(assistant({ effort: 'high', perTurnEffort: 'turbo' }))?.effort).toBeUndefined()
    expect(parseApiCall(assistant({ effort: 'high', perTurnEffort: 3 }))?.effort).toBeUndefined()
    expect(parseApiCall(assistant({ effort: 'high', perTurnEffort: { level: 'max' } }))?.effort).toBeUndefined()
  })

  it('records nothing for unknown levels, missing fields, or non-strings', () => {
    expect(parseApiCall(assistant({ effort: 'ultra' }))?.effort).toBeUndefined()
    expect(parseApiCall(assistant({ effort: 42 }))?.effort).toBeUndefined()
    expect(parseApiCall(assistant())?.effort).toBeUndefined()
  })

  it('keeps the effort of a sub-agent line through the real entry path', () => {
    const line = JSON.stringify({ ...assistant({ effort: 'max' }), isSidechain: true })
    const call = parseApiCall(compactEntry(parseJsonlLine(line)!))
    expect(call?.effort).toBe('max')
  })

  it('does not change tokens or cost', () => {
    const plain = parseApiCall(assistant())
    const withEffort = parseApiCall(assistant({ effort: 'max', perTurnEffort: 'max' }))
    expect(withEffort?.usage).toEqual(plain?.usage)
    expect(withEffort?.costUSD).toBe(plain?.costUSD)
    expect(withEffort?.deduplicationKey).toBe(plain?.deduplicationKey)
  })

  it('survives compaction, keeping null overrides distinct from absent', () => {
    const compacted = compactEntry(assistant({ effort: 'high', perTurnEffort: null }))
    expect(compacted.effort).toBe('high')
    expect(compacted.perTurnEffort).toBeNull()
    expect(parseApiCall(compacted)?.effort).toBe('high')

    const dropped = compactEntry(assistant({ effort: { level: 'max' } }))
    expect(dropped.effort).toBeUndefined()
  })

  it('survives the large-line decoder at root level', () => {
    // A >32KB assistant line takes the bounded large-line decoder, which
    // only extracts allowlisted root fields.
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-07-01T10:00:00Z',
      sessionId: 'session-1',
      effort: 'medium',
      perTurnEffort: 'xhigh',
      message: {
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-20250514',
        id: 'msg-large',
        content: [{ type: 'text', text: 'y'.repeat(40_000) }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })
    expect(line.length).toBeGreaterThan(32 * 1024)
    const parsed = parseJsonlLine(line)
    expect(parsed?.effort).toBe('medium')
    expect(parsed?.perTurnEffort).toBe('xhigh')
    expect(parseApiCall(parsed!)?.effort).toBe('xhigh')

    const nullOverride = parseJsonlLine(JSON.stringify({
      type: 'assistant',
      timestamp: '2026-07-01T10:00:00Z',
      sessionId: 'session-1',
      effort: 'low',
      perTurnEffort: null,
      message: {
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-20250514',
        id: 'msg-large-2',
        content: [{ type: 'text', text: 'y'.repeat(40_000) }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }))
    expect(nullOverride?.perTurnEffort).toBeNull()
    expect(parseApiCall(nullOverride!)?.effort).toBe('low')
  })

  it('keeps the first streamed block effort for a deduplicated message', () => {
    const turns = groupIntoTurns([
      user('2026-07-01T10:00:00Z', 'hello'),
      assistant({ effort: 'low' }),
      assistant({ effort: 'max' }),
    ], new Set())
    expect(turns).toHaveLength(1)
    expect(turns[0]!.assistantCalls).toHaveLength(1)
    expect(turns[0]!.assistantCalls[0]!.effort).toBe('low')
  })
})

function callWith(effort?: string, extra: Partial<ParsedApiCall> = {}): ParsedApiCall {
  return {
    provider: 'claude',
    model: 'claude-sonnet-4-20250514',
    usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    costUSD: 1,
    tools: [],
    mcpTools: [],
    skills: [],
    subagentTypes: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard',
    timestamp: '2026-07-01T10:00:00Z',
    bashCommands: [],
    deduplicationKey: `k-${Math.random()}`,
    ...(effort ? { effort } : {}),
    ...extra,
  }
}

describe('session effort label', () => {
  it('labels a single recorded level, mixed levels, and partial coverage', () => {
    expect(sessionEffortLabel([callWith('xhigh'), callWith('xhigh')])).toBe('Extra high')
    expect(sessionEffortLabel([callWith('low'), callWith('max')])).toBe('Mixed')
    expect(sessionEffortLabel([callWith('high'), callWith()])).toBe('Partially recorded')
    expect(sessionEffortLabel([callWith(), callWith()])).toBeUndefined()
    expect(sessionEffortLabel([])).toBeUndefined()
  })

  it('ignores supplementary accounting calls', () => {
    expect(sessionEffortLabel([
      callWith('high'),
      callWith('low', { supplementaryAccounting: true }),
      callWith(undefined, { supplementaryAccounting: true }),
    ])).toBe('High')
  })

  it('surfaces on the sessions JSON row and the Models cell', () => {
    const project: ProjectSummary = {
      project: 'demo',
      projectPath: '/tmp/demo',
      totalCostUSD: 2,
      totalSavingsUSD: 0,
      totalApiCalls: 2,
      totalProxiedCostUSD: 0,
      sessions: [{
        sessionId: 'session-1',
        project: 'demo',
        firstTimestamp: '2026-07-01T10:00:00Z',
        lastTimestamp: '2026-07-01T10:00:00Z',
        totalCostUSD: 2,
        totalSavingsUSD: 0,
        totalInputTokens: 20,
        totalOutputTokens: 10,
        totalReasoningTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        apiCalls: 2,
        turns: [{
          userMessage: 'hi',
          timestamp: '2026-07-01T10:00:00Z',
          sessionId: 'session-1',
          category: 'general',
          retries: 0,
          hasEdits: false,
          assistantCalls: [callWith('max'), callWith('max')],
        }],
        modelBreakdown: {},
        toolBreakdown: {},
        mcpBreakdown: {},
        bashBreakdown: {},
        categoryBreakdown: {} as ProjectSummary['sessions'][number]['categoryBreakdown'],
        skillBreakdown: {},
        subagentBreakdown: {},
      }],
    }
    const rows = aggregateSessions([project])
    expect(rows[0]!.effort).toBe('Max')
  })
})
