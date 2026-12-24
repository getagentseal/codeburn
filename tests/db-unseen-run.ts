// One tool's sample home with a Claude log beside it, in the home of a real install. Every file and folder of the tool is
// made one nobody can look at, one at a time, before the first fill and after it. Prints what is not as it should be.
import { appendFileSync, chmodSync, closeSync, cpSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { buildHome } from './db-provider-samples.js'

const [tool, home, ...chosen] = process.argv.slice(2) as [string, string, ...string[]]
const extra = await buildHome(tool, home)
for (const [name, value] of Object.entries({ HOME: home, USERPROFILE: home, TZ: 'UTC', CODEBURN_CACHE_DIR: join(home, 'mine', 'cache'), XDG_DATA_HOME: join(home, 'mine', 'data'),
  CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_FX_NO_FETCH: '1', CODEBURN_CURSOR_SYNC: '0', CODEBURN_ARCHIVE: 'off', ...extra })) process.env[name] = value
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') })
globalThis.fetch = async () => { throw new Error('offline') }
const { allowWriting, databaseHome, useDatabase } = await import('../src/db/home.js')
const { closeDbWriter, database } = await import('../src/db/connection.js')
const { refreshUsageDatabase } = await import('../src/db/refresh.js')
const { clearSessionCache } = await import('../src/parser.js')
const { clearCodexMemCaches } = await import('../src/codex-cache.js')
const { clearLoadCacheMemo } = await import('../src/session-cache.js')
useDatabase()
allowWriting(() => true)
process.stderr.write = (() => true) as never

const own = [join(home, 'mine', 'cache'), join(databaseHome(), '..')]
const restart = () => { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }
type Said = { pass?: string; failed?: string }
async function update(): Promise<Said> {
  restart()
  try { return { pass: (await refreshUsageDatabase()).pass } } catch (error) { return { failed: (error as Error).message } }
}
const calls = (): Record<string, number> => {
  try {
    return Object.fromEntries(database().prepare('SELECT p.name, count(*) AS n FROM calls c JOIN providers p ON p.id = c.provider_id WHERE c.counted = 1 GROUP BY p.name').all()
      .map(row => [String(row['name']), Number(row['n'])]))
  } catch { return {} }
}
const claude = join(home, '.claude', 'projects', '-work-beside', 'beside.jsonl')
const at = (minute: number) => ({ sessionId: 'beside', cwd: '/work/beside', timestamp: `2026-11-30T10:0${minute}:00.000Z` })
const line = (n: number) => [{ ...at(n), type: 'user', message: { role: 'user', content: 'fix it' } }, { ...at(n), type: 'assistant', message: {
  id: `beside-${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, output_tokens: 20 } } }]
  .map(row => JSON.stringify(row) + '\n').join('')

const entries = readdirSync(home, { recursive: true, withFileTypes: true }).map(entry => ({ path: join(entry.parentPath, entry.name), folder: entry.isDirectory() }))
  // Not one above the Claude log or above what CodeBurn keeps itself.
  .filter(({ path }) => ![claude, ...own].some(other => other.startsWith(path + '/')))
mkdirSync(join(claude, '..'), { recursive: true })
writeFileSync(claude, line(1))
await update()
const whole = calls()
restart()
own.forEach((path, i) => cpSync(path, join(home, 'whole', String(i)), { recursive: true }))

const isStore = (path: string) => {
  const file = openSync(path, 'r')
  try { const head = Buffer.alloc(15); readSync(file, head); return head.toString() === 'SQLite format 3' } finally { closeSync(file) }
}
const away = join(home, 'away')
const linked = (to: (path: string) => string) => (path: string) => {
  renameSync(path, away)
  symlinkSync(to(path), path)
  return () => { unlinkSync(path); renameSync(away, path) }
}
const shut = (mode: number, back: number) => (path: string) => { chmodSync(path, mode); return () => chmodSync(path, back) }
/** Each returns what undoes it. */
const ways: Record<string, { folder: boolean; make(path: string): () => void }> = {
  'a link to nothing': { folder: false, make: linked(() => join(home, 'not-there')) },
  'a link to itself': { folder: false, make: linked(path => path) },
  'a locked file': { folder: false, make: shut(0, 0o600) },
  'a shut folder': { folder: true, make: shut(0, 0o700) },
  'a folder nobody may enter': { folder: true, make: shut(0o600, 0o700) },
  'a folder that is a link to itself': { folder: true, make: linked(path => path) },
  // Another program writes to it. It is not changed by that, so the next update has to try it again by itself.
  'a store that is held': { folder: false, make: path => {
    const holder = new DatabaseSync(path)
    holder.exec('BEGIN EXCLUSIVE')
    return () => { holder.exec('ROLLBACK'); holder.close() }
  } },
}
const wrong: unknown[] = []
let cases = 0
for (const [name, { folder, make }] of Object.entries(ways)) for (const { path } of entries.filter(entry => entry.folder === folder)) {
  if (chosen.length && !chosen.includes(name) || name === 'a store that is held' && !isStore(path)) continue
  for (const filled of [false, true]) {
    restart()
    own.forEach((path, i) => { rmSync(path, { recursive: true, force: true }); if (filled) cpSync(join(home, 'whole', String(i)), path, { recursive: true }) })
    writeFileSync(claude, line(1))
    if (filled) await update()
    const undo = make(path)
    const said: Said[] = []
    let seen: Record<string, number>
    try {
      said.push(await update())
      appendFileSync(claude, line(5))
      said.push(await update())
      seen = calls()
      said.push(await update())
    } finally { undo() }
    said.push(await update())
    const back = calls()
    cases++
    const rest = Object.keys(whole).filter(other => other !== 'claude')
    const passes = name === 'a store that is held' ? ['all', 'none'] : ['none']
    const right = said.every(({ failed }) => !failed) && seen['claude'] === whole['claude']! + 1 && passes.includes(said[2]!.pass!)
      && (name === 'a store that is held' || said[1]!.pass === 'files') && (!filled || rest.every(other => seen[other] === whole[other])) && rest.every(other => back[other] === whole[other])
    if (!right) wrong.push({ name, path: relative(home, path), filled, said, whole, seen, back })
  }
}
restart()
console.log(JSON.stringify({ cases, wrong }))
process.exit(0)
