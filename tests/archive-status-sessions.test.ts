import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { settledSumsBuilt } from '../src/archive/status.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { parseAllSessions, settledSlicesBuilt, withArchiveRead } from '../src/parser.js'
import { buildMenubarPayloadForRange, sessionDayRowsBuilt, sessionRowsBuilt, settledPartialsBuilt } from '../src/usage-aggregator.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const periods = ['today', 'week', '30days', 'month', 'all'] as const
const options = { provider: 'claude', optimize: false, timeline: false, pullRequests: false }

function at(daysAgo: number, hour: number, minute = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, minute, 0, 0)
  return date.toISOString()
}

function rounded(value: unknown): unknown {
  if (typeof value === 'number') return Number.isInteger(value) ? value : Number(value.toPrecision(12))
  if (Array.isArray(value)) return value.map(rounded)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generated' && key !== 'liveSessions')
      .map(([key, inner]) => [key, rounded(inner)]))
  }
  return value
}

async function payloads(period: typeof periods[number]) {
  const info = getDateRange(period)
  const expected = await buildMenubarPayloadForRange(info, options)
  const actual = await withArchiveRead(() => buildMenubarPayloadForRange(info, options), true)
  if ('reason' in actual) throw new Error(actual.reason)
  return { expected: rounded(expected), actual: rounded(actual.value) }
}

function sessions() {
  const home = process.env.HOME!
  const app = join(home, 'work', 'app')
  const other = join(home, 'work', 'other')
  for (const dir of [join(app, 'sub'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  const edit = (id: string, path: string) => ({ type: 'tool_use', name: 'Edit', id, input: { file_path: join(app, path), old_string: 'a', new_string: 'b' } })
  const line = (entry: Record<string, unknown>, cwd = app) => ({ ...entry, cwd })
  const said = (uuid: string, text: string, time: string, cwd = app) => line({ ...prompt(uuid, time), message: { role: 'user', content: text } }, cwd)
  const parent = file()
  writeFileSync(parent, jsonl(
    said('a', 'start the work', at(40, 10)), line(reply('a1', 10, at(40, 10, 1), [edit('e1', 'one.ts')])),
    said('b', 'go on', at(8, 23, 50)), line(reply('b1', 10, at(8, 23, 55), [edit('e2', 'one.ts')])),
    line(reply('b2', 30, at(7, 0, 10), [edit('e3', 'two.ts')])),
    said('c', "that's wrong file", at(3, 9), join(app, 'sub')), line(reply('c1', 20, at(3, 9, 1), [edit('e4', 'sub/three.ts')]), join(app, 'sub')),
    said('d', 'over there', at(2, 9), other), line(reply('d1', 40, at(2, 9, 1)), other),
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/7', timestamp: at(2, 9, 2) },
    said('e', 'still broken', at(0, 0, 5)), line(reply('e1', 7, at(0, 0, 6), [edit('e5', 'one.ts')])),
  ))
  writeFileSync(file('second'), jsonl(
    said('a', 'start the work', at(40, 10)), line(reply('a1', 10, at(40, 10, 1), [edit('e1', 'one.ts')])),
    said('f', 'resume', at(1, 15)), line(reply('f1', 25, at(1, 15, 1), [edit('e6', 'four.ts')])),
  ))
  const agent = join(dirname(parent), 'first', 'subagents', 'agent-abc.jsonl')
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, jsonl(
    { ...said('g', 'look around', at(1, 16)), isSidechain: true, agentId: 'abc' },
    { ...line(reply('g1', 15, at(1, 16, 1))), isSidechain: true, agentId: 'abc' },
  ))
  writeFileSync(file('third'), jsonl(
    said('t1', 'begin', at(5, 10)), line(reply('t1r', 12, at(5, 10, 1), [edit('t1e', 'five.ts')])),
    said('t2', 'you missed the test', at(4, 11)), line(reply('t2r', 14, at(4, 11, 1), [edit('t2e', 'five.ts')])),
    said('t3', 'not what I meant', at(4, 12)), line(reply('t3r', 9, at(4, 12, 1))),
    said('t4', 'elsewhere', at(4, 12, 30), other), line(reply('t4r', 11, at(4, 12, 31)), other),
    said('t5', 'back in sub', at(4, 12, 40), join(app, 'sub')), line(reply('t5r', 13, at(4, 12, 41)), join(app, 'sub')),
  ))
  writeFileSync(file('fourth'), jsonl(
    said('n1', 'late question', at(1, 23, 58)), line(reply('n1r', 21, at(0, 0, 2), [edit('n1e', 'six.ts')]), join(app, 'sub')),
  ))
  writeFileSync(file('fifth'), jsonl(
    said('v1', 'first here', at(12, 10), other), line(reply('v1r', 8, at(12, 10, 1)), other),
    said('v2', 'into app', at(10, 10)), line(reply('v2r', 9, at(10, 10, 1))),
    said('v3', 'into sub', at(3, 10), join(app, 'sub')), line(reply('v3r', 10, at(3, 10, 1)), join(app, 'sub')),
  ))
  const yesterday = new Date(at(1, 17))
  for (const path of [file('second'), agent]) utimesSync(path, yesterday, yesterday)
  utimesSync(file('third'), new Date(at(4, 13)), new Date(at(4, 13)))
  utimesSync(file('fifth'), new Date(at(3, 11)), new Date(at(3, 11)))
}

it('builds every menu period from day facts exactly like the session path', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  for (const period of periods) {
    const { expected, actual } = await payloads(period)
    expect(actual, period).toEqual(expected)
  }
})

it('recomputes only the sources a step touched today and keeps settled sums per period', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  const week = getDateRange('week')
  const read = async () => {
    const result = await withArchiveRead(() => buildMenubarPayloadForRange(week, options), true)
    if ('reason' in result) throw new Error(result.reason)
    return result.value
  }
  const before = settledSumsBuilt()
  const first = await read()
  const built = settledSumsBuilt()
  expect(built, 'the week and its today slice each start their sums').toBe(before + 2)
  await read()
  expect(settledSumsBuilt(), 'a repeated read keeps the settled sums').toBe(built)

  appendFileSync(file(), jsonl({ ...reply('h1', 90, new Date().toISOString()), cwd: join(process.env.HOME!, 'work', 'app') }))
  const tail = await read()
  expect(settledSumsBuilt(), 'a tail read today keeps the settled sums').toBe(built)
  expect(tail.current.calls).toBe(first.current.calls + 1)

  await buildArchive()
  const stepped = await read()
  expect(settledSumsBuilt(), 'a step that touched only today keeps the settled sums').toBe(built)
  expect(rounded(stepped)).toEqual(rounded(await buildMenubarPayloadForRange(week, options)))
})

