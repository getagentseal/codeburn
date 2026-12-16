import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { getAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { ARCHIVED_TOOLS } from '../src/archive/tools.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { ANTIGRAVITY_CACHE_VERSION, antigravityCacheFileName, buildCallsFromGeneratorMetadata } from '../src/providers/antigravity.js'
import { agyConversation, agyGen, agyPlain, agyPrompt, agyStatusline, agyTool } from './fixtures/antigravity-db.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { statusRequest } from './helpers/menubar-equality.js'
import { equalToolPayloads } from './helpers/tool-equality.js'

// The reader looks for a running language server with ps and lsof and asks it
// over https. Neither may reach this machine's own app during a test.
const reached = vi.hoisted(() => [] as string[])
vi.mock('child_process', async original => ({
  ...await original<typeof import('child_process')>(),
  execFile: (command: string, ...rest: unknown[]) => {
    reached.push(command)
    const done = rest.find(arg => typeof arg === 'function') as ((err: Error, out: string, err2: string) => void) | undefined
    queueMicrotask(() => done?.(new Error('no processes in tests'), '', ''))
  },
}))
vi.mock('https', async original => {
  const real = await original<typeof import('https')>()
  const request = () => { reached.push('https'); throw new Error('no network in tests') }
  return { ...real, default: { ...real, request }, request }
})

// Claude and Antigravity only: no other tool's reader runs.
vi.mock('../src/providers/index.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/providers/index.js')>()
  const list = [(await real.getProvider('claude'))!, (await real.getProvider('antigravity'))!]
  return {
    ...real,
    getAllProviders: async () => list,
    getProvider: async (name: string) => list.find(provider => provider.name === name),
    discoverAllSessionsWithFailures: (filter?: string, providers = list) => real.discoverAllSessionsWithFailures(filter, providers),
    discoverAllSessions: (filter?: string, providers = list) => real.discoverAllSessions(filter, providers),
  }
})

const file = archiveFixture()
afterEach(() => { vi.useRealTimers() })

const PRO = 'gemini-3.1-pro-high'
const FLASH = 'gemini-3-flash'
const day = toDateString(new Date(at(3, 9)))
const days = [day, toDateString(new Date(at(0, 8)))]
const home = () => process.env['HOME']!

/// Claude and Antigravity on overlapping days: two conversations with prompts,
/// tools and two models, one before this month, and statusline events.
async function logs() {
  await loadPricing()
  writeFileSync(file(), jsonl(prompt('a', at(3, 9)), reply('a', 80, at(3, 9, 1)), prompt('b', at(0, 8)), reply('b', 90, at(0, 8, 2))))
  agyConversation(home(), 'login', '/work/agy-app', [
    agyGen(PRO, [1], at(45, 10, 1), { input: 4000, output: 300, thinking: 50, response: 250, cacheRead: 1200, id: 'l-1' }),
    agyGen(PRO, [2], at(3, 11, 2), { input: 5200, output: 420, response: 420, cacheRead: 3000, id: 'l-2' }),
    agyGen(FLASH, [4], at(3, 11, 6), { input: 1800, output: 90, response: 90, id: 'l-3' }),
  ], [
    agyPrompt(0, at(45, 10), 'fix the login bug'),
    agyTool(1, at(45, 10, 1), 'view_file', { AbsolutePath: '/work/agy-app/src/login.ts' }),
    agyTool(2, at(3, 11, 2), 'replace_file_content', { TargetFile: '/work/agy-app/src/login.ts' }),
    agyPrompt(3, at(3, 11, 5), 'now add a test'),
    agyPlain(4, at(3, 11, 6)),
  ])
  agyConversation(home(), 'parser', '/work/agy-parser', [
    agyGen(PRO, [1], at(1, 14, 1), { input: 2500, output: 600, response: 600, cacheRead: 300, id: 'p-1' }),
    agyGen(PRO, [2], at(0, 7, 1), { input: 9000, output: 800, response: 800, cacheRead: 6000, id: 'p-2' }),
  ], [
    agyPrompt(0, at(1, 14), 'explain this module'),
    agyPlain(1, at(1, 14, 1)),
    agyTool(2, at(0, 7, 1), 'run_command', { CommandLine: 'npm test' }),
  ])
  agyStatusline(join(home(), 'cache'), [
    { at: at(2, 10), conversationId: 'conv-ide', input: 1000, output: 200, cacheRead: 0 },
    { at: at(0, 9), conversationId: 'conv-ide', input: 2500, output: 600, cacheRead: 300 },
  ])
}

/// Antigravity's stored sessions come from its own report first, as for every served tool.
async function build() {
  expect((await buildArchive()).complete).toBe(true)
  const { periodInfo, opts } = statusRequest(['--provider', 'all'], 'lifetime')
  await buildMenubarPayloadForRange(periodInfo, opts)
  return buildArchive(Infinity, getAdapter('antigravity'))
}

it('answers all 28 reads for Antigravity and for all from the archive with equal payloads', async () => {
  await logs()
  expect(await build()).toMatchObject({ complete: true, rowsWritten: { status_turns: 3 } })
  expect(ARCHIVED_TOOLS.has('antigravity')).toBe(true)
  expect(await equalToolPayloads('antigravity', { day, days })).toBe(28)
  expect(reached).toEqual([])
}, 240_000)

it('declines once an Antigravity source changes after the build', async () => {
  await logs()
  await build()
  appendFileSync(join(home(), 'cache', 'antigravity-statusline.jsonl'), JSON.stringify({
    at: at(0, 10), conversationId: 'conv-ide', model: 'gemini-2.5-pro',
    usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
  }) + '\n')
  await expect(equalToolPayloads('antigravity', { day, days })).rejects.toThrow(/source-changed/)
}, 240_000)

it('answers the 28 reads equally for a .pb conversation known only from a live-server result', async () => {
  await logs()
  // A .pb conversation reads only through the running app; its earlier answer sits in the results cache.
  const pb = join(home(), '.gemini', 'antigravity-cli', 'conversations', 'served-pb.pb')
  mkdirSync(join(pb, '..'), { recursive: true })
  writeFileSync(pb, 'opaque')
  const usage = (input: number, responseId: string, createdAt: string) => ({
    chatModel: {
      model: PRO,
      usage: { model: PRO, inputTokens: String(input), outputTokens: '300', thinkingOutputTokens: '40', responseOutputTokens: '260', cacheReadTokens: '900', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', responseId },
      chatStartMetadata: { createdAt },
    },
  })
  const calls = buildCallsFromGeneratorMetadata('served-pb', [usage(6000, 'r1', at(2, 15)), usage(8000, 'r2', at(0, 6))], {}, 'tidy the release notes')
  expect(calls).toHaveLength(2)
  const { mtimeMs, size } = statSync(pb)
  writeFileSync(join(home(), 'cache', antigravityCacheFileName()), JSON.stringify({
    version: ANTIGRAVITY_CACHE_VERSION, cascades: { 'served-pb': { mtimeMs, sizeBytes: size, calls } },
  }))
  expect(await build()).toMatchObject({ complete: true, rowsWritten: { status_turns: 4 } })
  expect(await equalToolPayloads('antigravity', { day, days })).toBe(28)
  // The conversation counts on both paths: its two calls are in the report.
  clearSessionCache()
  const session = (await parseAllSessions(undefined, 'antigravity')).flatMap(project => project.sessions).find(s => s.sessionId === 'served-pb')
  expect(session?.turns.flatMap(turn => turn.assistantCalls)).toHaveLength(2)
  expect(reached).toEqual([])
}, 240_000)
