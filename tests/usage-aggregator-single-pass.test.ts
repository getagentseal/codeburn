import { createHash } from 'crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

const aggregateProjectsIntoDays = vi.hoisted(() => ({ spy: vi.fn() }))

vi.mock('../src/day-aggregator.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/day-aggregator.js')>()
  aggregateProjectsIntoDays.spy.mockImplementation(mod.aggregateProjectsIntoDays)
  return { ...mod, aggregateProjectsIntoDays: aggregateProjectsIntoDays.spy }
})

const NOW = new Date('2026-07-20T15:00:00Z')
let root: string

beforeAll(async () => {
  await loadPricing()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  root = await mkdtemp(join(tmpdir(), 'codeburn-single-pass-'))
  setHome(join(root, 'home'))
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  const line = (sid: string, cwd: string, ts: string, id: string, model: string) => JSON.stringify({
    type: 'assistant', sessionId: sid, timestamp: ts, cwd,
    message: { id, type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 } },
  })
  const days = ['2026-07-15', '2026-07-18', '2026-07-19', '2026-07-20']
  for (const [p, cwd] of ['/work/alpha', '/work/beta'].entries()) {
    const dir = join(root, 'claude', 'projects', cwd.replaceAll('/', '-'))
    await mkdir(dir, { recursive: true })
    for (const [d, day] of days.entries()) {
      const sid = `s-${p}-${d}`
      const lines = [0, 1, 2].map(i => line(sid, cwd, `${day}T0${i + 8}:1${p}:00Z`, `${sid}-${i}`, i % 2 ? 'claude-opus-4-8' : 'claude-sonnet-4-5'))
      await writeFile(join(dir, `${sid}.jsonl`), lines.join('\n') + '\n')
    }
  }
})

afterEach(async () => {
  clearSessionCache()
  vi.useRealTimers()
  delete process.env['CLAUDE_CONFIG_DIR']
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(root, { recursive: true, force: true })
})

// `generated` and `liveSessions` read the wall clock and the temp path. The
// recorded builds had no `byWork` and no `listedSessions`.
function digest(payload: { generated?: unknown; liveSessions?: unknown }): string {
  const { generated: _generated, liveSessions: _liveSessions, ...rest } = payload
  return createHash('sha256').update(JSON.stringify(rest, (key, value) => key === 'byWork' || key === 'listedSessions' ? undefined : value)).digest('hex')
}

describe('provider-scoped status aggregates the live history once', () => {
  it('derives the historical union and daily history from one day aggregation, output unchanged', async () => {
    aggregateProjectsIntoDays.spy.mockClear()
    const payload = await buildMenubarPayloadForRange(getDateRange('lifetime'), { provider: 'claude', optimize: false, timeline: false })

    // Recorded on the build before this change.
    expect(digest(payload)).toBe('29cf6e3e6214830dca2d5dfe131f6470646db339bcef448beef57ac683dd440a')
    // One pass over the whole parse, plus the separate today slice.
    expect(aggregateProjectsIntoDays.spy).toHaveBeenCalledTimes(2)
  })

  it('aggregates a day selection once beside the whole parse, output unchanged', async () => {
    aggregateProjectsIntoDays.spy.mockClear()
    const days = new Set(['2026-07-18', '2026-07-20'])
    const range = { start: new Date('2026-07-18T00:00:00Z'), end: new Date('2026-07-20T23:59:59.999Z') }
    const payload = await buildMenubarPayloadForRange(getDateRange('lifetime'), {
      provider: 'claude', optimize: false, timeline: false, daysSelection: { range, label: 'Selected days', days },
    })

    expect(digest(payload)).toBe('1583e602223147827c965afa5226fcb073bd2f1f4d53a77431563b12084983f5')
    // The whole parse, the selected days, and the today slice.
    expect(aggregateProjectsIntoDays.spy).toHaveBeenCalledTimes(3)
  })
})
