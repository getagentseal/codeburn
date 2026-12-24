import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, mkdir, writeFile, rm, utimes } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { outranks } from '../src/claude-copies.js'
import { parseAllSessions, clearSessionCache, withColdFirstPaintFloor } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { readCacheOnDisk } from './fixtures/session-cache-io.js'

// Claude Code copies a session's old messages into the new log when the session
// is resumed or forked. Each message is counted once, so one log has to own it.
// The owner must be the same whichever log is read first, and a copy whose
// usage was zeroed must never stand in for the one that holds the real figures.

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.now()

let tmpDir: string
let projectDir: string

beforeEach(async () => {
  clearSessionCache()
  clearLoadCacheMemo()
  tmpDir = await mkdtemp(join(tmpdir(), 'copied-owner-'))
  projectDir = join(tmpDir, 'projects', 'proj')
  await mkdir(projectDir, { recursive: true })
  process.env['CLAUDE_CONFIG_DIR'] = tmpDir
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(tmpDir, 'desktop-sessions')
})

afterEach(async () => {
  clearSessionCache()
  clearLoadCacheMemo()
  await rm(tmpDir, { recursive: true, force: true })
})

type Usage = { input: number; output: number; cacheRead?: number }
type Line = Record<string, unknown>

const at = (daysAgo: number, minute = 0): string => new Date(NOW - daysAgo * DAY_MS + minute * 60_000).toISOString()

function prompt(sessionId: string, timestamp: string, text: string, extra: Line = {}): Line {
  return { type: 'user', sessionId, timestamp, cwd: '/tmp/proj', message: { role: 'user', content: text }, ...extra }
}

function reply(sessionId: string, timestamp: string, id: string, usage: Usage, extra: Line = {}): Line {
  return {
    type: 'assistant',
    sessionId,
    timestamp,
    cwd: '/tmp/proj',
    uuid: `uuid-${id}`,
    message: {
      id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [],
      usage: { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cacheRead ?? 0 },
    },
    ...extra,
  }
}

async function writeLog(name: string, modifiedDaysAgo: number, lines: Line[]): Promise<string> {
  const path = join(projectDir, `${name}.jsonl`)
  await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  const mtime = new Date(NOW - modifiedDaysAgo * DAY_MS)
  await utimes(path, mtime, mtime)
  return path
}

async function growLog(name: string, lines: Line[]): Promise<void> {
  const path = join(projectDir, `${name}.jsonl`)
  await appendFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  const mtime = new Date(NOW)
  await utimes(path, mtime, mtime)
}

const ZERO: Usage = { input: 0, output: 0 }

