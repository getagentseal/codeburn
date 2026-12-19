import { appendFileSync, mkdirSync, readFileSync, statSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'
import { jsonl as rows, write, type ServedFixture } from './fixtures/served/index.js'

// Tools whose reader keeps nothing outside its session cache entries, proven on each one's served fixture.
const TOOLS = [
  'amp', 'command-code', 'mux', 'omp', 'openclaude', 'pi', 'qwen', 'zerostack',
  'cline', 'cline-cli', 'codebuff', 'codewhale', 'droid', 'dsh', 'ibm-bob', 'open-design',
  'gemini', 'grok', 'kimi', 'kiro', 'lingtai-tui', 'mistral-vibe',
  'crush', 'forge', 'goose', 'kilo-code', 'opencode', 'openclaw', 'zcode', 'zed',
  'devin', 'hermes', 'warp',
  'kimicode', 'quickdesk',
  'cursor', 'cursor-agent', 'grokbot',
  'codex',
] as const

// No reader may start a process or reach the network during the test.
const reached = vi.hoisted(() => [] as string[])
vi.mock('child_process', async original => {
  const real = await original<typeof import('child_process')>()
  // Windows lists its WSL distros whenever Claude's folders are resolved; that probe belongs to no tool's reader.
  const isWslProbe = (program: unknown) => /(^|[\\/])wsl(\.exe)?$/i.test(String(program))
  const block = (name: string) => (...args: unknown[]) => {
    if (!isWslProbe(args[0])) reached.push(`${name} ${String(args[0])}`)
    const done = args.find(arg => typeof arg === 'function') as ((err: Error, out: string, err2: string) => void) | undefined
    queueMicrotask(() => done?.(new Error('no processes in tests'), '', ''))
  }
  // A blocked synchronous call fails the way a missing program does; one that returned nothing would break callers that read its output.
  const blockSync = (name: string) => (...args: unknown[]) => {
    if (!isWslProbe(args[0])) reached.push(`${name} ${String(args[0])}`)
    throw new Error('no processes in tests')
  }
  const blockSpawnSync = (...args: unknown[]) => {
    if (!isWslProbe(args[0])) reached.push(`spawnSync ${String(args[0])}`)
    return { status: null, signal: null, pid: 0, output: [null, Buffer.alloc(0), Buffer.alloc(0)], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: new Error('no processes in tests') }
  }
  return { ...real, execFile: block('execFile'), exec: block('exec'), spawn: block('spawn'), execFileSync: blockSync('execFileSync'), spawnSync: blockSpawnSync }
})
vi.mock('https', async original => {
  const real = await original<typeof import('https')>()
  const request = () => { reached.push('https'); throw new Error('no network in tests') }
  return { ...real, default: { ...real, request, get: request }, request, get: request }
})

// Loads of each tool's stored sessions, counted by the index file a load reads.
const indexReads = vi.hoisted(() => new Map<string, number>())
vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    readFile: (async (...args: Parameters<typeof fs.readFile>) => {
      const name = /^index\.(.+)\.[0-9a-f]{16}\.json$/.exec(basename(String(args[0])))?.[1]
      if (name) indexReads.set(name, (indexReads.get(name) ?? 0) + 1)
      return fs.readFile(...args)
    }) as typeof fs.readFile,
  }
})

const modules = import.meta.glob<ServedFixture>('./fixtures/served/*.ts', { eager: true, import: 'default' })
const fixtures: Record<string, ServedFixture> = Object.fromEntries(Object.entries(modules)
  .map(([file, fixture]) => [file.slice(file.lastIndexOf('/') + 1, -3), fixture]))

const file = archiveFixture()
const home = () => process.env['HOME']!
afterEach(() => {
  vi.useRealTimers()
  reached.length = 0
})

