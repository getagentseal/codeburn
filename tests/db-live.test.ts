import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getDateRange } from '../src/cli-date.js'
import { emptyCache } from '../src/daily-cache.js'
import { syncDailyHistory } from '../src/db-writer.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { captureLive, indexLive, readLive, type LiveSnapshot } from '../src/db/live.js'
import { publishSnapshot, refreshUsageDatabase } from '../src/db/refresh.js'
import { previewReport } from '../src/db/snapshot.js'
import { buildLiveSessions, collectLiveSessions, type LiveSessionInput } from '../src/live-sessions.js'
import { clearSessionCache } from '../src/parser.js'
import { createAmpProvider } from '../src/providers/amp.js'
import { opened } from './db-opened.js'
import amp from './fixtures/served/amp.js'
import { getAllProviders } from '../src/providers/index.js'
import { buildMenubarPayloadForRange, finishConfigs } from '../src/usage-aggregator.js'

let dir: string
beforeEach(() => {
  clearSessionCache()
  dir = mkdtempSync(join(tmpdir(), 'codeburn-live-'))
  process.env['CODEBURN_ARCHIVE'] = 'off'
  process.env['CODEBURN_DB_PATH'] = join(dir, 'usage.sqlite')
  process.env['CODEBURN_CACHE_DIR'] = join(dir, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(dir, 'desktop')
  process.env['CLAUDE_CONFIG_DIRS'] = [join(dir, 'work'), join(dir, 'personal')].join(delimiter)
})
afterEach(() => {
  vi.restoreAllMocks()
  clearSessionCache()
  closeDbWriter()
  rmSync(dir, { recursive: true, force: true })
})

async function publish(live: LiveSnapshot) {
  const cache = { ...emptyCache(), complete: true }
  await syncDailyHistory(cache, 'daily-cache.test')
  publishSnapshot(database(), [], cache, undefined, undefined, live)
  closeDbWriter()
}

it('restores fractional activity timestamps and expires idle sessions without scanning files', async () => {
  const now = 1_800_000_000_000
  const parent: LiveSessionInput = {
    id: 'one', provider: 'claude', project: 'demo', branch: 'main', model: 'Opus',
    claudeConfigSourceId: 'work', contextTokens: 45, contextWindow: 200000,
    startedMs: now - 900000.75, lastActivityMs: now - 750000.5,
    subagentActivityMs: [now - 3000, now - 1499.75],
  }
  const inputs = [parent, {
    id: 'one', provider: 'kimicode', project: 'other', branch: null, model: null,
    contextTokens: null, contextWindow: null, startedMs: now - 900000,
    lastActivityMs: now - 1499.75, subagentActivityMs: [],
  }]
  await publish({ installed: new Set(['claude', 'kimicode']), configs: [], inputs })
  await previewReport(async () => {
    expect(await collectLiveSessions(now)).toEqual(buildLiveSessions(inputs, now))
    expect(await collectLiveSessions(now + 600000)).toEqual({ windowSeconds: 600, sessions: [] })
  })
  indexLive(database(), { installed: new Set(), configs: [], inputs: [] })
  expect(readLive(database()).inputs).toEqual([])
  expect(database().prepare('SELECT count(*) n FROM report_live_agents').get()?.n).toBe(0)
})

it('keeps installed idle providers and selectable configs after refresh without rediscovering them', async () => {
  const providers = await getAllProviders()
  const discovery = providers.map(provider => vi.spyOn(provider, 'discoverSessions').mockResolvedValue([]))
  const options = ['work', 'personal'].map(label => ({ id: label, path: join(dir, label), label }))
  const file = (id: string) => join(dir, 'work', 'projects', 'demo', id + '.jsonl')
  mkdirSync(join(dir, 'work', 'projects', 'demo'), { recursive: true })
  writeFileSync(file('active'), JSON.stringify({ type: 'user', sessionId: 'active', cwd: '/demo', gitBranch: 'main' }) + '\n')
  const sources = options.map(option => ({
    provider: 'claude', path: option.path, project: 'demo', sourceKind: 'claude-config' as const,
    sourcePath: option.path, sourceLabel: option.label, sourceId: option.id,
  }))
  const live = await captureLive([...sources, { provider: 'codex', project: 'idle', path: '/idle' }])
  expect(live.inputs.map(input => input.id)).toEqual(['active'])
  await publish(live)
  rmSync(file('active'))
  writeFileSync(file('new'), JSON.stringify({ type: 'user', sessionId: 'new', cwd: '/another' }) + '\n')
  const logs = (files: string[]) => files.filter(path => path.startsWith(join(dir, 'work')))
  const reads = await opened(() => previewReport(async () => {
    expect(await finishConfigs(new Map(), 'personal')).toEqual({ selectedId: 'personal', options: [options[1], options[0]] })
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), {
      provider: 'all', optimize: false, timeline: false, pullRequests: false,
    })
    expect(payload.liveSessions?.sessions.map(session => session.id)).toEqual(['active'])
    expect(payload.claudeConfigs?.options).toEqual([options[1], options[0]])
    expect(payload.current.providerDetails.map(({ id, hasUsage }) => ({ id, hasUsage }))).toEqual([
      { id: 'claude', hasUsage: false }, { id: 'codex', hasUsage: false },
    ])
  }))
  expect(logs(reads)).toEqual([])
  for (const spy of discovery) expect(spy).not.toHaveBeenCalled()
  // The count sees the read that is made without the database.
  expect(logs(await opened(async () => expect((await collectLiveSessions()).sessions.map(session => session.id)).toEqual(['new'])))).toContain(file('new'))
})

it('indexes the same discovery pass that populated a completed refresh', async () => {
  Object.assign(process.env, await amp(dir))
  const providers = await getAllProviders()
  const discovery = providers.map(provider => {
    const spy = vi.spyOn(provider, 'discoverSessions')
    return provider.name === 'amp'
      ? spy.mockImplementation(createAmpProvider().discoverSessions)
      : spy.mockResolvedValue([])
  })
  const result = await refreshUsageDatabase()
  expect(result.calls).toBe(3)
  expect([...readLive(database()).installed]).toEqual(['amp'])
  // Once for the stamps of the files, once for the parse. A tool on the network has no files.
  for (const [i, spy] of discovery.entries()) expect(spy).toHaveBeenCalledTimes(providers[i]!.network ? 1 : 2)
})
