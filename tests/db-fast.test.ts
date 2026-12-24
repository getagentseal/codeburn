// The readers of the stored sums behind `db serve`. Every report they take must give the existing reader's
// answer, and every reason not to use the stored sums must end at the existing reader.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { statusSelection } from '../src/cli-date.js'
import { configureSqliteUsage } from '../src/db/cli.js'
import { withUsageSnapshot } from '../src/db/context.js'
import { openFast } from '../src/db/fast/index.js'
import { snapshot, withReportDatabase } from '../src/db/snapshot.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { buildHome } from './db-provider-samples.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const clock = '2026-09-22T13:00:00Z'
const launcher = ['--import', 'tsx', '--import', './scripts/db-parity-clock.mjs', 'src/cli.ts']
const failed = /^full, fast reader failed: \S/
type Frame = { ok: boolean; output: string; reader?: string; error?: string }
type Server = { ask(args: string[]): Promise<Frame>; close(): Promise<unknown> }

let root: string
let db: string
let env: Record<string, string>
let fast: Server
let full: Server

/** Three days, three models and four kinds of work in a second folder, with no two costs alike. */
function workSessions(home: string) {
  const models = ['claude-opus-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5']
  const asks = ['fix the failing parser test', 'add a new export command', 'refactor the cache module', 'explain how the reader works']
  let n = 0
  for (const day of ['2026-09-20', '2026-09-21', '2026-09-22']) {
    const rows: unknown[] = []
    for (const [m, model] of models.entries()) {
      for (const [a, ask] of asks.entries()) {
        n++
        const meta = { sessionId: 'work-' + day, cwd: '/work/tool', gitBranch: 'main' }
        const edit = { file_path: '/work/tool/a.ts', old_string: 'a', new_string: 'b' }
        rows.push(
          { ...meta, type: 'user', timestamp: `${day}T0${m + 1}:${10 + a}:00Z`, message: { role: 'user', content: ask } },
          { ...meta, type: 'assistant', timestamp: `${day}T0${m + 1}:${10 + a}:30Z`, message: {
            id: 'work-' + n, type: 'message', role: 'assistant', model,
            content: [{ type: 'tool_use', id: 'tool-' + n, name: a % 2 ? 'Edit' : 'Bash', input: a % 2 ? edit : { command: 'npm test' } }],
            usage: {
              input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3,
              cache_read_input_tokens: 5000 * n + 11, cache_creation_input_tokens: 300 * n + 5,
            },
          } },
        )
      }
    }
    write(join(home, '.claude', 'projects', '-work-tool', `work-${day}.jsonl`), jsonl(...rows))
  }
}

/** A message two logs hold counts in the one with more output. The other is left with a background call, on a day of its own. */
function backgroundSession(home: string) {
  const lines = (session: string, output: number) => {
    const meta = { sessionId: session, cwd: '/work/tool', timestamp: '2026-09-19T10:00:00Z' }
    return [
      { ...meta, type: 'user', message: { role: 'user', content: 'fix the failing parser test' } },
      { ...meta, type: 'assistant', message: { id: 'shared', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 1000, output_tokens: output } } },
    ]
  }
  const folder = join(home, '.claude', 'projects', '-work-tool')
  write(join(folder, 'copy.jsonl'), jsonl(...lines('copy', 120)))
  write(join(folder, 'left.jsonl'), jsonl(...lines('left', 100), { type: 'cost-state', sessionId: 'left', startTime: 1,
    modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1000, outputTokens: 100 }, 'claude-haiku-4-5': { inputTokens: 90_000, outputTokens: 900 } } }))
}