// Three ways Claude Code leaves the same message in two logs. In each pair the
// original is old and the copy was modified yesterday, so a first paint reads
// the copy first.
async function writeFixture(): Promise<void> {
  // A fork: every copied line is renamed to the new session and marked
  // `forkedFrom`. One copied reply lost its usage.
  const forked = (id: string) => ({ forkedFrom: { sessionId: 'base-1', messageUuid: `uuid-${id}` } })
  await writeLog('base-1', 30, [
    prompt('base-1', at(30), 'build the parser'),
    reply('base-1', at(30, 1), 'msg_m1', { input: 1000, output: 200, cacheRead: 5000 }),
    reply('base-1', at(30, 2), 'msg_m2', { input: 1200, output: 300, cacheRead: 9000 }),
    prompt('base-1', at(30, 5), 'now add tests'),
    reply('base-1', at(30, 6), 'msg_m3', { input: 800, output: 100 }),
  ])
  await writeLog('fork-1', 1, [
    prompt('fork-1', at(30), 'build the parser', forked('p1')),
    reply('fork-1', at(30, 1), 'msg_m1', { input: 1000, output: 200, cacheRead: 5000 }, forked('msg_m1')),
    reply('fork-1', at(30, 2), 'msg_m2', ZERO, forked('msg_m2')),
    prompt('fork-1', at(30, 5), 'now add tests', forked('p2')),
    reply('fork-1', at(30, 6), 'msg_m3', { input: 800, output: 100 }, forked('msg_m3')),
    prompt('fork-1', at(1), 'continue in the fork'),
    reply('fork-1', at(1, 1), 'msg_m4', { input: 500, output: 50 }),
  ])

  // An old-style resume: copied lines keep the session id of the log they came
  // from. The copy's name sorts before the original's.
  await writeLog('zz-orig-2', 28, [
    prompt('zz-orig-2', at(28), 'draft the report'),
    reply('zz-orig-2', at(28, 1), 'msg_n1', { input: 700, output: 70 }),
    reply('zz-orig-2', at(28, 2), 'msg_n2', { input: 900, output: 90, cacheRead: 3000 }),
  ])
  await writeLog('aa-resume-2', 1, [
    prompt('zz-orig-2', at(28), 'draft the report'),
    reply('zz-orig-2', at(28, 1), 'msg_n1', { input: 700, output: 70 }),
    reply('zz-orig-2', at(28, 2), 'msg_n2', { input: 900, output: 90, cacheRead: 3000 }),
    prompt('aa-resume-2', at(1, 10), 'finish the report'),
    reply('aa-resume-2', at(1, 11), 'msg_n3', { input: 400, output: 40 }),
  ])

  // A copy that renames every line and leaves no mark. Its first dated line is
  // the moment of the copy, later than the original's start.
  await writeLog('orig-3', 29, [
    prompt('orig-3', at(29), 'review the design'),
    reply('orig-3', at(29, 1), 'msg_p1', { input: 600, output: 60 }),
    reply('orig-3', at(29, 2), 'msg_p2', { input: 650, output: 65, cacheRead: 2000 }),
  ])
  await writeLog('copy-3', 1, [
    { type: 'system', subtype: 'compact_boundary', sessionId: 'copy-3', timestamp: at(2), content: 'Conversation compacted' },
    prompt('copy-3', at(29), 'review the design'),
    reply('copy-3', at(29, 1), 'msg_p1', { input: 600, output: 60 }),
    reply('copy-3', at(29, 2), 'msg_p2', ZERO),
    prompt('copy-3', at(2, 1), 'apply the review'),
    reply('copy-3', at(2, 2), 'msg_p3', { input: 300, output: 30 }),
  ])
}

type Row = { session: string; calls: number; input: number; output: number; cacheRead: number; cost: number }

function rowsOf(projects: Awaited<ReturnType<typeof parseAllSessions>>): Row[] {
  return projects
    .flatMap(project => project.sessions)
    .map(session => ({
      session: session.sessionId,
      calls: session.apiCalls,
      input: session.totalInputTokens,
      output: session.totalOutputTokens,
      cacheRead: session.totalCacheReadTokens,
      cost: session.totalCostUSD,
    }))
    .sort((a, b) => a.session.localeCompare(b.session))
}

async function ownersOnDisk(): Promise<Record<string, string[]>> {
  const files = (await readCacheOnDisk()).providers['claude']?.files ?? {}
  return Object.fromEntries(Object.entries(files)
    .map(([path, file]): [string, string[]] => [
      path.slice(projectDir.length + 1),
      file.turns.flatMap(turn => turn.calls.map(call => call.deduplicationKey)).sort(),
    ])
    .sort(([a], [b]) => a.localeCompare(b)))
}

function useCache(name: string): void {
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, name)
  clearSessionCache()
  clearLoadCacheMemo()
}

function newProcess(): void {
  clearSessionCache()
  clearLoadCacheMemo()
}

async function freshParse(): Promise<{ rows: Row[]; owners: Record<string, string[]> }> {
  useCache('cache-fresh')
  return { rows: rowsOf(await parseAllSessions()), owners: await ownersOnDisk() }
}

const lastWeek = (): Date => new Date(NOW - 7 * DAY_MS)

// What each session must show: the original keeps its own replies with their
// real usage, the copy keeps only what it added.
const EXPECTED = [
  { session: 'aa-resume-2', calls: 1, input: 400, output: 40, cacheRead: 0 },
  { session: 'base-1', calls: 3, input: 3000, output: 600, cacheRead: 14000 },
  { session: 'copy-3', calls: 1, input: 300, output: 30, cacheRead: 0 },
  { session: 'fork-1', calls: 1, input: 500, output: 50, cacheRead: 0 },
  { session: 'orig-3', calls: 2, input: 1250, output: 125, cacheRead: 2000 },
  { session: 'zz-orig-2', calls: 2, input: 1600, output: 160, cacheRead: 3000 },
]