// A reader resolves its roots when its module loads, so each tool's modules load after its fixture's environment is set.
async function load(tool: string) {
  vi.resetModules()
  // Claude and the tool under test only: no other tool's reader runs.
  vi.doMock('../src/providers/index.js', async importOriginal => {
    const real = await importOriginal<typeof import('../src/providers/index.js')>()
    const list = [(await real.getProvider('claude'))!, (await real.getProvider(tool))!]
    return {
      ...real,
      getAllProviders: async () => list,
      getProvider: async (name: string) => list.find(provider => provider.name === name),
      discoverAllSessionsWithFailures: (filter?: string, providers = list) => real.discoverAllSessionsWithFailures(filter, providers),
      discoverAllSessions: (filter?: string, providers = list) => real.discoverAllSessions(filter, providers),
    }
  })
  return {
    ...await import('../src/archive/build.js'),
    ...await import('../src/archive/database.js'),
    ...await import('../src/archive/tool-status.js'),
    ...await import('../src/archive/status.js'),
    ...await import('../src/cursor-import.js'),
    ...await import('../src/shadow/memo.js'),
    ...await import('../src/archive/tools.js'),
    ...await import('../src/daily-cache.js'),
    ...await import('../src/models.js'),
    ...await import('../src/parser.js'),
    ...await import('../src/usage-aggregator.js'),
    ...await import('./helpers/menubar-equality.js'),
    ...await import('./helpers/tool-equality.js'),
  }
}
type Modules = Awaited<ReturnType<typeof load>>

/// Writes the tool's served fixture and returns the days its calls fall on, as the normal path reads them.
/// `range` is for a tool that reads only within a range asked for (a network report).
async function logs(tool: string, fixture = fixtures[tool]!, range?: { start: Date; end: Date }) {
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '1')
  vi.stubEnv('CODEBURN_CURSOR_SYNC', '0')
  for (const [name, value] of Object.entries(fixture(home()) ?? {})) vi.stubEnv(name, value)
  const m = await load(tool)
  const { clearSessionCache, parseAllSessions, toDateString } = m
  await m.loadPricing()
  clearSessionCache()
  const calls = (await parseAllSessions(range, tool)).flatMap(project => project.sessions)
    .flatMap(session => session.turns.flatMap(turn => turn.assistantCalls))
  const times = calls.map(call => Date.parse(call.timestamp)).filter(Number.isFinite).sort((a, b) => a - b)
  expect(times.length, `${tool} fixture produced no dated calls`).toBeGreaterThan(0)
  // The clock stands an hour after the last call, so today and the week hold the tool's calls.
  const now = times.at(-1)! + 3_600_000
  const dates = [...new Set(times.map(time => toDateString(new Date(time))))]
  const day = dates[0]!
  const days = [...new Set([day, dates.at(-1)!])]
  // A Claude log with tool calls on the same days, so the reads for all hold both tools and a read of the tool alone holds none of Claude's.
  const edit = { type: 'tool_use', id: 'claude-edit', name: 'Edit', input: { file_path: '/claude-only.ts' } }
  const grep = { type: 'tool_use', id: 'claude-grep', name: 'Grep', input: { pattern: 'x' } }
  writeFileSync(file(), jsonl(prompt('a', new Date(times[0]!).toISOString()), reply('a', 80, new Date(times[0]! + 1000).toISOString(), [edit]),
    prompt('b', new Date(times.at(-1)!).toISOString()), reply('b', 90, new Date(times.at(-1)! + 1000).toISOString(), [grep])))
  rmSync(process.env['CODEBURN_CACHE_DIR']!, { recursive: true, force: true })
  clearSessionCache()
  return { m, now, day, days }
}

/// The tool's stored sessions come from its own report first, as for every served tool.
async function build({ buildArchive, buildArchivedTools, buildMenubarPayloadForRange, statusRequest }: Modules, tool: string, now: number) {
  vi.useFakeTimers({ now, toFake: ['Date'] })
  try {
    expect((await buildArchive()).complete).toBe(true)
    const { periodInfo, opts } = statusRequest(['--provider', 'all'], 'lifetime')
    await buildMenubarPayloadForRange(periodInfo, opts)
    const built = (await buildArchivedTools()).find(result => result.name === tool)
    expect(built?.complete, `${tool} built`).toBe(true)
  } finally {
    vi.useRealTimers()
  }
}

/// One archive read of the status shape the menu bar asks for, at the fixture's clock.
async function archiveRead(m: Modules, provider: string, now: number) {
  const argv = ['--provider', provider, '--no-optimize', '--no-timeline']
  vi.useFakeTimers({ now, toFake: ['Date'] })
  try {
    const { periodInfo, opts } = m.statusRequest(argv, 'week')
    m.clearSessionCache()
    const result = await m.withArchiveRead(() => m.buildMenubarPayloadForRange(periodInfo, opts), m.turnless(argv))
    if ('reason' in result) throw new Error(result.reason)
    return result
  } finally { vi.useRealTimers() }
}

