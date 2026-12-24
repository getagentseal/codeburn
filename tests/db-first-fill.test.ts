// A database filled in pieces, the logs that changed last first, says after every piece what one filled at once says of the days it calls complete,
// and is the same as that one in the end. More homes: SEEDS=1-100 npx vitest run tests/db-first-fill.test.ts
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { closeDbWriter, database, openReadDatabase, withPublication } from '../src/db/connection.js'
import { fillInPieces, fillOf, isFilled } from '../src/db/first-fill.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { askForDay } from '../src/db/route-note.js'
import { loadDailyCache } from '../src/daily-cache.js'
import { clearSessionCache, type Piece } from '../src/parser.js'
import { allProviderNames } from '../src/providers/index.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { buildHome } from './db-provider-samples.js'
import { residentEnv } from './db-resident.js'
import { isolated } from './fixtures/served/index.js'
import { dateLogs, dice, LAST, randomHome } from './random-home.js'

// Codex takes its folder when it is loaded, so every home lives in the same one.
const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'db-first-fill-'))
  process.env['CODEX_HOME'] = join(home, '.codex')
  return home
})
/** AHEAD=1: every log of a later piece is read in a thread meanwhile, as the largest are. Slow, a thread takes a second to start here. */
const threads = vi.hoisted(() => ({ ahead: !!process.env['AHEAD'] }))
vi.mock('../src/parse-workers.js', async original => {
  const actual = await original<typeof import('../src/parse-workers.js')>()
  return { ...actual, get AHEAD_BYTES() { return threads.ahead ? 1 : actual.AHEAD_BYTES } }
})
/** The clock of the disk, which no test can set. */
const realNow = () => performance.timeOrigin + performance.now()

function newProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  closeDbWriter()
}
function use(name: string) {
  newProcess()
  vi.stubEnv('CODEBURN_DB_PATH', join(home, `${name}.sqlite`))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, `cache-${name}`))
}
beforeEach(() => {
  const env = { ...isolated(home), CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEX_HOME: join(home, '.codex') }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  if (threads.ahead) vi.stubEnv('CODEBURN_PARSE_WORKERS', '2')
  vi.useFakeTimers({ toFake: ['Date'], now: LAST })
  use('pieces')
})
afterEach(() => {
  newProcess()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const name of readdirSync(home)) rmSync(join(home, name), { recursive: true, maxRetries: 3 })
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

class Stopped extends Error {}
/** Killed when the piece is read and before it is saved. What was read is in the session cache then, and not in the database. */
let killed = false
/** The last piece had read everything, so the days of the history are saved as they were then, which is not what they would be later. */
let sealed = false
const update = (piece?: Piece) => withPublication(undefined, async () => {
  const result = await refreshUsageDatabase('{}', undefined, undefined, piece)
  if (killed) {
    sealed = !('left' in result)
    throw new Stopped()
  }
  return result
})
/** `after`: when a piece is saved. The logs of the test were made at the time of the disk, so the fill has to have begun then. */
const inPieces = (after: (from?: string) => void | Promise<void> = () => {}) => fillInPieces(async piece => {
  const result = await update(piece)
  const fill = fillOf(database())
  if (fill) database().prepare("UPDATE state SET value = json_set(value, '$.since', ?) WHERE key = 'snapshot:fill' AND ? IS NULL").run(realNow(), piece?.since ?? null)
  await after(fill?.from)
  return result
})

/** Without what depends on the order of reading and no answer names, as `ofNoHistory` in db-steps.test.ts: when a log was first seen, how the
 * folder of a project was first written, under which of its logs a session is filed, the day on
 * which a session was written, the order of sessions active in the same millisecond, and the numbers of rows, which the fingerprints hold. */
const OWN = /^{"key":"(snapshot:(generation|asOf)|input-fact:history|input-tool:antigravity|checkpoint:|(session|turns|parser|source|days):)/
const ORDER: Record<string, RegExp> = { report_live: /"position":\d+,/g, projects: /"(path|name)":"[^"]*",/g, sessions: /"source_id":"[^"]*",/g, sources: /"((first_seen|last_seen)":\d+|(kind|label|root_key|root_path)":(null|"[^"]*"))/g }
const content = () => contentWithoutOrder(database())
function contentWithoutOrder(db: DatabaseSync): Map<string, string[]> {
  const found = contentOf(db)
  for (const [table, rows] of found) {
    found.set(table, rows.filter(row => table !== 'state' || !OWN.test(row)).map(row => row.replace(ORDER[table] ?? /"saved_at":\d+/g, '')).sort())
  }
  found.delete('log_tails')
  return found
}
/** The sums and rows of the days from one on. The turns and the parts of a session get other numbers when an older log of it comes in. */
const BY_DAY = ['day_totals', 'session_day', 'turn_parts']
function days(from: string) {
  const first = Number(from.replaceAll('-', ''))
  const calls = database().prepare(`SELECT CAST(c.dedup_key AS TEXT) AS key, s.native_id, f.path, c.cost_usd FROM calls c JOIN sessions s ON s.id = c.session_id JOIN sources f ON f.id = c.source_id
    WHERE c.counted = 1 AND c.day >= ? ORDER BY 1, 2, 3, 4`).all(first)
  return { calls, ...Object.fromEntries(BY_DAY.map(table => [table, contentOf(database()).get(table)!.filter(row => JSON.parse(row).day >= first).map(row => row.replace(/"(first_ordinal|ordinal|record)":\d+,?/g, '').replace(/("turn_id":"[^"]*) \/ \d+"/, '$1"')).sort()])) }
}

const [first, last] = (process.env['SEEDS'] ?? '').split('-').map(Number)
/** A made-up Codex log has only a running total, and one of a helper that did other work can come to the same as a later one of its parent.
 * Both are then taken for one request, which goes to the older log when that is read. */
const KNOWN = [85]
/** An older copy holds the only lines that name the branch. The later lines of the original have it until the copy is read, and then none.
 * Claude names it on every line. */
const BRANCH = [106]
const seeds = (first ? Array.from({ length: (last || first) - first + 1 }, (_, i) => first + i) : [1, 2, 3, 4, 15, 25, 78, 80]).filter(seed => !KNOWN.includes(seed))

it.each(seeds.filter(seed => !BRANCH.includes(seed)))('fills home %i in pieces to what it is at once', async seed => {
  randomHome(home, seed)
  dateLogs(home)
  use('whole')
  await update()
  const whole = content()
  const complete = new Map<string, ReturnType<typeof days>>()
  const of = (from: string) => {
    use('whole')
    if (!complete.has(from)) complete.set(from, days(from))
    return complete.get(from)
  }
  use('pieces')
  const seen: string[] = []
  await inPieces(from => {
    if (!from) return
    seen.push(from)
    expect(isFilled(database())).toBe(false)
    const got = days(from)
    expect(got).toEqual(of(from))
    use('pieces')
  })
  expect(isFilled(database())).toBe(true)
  expect(fillOf(database())).toBeUndefined()
  expect(differences(content(), whole)).toEqual({})
  if (first) console.log(`home ${seed}: ${seen}`)
}, 60_000)

/** One piece in a program of its own. False when there is more to read. */
async function start(): Promise<boolean> {
  use('pieces')
  return inPieces(from => { if (from) throw new Stopped() }).then(() => true, error => { if (!(error instanceof Stopped)) throw error; return false })
}

it.each(seeds)('goes on with home %i after each stop, also when logs grew and were copied since', async seed => {
  const { chance } = dice(seed + 40_000)
  const made = randomHome(home, seed)
  dateLogs(home)
  let stops = 0
  let kills = 0
  sealed = false
  for (; stops < 3; stops++) {
    killed = chance(0.4)
    if (killed) kills++
    const done = await start()
    killed = false
    if (done || sealed) break
    if (chance(0.6)) made.grow()
    if (chance(0.3)) vi.setSystemTime(Date.now() + 14 * 3_600_000)
    if (chance(0.3)) askForDay('2026-08-01')
  }
  if (!isFilled(database())) await inPieces()
  const pieces = content()
  use('whole')
  if (sealed) {
    killed = true
    await expect(update()).rejects.toThrow(Stopped)
    killed = false
    newProcess()
  }
  await update()
  expect(differences(pieces, content())).toEqual({})
  if (first) console.log(`home ${seed}: ${stops} stops, ${kills} in the middle of a piece`)
}, 60_000)

/** Its calls stay as those of any other deleted log. The saved days are made with the last piece and do not know them: a known limit. */
it.each(seeds)('keeps the calls of a log of home %i that is deleted between two pieces', async seed => {
  const made = randomHome(home, seed)
  dateLogs(home)
  if (await start()) return
  const read = new Set(database().prepare('SELECT path FROM sources').all().map(row => String(row['path'])))
  const texts = new Map([...read].map(path => [path, readFileSync(path)]))
  made.remove()
  const gone = [...read].filter(path => !existsSync(path))
  use('whole')
  for (const path of gone) writeFileSync(path, texts.get(path)!)
  dateLogs(home)
  await update()
  for (const path of gone) rmSync(path)
  newProcess()
  await update()
  const whole = days('2000-01-01')
  await start()
  await inPieces()
  if (first) console.log(`home ${seed}: ${gone.length} deleted that were read`)
  expect(days('2000-01-01')).toEqual(whole)
}, 60_000)

it('reads the days somebody asks for next, and saves the days of the history with the last piece only', async () => {
  randomHome(home, 3)
  dateLogs(home)
  const from: string[] = []
  const history: unknown[] = []
  await inPieces(async first => {
    if (first === '2026-09-22') askForDay('2026-08-25')
    from.push(first ?? 'all')
    const { complete, days } = await loadDailyCache()
    history.push([complete, days.length > 0])
  })
  expect(from).toEqual(['2026-09-22', '2026-08-23', 'all'])
  expect(history).toEqual([[false, false], [false, false], [true, true]])
})

it('has every tool whole in the first piece but for Claude and Codex, and is the same as at once in the end', async () => {
  const tools = allProviderNames().filter(name => name !== 'vercel-gateway')
  const env: Record<string, string> = {}
  for (const tool of tools) Object.assign(env, await buildHome(tool, home))
  randomHome(home, 7)
  dateLogs(home)
  // Antigravity's usage lies in the cache folder itself.
  const cache = join(home, 'cache')
  const fill = (name: 'pieces' | 'whole') => {
    for (const file of readdirSync(cache)) if (file !== 'antigravity-statusline.jsonl') rmSync(join(cache, file), { recursive: true })
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', new URL('./db-first-fill-run.ts', import.meta.url).pathname, name], {
      encoding: 'utf8', timeout: 60_000, env: { ...residentEnv(home), ...env, CODEBURN_FX_NO_FETCH: '1', CODEBURN_DB_PATH: join(home, `${name}.sqlite`), CODEBURN_PARITY_CLOCK: new Date(LAST).toISOString(),
        NODE_OPTIONS: `--import=${new URL('../scripts/db-parity-clock.mjs', import.meta.url).href}` },
    })
    if (status !== 0) throw new Error(stderr)
    const db = openReadDatabase(join(home, `${name}.sqlite`))
    try { return { calls: (JSON.parse(stdout) as { calls: Array<Record<string, number>> }).calls, content: contentWithoutOrder(db) } } finally { db.close() }
  }
  const [whole, pieces] = [fill('whole'), fill('pieces')]
  const others = ({ claude: _claude, codex: _codex, ...rest }: Record<string, number>) => rest
  expect(pieces.calls.length).toBeGreaterThan(2)
  expect(pieces.calls[0]!['claude']).toBeLessThan(whole.calls[0]!['claude']!)
  expect(others(pieces.calls[0]!)).toEqual(others(whole.calls[0]!))
  expect(Object.keys(others(whole.calls[0]!)).length).toBeGreaterThan(30)
  expect(differences(pieces.content, whole.content)).toEqual({})
}, 120_000)
