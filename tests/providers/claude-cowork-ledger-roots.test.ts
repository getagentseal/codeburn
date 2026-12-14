import { mkdtemp, mkdir, rm, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearSessionCache, parseAllSessions } from '../../src/parser.js'
import { calculateCost, setPriceOverrides } from '../../src/models.js'
import type { DateRange, ProjectSummary } from '../../src/types.js'

const MODEL = 'us.anthropic.claude-sonnet-5'
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIRS',
  'CODEBURN_CACHE_DIR', 'CODEBURN_DESKTOP_SESSIONS_DIR', 'CODEBURN_WSL',
] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
const TIMEOUT_MS = 60_000

let root: string

beforeEach(async () => {
  clearSessionCache()
  setPriceOverrides({ [MODEL]: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })
  root = await mkdtemp(join(tmpdir(), 'codeburn-claude-ledger-roots-'))
  process.env['HOME'] = join(root, 'home')
  process.env['USERPROFILE'] = join(root, 'home')
  process.env['APPDATA'] = join(root, 'roaming')
  process.env['LOCALAPPDATA'] = join(root, 'local')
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

const day: DateRange = {
  start: new Date('2099-05-10T00:00:00.000Z'),
  end: new Date('2099-05-10T23:59:59.999Z'),
}
const oneCallCost = () => calculateCost(MODEL, 10, 20, 40, 30, 0, 'standard', 0, 'claude')

async function parseAs(platform: NodeJS.Platform): Promise<ProjectSummary[]> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform })
  try {
    return await parseAllSessions(day, 'claude')
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
}

const macRoots = () => {
  const support = join(root, 'home', 'Library', 'Application Support')
  return { claude: join(support, 'Claude', 'local-agent-mode-sessions'), claude3p: join(support, 'Claude-3p', 'local-agent-mode-sessions') }
}

const winRoots = () => ({
  classic: join(root, 'roaming', 'Claude', 'local-agent-mode-sessions'),
  msix: join(root, 'local', 'Packages', 'Claude_pkg123', 'LocalCache', 'Roaming', 'Claude', 'local-agent-mode-sessions'),
  claudeData: join(root, 'local', 'Claude-Data', 'AnthropicPBC.claude_hash123', 'local-agent-mode-sessions'),
  local3p: join(root, 'local', 'Claude-3p', 'local-agent-mode-sessions'),
  roaming3p: join(root, 'roaming', 'Claude-3p', 'local-agent-mode-sessions'),
})

function row(ts: string, sessionId: string, model = MODEL, recordedUsd = 0.5): string {
  return JSON.stringify({
    ts: Date.parse(ts),
    surface: 'cowork',
    sessionId,
    isError: false,
    models: {
      [model]: {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 40,
        webSearchRequests: 0,
        cost: { usd: recordedUsd, basis: 'list' },
      },
    },
  })
}

async function writeLedger(desktopRoot: string, rows: string[], workspace = 'workspace'): Promise<void> {
  const dir = join(desktopRoot, 'app', workspace, 'usage-ledger')
  await mkdir(dir, { recursive: true })
  const path = join(dir, '2099-05-10.ndjson')
  await writeFile(path, rows.map(line => `${line}\n`).join(''))
  const mtime = new Date('2099-05-10T12:00:00.000Z')
  await utimes(path, mtime, mtime)
}

async function writeCoworkTranscript(desktopRoot: string): Promise<void> {
  const dir = join(desktopRoot, 'app', 'workspace', 'local_cowork-session', '.claude', 'projects', '-Users-test')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'cowork-session.jsonl')
  await writeFile(path, JSON.stringify({
    type: 'assistant',
    sessionId: 'cowork-transcript-session',
    timestamp: '2099-05-10T12:02:00.120Z',
    message: {
      id: 'message-cowork',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5',
      content: [],
      usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 40, cache_read_input_tokens: 30 },
    },
  }) + '\n')
  const mtime = new Date('2099-05-10T12:02:00.120Z')
  await utimes(path, mtime, mtime)
}