/// An answer's file checks as the answer child sends them to the server: as JSON.
const sent = <T extends { tails: Map<string, unknown> }>(answer: T): T =>
  ({ ...answer, tails: new Map(JSON.parse(JSON.stringify([...answer.tails]))) })

/// Every file and folder the fixture wrote, apart from the cache and Claude's logs; a folder can be a source too.
function fixturePaths(dir = home()): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (dir === home() && (entry.name === 'cache' || entry.name === 'logs')) return []
    return entry.isDirectory() ? [...fixturePaths(path), path] : entry.isFile() ? [path] : []
  })
}

for (const tool of TOOLS) {
  it(`${tool}: answers all 28 reads from the archive with equal payloads, and declines once a source changes`, async () => {
    const { m, now, day, days } = await logs(tool)
    const { equalToolPayloads } = m
    await build(m, tool, now)
    expect(m.ARCHIVED_TOOLS.has(tool)).toBe(true)
    let loads = 0
    const counted = async <T>(read: () => Promise<T>) => {
      indexReads.clear()
      try { return await read() } finally { loads += indexReads.get(tool) ?? 0 }
    }
    expect(await equalToolPayloads(tool, { day, days, now, aroundArchive: counted })).toBe(28)
    // The archive answered for the tool: no read loaded its own stored sessions.
    expect(loads).toBe(0)
    expect(reached).toEqual([])
    // A remembered answer holds, once sent across from the answer child, while nothing changes.
    const answers = [await archiveRead(m, tool, now), await archiveRead(m, 'all', now)].map(sent)
    expect(answers.map(answer => m.unchangedTails(answer))).toEqual([true, true])

    const later = new Date(now + 60_000)
    for (const path of fixturePaths()) utimesSync(path, later, later)
    expect(answers.map(answer => m.unchangedTails(answer))).toEqual([false, false])
    await expect(equalToolPayloads(tool, { day, days, now })).rejects.toThrow(/source-changed/)
  }, 240_000)

  it(`${tool}: reads equally from the archive once every log of the tool is gone`, async () => {
    const { m, now, day, days } = await logs(tool)
    await build(m, tool, now)
    // The fixture's folders move aside inside the test home, so the tool finds none of its logs; its settings stay.
    const aside = join(home(), 'aside')
    mkdirSync(aside)
    for (const entry of readdirSync(home())) if (!['cache', 'logs', 'aside'].includes(entry)) renameSync(join(home(), entry), join(aside, entry))
    const after = await load(tool)
    expect(await after.equalToolPayloads(tool, { day, days, now })).toBe(28)
  }, 240_000)
}