it('keeps the session slices of settled sources between reads and builds them again only when a source changes', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  const week = getDateRange('week')
  const read = async (turnless: boolean) => {
    const result = await withArchiveRead(() => buildMenubarPayloadForRange(week, options), turnless)
    if ('reason' in result) throw new Error(result.reason)
    return result.value
  }
  for (const turnless of [true, false]) {
    const before = settledSlicesBuilt()
    await read(turnless)
    const built = settledSlicesBuilt()
    expect(built, 'the first read builds the settled slices').toBeGreaterThan(before)
    await read(turnless)
    expect(settledSlicesBuilt(), 'a repeated read reuses them').toBe(built)
  }
  appendFileSync(file('third'), jsonl({ ...reply('t9', 40, new Date().toISOString()), cwd: join(process.env.HOME!, 'work', 'app') }))
  await buildArchive()
  const built = settledSlicesBuilt()
  const stepped = await read(true)
  expect(settledSlicesBuilt(), 'a source a step touched today is no longer settled').toBe(built)
  expect(rounded(stepped)).toEqual(rounded(await buildMenubarPayloadForRange(week, options)))
})

it('keeps the day rows of a settled session whose turns are read between reads', async () => {
  await loadPricing()
  const app = join(process.env.HOME!, 'work', 'app')
  mkdirSync(app, { recursive: true })
  writeFileSync(file('linked'), jsonl(
    { ...prompt('p', at(3, 9)), cwd: app }, { ...reply('p1', 30, at(3, 9, 1)), cwd: app },
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/9', timestamp: at(3, 9, 2) },
    { ...prompt('q', at(2, 23, 58)), cwd: app }, { ...reply('q1', 20, at(3, 0, 1)), cwd: app },
  ))
  utimesSync(file('linked'), new Date(at(2, 10)), new Date(at(2, 10)))
  expect((await buildArchive()).complete).toBe(true)
  const week = getDateRange('week')
  const all = { ...options, provider: 'all' }
  const read = async () => {
    const result = await withArchiveRead(() => buildMenubarPayloadForRange(week, all), true)
    if ('reason' in result) throw new Error(result.reason)
    return result.value
  }
  const before = sessionDayRowsBuilt()
  const first = await read()
  const built = sessionDayRowsBuilt()
  expect(built, 'the first read slices the session').toBeGreaterThan(before)
  // The prompt day of the turn across midnight holds only that turn's residue, so
  // the daily cache re-derives the settle window on every read: the second read
  // places that window's rows once, and from then on a read builds none.
  const second = await read()
  const settled = sessionDayRowsBuilt()
  expect(settled - built, 'the second read places the re-derived window once').toBeLessThanOrEqual(1)
  const again = await read()
  expect(sessionDayRowsBuilt(), 'a repeated read keeps its rows').toBe(settled)
  expect(rounded(second)).toEqual(rounded(first))
  expect(rounded(again)).toEqual(rounded(first))
  expect(rounded(again)).toEqual(rounded(await buildMenubarPayloadForRange(week, all)))
})