/** Grok Build has several readers. Two of them have usage here: its own log, and transcripts of the Cursor agent. */
function grokSessions(home: string) {
  const line = (msg: string, ts: string, ctx: Record<string, unknown>) => ({ msg, sid: 'grok-a', pid: 1, ts, ctx })
  const done = (ts: string, tokens: number, loop: number) => line('shell.turn.inference_done', ts, { prompt_tokens: tokens, cached_prompt_tokens: 100, completion_tokens: 90, reasoning_tokens: 10, loop_index: loop })
  write(join(home, 'grokhome', 'logs', 'unified.jsonl'), jsonl(
    line('model changed', '2026-09-20T10:00:00.000Z', { model: 'grok-4' }), done('2026-09-20T10:00:05.000Z', 40_000, 1), done('2026-09-22T09:00:05.000Z', 80_000, 2),
  ))
  const id = '123e4567-e89b-12d3-a456-426614174000'
  const say = (role: string, text: string) => ({ role, message: { content: [{ type: 'text', text }] } })
  write(join(home, '.cursor', 'projects', 'proj-a', 'agent-transcripts', id, `${id}.jsonl`), jsonl(
    say('user', '<timestamp>Monday, Sep 21, 2026, 10:00 AM (UTC+0)</timestamp>\n<user_query>please refactor the parser module so it streams rows</user_query>'),
    say('assistant', 'I will read the parser first and then change the loop to yield one row at a time. '.repeat(60)),
  ))
  return { GROK_HOME: join(home, 'grokhome') }
}