// The redactor takes the email out of the first prompt and the key out of the command, which changes how each reads:
// the prompt no longer names a debug task and the command no longer runs `rm`, so the edit after it is no retry.
const COMMAND = 'grep -----BEGIN PRIVATE KEY----- k.pem; rm k.pem; grep -----END PRIVATE KEY----- x'
const redactedKimicode: ServedFixture = home => {
  const root = join(home, 'kimicode')
  const dir = join(root, 'sessions', 'wd_proj_0123456789ab', 'session_r')
  const base = 1782900000000
  write(join(dir, 'state.json'), JSON.stringify({ createdAt: new Date(base).toISOString(), workDir: '/workspace/proj', agents: { main: { type: 'main', parentAgentId: null } } }))
  const tool = (name: string, args: object) => ({ type: 'context.append_loop_event', event: { type: 'tool.call', name, args } })
  const turn = (i: number, text: string, tools: object[]) => [
    { type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' }, time: base + i * 60000 },
    { type: 'llm.request', kind: 'loop', provider: 'p', model: 'kimi-k3', modelAlias: 'k3', turnStep: `${i}.1`, time: base + i * 60000 + 1000 },
    ...tools,
    { type: 'usage.record', model: 'k3', usage: { inputOther: 1000, output: 200, inputCacheRead: 0, inputCacheCreation: 0 }, usageScope: 'turn', time: base + i * 60000 + 2000 },
  ]
  write(join(dir, 'agents', 'main', 'wire.jsonl'), rows({ type: 'metadata', protocol_version: '1.4', created_at: base },
    ...turn(0, 'ask debug@x.io', []),
    ...turn(1, 'tidy the notes', [tool('Edit', { path: 'notes.md' }), tool('Bash', { command: COMMAND }), tool('Edit', { path: 'notes.md' })])))
  return { KIMI_CODE_HOME: root }
}

it('kimicode: reads a prompt and a command the redactor changed as they read before it, storing neither', async () => {
  const { m, now, day, days } = await logs('kimicode', redactedKimicode)
  m.clearSessionCache()
  const turns = (await m.parseAllSessions(undefined, 'kimicode')).flatMap(project => project.sessions).flatMap(session => session.turns)
  expect(turns.map(turn => [turn.category, turn.retries])).toEqual([['debugging', 0], ['coding', 1]])
  rmSync(process.env['CODEBURN_CACHE_DIR']!, { recursive: true, force: true })
  m.clearSessionCache()
  await build(m, 'kimicode', now)
  expect(await m.equalToolPayloads('kimicode', { day, days, now })).toBe(28)
  const stored = m.readSnapshot(m.archivePath(), db => m.storedToolCache(db, 'kimicode'), 0)
  if ('reason' in stored) throw new Error(stored.reason)
  const [file] = Object.values(stored.providers['kimicode']!.files)
  expect(JSON.stringify(file)).not.toMatch(/debug@x\.io|PRIVATE KEY/)
  expect(file!.turns[0]!.classifierSignals?.conversation).toBe('debugging')
  expect(file!.turns[1]!.calls[0]!.toolSequence![1]![0]!.readShaped).toBe(false)
}, 240_000)

// Paths, folders and keys are stored as logged, an email in them included: a read names projects and finds entries by them.
const EMAIL = 'alice@example.com'
const emailPaths: [string, string, ServedFixture][] = [
  ['qwen', 'a log folder', home => fixtures['qwen']!(join(home, EMAIL))],
  ['qwen', 'a cloud drive folder', home => fixtures['qwen']!(join(home, 'Library', 'CloudStorage', `GoogleDrive-${EMAIL}`, 'My Drive'))],
  ['pi', 'the session folder', home => {
    const env = fixtures['pi']!(home)
    const dir = join(home, '.pi', 'agent', 'sessions', '--Users-test-myproject--')
    for (const name of readdirSync(dir)) writeFileSync(join(dir, name), readFileSync(join(dir, name), 'utf8').replaceAll('/Users/test/myproject', `/Users/${EMAIL}/myproject`))
    return env
  }],
]
for (const [tool, where, fixture] of emailPaths) {
  it(`${tool}: reads equally when ${where} holds an email, and stores the path as logged`, async () => {
    const { m, now, day, days } = await logs(tool, fixture)
    await build(m, tool, now)
    expect(await m.equalToolPayloads(tool, { day, days, now })).toBe(28)
    const stored = m.readSnapshot(m.archivePath(), db => m.storedToolCache(db, tool), 0)
    if ('reason' in stored) throw new Error(stored.reason)
    expect(JSON.stringify(stored)).toContain(EMAIL)
  }, 240_000)
}

// A Cursor usage export replaces the local calls of these tools for the days it covers, decided when a read serves them.
function cursorExport(m: Modules, day: string) {
  const row = [`${day}T12:00:00.000Z`, '', '', 'Included', 'auto', 'No', 10, 100, 5000, 50, 5160, 'Included']
  return [m.CURSOR_CSV_HEADER.join(','), row.map(field => `"${field}"`).join(',')].join('\n') + '\n'
}

for (const tool of ['cursor', 'cursor-agent', 'grokbot'] as const) {
  it(`${tool}: a remembered answer drops once the Cursor import appears or changes, and reads equally with one`, async () => {
    const { m, now, day, days } = await logs(tool)
    await build(m, tool, now)
    const read = () => archiveRead(m, tool, now)
    const before = await read()
    expect(m.unchangedTails(before)).toBe(true)
    await m.importCursorCsvText(cursorExport(m, day), now)
    expect(m.unchangedTails(before)).toBe(false)
    await build(m, tool, now)
    const after = await read()
    expect(m.unchangedTails(after)).toBe(true)
    expect(await m.equalToolPayloads(tool, { day, days, now })).toBe(28)
    expect(reached).toEqual([])
    await m.importCursorCsvText(cursorExport(m, days.at(-1)!), now)
    expect(m.unchangedTails(after)).toBe(false)
    // So does one whose logs change, a database named by a virtual source path included.
    await build(m, tool, now)
    const later = await read()
    expect(m.unchangedTails(later)).toBe(true)
    const touched = new Date(now + 60_000)
    for (const path of fixturePaths()) utimesSync(path, touched, touched)
    expect(m.unchangedTails(later)).toBe(false)
  }, 240_000)
}

// A served tool's stored entries are held between reads like Claude's sums, and let go with them.
it('qwen: releasing the archive sums lets go of the held tool entries', async () => {
  const { m, now } = await logs('qwen')
  await build(m, 'qwen', now)
  await archiveRead(m, 'qwen', now)
  expect(m.archiveMemory().tools).toBe(1)
  m.releaseArchiveSums()
  expect(m.archiveMemory().tools).toBe(0)
}, 240_000)

// The gateway's report is a network fetch, made on every read the old way: the notebook stores none of it and
// its read runs the same fetch, so both answer from the same report.
const gatewayRows = [
  { day: '2026-04-14', model: 'anthropic/claude-sonnet-4.5', total_cost: 1.25, input_tokens: 40000, output_tokens: 3000, cached_input_tokens: 1000, request_count: 12 },
  { day: '2026-04-15', model: 'openai/gpt-5', total_cost: 0.5, input_tokens: 9000, output_tokens: 800, request_count: 3 },
  { day: '2026-04-15', model: 'anthropic/claude-sonnet-4.5', total_cost: 2, input_tokens: 70000, output_tokens: 4000, request_count: 1 },
]

/// The gateway's report served by a stubbed fetch (no network), its key a fixture value, and an archive built.
async function gateway() {
  const report = { status: 200, fetched: 0 }
  vi.stubGlobal('fetch', async (url: string) => {
    report.fetched++
    const query = new URL(url).searchParams
    const results = gatewayRows.filter(row => row.day >= query.get('start_date')! && row.day <= query.get('end_date')!)
    return new Response(report.status === 200 ? JSON.stringify({ results }) : 'busy', { status: report.status })
  })
  const { m, now, day, days } = await logs('vercel-gateway', () => ({ AI_GATEWAY_API_KEY: 'fixture-gateway-key' }),
    { start: new Date('2026-04-01T00:00:00Z'), end: new Date('2026-04-30T00:00:00Z') })
  vi.useFakeTimers({ now, toFake: ['Date'] })
  try {
    expect((await m.buildArchive()).complete).toBe(true)
    const { periodInfo, opts } = m.statusRequest(['--provider', 'all'], 'lifetime')
    await m.buildMenubarPayloadForRange(periodInfo, opts)
    await m.buildArchivedTools()
  } finally { vi.useRealTimers() }
  return { m, now, day, days, report }
}

it('vercel-gateway: a notebook read fetches the report as the old way does and answers equally, storing none of it', async () => {
  try {
    const { m, now, day, days, report } = await gateway()
    expect(m.readsArchive('vercel-gateway')).toBe(true)
    let live = 0
    // With no parse memo from the old read before it, as in a fresh process.
    const counted = async <T>(read: () => Promise<T>) => {
      m.clearSessionCache()
      const before = report.fetched
      try { return await read() } finally { if (report.fetched > before) live++ }
    }
    expect(await m.equalToolPayloads('vercel-gateway', { day, days, now, aroundArchive: counted })).toBe(28)
    // Each notebook read fetched the report itself.
    expect(live).toBe(28)
    expect(m.readSnapshot(m.archivePath(), db => db.prepare(`SELECT count(*) AS n FROM sources WHERE provider='vercel-gateway'`).get()!.n, 0)).toBe(0)
  } finally { vi.unstubAllGlobals() }
}, 240_000)

// The old way saves the rows and the retry count of each fetch, and after three failed fetches in a day serves the
// saved rows as complete. The notebook read takes a live tool from the old way's read, so both save the same.
it('vercel-gateway: failed fetches answer as the old way does, saved rows and retry count included', async () => {
  try {
    const { m, now, day, days, report } = await gateway()
    report.status = 503
    expect(await m.equalToolPayloads('vercel-gateway', { day, days, now })).toBe(28)
  } finally { vi.unstubAllGlobals() }
}, 240_000)

// A session read again after it grew replaces its stored copy: one live copy per entry, so a step decodes one copy
// and the frame file holds, once compacted, what a fresh archive of the grown session holds.
it('qwen: a session that grows six times keeps one live copy of its entry, so disk and each step stay flat', async () => {
  const { m, now, day, days } = await logs('qwen')
  const { compactArchive } = await import('../src/archive/compact.js')
  const { frameGeneration, framePath } = await import('../src/archive/frame-file.js')
  const log = join(process.env['QWEN_DATA_DIR']!, '-tmp-demo', 'chats', 's2.jsonl')
  const frames = () => m.readSnapshot(m.archivePath(), db => db.prepare(`SELECT f.superseded, count(*) AS n, sum(f.file_bytes) AS bytes
    FROM frames f JOIN sources s ON s.id=f.source_id WHERE s.path LIKE '%:entry:%s2.jsonl' GROUP BY f.superseded ORDER BY f.superseded`).all()
    .map(row => ({ superseded: Number(row.superseded), n: Number(row.n), bytes: Number(row.bytes) })), 0)
  const disk = () => statSync(framePath(m.archivePath(), m.readSnapshot(m.archivePath(), frameGeneration, 0))).size
  await build(m, 'qwen', now)
  const steps: number[] = []
  for (let i = 0; i < 6; i++) {
    const at = (minute: number) => new Date(Date.parse('2026-04-15T13:10:00.000Z') + (i * 2 + minute) * 60_000).toISOString()
    appendFileSync(log, rows(
      { uuid: `gu${i}`, sessionId: 's2', timestamp: at(0), type: 'user', message: { role: 'user', parts: [{ text: `grow ${i}` }] } },
      { uuid: `ga${i}`, sessionId: 's2', timestamp: at(1), type: 'assistant', model: 'qwen3-coder-flash', message: { role: 'model', parts: [{ text: 'done' }] },
        usageMetadata: { promptTokenCount: 1000 + i, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 1050 + i, cachedContentTokenCount: 0 } }))
    m.clearSessionCache()
    const started = performance.now()
    await build(m, 'qwen', now)
    steps.push(performance.now() - started)
    const [active, ...retired] = frames()
    // The step reads the one live copy; every older copy is retired and holds nothing a read needs.
    expect(active).toMatchObject({ superseded: 0, n: 1 })
    expect(retired).toEqual([expect.objectContaining({ superseded: 3, n: i + 1 })])
  }
  expect(await m.equalToolPayloads('qwen', { day, days, now })).toBe(28)
  expect(compactArchive(m.archivePath(), { minReclaimBytes: 0 })?.framesKept).toBe(0)
  const [kept] = frames()
  expect(frames()).toEqual([kept])
  const grown = disk()
  // A fresh archive of the grown session: the entry's copy is the same size, and the whole file
  // differs only by the session's calls, stored as seven small frames instead of one.
  rmSync(join(m.archivePath(), '..'), { recursive: true, force: true })
  await build(m, 'qwen', now)
  compactArchive(m.archivePath(), { minReclaimBytes: 0 })
  expect(kept!.bytes).toBeLessThanOrEqual(frames()[0]!.bytes * 1.05)
  expect(grown).toBeLessThan(disk() * 2)
  // The last step costs about what the first did: six more copies would not be decoded.
  expect(steps.at(-1)!).toBeLessThan(steps[0]! * 3 + 1000)
}, 240_000)

it('steps only the tools in the set that have logs or stored sources, so a tool never used costs a step nothing', async () => {
  const m = await load('amp')
  await m.loadPricing()
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  expect((await m.buildArchive()).complete).toBe(true)
  const { periodInfo, opts } = m.statusRequest(['--provider', 'all'], 'lifetime')
  await m.buildMenubarPayloadForRange(periodInfo, opts)
  expect((await m.buildArchivedTools()).map(result => result.name)).toEqual([])
  for (const [name, value] of Object.entries(fixtures['amp']!(home()) ?? {})) vi.stubEnv(name, value)
  const after = await load('amp')
  after.clearSessionCache()
  await after.buildMenubarPayloadForRange(periodInfo, opts)
  expect((await after.buildArchivedTools()).map(result => result.name)).toEqual(['amp'])
}, 240_000)