const calls = (projects: ProjectSummary[]) => projects.reduce((total, project) => total + project.totalApiCalls, 0)
const cost = (projects: ProjectSummary[]) => projects.reduce((total, project) => total + project.totalCostUSD, 0)
const sessionSource = (projects: ProjectSummary[], sessionId: string) =>
  projects.flatMap(project => project.sessions).find(session => session.sessionId === sessionId)?.source?.path

describe('Claude Desktop usage ledger under several roots', () => {
  it('counts a ledger copied into both macOS roots once, from the Claude root', async () => {
    const { claude, claude3p } = macRoots()
    const rows = [row('2099-05-10T12:00:00.000Z', 'session-1')]
    await writeLedger(claude, rows)
    await writeLedger(claude3p, rows)

    const projects = await parseAs('darwin')
    expect(calls(projects)).toBe(1)
    expect(cost(projects)).toBeCloseTo(oneCallCost(), 12)
    expect(sessionSource(projects, 'session-1')).toBe(claude)

    clearSessionCache()
    const warm = await parseAs('darwin')
    expect(calls(warm)).toBe(1)
    expect(sessionSource(warm, 'session-1')).toBe(claude)
  }, TIMEOUT_MS)

  for (const other of ['msix', 'claudeData', 'local3p', 'roaming3p'] as const) {
    it(`counts a ledger in the classic Windows root and ${other} once`, async () => {
      const roots = winRoots()
      const rows = [row('2099-05-10T12:00:00.000Z', 'session-1')]
      await writeLedger(roots.classic, rows)
      await writeLedger(roots[other], rows)

      const projects = await parseAs('win32')
      expect(calls(projects)).toBe(1)
      expect(cost(projects)).toBeCloseTo(oneCallCost(), 12)
      expect(sessionSource(projects, 'session-1')).toBe(roots.classic)
    }, TIMEOUT_MS)
  }

  it('counts a ledger in both Windows Claude-3p roots once, from the local one', async () => {
    const roots = winRoots()
    const rows = [row('2099-05-10T12:00:00.000Z', 'session-1')]
    await writeLedger(roots.roaming3p, rows)
    await writeLedger(roots.local3p, rows)

    const projects = await parseAs('win32')
    expect(calls(projects)).toBe(1)
    expect(sessionSource(projects, 'session-1')).toBe(roots.local3p)
  }, TIMEOUT_MS)

  it('counts a ledger under three roots once', async () => {
    const roots = winRoots()
    const rows = [row('2099-05-10T12:00:00.000Z', 'session-1')]
    await writeLedger(roots.local3p, rows)
    await writeLedger(roots.claudeData, rows)
    await writeLedger(roots.classic, rows)

    const projects = await parseAs('win32')
    expect(calls(projects)).toBe(1)
    expect(cost(projects)).toBeCloseTo(oneCallCost(), 12)
    expect(sessionSource(projects, 'session-1')).toBe(roots.classic)
  }, TIMEOUT_MS)

  it('keeps different rows with the same second, model and tokens apart', async () => {
    const roots = winRoots()
    const rows = [
      row('2099-05-10T12:00:00.000Z', 'session-1'),
      row('2099-05-10T12:00:00.000Z', 'session-2'),
      row('2099-05-10T12:00:00.250Z', 'session-1'),
    ]
    await writeLedger(roots.classic, rows)
    await writeLedger(roots.claudeData, rows)

    const projects = await parseAs('win32')
    expect(calls(projects)).toBe(3)
    expect(cost(projects)).toBeCloseTo(3 * oneCallCost(), 12)
  }, TIMEOUT_MS)

  it('counts a ledger row and its transcript twin under two roots once each, as in one root', async () => {
    const { claude, claude3p } = macRoots()
    await writeCoworkTranscript(claude)
    await writeLedger(claude, [row('2099-05-10T12:02:00.000Z', 'session-cowork')])

    const single = await parseAs('darwin')
    expect(calls(single)).toBe(1)

    clearSessionCache()
    await rm(join(root, 'cache'), { recursive: true, force: true })
    await writeCoworkTranscript(claude3p)
    await writeLedger(claude3p, [row('2099-05-10T12:02:00.000Z', 'session-cowork')])

    const both = await parseAs('darwin')
    expect(calls(both)).toBe(calls(single))
    expect(cost(both)).toBeCloseTo(cost(single), 12)
    expect(both.flatMap(project => project.sessions.map(session => session.sessionId)))
      .toEqual(single.flatMap(project => project.sessions.map(session => session.sessionId)))
  }, TIMEOUT_MS)

  it('counts the union of a ledger that one root holds more of, each row once', async () => {
    const roots = winRoots()
    const shared = [row('2099-05-10T12:00:00.000Z', 'session-1'), row('2099-05-10T12:01:00.000Z', 'session-2')]
    await writeLedger(roots.classic, shared)
    await writeLedger(roots.claudeData, [...shared, row('2099-05-10T12:02:00.000Z', 'session-3')])

    const projects = await parseAs('win32')
    expect(calls(projects)).toBe(3)
    expect(cost(projects)).toBeCloseTo(3 * oneCallCost(), 12)
    expect(sessionSource(projects, 'session-1')).toBe(roots.classic)
    expect(sessionSource(projects, 'session-3')).toBe(roots.claudeData)
  }, TIMEOUT_MS)

  it('merges rows that differ only in recorded cost, across roots as within one file', async () => {
    const roots = winRoots()
    await writeLedger(roots.classic, [row('2099-05-10T12:00:00.000Z', 'session-1', MODEL, 0.5), row('2099-05-10T12:00:00.000Z', 'session-1', MODEL, 0.9)])
    expect(calls(await parseAs('win32'))).toBe(1)

    clearSessionCache()
    await rm(join(root, 'cache'), { recursive: true, force: true })
    await writeLedger(roots.classic, [row('2099-05-10T12:00:00.000Z', 'session-1', MODEL, 0.5)])
    await writeLedger(roots.claudeData, [row('2099-05-10T12:00:00.000Z', 'session-1', MODEL, 0.9)])
    const projects = await parseAs('win32')
    expect(calls(projects)).toBe(1)
    expect(cost(projects)).toBeCloseTo(oneCallCost(), 12)
  }, TIMEOUT_MS)

  it('counts an unpriced model once across roots with different recorded prices, fresh and cached', async () => {
    const roots = winRoots()
    const unpriced = 'acme-unpriced-model-9'
    await writeLedger(roots.classic, [row('2099-05-10T12:00:00.000Z', 'session-1', unpriced, 0.5)])
    await writeLedger(roots.claudeData, [row('2099-05-10T12:00:00.000Z', 'session-1', unpriced, 0.9)])

    const fresh = await parseAs('win32')
    expect(calls(fresh)).toBe(1)
    expect(cost(fresh)).toBeCloseTo(0.5, 12)
    expect(sessionSource(fresh, 'session-1')).toBe(roots.classic)

    clearSessionCache()
    const cached = await parseAs('win32')
    expect(calls(cached)).toBe(1)
    expect(cost(cached)).toBeCloseTo(0.5, 12)
  }, TIMEOUT_MS)

  it.skipIf(process.platform === 'win32')('counts a ledger once when a folder above it has .ndjson: in its name', async () => {
    const { claude, claude3p } = macRoots()
    const rows = [row('2099-05-10T12:00:00.000Z', 'session-1')]
    await writeLedger(claude, rows, 'archive.ndjson:old')
    await writeLedger(claude3p, rows, 'archive.ndjson:old')

    const projects = await parseAs('darwin')
    expect(calls(projects)).toBe(1)
    expect(sessionSource(projects, 'session-1')).toBe(claude)
  }, TIMEOUT_MS)
})