it('sums the settled half of a period once and adds only the rest on later reads', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  for (const period of ['week', 'month', 'all'] as const) {
    const range = getDateRange(period)
    for (const provider of ['all', 'claude']) {
      const request = { ...options, provider }
      const read = async () => {
        const result = await withArchiveRead(() => buildMenubarPayloadForRange(range, request), true)
        if ('reason' in result) throw new Error(result.reason)
        return result.value
      }
      const before = settledPartialsBuilt()
      await read()
      const built = settledPartialsBuilt()
      // Here every session is Claude's, so the Claude tab sums the same settled half as the all tab.
      if (provider === 'all') expect(built, `${period}: the first read sums the settled half`).toBeGreaterThan(before)
      else expect(built, `${period}: the Claude tab reuses the same half`).toBe(before)
      const again = await read()
      expect(settledPartialsBuilt(), `${period} ${provider}: a repeated read keeps it`).toBe(built)
      expect(rounded(again), `${period} ${provider}`).toEqual(rounded(await buildMenubarPayloadForRange(range, request)))
    }
  }
})

it('keeps the ranked rows of settled sessions and folds them with PR attribution on', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  const range = getDateRange('month')
  const request = { ...options, provider: 'all', pullRequests: true }
  const read = async () => {
    const result = await withArchiveRead(() => buildMenubarPayloadForRange(range, request), true)
    if ('reason' in result) throw new Error(result.reason)
    return result.value
  }
  const start = sessionRowsBuilt()
  await read()
  const first = sessionRowsBuilt() - start
  const again = await read()
  // Only the hot sessions (touched today) and merged split sessions are rowed again.
  expect(sessionRowsBuilt() - start - first, 'a repeated read keeps the settled rows').toBeLessThan(first)
  expect(rounded(again)).toEqual(rounded(await buildMenubarPayloadForRange(range, request)))
})

it('reads a subagent sidecar written after a read that found none', async () => {
  await loadPricing()
  sessions()
  expect((await buildArchive()).complete).toBe(true)
  const agent = join(dirname(file()), 'first', 'subagents', 'agent-abc.jsonl')
  const typeOf = async () => {
    const result = await withArchiveRead(() => parseAllSessions(getDateRange('week').range, 'claude'), true)
    if ('reason' in result) throw new Error(result.reason)
    return result.value.flatMap(p => p.sessions).find(s => s.agentId === 'abc')?.agentType
  }
  expect(await typeOf()).toBeUndefined()
  expect(await typeOf()).toBeUndefined()
  writeFileSync(agent.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'Explore' }))
  expect(await typeOf()).toBe('Explore')
})

it('never answers from the sums of another archive whose log had the same cursor', async () => {
  await loadPricing()
  const log = (output: number) => {
    const cwd = join(process.env.HOME!, 'work', 'app')
    return jsonl({ ...prompt('a', at(3, 10)), cwd }, { ...reply('a1', output, at(3, 10, 1)), cwd })
  }
  const touched = new Date(at(3, 11))
  writeFileSync(file(), log(10))
  utimesSync(file(), touched, touched)
  expect((await buildArchive()).complete).toBe(true)
  const week = getDateRange('week')
  const read = async () => {
    const result = await withArchiveRead(() => buildMenubarPayloadForRange(week, options), true)
    if ('reason' in result) throw new Error(result.reason)
    return result.value
  }
  await read()
  // A second home whose log keeps the first one's inode, size and time with other
  // content, as on Linux, where a new file takes the inode a deleted one freed.
  const home = mkdtempSync(join(tmpdir(), 'codeburn-archive-'))
  const moved = join(home, 'logs', 'projects', 'sample', 'first.jsonl')
  mkdirSync(dirname(moved), { recursive: true })
  renameSync(file(), moved)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'logs'))
  try {
    writeFileSync(moved, log(20))
    utimesSync(moved, touched, touched)
    expect((await buildArchive()).complete).toBe(true)
    const expected = await buildMenubarPayloadForRange(week, options)
    expect(expected.current.outputTokens).toBe(20)
    expect(rounded(await read())).toEqual(rounded(expected))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
