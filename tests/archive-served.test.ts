import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ParsedApiCall, ProjectSummary } from '../src/types.js'

const watched = vi.hoisted(() => [] as { name: string; fn: { mock: { calls: unknown[] } } }[])
function watch<T extends Record<string, unknown>>(module: T, prefix: string, names: string[]): T {
  const copy = { ...module } as Record<string, unknown>
  for (const name of names) {
    if (typeof module[name] !== 'function') continue
    const fn = vi.fn(module[name] as (...args: unknown[]) => unknown)
    watched.push({ name: `${prefix}.${name}`, fn })
    copy[name] = fn
  }
  return copy as T
}
const processes = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']
vi.mock('node:child_process', async original => watch(await original(), 'child_process', processes))
vi.mock('child_process', async original => watch(await original(), 'child_process', processes))
vi.mock('http', async original => watch(await original(), 'http', ['request', 'get']))
vi.mock('https', async original => watch(await original(), 'https', ['request', 'get']))
vi.mock('node:http', async original => watch(await original(), 'http', ['request', 'get']))
vi.mock('node:https', async original => watch(await original(), 'https', ['request', 'get']))
vi.mock('../src/quota/security.js', async original => watch(await original(), 'keychain', ['readKeychainPassword']))
vi.mock('../src/parser.js', async original => {
  const actual = await original<typeof import('../src/parser.js')>()
  return { ...actual, readStoredSessions: vi.fn(actual.readStoredSessions), readSessionsInMemory: vi.fn(actual.readSessionsInMemory) }
})

const { readStoredSessions, readSessionsInMemory } = await import('../src/parser.js')
const { getAllProviders } = await import('../src/providers/index.js')
const { getAdapter } = await import('../src/archive/adapter.js')
const { buildArchive } = await import('../src/archive/build.js')
const { archivePath, readSnapshot } = await import('../src/archive/database.js')
const { days, show } = await import('../src/archive/queries.js')
const { verify } = await import('../src/archive/verify.js')
const { isolated, run } = await import('./fixtures/served/index.js')
const codexFixture = (await import('./fixtures/served/codex.js')).default

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-served-'))
  for (const [key, value] of Object.entries(isolated(home))) vi.stubEnv(key, value)
  return () => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})

