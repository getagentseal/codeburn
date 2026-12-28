import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HistoryState } from '../src/held-history.js'
import { rangeOf } from '../src/history-reader.js'
import { ReadingMeter } from '../src/reading-meter.js'
import { getDateRange } from '../src/cli-date.js'

const DAY = 86_400_000

describe('how much is read', () => {
  it('counts the bytes of every tool, each up to its own end', () => {
    const meter = new ReadingMeter()
    expect(meter.bytes).toEqual({ done: 0, total: 0 })
    meter.hear({ kind: 'providers', providers: ['claude', 'codex', 'cursor'], bytes: { codex: 100, cursor: 50 } })
    meter.hear({ kind: 'tick', provider: 'claude', done: 0, total: 9, bytes: { done: 0, total: 850 } })
    expect(meter.bytes).toEqual({ done: 0, total: 1000 })
    meter.hear({ kind: 'tick', provider: 'claude', done: 3, total: 9, bytes: { done: 200, total: 850 } })
    meter.hear({ kind: 'provider', provider: 'cursor', state: 'start' })
    expect(meter.bytes).toEqual({ done: 200, total: 1000 })
    meter.hear({ kind: 'provider', provider: 'cursor', state: 'done' })
    meter.hear({ kind: 'keepalive' })
    expect(meter.bytes).toEqual({ done: 250, total: 1000 })
    // The next part begins anew.
    meter.hear({ kind: 'providers', providers: ['claude'] })
    expect(meter.bytes).toEqual({ done: 0, total: 0 })
  })

  it('knows which tool it is on, and whether another process reads', () => {
    const meter = new ReadingMeter()
    meter.hear({ kind: 'providers', providers: [], bytes: { all: 9 }, isElsewhere: true })
    meter.hear({ kind: 'provider', provider: 'codex', state: 'start' })
    meter.hear({ kind: 'tick', provider: 'all', done: 0, total: 0, bytes: { done: 4, total: 9 } })
    expect(meter.reading).toEqual({ done: 4, total: 9, tool: 'codex', isElsewhere: true })
    meter.hear({ kind: 'providers', providers: ['codex'], bytes: { codex: 9 } })
    expect(meter.reading).toEqual({ done: 0, total: 9 })
    meter.hear({ kind: 'provider', provider: 'codex', state: 'start' })
    expect(meter.reading.tool).toBe('codex')
    meter.hear({ kind: 'provider', provider: 'codex', state: 'done' })
    expect(meter.reading).toEqual({ done: 9, total: 9 })
  })

  it('starts with a part that holds the last 30 days and all of this month', () => {
    const { start } = rangeOf('month')
    for (const period of ['today', 'week', '30days', 'month'] as const) expect(start <= getDateRange(period).range.start, period).toBe(true)
    expect(start < rangeOf('week').start).toBe(true)
    expect(rangeOf('all').start < start && rangeOf('lifetime').start < rangeOf('all').start).toBe(true)
  })
})