function cli(args: string[], extra: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [...launcher, ...args], {
    env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return result
}

/** One server per request. */
function single(args: string[], extra: Record<string, string> = {}): Frame {
  const result = spawnSync(process.execPath, [...launcher, 'db', 'serve', '--stdio'], {
    env: { ...env, ...extra }, input: JSON.stringify({ id: 1, args }) + '\n', encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

function resident(extra: Record<string, string> = {}): Server {
  const child = spawn(process.execPath, [...launcher, 'db', 'serve', '--stdio'], { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let seq = 0
  return {
    async ask(args) {
      const id = ++seq
      child.stdin.write(JSON.stringify({ id, args }) + '\n')
      const line = await lines.next()
      if (line.done) throw new Error('The server closed before replying')
      const frame = JSON.parse(line.value)
      expect(frame.id).toBe(id)
      return frame
    },
    close() {
      child.stdin.end()
      return closed
    },
  }
}

/** Whole numbers and text are equal. Other numbers are within a relative 1e-9: the two readers add money in a different order. */
function alike(a: unknown, b: unknown, at = '$'): void {
  if (typeof a === 'number' && typeof b === 'number' && !(Number.isInteger(a) && Number.isInteger(b))) {
    expect(Math.abs(a - b), at).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(a), Math.abs(b)))
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    expect(Array.isArray(a), at).toBe(Array.isArray(b))
    expect(Object.keys(a), at).toEqual(Object.keys(b))
    for (const [key, value] of Object.entries(a)) alike(value, (b as Record<string, unknown>)[key], `${at}.${key}`)
  } else {
    expect(a, at).toBe(b)
  }
}

/** A copy of the published database that one statement has changed. */
function changed(name: string, sql: string) {
  const path = join(root, name + '.sqlite')
  const source = new DatabaseSync(db)
  source.prepare('VACUUM INTO ?').run(path)
  source.close()
  const copy = new DatabaseSync(path)
  copy.exec(sql)
  copy.close()
  return { CODEBURN_DB_PATH: path }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'db-fast-'))
  const home = join(root, 'home')
  db = join(root, 'usage.sqlite')
  mkdirSync(home)
  env = {
    PATH: root, TMPDIR: root, TMP: root, TEMP: root, CODEBURN_ARCHIVE: 'off',
    CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_PARITY_CLOCK: clock,
    CODEBURN_DB_PATH: db, CODEBURN_DB_BACKGROUND: '0',
    ...isolated(home, {
      ...await buildHome('claude', home), ...await buildHome('codex', home), ...await buildHome('amp', home),
      ...grokSessions(home),
    }),
  }
  workSessions(home)
  backgroundSession(home)
  write(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({
    plans: { claude: { id: 'claude-max', monthlyUsd: 200, resetDay: 15 }, codex: { id: 'custom', monthlyUsd: 20 } },
  }))
  // Every time as the tools write it. One without milliseconds in the range sends a Compare to the existing reader.
  for (const name of readdirSync(home, { recursive: true }) as string[]) if (/\.jsonl?$/.test(name)) {
    write(join(home, name), readFileSync(join(home, name), 'utf8').replace(/(\dT\d\d:\d\d:\d\d)(\+00:00|Z)"/g, '$1.000Z"'))
  }
  const filled = cli(['db', 'refresh'])
  expect(filled.status, filled.stderr).toBe(0)
  fast = resident()
  full = resident({ CODEBURN_DB_FAST: '0' })
}, 120_000)

afterAll(async () => {
  await Promise.all([fast?.close(), full?.close()])
  rmSync(root, { recursive: true, force: true })
})

const ranges = [
  ['--period', 'today'], ['--period', 'week'], ['--period', '30days'], ['--period', 'all'],
  ['--from', '2026-09-20', '--to', '2026-09-21'], ['--from', '2026-09-21', '--to', '2026-09-21'],
]
const tools = [[], ['--provider', 'claude'], ['--provider', 'codex'], ['--provider', 'amp']]
const pair = ['--model-a', 'claude-opus-4-6', '--model-b', 'claude-sonnet-4-5']
const cards: Array<[string, string[], string[][]]> = [
  ['models', ['models', '--format', 'json'], [
    ['--min-cost', '0'], [], ['--min-cost', '0.05', '--top', '2'], ['--task', 'coding', '--min-cost', '0'],
    ['--route', 'direct'], ['--billing', 'metered'],
  ]],
  ['models by task', ['models', '--format', 'json', '--by-task'], [['--min-cost', '0'], ['--top', '3']]],
  ['models by agent', ['models', '--format', 'json', '--by-agent'], [['--min-cost', '0'], []]],
  ['audit', ['audit', '--format', 'json'], [[], ['--route', 'direct'], ['--billing', 'metered']]],
  ['compare model list', ['compare', '--format', 'json'], [[]]],
  ['compare A/B', ['compare', '--format', 'json', ...pair], [[]]],
]

describe.each(cards)('%s', (_, command, options) => {
  it('is answered from the stored sums with the existing reader\'s answer', async () => {
    const readers = new Set<string>()
    for (const range of ranges) for (const tool of tools) for (const option of options) {
      const args = [...command, ...range, ...tool, ...option]
      const [mine, theirs] = [await fast.ask(args), await full.ask(args)]
      // A pair that is not in the range is an error of the command, with either reader.
      if (!theirs.ok) {
        expect(mine, args.join(' ')).toMatchObject({ ok: false, error: theirs.error })
        continue
      }
      expect(theirs.reader, args.join(' ')).toBe('full')
      alike(JSON.parse(mine.output), JSON.parse(theirs.output), args.join(' '))
      expect(mine.reader, args.join(' ')).toBe('fast')
      readers.add(mine.reader!)
    }
    expect(readers).toContain('fast')
  }, 120_000)
})

it('answers Plans from the stored sums with the existing reader\'s answer', async () => {
  for (const tool of [...tools, ['--provider', 'grok'], ['--provider', 'cursor'], ['--provider', 'gemini']]) {
    const args = ['status', '--format', 'json', ...tool]
    const [mine, theirs] = [await fast.ask(args), await full.ask(args)]
    expect(theirs.reader).toBe('full')
    expect(mine.reader, args.join(' ')).toBe('fast')
    alike(JSON.parse(mine.output), JSON.parse(theirs.output), args.join(' '))
  }
  const plans = JSON.parse((await fast.ask(['status', '--format', 'json'])).output)
  expect(plans.month.calls).toBeGreaterThan(0)
  expect(Object.keys(plans.plans)).toEqual(['claude', 'codex'])
  const grok = JSON.parse((await fast.ask(['status', '--format', 'json', '--provider', 'grok'])).output)
  expect(grok).toMatchObject({ today: { calls: 1 }, month: { calls: 3 } })
}, 60_000)

/** An answer without the number of its question. */
const said = (frame: Frame) => ({ ...frame, id: 0 })

it('names the reader of a remembered answer', async () => {
  const args = ['models', '--format', 'json', '--period', 'week', '--min-cost', '0']
  const first = await fast.ask(args)
  expect(said(await fast.ask(args))).toEqual(said(first))
  expect(first.reader).toBe('fast')
})

it('gives the Overview of every tool, also of Grok Build with its readers', async () => {
  let fromSums = 0
  for (const range of [['--period', 'today'], ['--period', 'week'], ['--period', 'all'], ['--from', '2026-09-20', '--to', '2026-09-21']]) {
    for (const provider of ['all', 'claude', 'grok', 'amp']) {
      const args = ['status', '--format', 'menubar-json', ...range, '--provider', provider, '--no-optimize', '--no-timeline', '--no-pull-requests']
      const [mine, theirs] = [await fast.ask(args), await full.ask(args)]
      expect(mine.ok, args.join(' ')).toBe(true)
      alike(JSON.parse(mine.output), JSON.parse(theirs.output), args.join(' '))
      if (mine.reader === 'fast') fromSums++
    }
  }
  expect(fromSums).toBeGreaterThan(8)
}, 60_000)

it('leaves folder filters, and what is not a stored card, to the existing reader', async () => {
  const requests = [
    ['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--project', 'tool'],
    ['models', '--format', 'json', '--period', 'week', '--by-task', '--exclude', 'tool'],
    ['audit', '--format', 'json', '--period', 'week', '--project', 'app'],
    ['compare', '--format', 'json', '--period', 'week', '--exclude', 'app'],
    ['compare', '--format', 'json', '--period', 'week', ...pair, '--project', 'tool'],
    ['status', '--format', 'json', '--project', 'tool'],
    ['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize', '--no-timeline', '--no-pull-requests', '--project', 'tool'],
    ['sessions', '--format', 'json', '--period', 'week', '--project', 'tool'],
  ]
  for (const args of requests) {
    const [mine, theirs] = [await fast.ask(args), await full.ask(args)]
    expect(mine.ok, args.join(' ')).toBe(true)
    expect(mine.reader, args.join(' ')).toBe('full')
    expect(mine.output, args.join(' ')).toBe(theirs.output)
  }
  // An error of the command is the same error with either reader.
  for (const args of [['compare', '--format', 'json', '--model-a', 'claude-opus-4-6'], ['compare', '--format', 'json', '--model-a', 'no-such', '--model-b', 'claude-opus-4-6']]) {
    expect(said(await fast.ask(args))).toEqual(said(await full.ask(args)))
  }
}, 60_000)

describe('one command per run', () => {
  const args = ['models', '--format', 'json', '--period', 'week', '--min-cost', '0']
  const plans = ['status', '--format', 'json']

  it('names the reader in the reply', async () => {
    const mine = single(args)
    expect(mine).toMatchObject({ ok: true, reader: 'fast' })
    const off = single(args, { CODEBURN_DB_FAST: '0' })
    expect(off).toMatchObject({ ok: true, reader: 'full' })
    alike(JSON.parse(mine.output), JSON.parse(off.output))
    expect(mine.output).toBe((await fast.ask(args)).output)
    expect(off.output).toBe((await full.ask(args)).output)
  }, 60_000)

  it('uses the existing reader while the store is not filled under the current prices and settings', async () => {
    const stale = changed('stale', "UPDATE state SET value = 'older' WHERE key = 'store:stamp'")
    const empty = changed('empty', "DELETE FROM state WHERE key = 'store:stamp'")
    for (const copy of [stale, empty]) {
      for (const request of [args, plans]) {
        const mine = single(request, copy)
        expect(mine).toMatchObject({ ok: true, reader: 'full' })
        expect(mine.output).toBe((await full.ask(request)).output)
      }
    }
  }, 120_000)

  it('answers with the existing reader and says why when a fast reader throws', async () => {
    // Whole numbers that JavaScript cannot hold. The readers of the stored sums throw when they meet one.
    const broken = changed('broken', 'UPDATE day_totals SET calls = 9007199254740993, last_ts = 9007199254740993')
    for (const request of [args, plans, ['audit', '--format', 'json', '--period', 'week'], ['compare', '--format', 'json', '--period', 'week']]) {
      const mine = single(request, broken)
      expect(mine.ok, mine.error).toBe(true)
      expect(mine.reader, request.join(' ')).toMatch(failed)
      expect(mine.output).toBe((await full.ask(request)).output)
    }
    // The long-lived form survives the fault as well, request after request.
    const server = resident(broken)
    try {
      for (let i = 0; i < 2; i++) {
        const frame = await server.ask([...args, '--provider', 'claude'])
        expect(frame.reader).toMatch(failed)
        expect(frame.output).toBe((await full.ask([...args, '--provider', 'claude'])).output)
      }
    } finally {
      await server.close()
    }
  }, 120_000)

  it('keeps the stored sums out of preview', async () => {
    // Sums that no log holds show which reader answered.
    const marked = changed('marked', 'UPDATE day_totals SET calls = calls + 1000000')
    const existing = (await full.ask(args)).output
    const served = single(args, marked)
    expect(served.reader).toBe('fast')
    expect(JSON.parse(served.output)[0].calls).toBeGreaterThan(1000000)
    const preview = cli(['db', 'preview', ...args], marked)
    expect(preview.status, preview.stderr).toBe(0)
    expect(preview.stdout).toBe(existing)
  }, 120_000)
})

describe('the headline reader', () => {
  const stubbed = () => {
    for (const [key, value] of Object.entries(env)) if (key !== 'PATH') vi.stubEnv(key, value)
    vi.setSystemTime(new Date(clock))
  }
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })
  const selections = [
    { period: 'today' }, { period: 'week' }, { period: '30days' }, { period: 'month' }, { period: 'all' },
    { from: '2026-09-20', to: '2026-09-21' }, { day: '2026-09-21' }, { days: '2026-09-20,2026-09-22' },
  ]

  /** The headline of every selection and tool, beside the existing Overview payload. No screen asks for it yet. */
  async function headlines(check: (at: string, mine: Record<string, unknown> | undefined, theirs: Record<string, any>, reader: string) => void) {
    await configureSqliteUsage()
    for (const selection of selections) for (const provider of ['all', 'claude', 'codex', 'amp']) {
      const { periodInfo, daysSelection } = statusSelection(selection)
      const { mine, theirs, reader } = await withReportDatabase(async source => {
        const serving = snapshot(source, true)
        const mine = serving.fast!.headline({ ...periodInfo, provider, ...(daysSelection ? { days: daysSelection.days } : {}) })
        const reader = serving.fast!.outcome()
        const theirs = await withUsageSnapshot(snapshot(source), () =>
          buildMenubarPayloadForRange(periodInfo, { provider, daysSelection, optimize: false }))
        return { mine, theirs, reader }
      })
      check(JSON.stringify({ ...selection, provider }), mine && JSON.parse(JSON.stringify(mine)), JSON.parse(JSON.stringify(theirs)), reader)
    }
  }

  it('shows a tool with several readers as one, as Grok Build has here, and asks the existing reader where it cannot tell the order', async () => {
    stubbed()
    let asked = 0
    let answered = 0
    let grok = 0
    await headlines((at, mine, existing, reader) => {
      asked++
      expect(reader, at).toBe(mine ? 'fast' : 'full')
      if (!mine) return
      answered++
      const { current } = mine as Record<string, any>
      for (const [key, value] of Object.entries(current)) alike(value, existing.current[key], `${at} current.${key}`)
      if (current.providerDetails.some((row: { id: string; calls: number }) => row.id === 'grok' && row.calls > 0)) grok++
    })
    expect(asked).toBe(32)
    expect(answered).toBeGreaterThan(20)
    expect(grok).toBeGreaterThan(3)
  }, 120_000)

  it('gives the top half of the existing Overview payload where each tool has one reader', async () => {
    const home = join(root, 'one-reader')
    mkdirSync(home)
    const own = { CODEBURN_DB_PATH: join(root, 'one-reader.sqlite'), ...isolated(home, {
      ...await buildHome('claude', home), ...await buildHome('codex', home), ...await buildHome('amp', home) }) }
    workSessions(home)
    backgroundSession(home)
    const filled = cli(['db', 'refresh'], own)
    expect(filled.status, filled.stderr).toBe(0)
    stubbed()
    for (const [key, value] of Object.entries(own)) if (key !== 'PATH') vi.stubEnv(key, value)
    let answered = 0
    await headlines((at, mine, existing, reader) => {
      expect(mine, at).toBeDefined()
      expect(reader, at).toBe('fast')
      const { current, history, ...top } = mine as Record<string, any>
      for (const [key, value] of Object.entries(top)) alike(value, existing[key], `${at} ${key}`)
      // One tool or chosen days have no period totals and no streak, with either reader.
      for (const key of ['currency', 'generated', 'liveSessions', 'periodTotals', 'streak']) expect(key in top, `${at} ${key}`).toBe(key in existing)
      expect(Object.keys(current).length, at).toBeGreaterThan(15)
      for (const [key, value] of Object.entries(current)) alike(value, existing.current[key], `${at} current.${key}`)
      alike(history, { daily: existing.history.daily }, `${at} history`)
      if (current.calls > 0) answered++
    })
    expect(answered).toBeGreaterThan(20)
  }, 120_000)

  it('is offered only to the server, with the store ready and the switch on', async () => {
    stubbed()
    await configureSqliteUsage()
    const week = { ...statusSelection({ period: 'week' }).periodInfo, provider: 'all', byTask: false, byAgent: false, minCost: 0 }
    await withReportDatabase(async source => {
      expect(snapshot(source).fast).toBeUndefined()
      const serving = snapshot(source, true)
      // A folder filter is outside the stored sums.
      expect(await serving.fast!.models({ ...week, project: ['tool'] })).toBeUndefined()
      expect(serving.fast!.outcome()).toBe('full')
      expect(await serving.fast!.models(week)).toBeDefined()
      expect(serving.fast!.outcome()).toBe('fast')
      // An answer that also loaded sessions is not a fast answer.
      serving.projects(week.range, 'all')
      expect(serving.fast!.outcome()).toBe('full')
    })
    vi.stubEnv('CODEBURN_DB_FAST', '0')
    await withReportDatabase(async source => expect(snapshot(source, true).fast).toBeUndefined())
    vi.stubEnv('CODEBURN_DB_FAST', '')
    // With a gateway key every report also reads sessions.
    const plain = new DatabaseSync(db, { readOnly: true })
    expect(openFast(plain)).toBeDefined()
    vi.stubEnv('AI_GATEWAY_API_KEY', 'sample-not-a-key')
    expect(openFast(plain)).toBeUndefined()
    plain.close()
    vi.stubEnv('AI_GATEWAY_API_KEY', '')
    vi.stubEnv('CODEBURN_DB_PATH', changed('stale-offer', "UPDATE state SET value = 'older' WHERE key = 'store:stamp'").CODEBURN_DB_PATH)
    await withReportDatabase(async source => expect(snapshot(source, true).fast).toBeUndefined())
    vi.stubEnv('CODEBURN_DB_PATH', changed('broken-offer', 'UPDATE day_totals SET calls = 9007199254740993').CODEBURN_DB_PATH)
    await withReportDatabase(async source => {
      const serving = snapshot(source, true)
      expect(await serving.fast!.models(week)).toBeUndefined()
      expect(serving.fast!.outcome()).toMatch(failed)
      const theirs = await withUsageSnapshot(serving, () => buildMenubarPayloadForRange(week, { provider: 'all', optimize: false }))
      expect(theirs.current.calls).toBeGreaterThan(0)
    })
  }, 120_000)
})
