import { mkdtemp, mkdir, rm, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildDashboardHistoryIndex } from '../src/dashboard.js'
import { setPriceOverrides } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import type { ProjectSummary } from '../src/types.js'

const MODEL = 'us.anthropic.claude-sonnet-5'
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS',
  'CODEBURN_CACHE_DIR', 'CODEBURN_DESKTOP_SESSIONS_DIR', 'CODEBURN_WSL',
] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
const TIMEOUT_MS = 120_000

let root: string

beforeEach(async () => {
  clearSessionCache()
  setPriceOverrides({ [MODEL]: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })
  root = await mkdtemp(join(tmpdir(), 'codeburn-dashboard-ledger-'))
  process.env['HOME'] = join(root, 'home')
  process.env['USERPROFILE'] = join(root, 'home')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude-config')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_WSL'] = 'off'
  delete process.env['CLAUDE_CONFIG_DIRS']
  delete process.env['CODEBURN_DESKTOP_SESSIONS_DIR']
  await mkdir(process.env['CLAUDE_CONFIG_DIR'], { recursive: true })
})

afterEach(async () => {
  clearSessionCache()
  setPriceOverrides({})
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await rm(root, { recursive: true, force: true })
})

const when = new Date(Date.now() - 2 * 86_400_000)
const noon = new Date(when.getFullYear(), when.getMonth(), when.getDate(), 12).toISOString()
const dayKey = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`

const desktopRoot = (name: string) => join(root, 'home', 'Library', 'Application Support', name, 'local-agent-mode-sessions')

async function writeLedger(base: string): Promise<void> {
  const dir = join(base, 'app', 'workspace', 'usage-ledger')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'usage.ndjson')
  await writeFile(path, JSON.stringify({
    ts: Date.parse(noon),
    surface: 'cowork',
    sessionId: 'session-cowork',
    isError: false,
    models: { [MODEL]: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, webSearchRequests: 0 } },
  }) + '\n')
  await utimes(path, new Date(noon), new Date(noon))
}

async function writeTwinTranscript(base: string): Promise<void> {
  const dir = join(base, 'app', 'workspace', 'local_cowork-session', '.claude', 'projects', '-Users-test')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'cowork-session.jsonl')
  await writeFile(path, JSON.stringify({
    type: 'assistant',
    sessionId: 'cowork-transcript-session',
    timestamp: noon,
    message: {
      id: 'message-cowork',
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 40, cache_read_input_tokens: 30 },
    },
  }) + '\n')
  await utimes(path, new Date(noon), new Date(noon))
}

async function onDarwin<T>(run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'darwin' })
  try {
    return await run()
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
}

const calls = (projects: ProjectSummary[]) => projects.reduce((total, project) => total + project.totalApiCalls, 0)

async function firstPaint() {
  await parseAllSessions(undefined, 'all')
  clearSessionCache()
  return buildDashboardHistoryIndex('all', undefined, undefined, { readyThrough: 'lifetime', preferCompleteSnapshot: true })
}

describe('dashboard cached first paint with Claude Desktop ledger rows', () => {
  it('shows and saves a ledger copied into two roots once', async () => {
    await writeLedger(desktopRoot('Claude'))
    await writeLedger(desktopRoot('Claude-3p'))
    const index = await onDarwin(firstPaint)
    expect(calls(index.normalizedProjects)).toBe(1)
    expect(index.cache.days.find(day => day.date === dayKey)?.providers['claude']?.calls).toBe(1)
  }, TIMEOUT_MS)

  it('shows and saves a ledger row and its transcript twin once', async () => {
    await writeLedger(desktopRoot('Claude'))
    await writeTwinTranscript(desktopRoot('Claude'))
    const index = await onDarwin(firstPaint)
    expect(calls(index.normalizedProjects)).toBe(1)
    expect(index.cache.days.find(day => day.date === dayKey)?.providers['claude']?.calls).toBe(1)
  }, TIMEOUT_MS)

  it('leaves a full report after the first paint equal to a cold one', async () => {
    await writeLedger(desktopRoot('Claude'))
    await writeLedger(desktopRoot('Claude-3p'))
    await writeTwinTranscript(desktopRoot('Claude'))
    const afterFirstPaint = await onDarwin(async () => {
      await firstPaint()
      clearSessionCache()
      return buildDashboardHistoryIndex('all', undefined, undefined)
    })
    clearSessionCache()
    process.env['CODEBURN_CACHE_DIR'] = join(root, 'cold-cache')
    const cold = await onDarwin(() => buildDashboardHistoryIndex('all', undefined, undefined))
    const day = (index: typeof cold) => index.cache.days.find(entry => entry.date === dayKey)?.providers['claude']
    expect(calls(cold.normalizedProjects)).toBe(1)
    expect(calls(afterFirstPaint.normalizedProjects)).toBe(calls(cold.normalizedProjects))
    expect(day(afterFirstPaint)?.calls).toBe(day(cold)?.calls)
    expect(day(afterFirstPaint)?.cost).toBe(day(cold)?.cost)
  }, TIMEOUT_MS)

  it('credits a ledger to the same root in the first paint as in the full answer', async () => {
    await writeLedger(desktopRoot('Claude-3p'))
    const source = (projects: ProjectSummary[]) =>
      projects.flatMap(project => project.sessions).find(session => session.sessionId === 'session-cowork')?.source?.path
    const { paint, full } = await onDarwin(async () => {
      await parseAllSessions(undefined, 'all')
      clearSessionCache()
      await writeLedger(desktopRoot('Claude'))
      const paintIndex = await firstPaint()
      clearSessionCache()
      const fullIndex = await buildDashboardHistoryIndex('all', undefined, undefined)
      return { paint: source(paintIndex.normalizedProjects), full: source(fullIndex.normalizedProjects) }
    })
    expect(full).toBe(desktopRoot('Claude'))
    expect(paint).toBe(full)
  }, TIMEOUT_MS)
})
