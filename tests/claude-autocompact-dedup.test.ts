import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { computeSessionUsage, emptyCache } from '../src/guard/usage.js'
import {
  clearSessionCache,
  dedupeStreamingMessageIds,
  parseAllSessions,
  parseApiCall,
} from '../src/parser.js'
import type { DateRange, JournalEntry } from '../src/types.js'
import { setHome } from './setup/home.js'

const MESSAGE_ID = 'msg_01AutoCompactCopyTest'
const MODEL = 'claude-sonnet-4-5'

function userEntry(timestamp: string, text = 'continue'): JournalEntry {
  return {
    type: 'user',
    timestamp,
    sessionId: 'sess-1',
    message: { role: 'user', content: text },
  }
}

function originalAssistantEntry(timestamp: string): JournalEntry {
  return {
    type: 'assistant',
    timestamp,
    sessionId: 'sess-1',
    message: {
      id: MESSAGE_ID,
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [
        { type: 'tool_use', id: 'tool_1', name: 'Read', input: { file_path: '/src/index.ts' } },
      ],
      usage: {
        input_tokens: 120,
        output_tokens: 450,
        cache_creation_input_tokens: 5_000,
        cache_read_input_tokens: 290_000,
        cache_creation: { ephemeral_1h_input_tokens: 5_000 },
      },
    },
  }
}

function zeroUsageCopyEntry(timestamp: string): JournalEntry {
  return {
    type: 'assistant',
    timestamp,
    sessionId: 'sess-1',
    message: {
      id: MESSAGE_ID,
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 5_000 },
      },
    },
  }
}

function toJsonl(entries: JournalEntry[]): string {
  return entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
}

describe('Claude auto-compact zero-usage duplicate deduplication (#1992)', () => {
  it('keeps the original record inside one file regardless of order', () => {
    const originalFirst = dedupeStreamingMessageIds([
      originalAssistantEntry('2026-07-01T10:00:00.000Z'),
      zeroUsageCopyEntry('2026-07-01T10:00:05.000Z'),
    ])
    expect(originalFirst).toHaveLength(1)
    const callA = parseApiCall(originalFirst[0]!)!
    expect(callA.usage.inputTokens).toBe(120)
    expect(callA.usage.outputTokens).toBe(450)
    expect(callA.usage.cacheCreationInputTokens).toBe(5_000)
    expect(callA.usage.cacheReadInputTokens).toBe(290_000)
    expect(callA.tools).toEqual(['Read'])
    expect(originalFirst[0]!.timestamp).toBe('2026-07-01T10:00:00.000Z')

    const copyFirst = dedupeStreamingMessageIds([
      zeroUsageCopyEntry('2026-07-01T10:00:00.000Z'),
      originalAssistantEntry('2026-07-01T10:00:05.000Z'),
    ])
    expect(copyFirst).toHaveLength(1)
    const callB = parseApiCall(copyFirst[0]!)!
    expect(callB.usage).toEqual(callA.usage)
    expect(callB.tools).toEqual(['Read'])
    expect(copyFirst[0]!.timestamp).toBe('2026-07-01T10:00:00.000Z')
  })

  it('keeps the larger-usage record across two files regardless of read order', async () => {
    const runOrder = async (firstIsCopy: boolean) => {
      const home = await mkdtemp(join(tmpdir(), 'codeburn-autocompact-home-'))
      const cacheDir = await mkdtemp(join(tmpdir(), 'codeburn-autocompact-cache-'))
      const envKeys = [
        'HOME',
        'USERPROFILE',
        'CLAUDE_CONFIG_DIR',
        'CLAUDE_CONFIG_DIRS',
        'CODEBURN_CACHE_DIR',
        'CODEBURN_DESKTOP_SESSIONS_DIR',
      ] as const
      const previousEnv = new Map(envKeys.map(key => [key, process.env[key]]))

      try {
        setHome(home)
        const claudeDir = join(home, '.claude')
        const projectDir = join(claudeDir, 'projects', 'autocompact-project')
        await mkdir(projectDir, { recursive: true })

        const originalLines = toJsonl([
          userEntry('2026-07-01T10:00:00.000Z', 'fix bug'),
          originalAssistantEntry('2026-07-01T10:00:01.000Z'),
        ])
        const copyLines = toJsonl([
          userEntry('2026-07-01T10:01:00.000Z', 'resumed after compact'),
          zeroUsageCopyEntry('2026-07-01T10:01:01.000Z'),
        ])

        await writeFile(join(projectDir, '01-first.jsonl'), firstIsCopy ? copyLines : originalLines, 'utf-8')
        await writeFile(join(projectDir, '02-second.jsonl'), firstIsCopy ? originalLines : copyLines, 'utf-8')

        process.env['CLAUDE_CONFIG_DIR'] = claudeDir
        delete process.env['CLAUDE_CONFIG_DIRS']
        delete process.env['CODEBURN_DESKTOP_SESSIONS_DIR']
        process.env['CODEBURN_CACHE_DIR'] = cacheDir

        const range: DateRange = {
          start: new Date('2026-07-01T00:00:00.000Z'),
          end: new Date('2026-07-01T23:59:59.999Z'),
        }

        clearSessionCache()
        const projects = await parseAllSessions(range, 'claude')
        const project = projects.find(p => p.project === 'autocompact-project')
        expect(project).toBeDefined()

        const summarizeProject = (proj: typeof project) => {
          const calls = proj!.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls))
          return {
            apiCalls: proj!.totalApiCalls,
            inputTokens: calls.reduce((sum, c) => sum + c.usage.inputTokens, 0),
            outputTokens: calls.reduce((sum, c) => sum + c.usage.outputTokens, 0),
            cacheCreationInputTokens: calls.reduce((sum, c) => sum + c.usage.cacheCreationInputTokens, 0),
            cacheReadInputTokens: calls.reduce((sum, c) => sum + c.usage.cacheReadInputTokens, 0),
          }
        }

        const totals = summarizeProject(project)

        // Re-running against the warm cache must return identical totals.
        clearSessionCache()
        const warmProjects = await parseAllSessions(range, 'claude')
        const warmProject = warmProjects.find(p => p.project === 'autocompact-project')
        expect(warmProject).toBeDefined()
        expect(summarizeProject(warmProject)).toEqual(totals)

        return totals
      } finally {
        clearSessionCache()
        for (const key of envKeys) {
          const value = previousEnv.get(key)
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(home, { recursive: true, force: true })
        await rm(cacheDir, { recursive: true, force: true })
      }
    }

    const originalFirst = await runOrder(false)
    const copyFirst = await runOrder(true)

    expect(originalFirst).toEqual({
      apiCalls: 1,
      inputTokens: 120,
      outputTokens: 450,
      cacheCreationInputTokens: 5_000,
      cacheReadInputTokens: 290_000,
    })
    expect(copyFirst).toEqual(originalFirst)
  })

  it('does not overwrite guard cost when a zero-usage copy appears later', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-autocompact-guard-'))
    try {
      const transcriptPath = join(dir, 'session.jsonl')
      const original = originalAssistantEntry('2026-07-01T10:00:01.000Z')
      const copy = zeroUsageCopyEntry('2026-07-01T10:00:05.000Z')
      await writeFile(transcriptPath, toJsonl([original, copy]), 'utf-8')

      const expectedCost = parseApiCall(original)!.costUSD
      const { cache } = await computeSessionUsage(emptyCache('sess-guard'), transcriptPath)
      expect(cache.costUSD).toBeCloseTo(expectedCost, 6)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
