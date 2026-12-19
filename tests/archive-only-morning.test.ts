import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { answerFromArchive, resetTripwire, stepArchive, tripwireCounts } from '../src/archive/only.js'
import { resetTrace, TRACE_FILE } from '../src/archive/trace.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, withArchiveRead } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, menubarSessions, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, dayShape, rounded, shapes, statusRequest, type Period } from './helpers/menubar-equality.js'

// The Codex provider resolves its folder from HOME once, at import, as the fixture does.
const codexHome = join(process.env.HOME!, '.codex')
const file = archiveFixture()
afterEach(() => {
  resetTripwire()
  resetTrace()
})

/// The notebook as a step of yesterday left it: each provider's last step, and the note of what a tool's copy read,
/// made a day earlier. The first read of the day finds every provider on the day before.
function stepsMadeYesterday() {
  const earlier = (iso: unknown) => typeof iso === 'string' ? new Date(Date.parse(iso) - 86_400_000).toISOString() : null
  const db = new DatabaseSync(archivePath())
  try {
    for (const row of db.prepare('SELECT provider, step_started_at, step_completed_at, copy_note FROM state').all()) {
      const note = typeof row.copy_note === 'string' ? JSON.parse(row.copy_note) as [string, string] : undefined
      db.prepare('UPDATE state SET step_started_at=$started, step_completed_at=$completed, copy_note=$note WHERE provider=$provider').run({
        provider: String(row.provider), started: earlier(row.step_started_at), completed: earlier(row.step_completed_at),
        note: note ? JSON.stringify([note[0], earlier(note[1])]) : null,
      })
    }
  } finally { db.close() }
}

const stepDays = () => readSnapshot(archivePath(), db => Object.fromEntries(db.prepare('SELECT provider, step_started_at FROM state').all()
  .map(row => [String(row.provider), toDateString(new Date(String(row.step_started_at)))])))

const traced = () => {
  const path = join(process.env.CODEBURN_CACHE_DIR!, 'logs', TRACE_FILE)
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>) : []
}

async function onlyAnswer(argv: string[], period: Period) {
  const { periodInfo, opts } = statusRequest(argv, period)
  vi.stubEnv('CODEBURN_ARCHIVE', 'only')
  try {
    clearSessionCache()
    return rounded((await answerFromArchive(() => withArchiveRead(() => buildMenubarPayloadForRange(periodInfo, opts), true, true))).value)
  } finally {
    vi.stubEnv('CODEBURN_ARCHIVE', '')
    // A read under notebook-only keeps the switch on for this process until the config is read again.
    shadowSettings({})
  }
}

async function oldAnswer(argv: string[], period: Period) {
  const { periodInfo, opts } = statusRequest(argv, period)
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
  try {
    clearSessionCache()
    return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  }
}

/// A notebook built yesterday, then midnight: Claude went on in one log over it, Codex took one more request, Copilot
/// did nothing.
async function crossMidnight() {
  await loadPricing()
  menubarSessions(file)
  expect(await stepArchive('archive-missing', () => {})).toBe('built')
  expect(Object.keys(stepDays()).sort()).toEqual(['claude', 'codex', 'copilot'])

  stepsMadeYesterday()
  appendFileSync(file('second'), jsonl(
    { ...prompt('m1', at(1, 23, 58)), message: { role: 'user', content: 'one more' } }, reply('m1r', 33, at(0, 0, 3)),
  ))
  const day = toDateString(new Date(at(4, 15)))
  appendFileSync(join(codexHome, 'sessions', ...day.split('-'), `rollout-${day}T00-00-00-shared.jsonl`), jsonl(
    { type: 'event_msg', timestamp: at(0, 0, 1), payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 500, output_tokens: 100 }, total_token_usage: { total_tokens: 1800 } } } }))
}

it('the first read of a new day steps Claude once, copies only the tool that moved, and answers as the old way does', async () => {
  await crossMidnight()

  // The old way's answers over the same logs, each from its own cache: yesterday's and today's totals, week, 30 days.
  const yesterday = dayShape(toDateString(new Date(at(1, 12))))
  const asked = [[shapes.all, 'week'], [shapes.all, 'today'], [yesterday, 'today'], [shapes.all, '30days'], [shapes.claude, 'week']] as const
  const old = []
  for (const [argv, period] of asked) old.push(await oldAnswer([...argv], period))

  resetTripwire()
  vi.stubEnv('CODEBURN_TRACE', '1')
  const first = await onlyAnswer([...asked[0][0]], asked[0][1])
  vi.stubEnv('CODEBURN_TRACE', '0')
  expect(tripwireCounts().claudeSteps).toBe(1)
  const lines = traced()
  expect(lines.filter(line => line.ev === 'step').map(line => [line.reason, line.claudeSteps, line.toolsCopied]))
    .toEqual([['moving-day', 1, ['codex']]])
  expect(lines.filter(line => line.ev === 'tools').map(line => Object.keys(line.copied as object))).toEqual([['codex']])
  // Every provider's step stands on today: the day's later reads step nothing.
  const today = toDateString(new Date())
  expect(stepDays()).toEqual({ claude: today, codex: today, copilot: today })

  expect(alignNumbers(old[0], first)).toEqual(old[0])
  for (const [index, [argv, period]] of asked.entries()) {
    if (!index) continue
    expect(alignNumbers(old[index], await onlyAnswer([...argv], period)), `${argv.join(' ')} ${period}`).toEqual(old[index])
  }
  expect(tripwireCounts().claudeSteps).toBe(1)
  expect(tripwireCounts().oldParse.answer).toBe(0)
}, 120_000)

/// What a read writes to stderr.
async function stderrOf<T>(read: () => Promise<T>) {
  const written: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true })
  try {
    await read()
  } finally {
    spy.mockRestore()
  }
  return written.join('')
}

it('the first read of a new day says nothing the old way does not', async () => {
  await crossMidnight()
  for (const [argv, period] of [[shapes.all, 'week'], [shapes.all, 'today']] as const) {
    const old = await stderrOf(() => oldAnswer([...argv], period))
    expect(old, `${argv.join(' ')} ${period}`).toBe('')
  }
  resetTripwire()
  vi.stubEnv('CODEBURN_TRACE', '1')
  // The first read declines on the day before; the step it makes moves the day and the read answers.
  expect(await stderrOf(() => onlyAnswer(shapes.all, 'week'))).toBe('')
  vi.stubEnv('CODEBURN_TRACE', '0')
  expect(tripwireCounts().claudeSteps).toBe(1)
  // The decline stays in the trace.
  expect(traced().filter(line => line.ev === 'read' && line.reason === 'moving-day').length).toBeGreaterThan(0)
}, 120_000)
