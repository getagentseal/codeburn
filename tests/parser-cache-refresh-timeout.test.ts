import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('../src/cache-refresh-lock.js', () => ({
  acquireCacheRefreshLock: async () => ({ outcome: 'timed-out' as const }),
}))

// The codex provider reads CODEX_HOME when its module loads.
const codexHome = vi.hoisted(() => process.env['CODEX_HOME'] = `${process.env['TMPDIR'] || '/tmp'}/cb-refresh-codex-${process.pid}-${Date.now()}`)

import { clearSessionCache, isSessionHydrationComplete, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { cacheDirSnapshot } from './fixtures/session-cache-io.js'

let root: string
let sessionPath: string

function output(projects: Awaited<ReturnType<typeof parseAllSessions>>): number {
  return projects.flatMap(p => p.sessions).flatMap(s => s.turns)
    .flatMap(t => t.assistantCalls).reduce((sum, call) => sum + call.usage.outputTokens, 0)
}

async function writeSession(value: number): Promise<void> {
  await writeFile(sessionPath, JSON.stringify({
    type: 'assistant',
    sessionId: 'sess',
    timestamp: '2026-05-15T10:00:00Z',
    cwd: '/tmp/proj',
    message: {
      id: `msg-${value}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [], usage: { input_tokens: 100, output_tokens: value },
    },
  }) + '\n')
}

beforeEach(async () => {
  clearSessionCache()
  root = await mkdtemp(join(tmpdir(), 'cb-refresh-timeout-'))
  const home = join(root, 'home')
  const project = join(home, 'projects', 'proj')
  await mkdir(project, { recursive: true })
  sessionPath = join(project, 'sess.jsonl')
  process.env['CLAUDE_CONFIG_DIR'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(home, 'desktop-sessions')
})

afterEach(async () => {
  clearSessionCache()
  await rm(root, { recursive: true, force: true })
  await rm(codexHome, { recursive: true, force: true })
})

describe('parseAllSessions warm refresh timeout', () => {
  it('serves the prior complete snapshot and leaves the holder cache untouched', async () => {
    await writeSession(50)
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    const before = await cacheDirSnapshot()

    await writeSession(5000)
    clearSessionCache()
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    expect(await cacheDirSnapshot()).toBe(before)
  })

  // The snapshot a timed-out refresh serves is only as good as what has changed
  // under it. Anything the daily backfill finalizes off a snapshot that skipped
  // real files freezes those days out of history for good, so the completeness
  // signal has to distinguish the two cases.
  it('does not report a complete hydration when the served snapshot is stale', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(true)

    await writeSession(5000)
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(false)
  })

  it('does not report a complete hydration when a session file is missing from the snapshot', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')

    await writeFile(join(sessionPath, '..', 'other.jsonl'), JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-2',
      timestamp: '2026-05-16T10:00:00Z',
      cwd: '/tmp/proj',
      message: {
        id: 'msg-other', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [], usage: { input_tokens: 100, output_tokens: 7 },
      },
    }) + '\n')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(false)
  })

  it('still reports a complete hydration when nothing changed under the snapshot', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(true)
  })

  const august = { start: new Date('2026-08-10T00:00:00Z'), end: new Date('2026-08-20T00:00:00Z') }
  // As another process would find it.
  const complete = async (tool: string): Promise<boolean> => {
    clearSessionCache()
    clearLoadCacheMemo()
    await parseAllSessions(august, tool)
    return isSessionHydrationComplete()
  }

  it('misses nothing when the snapshot holds a session in months this range does not read', async () => {
    // Without a prompt a turn has no day, and a session without one is read for every range.
    const prompted = async (value: number): Promise<void> => {
      await writeSession(value)
      const prompt = { type: 'user', sessionId: 'sess', timestamp: '2026-05-15T09:59:00Z', cwd: '/tmp/proj', message: { role: 'user', content: 'hello' } }
      await writeFile(sessionPath, `${JSON.stringify(prompt)}\n${await readFile(sessionPath, 'utf-8')}`)
    }
    // With nothing of these days the snapshot is of no use, and the files are read instead.
    await prompted(7)
    await writeFile(join(sessionPath, '..', 'shown.jsonl'), (await readFile(sessionPath, 'utf-8')).replaceAll('2026-05-', '2026-08-').replaceAll('msg-7', 'shown').replaceAll('"sess"', '"shown"'))
    await prompted(50)
    await parseAllSessions(undefined, 'claude')
    expect(await complete('claude')).toBe(true)
    await prompted(5000)
    expect(await complete('claude')).toBe(false)
  })

  it('knows the same of the other tools, and that a file last written before the range holds nothing of it', async () => {
    const rollout = async (id: string, tokens: number, month = '05'): Promise<string> => {
      const folder = join(codexHome, 'sessions', '2026', month, '15')
      await mkdir(folder, { recursive: true })
      const path = join(folder, `rollout-2026-${month}-15T10-00-00-${id}.jsonl`), timestamp = `2026-${month}-15T10:00:00Z`
      const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: tokens, reasoning_output_tokens: 0, total_tokens: 100 + tokens }
      await writeFile(path, [
        { timestamp, type: 'session_meta', payload: { session_id: id, model: 'gpt-5.5', cwd: '/tmp/proj', originator: 'codex_cli_rs' } },
        { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
        { timestamp, type: 'event_msg', payload: { type: 'token_count', info: { model: 'gpt-5.5', last_token_usage: usage, total_token_usage: usage } } },
      ].map(line => JSON.stringify(line)).join('\n') + '\n')
      return path
    }
    await rollout('a', 50)
    await rollout('shown', 3, '08')
    expect(output(await parseAllSessions(undefined, 'codex'))).toBe(53)
    expect(await complete('codex')).toBe(true)
    const late = await rollout('b', 7)
    expect(await complete('codex')).toBe(false)
    await utimes(late, august.start, new Date('2026-05-15T10:00:00Z'))
    expect(await complete('codex')).toBe(true)
  })
})