describe('serve that holds the history', () => {
  let home: string
  let child: ChildProcess
  let states: HistoryState[]
  let first: Record<string, unknown> | null
  let lastId = 0
  const answers = new Map<number, (answer: { ok: boolean; output: string; error?: string }) => void>()

  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'history-')); states = []; first = null })
  afterEach(async () => { child?.kill('SIGKILL'); await rm(home, { recursive: true, force: true }) })

  const file = (name: string): string => join(home, '.claude', 'projects', 'proj', `${name}.jsonl`)
  const line = (id: string, at: Date, text = ''): string => `${JSON.stringify({
    type: 'assistant', sessionId: id.split(':')[0], timestamp: at.toISOString(), cwd: '/tmp/proj',
    message: { id: `msg-${id}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: text ? [{ type: 'text', text }] : [], usage: { input_tokens: 100, output_tokens: 50 } },
  })}\n`
  async function session(name: string, daysAgo: number, text?: string): Promise<void> {
    const at = new Date(Date.now() - daysAgo * DAY)
    await mkdir(dirname(file(name)), { recursive: true })
    await writeFile(file(name), line(name, at, text))
    await utimes(file(name), at, at)
  }

  function start(): void {
    child = spawn(process.execPath, ['--import', 'tsx', join(__dirname, '..', 'src', 'cli.ts'), 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_CACHE_DIR: join(home, 'cache'),
        CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop-sessions'), CODEBURN_SERVE_HOLD: '1',
      },
    })
    createInterface({ input: child.stdout! }).on('line', text => {
      const message = JSON.parse(text)
      first ??= message
      if (message.history) states.push(message.history)
      else if (message.ok !== undefined) answers.get(message.id)?.(message)
    })
  }
  const ask = (...args: string[]): Promise<{ ok: boolean; output: string; error?: string }> => new Promise(resolve => {
    answers.set(++lastId, resolve)
    child.stdin!.write(`${JSON.stringify({ id: lastId, args })}\n`)
  })
  const payload = async (period: string, ...more: string[]) => JSON.parse((await ask('status', '--format', 'menubar-json', '--period', period, '--overview', '--no-timeline', '--no-optimize', ...more)).output)
  const until = async (isSo: () => boolean): Promise<void> => { while (!isSo()) await new Promise(resolve => setTimeout(resolve, 20)) }
  const LONG_AGO = getDateRange('lifetime').range.start.getTime()

  it('answers the last 30 days first and everything in the end, without missing a call', async () => {
    await session('new', 0)
    await session('older', 20)
    await session('oldest', 300)
    start()
    const month = await payload('30days')
    // Whoever asks knows from the first word on that this one holds its history.
    expect(first).toMatchObject({ history: { from: null, isFirstTime: true } })
    expect(states.some(state => state.isAfterUpdate)).toBe(false)
    expect(month.current.calls).toBe(2)
    expect(states.find(state => state.from !== null)).toMatchObject({ from: rangeOf('month').start.getTime(), isFirstTime: true })
    // Whole in itself, even before the older days are there.
    expect(month.hydration === undefined || month.hydration.wholePeriod).toBe(true)

    await until(() => states.at(-1)!.from === LONG_AGO && !states.at(-1)!.isFirstTime)
    const all = await payload('lifetime')
    expect(all.current.calls).toBe(3)
    expect(all.hydration).toBeUndefined()
    expect((await payload('lifetime', '--provider', 'codex')).current.calls).toBe(0)
    expect(JSON.parse((await ask('sessions', '--format', 'json', '--period', 'week')).output)).toHaveLength(1)
    expect(states.map(state => state.version)).toEqual([...states.map(state => state.version)].sort((a, b) => a - b))
  }, 60_000)

  it('knows an update from a first start, until everything is read', async () => {
    await session('new', 0)
    await mkdir(join(home, 'cache', 'session-cache.v10'), { recursive: true })
    start()
    await payload('today')
    expect(first).toMatchObject({ history: { isFirstTime: true, isAfterUpdate: true } })
    await until(() => states.at(-1)?.from === LONG_AGO && !states.at(-1)!.isFirstTime)
    expect(states.at(-1)).not.toHaveProperty('isAfterUpdate')
  }, 60_000)

  it('keeps a question about older days until they are read', async () => {
    await session('new', 0)
    await session('oldest', 300)
    start()
    const early = payload('lifetime')
    await payload('today')
    expect((await early).current.calls).toBe(2)
  }, 60_000)

  it('finds what was written since, and only then holds something else', async () => {
    await session('new', 0)
    start()
    await until(() => states.at(-1)?.from === LONG_AGO)
    expect((await payload('today')).current.calls).toBe(1)
    await appendFile(file('new'), line('new:2', new Date()))
    const before = states.at(-1)!.version
    // It rests between two looks, and every question asks whether it is time.
    while (states.at(-1)!.version === before) { await payload('today'); await new Promise(resolve => setTimeout(resolve, 300)) }
    expect((await payload('today')).current.calls).toBe(2)
  }, 60_000)

  it('opens again without reading anything', async () => {
    await session('new', 0)
    await session('oldest', 300)
    start()
    await until(() => states.at(-1)?.from === LONG_AGO && !states.at(-1)!.isFirstTime)
    child.stdin!.end()
    await new Promise(resolve => child.on('exit', resolve))
    states = []
    start()
    expect((await payload('30days')).current.calls).toBe(1)
    expect(states.every(state => !state.isFirstTime)).toBe(true)
    // What the older days can no longer change is complete before they are read.
    expect((await payload('week')).hydration).toBeUndefined()
    await until(() => states.at(-1)!.from === LONG_AGO)
    // The saved figures were right, so only more days made it a new version: today, a week, a month, everything.
    const { start: today } = rangeOf('today'), { start: week } = rangeOf('week'), { start: month } = rangeOf('month')
    expect([...new Map(states.map(({ version, from }) => [version, from])).values()]).toEqual([null, today.getTime(), week.getTime(), month.getTime(), LONG_AGO])
    expect((await payload('lifetime')).current.calls).toBe(2)
  }, 60_000)

  it('still counts sessions whose files were deleted', async () => {
    await session('new', 0)
    await session('gone', 20)
    await session('long gone', 300)
    const cost = async (period: string): Promise<number> => (await payload(period)).current.cost
    const whole = async (): Promise<void> => until(() => states.at(-1)?.from === LONG_AGO && !states.at(-1)!.isFirstTime && !states.at(-1)!.reading)
    start()
    await whole()
    const one = await cost('today'), end = async (): Promise<void> => { child.stdin!.end(); await once(child, 'exit') }
    expect(await cost('lifetime')).toBeCloseTo(3 * one, 6)
    await end()
    for (const name of ['gone', 'long gone']) await rm(file(name))
    // The second start notices that they are gone, the third knows it from the start.
    for (const _ of [2, 3]) {
      states = []
      start()
      await whole()
      expect([await cost('today'), await cost('30days'), await cost('all'), await cost('lifetime')].map(cost => Math.round(cost / one))).toEqual([1, 2, 2, 3])
      await end()
    }
  }, 60_000)

  it('saves what it has when whoever asked is gone in the middle of the first reading', async () => {
    await session('short', 1)
    await session('long', 0)
    // Takes longer to read than a process that ends at once would live.
    await appendFile(file('long'), line('long', new Date()).repeat(300_000))
    start()
    await until(() => (states.at(-1)?.reading?.total ?? 0) > 0)
    void ask('status', '--format', 'menubar-json', '--period', 'today')
    child.stdout!.destroy()
    child.stdin!.end()
    expect(await once(child, 'exit')).toEqual([0, null])
    const saved = (await readdir(join(home, 'cache'), { recursive: true })).filter(path => /^session-cache[^/\\]*[/\\]/.test(path))
    expect(saved.length).toBeGreaterThan(1)
  }, 60_000)

  it('goes by new settings from the very next answer on', async () => {
    await session('new', 0)
    start()
    await until(() => states.at(-1)?.from === LONG_AGO && !states.at(-1)!.isFirstTime)
    const before = (await payload('today')).current.cost
    expect(before).toBeGreaterThan(0)
    await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
    await writeFile(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ priceOverrides: { 'claude-sonnet-4-5': { input: 5000, output: 5000 } } }))
    expect((await payload('today')).current.cost).toBeCloseTo(0.75, 5)
  }, 60_000)

  it('has what Optimize and Compare need once the sessions are read', async () => {
    await session('new', 0, 'I apologize, that was wrong.')
    start()
    await until(() => states.at(-1)?.from === LONG_AGO)
    const facts = (await readdir(join(home, 'cache'))).find(name => name.startsWith('scan-facts'))!
    for (const kind of ['corrections', 'optimize']) expect(await readdir(join(home, 'cache', facts, kind)), kind).toHaveLength(1)
    const [model] = JSON.parse((await ask('compare', '--format', 'json', '--period', 'all')).output)
    expect(model).toMatchObject({ calls: 1, selfCorrections: 1 })
    expect((await ask('optimize', '--format', 'json', '--period', '30days')).ok).toBe(true)
  }, 60_000)
})
