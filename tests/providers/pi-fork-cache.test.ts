import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setHome } from '../setup/home.js'

let tmpDir: string
let parseAllSessions: typeof import('../../src/parser.js').parseAllSessions
let clearSessionCache: typeof import('../../src/parser.js').clearSessionCache

beforeEach(async () => {
  vi.resetModules()
  tmpDir = await mkdtemp(join(tmpdir(), 'pi-fork-cache-'))
  setHome(tmpDir)
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
  ;({ clearSessionCache, parseAllSessions } = await import('../../src/parser.js'))
  clearSessionCache()
})

afterEach(async () => {
  clearSessionCache()
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionHeader(id: string, parentSession?: string): string {
  return JSON.stringify({
    type: 'session',
    id,
    timestamp: '2026-06-01T10:00:00Z',
    cwd: '/tmp/proj',
    ...(parentSession ? { parentSession } : {}),
  })
}

function assistantTurn(id: string, ts: string): string {
  return JSON.stringify({
    type: 'message',
    id,
    timestamp: ts,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    },
  })
}

function countCalls(projects: Awaited<ReturnType<typeof parseAllSessions>>): number {
  return projects.reduce((sum, p) => sum + p.totalApiCalls, 0)
}

describe('Pi/OMP fork cache invalidation (#2016)', () => {
  it('re-parses a cached Pi fork when its parent is deleted', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentPath = join(projDir, 'parent.jsonl')
    const forkPath = join(projDir, 'fork.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(parentPath, [sessionHeader('parent'), ...copied].join('\n') + '\n')
    await writeFile(
      forkPath,
      [
        sessionHeader('fork', parentPath),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'pi')
    expect(countCalls(initial)).toBe(5)

    // Warm run with parent still intact stays deduplicated at 5 calls.
    clearSessionCache()
    const warm = await parseAllSessions(undefined, 'pi')
    expect(countCalls(warm)).toBe(5)

    // Delete parent: warm cache must invalidate the fork so it reclaims its 3 copied calls (total 5).
    await rm(parentPath)
    clearSessionCache()
    const afterDelete = await parseAllSessions(undefined, 'pi')
    expect(countCalls(afterDelete)).toBe(5)
  })

  it('re-parses a cached Pi fork when its path-form parent appears later', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentPath = join(projDir, 'parent.jsonl')
    const forkPath = join(projDir, 'fork.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(
      forkPath,
      [
        sessionHeader('fork', parentPath),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'pi')
    expect(countCalls(initial)).toBe(5)

    // Parent appears later: fork must reparse so total stays 5, not 8.
    await writeFile(parentPath, [sessionHeader('parent'), ...copied].join('\n') + '\n')
    clearSessionCache()
    const afterAppear = await parseAllSessions(undefined, 'pi')
    expect(countCalls(afterAppear)).toBe(5)
  })

  it('re-parses a cached OMP fork when its id-form parent appears later', async () => {
    const projDir = join(tmpDir, '.omp', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentId = 'parent-id-123'
    const parentPath = join(projDir, `2026-06-01T10-00-00_${parentId}.jsonl`)
    const forkPath = join(projDir, '2026-06-01T10-04-00_fork-id-456.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(
      forkPath,
      [
        sessionHeader('fork-id-456', parentId),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'omp')
    expect(countCalls(initial)).toBe(5)

    await writeFile(parentPath, [sessionHeader(parentId), ...copied].join('\n') + '\n')
    clearSessionCache()
    const afterAppear = await parseAllSessions(undefined, 'omp')
    expect(countCalls(afterAppear)).toBe(5)
  })
})