function call(key: string, output: number, timestamp = '2026-04-10T09:00:00Z', extra: Partial<ParsedApiCall> = {}): ParsedApiCall {
  return {
    provider: 'kimicode', model: 'gpt-5', costUSD: output / 1000, tools: ['Bash', 'mcp__docs__search'], mcpTools: [], skills: [], subagentTypes: [],
    hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', timestamp, bashCommands: ['ls'], deduplicationKey: key,
    usage: { inputTokens: 100, outputTokens: output, cacheCreationInputTokens: 0, cacheReadInputTokens: 10, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    ...extra,
  } as ParsedApiCall
}

function served(sessions: Record<string, ParsedApiCall[][]>): ProjectSummary[] {
  return [{
    project: 'app', projectPath: '/app', totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0,
    sessions: Object.entries(sessions).map(([sessionId, turns]) => ({
      sessionId, project: 'app', firstTimestamp: turns[0]![0]!.timestamp,
      turns: turns.map(calls => ({ userMessage: '', assistantCalls: calls, timestamp: calls[0]!.timestamp, sessionId })),
    })),
  }] as unknown as ProjectSummary[]
}

const adapter = () => getAdapter('kimicode')
const counted = (table: string) => readSnapshot(archivePath(), db =>
  Number(db.prepare(`SELECT sum(counted) AS n FROM ${table} WHERE provider='kimicode'`).get()!.n ?? 0))

async function build(sessions: Record<string, ParsedApiCall[][]>) {
  vi.mocked(readStoredSessions).mockResolvedValueOnce(served(sessions))
  const result = await buildArchive(Infinity, adapter())
  expect(Object.values(verify(archivePath())).every(n => n === 0), JSON.stringify(verify(archivePath()))).toBe(true)
  return result
}

it('appends new calls, replaces a changed one, tombstones a vanished key and keeps sessions no longer served', async () => {
  const a1 = call('a1', 100, '2026-04-10T09:00:00Z', { toolErrors: 2 })
  const a2 = call('a2', 200, '2026-04-10T09:05:00Z')
  const b1 = call('b1', 300, '2026-04-11T09:00:00Z', { failure: 'timed out' } as Partial<ParsedApiCall>)
  let result = await build({ s1: [[a1, a2]], s2: [[b1]] })
  expect(result).toMatchObject({ complete: true, filesFound: 2, filesRead: 2 })
  expect(result.rowsWritten).toMatchObject({ calls: 3, turns: 2, tool_uses: 6, errors: 3, edits: 0 })
  expect(days(archivePath(), '', '9999', 'kimicode').days.map(day => [day.date, day.calls])).toEqual([['2026-04-10', 2], ['2026-04-11', 1]])

  result = await build({ s1: [[a1, a2]], s2: [[b1]] })
  expect(result).toMatchObject({ filesSkipped: 2, rowsWritten: { frames: 0 } })

  const a3 = call('a3', 50, '2026-04-12T09:00:00Z')
  result = await build({ s1: [[a1, { ...a2, costUSD: 0.5 }], [a3]] })
  expect(result.rowsWritten).toMatchObject({ frames: 1, calls: 2 })
  expect(days(archivePath(), '', '9999', 'kimicode').totals).toMatchObject({ calls: 4, cost: 0.1 + 0.5 + 0.3 + 0.05 })
  expect([...show(archivePath(), 's1', undefined, 'kimicode')].map(line => (line as { deduplicationKey: string }).deduplicationKey))
    .toEqual(['a1', 'a2', 'a2', 'a3'])
  const stored = (table: string) => readSnapshot(archivePath(), db =>
    Number(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE provider='kimicode'`).get()!.n))
  expect([stored('tool_uses'), counted('tool_uses'), stored('errors')]).toEqual([8, 8, 3])

  result = await build({ s1: [[a1], [a3]] })
  const totals = days(archivePath(), '', '9999', 'kimicode').totals
  expect(totals).toMatchObject({ calls: 3 })
  expect(totals.cost).toBeCloseTo(0.1 + 0.3 + 0.05, 12)
  expect(counted('turns')).toBe(3)
  expect([stored('tool_uses'), counted('tool_uses')]).toEqual([6, 6])
})

it('counts a call by its request weight: requests it stands for, none for supplementary accounting', async () => {
  await build({ s1: [[call('a1', 100), call('a2', 200, undefined, { requestCount: 3 }), call('a3', 50, undefined, { supplementaryAccounting: true })]] })
  const [day] = days(archivePath(), '', '9999', 'kimicode').days
  expect(day).toMatchObject({ calls: 4, outputTokens: 350 })
  expect(day!.cost).toBeCloseTo(0.35, 12)
})

it('counts a build incomplete and writes nothing when the stored section is out of date', async () => {
  await build({ s1: [[call('a1', 100)]] })
  vi.mocked(readStoredSessions).mockResolvedValueOnce([])
  const result = await buildArchive(Infinity, adapter())
  expect(result.complete).toBe(false)
  expect(result.errors[0]).toMatch(/out of date/)
  expect(result.rowsWritten).toMatchObject({ frames: 0, calls: 0 })
  expect(days(archivePath(), '', '9999', 'kimicode').totals.calls).toBe(1)
})

it('redacts secrets and trims long strings in a served call', async () => {
  const secret = `export GITHUB_TOKEN=ghp_${'Zq7Lm2Xv9Rt4'.repeat(3)}`
  await build({ s1: [[call('a1', 100, undefined, { bashCommands: [secret, 'x'.repeat(40_000)] })]] })
  const [line] = [...show(archivePath(), 's1', undefined, 'kimicode')] as { bashCommands: string[] }[]
  expect(line!.bashCommands[0]).not.toContain('Zq7Lm2Xv9Rt4')
  expect(line!.bashCommands[1]!.length).toBeLessThan(17_000)
  expect(line!.bashCommands[1]).toContain('[trimmed bytes=40000')
})

it('builds from the session cache alone: no discovery, parser, live read, process, network or keychain', async () => {
  const env = isolated(home, codexFixture(home) ?? {})
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  run(env, 'report', '--provider', 'codex', '--from', '2000-01-01', '--to', '2030-12-31', '--format', 'json')
  const providers = await getAllProviders()
  const spies = providers.flatMap(provider => [vi.spyOn(provider, 'discoverSessions'), vi.spyOn(provider, 'createSessionParser')])
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const { fn } of watched) vi.mocked(fn as never as () => void).mockClear()
  const result = await buildArchive(Infinity, getAdapter('codex'))
  // Two served sessions and the two cache entries they came from, each stored whole.
  expect(result).toMatchObject({ complete: true, filesRead: 4, rowsWritten: { calls: 3, status_turns: 2 } })
  expect(spies.filter(spy => spy.mock.calls.length)).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  expect(readSessionsInMemory).not.toHaveBeenCalled()
  expect(watched.filter(({ fn }) => fn.mock.calls.length).map(({ name }) => name)).toEqual([])
})