const EXPECTED_OWNERS = {
  'aa-resume-2.jsonl': ['msg_n3'],
  'base-1.jsonl': ['msg_m1', 'msg_m2', 'msg_m3'],
  'copy-3.jsonl': ['msg_p3'],
  'fork-1.jsonl': ['msg_m4'],
  'orig-3.jsonl': ['msg_p1', 'msg_p2'],
  'zz-orig-2.jsonl': ['msg_n1', 'msg_n2'],
}

const withoutCost = (rows: Row[]) => rows.map(({ cost: _cost, ...rest }) => rest)

describe('owner of a message that several Claude logs hold', () => {
  it('is the same when the recent logs are read first as when all are read at once', async () => {
    await writeFixture()

    useCache('cache-full')
    const full = rowsOf(await parseAllSessions())
    const fullOwners = await ownersOnDisk()

    // The desktop app's first paint: only recently modified logs, then the rest.
    useCache('cache-recent-first')
    const { deferredFiles } = await withColdFirstPaintFloor(lastWeek(), () => parseAllSessions())
    expect(deferredFiles).toBe(3)
    clearSessionCache()
    const recentFirst = rowsOf(await parseAllSessions())
    const recentFirstOwners = await ownersOnDisk()

    expect(withoutCost(full)).toEqual(EXPECTED)
    expect(fullOwners).toEqual(EXPECTED_OWNERS)
    expect(recentFirst).toEqual(full)
    expect(recentFirstOwners).toEqual(fullOwners)
    for (const row of full) expect(row.cost).toBeGreaterThan(0)
  })

  it('stays the same on a later run from the cache the first paint filled', async () => {
    await writeFixture()

    useCache('cache-recent-first')
    await withColdFirstPaintFloor(lastWeek(), () => parseAllSessions())
    clearSessionCache()
    await parseAllSessions()

    // A new process: everything comes from the saved cache.
    clearSessionCache()
    clearLoadCacheMemo()
    const warm = rowsOf(await parseAllSessions())

    useCache('cache-fresh')
    const fresh = rowsOf(await parseAllSessions())

    expect(withoutCost(warm)).toEqual(EXPECTED)
    expect(warm).toEqual(fresh)
  })

  it('counts a reply once with its real usage when only zeroed copies were read first', async () => {
    await writeFixture()

    useCache('cache-recent-first')
    const { result } = await withColdFirstPaintFloor(lastWeek(), () => parseAllSessions())
    const painted = rowsOf(result)
    // The first paint has only the copies, so they stand in for now.
    expect(painted.map(row => row.session)).toEqual(['aa-resume-2', 'copy-3', 'fork-1'])

    clearSessionCache()
    const filled = rowsOf(await parseAllSessions())
    const total = (rows: Row[], field: 'calls' | 'input' | 'output' | 'cacheRead') => rows.reduce((sum, row) => sum + row[field], 0)
    expect(total(filled, 'calls')).toBe(10)
    expect(total(filled, 'input')).toBe(7050)
    expect(total(filled, 'output')).toBe(1005)
    expect(total(filled, 'cacheRead')).toBe(19000)
  })

  it('gives the messages of a deleted log to a log that holds copies of them', async () => {
    await writeFixture()
    // A second copy of the same original, last used five days ago.
    await writeLog('copy-3b', 5, [
      { type: 'system', subtype: 'compact_boundary', sessionId: 'copy-3b', timestamp: at(5), content: 'Conversation compacted' },
      prompt('copy-3b', at(29), 'review the design'),
      reply('copy-3b', at(29, 1), 'msg_p1', { input: 600, output: 60 }),
      reply('copy-3b', at(29, 2), 'msg_p2', { input: 650, output: 65, cacheRead: 2000 }),
      prompt('copy-3b', at(5, 1), 'another take'),
      reply('copy-3b', at(5, 2), 'msg_p4', { input: 200, output: 20 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()

    await rm(join(projectDir, 'base-1.jsonl'))
    await rm(join(projectDir, 'orig-3.jsonl'))
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
    const row = (session: string) => withoutCost(warm).find(r => r.session === session)
    // The fork is all that is left of its original, zeroed reply included.
    expect(row('fork-1')).toEqual({ session: 'fork-1', calls: 4, input: 2300, output: 350, cacheRead: 5000 })
    // Of the two copies, the one that started first takes the replies, and it
    // holds the real figures of the one the other copy has zeroed.
    expect(row('copy-3b')).toEqual({ session: 'copy-3b', calls: 3, input: 1450, output: 145, cacheRead: 2000 })
    expect(row('copy-3')).toEqual({ session: 'copy-3', calls: 1, input: 300, output: 30, cacheRead: 0 })
  })

  it('gives them back when the copy is outside the range being read', async () => {
    await writeFixture()
    await writeLog('orig-5', 20, [
      prompt('orig-5', at(20), 'plan the release'),
      reply('orig-5', at(20, 1), 'msg_r1', { input: 100, output: 10 }),
    ])
    await writeLog('copy-5', 5, [
      prompt('orig-5', at(20), 'plan the release'),
      reply('orig-5', at(20, 1), 'msg_r1', { input: 100, output: 10 }),
      prompt('copy-5', at(5), 'ship it'),
      reply('copy-5', at(5, 1), 'msg_r2', { input: 150, output: 15 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()

    await rm(join(projectDir, 'orig-5.jsonl'))
    await rm(join(projectDir, 'base-1.jsonl'))
    newProcess()
    await parseAllSessions({ start: new Date(NOW - 2 * DAY_MS), end: new Date(NOW) })
    expect((await ownersOnDisk())['copy-5.jsonl']).toEqual(['msg_r1', 'msg_r2'])
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
    expect(warmOwners['copy-5.jsonl']).toEqual(['msg_r1', 'msg_r2'])
  })

  it('moves a message from a cached copy outside the range to an original found later', async () => {
    // Copies first: one last used five days ago, one a hundred days ago.
    await writeLog('copy-7', 5, [
      prompt('orig-7', at(12), 'sketch the api'),
      reply('orig-7', at(12, 1), 'msg_s1', ZERO),
      prompt('copy-7', at(5), 'refine it'),
      reply('copy-7', at(5, 1), 'msg_s2', { input: 250, output: 25 }),
    ])
    await writeLog('copy-8', 100, [
      prompt('orig-8', at(110), 'port the module'),
      reply('orig-8', at(110, 1), 'msg_t1', { input: 310, output: 31 }),
      prompt('copy-8', at(100), 'finish the port'),
      reply('copy-8', at(100, 1), 'msg_t2', { input: 320, output: 32 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()
    expect((await ownersOnDisk())['copy-7.jsonl']).toEqual(['msg_s1', 'msg_s2'])

    // The originals turn up, and the next read asks for the last two days only.
    await writeLog('orig-7', 12, [
      prompt('orig-7', at(12), 'sketch the api'),
      reply('orig-7', at(12, 1), 'msg_s1', { input: 240, output: 24 }),
    ])
    await writeLog('orig-8', 110, [
      prompt('orig-8', at(110), 'port the module'),
      reply('orig-8', at(110, 1), 'msg_t1', { input: 310, output: 31 }),
    ])
    const moved = {
      'copy-7.jsonl': ['msg_s2'],
      'copy-8.jsonl': ['msg_t2'],
      'orig-7.jsonl': ['msg_s1'],
      'orig-8.jsonl': ['msg_t1'],
    }
    newProcess()
    await parseAllSessions({ start: new Date(NOW - 2 * DAY_MS), end: new Date(NOW) })
    expect(await ownersOnDisk()).toEqual(moved)
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
    expect(warmOwners).toEqual(moved)
    expect(withoutCost(warm).find(r => r.session === 'orig-7')).toEqual({ session: 'orig-7', calls: 1, input: 240, output: 24, cacheRead: 0 })
  })

  it('counts a message once when a fork appears while its original is still growing', async () => {
    await writeLog('live-4', 1, [
      prompt('live-4', at(1), 'start the feature'),
      reply('live-4', at(1, 1), 'msg_q1', { input: 410, output: 41 }),
      reply('live-4', at(1, 2), 'msg_q2', { input: 420, output: 42 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()

    const forked = (id: string) => ({ forkedFrom: { sessionId: 'live-4', messageUuid: `uuid-${id}` } })
    await growLog('live-4', [
      prompt('live-4', at(0, -5), 'keep going'),
      reply('live-4', at(0, -4), 'msg_q3', { input: 430, output: 43 }),
    ])
    // The fork's name sorts first, so it is read before the original.
    await writeLog('a-fork-4', 0, [
      prompt('a-fork-4', at(1), 'start the feature', forked('p1')),
      reply('a-fork-4', at(1, 1), 'msg_q1', { input: 410, output: 41 }, forked('msg_q1')),
      reply('a-fork-4', at(1, 2), 'msg_q2', { input: 420, output: 42 }, forked('msg_q2')),
      prompt('a-fork-4', at(0, -3), 'try another way'),
      reply('a-fork-4', at(0, -2), 'msg_q4', { input: 440, output: 44 }),
    ])
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(withoutCost(warm)).toEqual([
      { session: 'a-fork-4', calls: 1, input: 440, output: 44, cacheRead: 0 },
      { session: 'live-4', calls: 3, input: 1260, output: 126, cacheRead: 0 },
    ])
    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
  })

  it('reads a growing copy again in full when its original turns up', async () => {
    await writeLog('zz-copy-6', 1, [
      prompt('aa-orig-6', at(3), 'tune the query'),
      reply('aa-orig-6', at(3, 1), 'msg_u1', ZERO),
      prompt('zz-copy-6', at(1), 'check the plan'),
      reply('zz-copy-6', at(1, 1), 'msg_u2', { input: 510, output: 51 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()

    await growLog('zz-copy-6', [
      prompt('zz-copy-6', at(0, -5), 'one more index'),
      reply('zz-copy-6', at(0, -4), 'msg_u3', { input: 520, output: 52 }),
    ])
    await writeLog('aa-orig-6', 3, [
      prompt('aa-orig-6', at(3), 'tune the query'),
      reply('aa-orig-6', at(3, 1), 'msg_u1', { input: 500, output: 50 }),
    ])
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(withoutCost(warm)).toEqual([
      { session: 'aa-orig-6', calls: 1, input: 500, output: 50, cacheRead: 0 },
      { session: 'zz-copy-6', calls: 2, input: 1030, output: 103, cacheRead: 0 },
    ])
    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
  })

  // A tool call without a name stops the parse of the whole log.
  const broken = (sessionId: string, timestamp: string): Line => {
    const line = reply(sessionId, timestamp, 'msg_broken', { input: 1, output: 1 })
    ;(line['message'] as Line)['content'] = [{ type: 'tool_use', id: 't1' }]
    return line
  }

  it('leaves a message where it was when the original that turns up cannot be parsed', async () => {
    await writeLog('zz-copy-11', 1, [
      prompt('aa-orig-11', at(3), 'sort the list'),
      reply('aa-orig-11', at(3, 1), 'msg_y1', { input: 910, output: 91 }),
      prompt('zz-copy-11', at(1), 'sort it again'),
      reply('zz-copy-11', at(1, 1), 'msg_y2', { input: 920, output: 92 }),
    ])
    useCache('cache-warm')
    const before = rowsOf(await parseAllSessions())
    await writeLog('aa-orig-11', 3, [
      prompt('aa-orig-11', at(3), 'sort the list'),
      reply('aa-orig-11', at(3, 1), 'msg_y1', { input: 910, output: 91 }),
      broken('aa-orig-11', at(3, 2)),
    ])
    for (let run = 0; run < 2; run++) {
      newProcess()
      expect(rowsOf(await parseAllSessions())).toEqual(before)
      expect((await ownersOnDisk())['zz-copy-11.jsonl']).toEqual(['msg_y1', 'msg_y2'])
    }
  })

  it('keeps the rest of a log that cannot be parsed again after its copied messages went to the original', async () => {
    await writeLog('zz-copy-12', 1, [
      prompt('aa-orig-12', at(3), 'name the files'),
      reply('aa-orig-12', at(3, 1), 'msg_z1', { input: 930, output: 93 }),
      prompt('zz-copy-12', at(1), 'rename one'),
      reply('zz-copy-12', at(1, 1), 'msg_z2', { input: 940, output: 94 }),
    ])
    useCache('cache-warm')
    await parseAllSessions()
    await growLog('zz-copy-12', [broken('zz-copy-12', at(0, -5))])
    await writeLog('aa-orig-12', 3, [
      prompt('aa-orig-12', at(3), 'name the files'),
      reply('aa-orig-12', at(3, 1), 'msg_z1', { input: 930, output: 93 }),
    ])
    for (let run = 0; run < 2; run++) {
      newProcess()
      expect(withoutCost(rowsOf(await parseAllSessions()))).toEqual([
        { session: 'aa-orig-12', calls: 1, input: 930, output: 93, cacheRead: 0 },
        { session: 'zz-copy-12', calls: 1, input: 940, output: 94, cacheRead: 0 },
      ])
    }
  })

  // At auto-compact Claude Code can write a message again with its counts at 0
  // and only the cache-write split filled in. Such a line is no copy that can
  // own the message: it is dropped before an owner is looked for.
  const emptyCopy = (sessionId: string, timestamp: string, id: string): Line => {
    const line = reply(sessionId, timestamp, id, ZERO)
    const message = line['message'] as { usage: Record<string, unknown> }
    message.usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 2000 } }
    return line
  }

  it('leaves a message with its log when a recent log holds only the empty auto-compact copy of it', async () => {
    await writeLog('orig-9', 30, [
      prompt('orig-9', at(30), 'load the data'),
      reply('orig-9', at(30, 1), 'msg_v1', { input: 710, output: 71, cacheRead: 4000 }),
      reply('orig-9', at(30, 2), 'msg_v2', { input: 720, output: 72 }),
    ])
    // One message comes back empty, the other with all counts at 0 and no split.
    await writeLog('copy-9', 1, [
      emptyCopy('copy-9', at(2), 'msg_v1'),
      reply('copy-9', at(2, 1), 'msg_v2', ZERO),
      prompt('copy-9', at(1), 'plot it'),
      reply('copy-9', at(1, 1), 'msg_v3', { input: 730, output: 73 }),
    ])
    const expected = [
      { session: 'copy-9', calls: 1, input: 730, output: 73, cacheRead: 0 },
      { session: 'orig-9', calls: 2, input: 1430, output: 143, cacheRead: 4000 },
    ]
    const fresh = await freshParse()
    expect(withoutCost(fresh.rows)).toEqual(expected)

    useCache('cache-recent-first')
    const { result, deferredFiles } = await withColdFirstPaintFloor(lastWeek(), () => parseAllSessions())
    expect(deferredFiles).toBe(1)
    // Alone, the copy without a split stands in for its message, the empty one does not.
    expect(withoutCost(rowsOf(result))).toEqual([{ session: 'copy-9', calls: 2, input: 730, output: 73, cacheRead: 0 }])
    newProcess()
    expect(rowsOf(await parseAllSessions())).toEqual(fresh.rows)
    expect(await ownersOnDisk()).toEqual(fresh.owners)

    // Without the original there is nothing to give to the log with the empty copy.
    await rm(join(projectDir, 'orig-9.jsonl'))
    newProcess()
    const left = rowsOf(await parseAllSessions())
    const leftOwners = await ownersOnDisk()
    const freshLeft = await (async () => { await rm(join(tmpDir, 'cache-fresh'), { recursive: true }); return freshParse() })()
    expect(leftOwners).toEqual({ 'copy-9.jsonl': ['msg_v2', 'msg_v3'] })
    expect(left).toEqual(freshLeft.rows)
    expect(leftOwners).toEqual(freshLeft.owners)
  })

  it('reads a log that grew by an empty auto-compact copy as a whole read does', async () => {
    await writeLog('orig-10', 4, [
      prompt('orig-10', at(4), 'fix the form'),
      reply('orig-10', at(4, 1), 'msg_x1', { input: 810, output: 81 }),
    ])
    // A new log without a dated line yet.
    await writeLog('a-next-10', 1, [{ type: 'summary', summary: 'Fix the form', leafUuid: 'uuid-msg_x1' }])
    useCache('cache-warm')
    await parseAllSessions()

    await growLog('a-next-10', [
      emptyCopy('a-next-10', at(0, -9), 'msg_x1'),
      prompt('a-next-10', at(4), 'fix the form'),
      reply('a-next-10', at(4, 1), 'msg_x1', { input: 810, output: 81 }),
      prompt('a-next-10', at(0, -5), 'now the button'),
      reply('a-next-10', at(0, -4), 'msg_x2', { input: 820, output: 82 }),
      emptyCopy('a-next-10', at(0, -3), 'msg_x2'),
    ])
    newProcess()
    const warm = rowsOf(await parseAllSessions())
    const warmOwners = await ownersOnDisk()
    const fresh = await freshParse()

    expect(withoutCost(warm)).toEqual([
      { session: 'a-next-10', calls: 1, input: 820, output: 82, cacheRead: 0 },
      { session: 'orig-10', calls: 1, input: 810, output: 81, cacheRead: 0 },
    ])
    expect(warm).toEqual(fresh.rows)
    expect(warmOwners).toEqual(fresh.owners)
  })

  it('sees a forked line as a copy when the line is too long for the plain line reader', async () => {
    const long = { message: { id: 'msg_w1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'w'.repeat(40_000) }], usage: { input_tokens: 610, output_tokens: 61 } } }
    const forked = (id: string) => ({ forkedFrom: { sessionId: 'orig-8', messageUuid: `uuid-${id}` } })
    await writeLog('orig-8', 3, [
      prompt('orig-8', at(3), 'write the report'),
      reply('orig-8', at(3, 1), 'msg_w1', { input: 610, output: 61 }, long),
    ])
    // Same tokens and same first line: only the fork mark tells the two apart,
    // and the fork's name sorts first.
    await writeLog('a-fork-8', 1, [
      prompt('a-fork-8', at(3), 'write the report', forked('p1')),
      reply('a-fork-8', at(3, 1), 'msg_w1', { input: 610, output: 61 }, { ...long, ...forked('msg_w1') }),
      prompt('a-fork-8', at(1), 'shorten it'),
      reply('a-fork-8', at(1, 1), 'msg_w2', { input: 620, output: 62 }),
    ])
    const expected = [
      { session: 'a-fork-8', calls: 1, input: 620, output: 62, cacheRead: 0 },
      { session: 'orig-8', calls: 1, input: 610, output: 61, cacheRead: 0 },
    ]
    const fresh = await freshParse()
    expect(withoutCost(fresh.rows)).toEqual(expected)

    useCache('cache-first-paint')
    const { deferredFiles } = await withColdFirstPaintFloor(new Date(NOW - 60 * 60 * 1000), () => parseAllSessions())
    expect(deferredFiles).toBe(1)
    newProcess()
    expect(withoutCost(rowsOf(await parseAllSessions()))).toEqual(expected)
    expect(await ownersOnDisk()).toEqual(fresh.owners)
  })
})

describe('the rule that picks the owner', () => {
  const claim = (over: Partial<Parameters<typeof outranks>[0]>) => ({ tokens: 100, copied: false, startedAt: '2026-01-02T00:00:00.000Z', path: '/logs/b.jsonl', ...over })

  it('prefers the log with the most tokens for the message', () => {
    expect(outranks(claim({ tokens: 101, copied: true }), claim({}))).toBe(true)
    expect(outranks(claim({ tokens: 0 }), claim({ copied: true }))).toBe(false)
  })

  it('then the log the line itself names', () => {
    expect(outranks(claim({ startedAt: '2026-03-01T00:00:00.000Z' }), claim({ copied: true }))).toBe(true)
    expect(outranks(claim({ copied: true, startedAt: '2025-01-01T00:00:00.000Z' }), claim({}))).toBe(false)
  })

  it('then the log that started first, and one with no dated line last', () => {
    expect(outranks(claim({ startedAt: '2026-01-01T00:00:00.000Z' }), claim({}))).toBe(true)
    expect(outranks(claim({ startedAt: undefined }), claim({}))).toBe(false)
  })

  it('then the smaller path, so two logs never both win', () => {
    const a = claim({ path: '/logs/a.jsonl' })
    const b = claim({})
    expect(outranks(a, b)).toBe(true)
    expect(outranks(b, a)).toBe(false)
  })
})
