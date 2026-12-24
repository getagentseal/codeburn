// The sessions list and its contributions from the database, on homes made by chance: every answer must be the one the logs give.
// SEEDS=100-150 asks others than the seeds kept here, and SEEDS_OUT is the file that says what differs.
import { appendFileSync, cpSync, mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { alike, both, world, type Server } from './db-route-world.js'
import { run } from './fixtures/served/index.js'
import { randomHome } from './random-sessions.js'

const wanted = process.env['SEEDS']?.split('-').map(Number)
const seeds = wanted ? Array.from({ length: (wanted[1] ?? wanted[0]!) - wanted[0]! + 1 }, (_, i) => wanted[0]! + i) : [3, 20, 64, 114, 120]
type Rows = Array<Record<string, unknown>>
const plain = (output: string) => JSON.parse(output, (key, value: unknown) => key === 'branch' || key === 'retained' ? undefined : value) as Rows
const day = (d: number) => `2026-09-${String(d).padStart(2, '0')}`

it.each(seeds)('home %i', async seed => {
  const w = world()
  const servers: Server[] = []
  const start = (server: Server) => { servers.push(server); return server }
  try {
    const { env, remove } = await randomHome(seed, w.home)
    mkdirSync(w.home + '/cache', { recursive: true })
    // Antigravity's status line writes into the cache folder.
    cpSync(w.home + '/cache', w.home + '/cache-of-the-old-way', { recursive: true })
    w.refresh(env)
    w.note({}, -1)
    // The logs name some folders in other words when they are read for the first time.
    run({ ...w.env, ...env, CODEBURN_DB: 'off', CODEBURN_CACHE_DIR: w.home + '/cache-of-the-old-way' }, 'sessions', '--format', 'json', '--period', 'lifetime')
    const db = new DatabaseSync(w.file, { readOnly: true })
    const used = db.prepare('SELECT p.name, min(d.day) first, max(d.day) last FROM session_day d JOIN providers p ON p.id = d.provider_id GROUP BY 1').all() as Array<{ name: string; first: number; last: number }>
    db.close()
    const written = (d: number) => String(d).replace(/(....)(..)(..)/, '$1-$2-$3')
    const tools = [...new Set(['all', ...used.map(tool => ['cursor', 'cursor-agent'].includes(tool.name) ? 'grok' : tool.name)])].filter(tool => wanted || ['all', 'claude', 'codex'].includes(tool))
    // From narrow to wide: a server that was asked for more keeps some of it.
    const ranges = [[day(22), day(22)], [day(8 + seed % 14), day(8 + seed % 14)], [day(9 + seed % 5), day(13 + seed % 9)], [day(23), day(24)], ...(wanted ? used.map(tool => [written(tool.first), written(tool.first)]) : [])].map(([from, to]) => ['--from', from!, '--to', to!])
    const asked = [['--period', 'today'], ...ranges, ['--period', 'week'], ['--period', '30days'], ['--period', 'all'], ['--period', 'lifetime']]
    const mine = start(w.server(env))
    let logs = start(w.logs(env))
    const told: Record<string, number> = {}
    const before = new Map<string[], Rows>()
    const differs: string[] = []
    for (const range of asked) for (const tool of tools) {
      const list = ['sessions', '--format', 'json', '--provider', tool, ...range]
      const drill = [...list, '--contributions']
      for (const args of [list, drill, ...(tool === 'all' ? [0, 1, 2].map(i => [...drill, '--part', `${i}/3`]) : [])]) {
        let from: string
        try { from = String(await both(mine, logs, args)) } catch {
          logs = start(w.logs(env))
          try { from = 'fresh ' + await both(mine, logs, args) } catch (error) { from = 'DIFFERENT'; differs.push(`${seed} ${args.slice(3).join(' ')}: ${String((error as Error).message).split('\n')[0]!.replace(args.join(' '), '').slice(0, 260)}`) }
        }
        told[from] = (told[from] ?? 0) + 1
        if (from === 'database' && ['all', 'claude', 'codex'].includes(tool) && !args.includes('--part')) before.set(args, plain((await mine.ask(args)).output))
      }
    }
    // Without two of the logs everything stays as it was.
    const gone = remove()
    w.refresh(env)
    logs = start(w.logs(env))
    w.note({}, -1)
    for (const [args, was] of before) {
      const answer = await mine.ask(args)
      const from = 'kept ' + (answer.reason ?? answer.source)
      told[from] = (told[from] ?? 0) + 1
      if (answer.source !== 'database') continue
      const rows = plain(answer.output)
      const fits = (row: Rows[number], others: Rows) => others.some(other => { try { alike(row, other); return true } catch { return false } })
      const ids = (from: Rows) => from.map(row => row['provider'] + ' ' + row['sessionId']).sort().join()
      // A session with a second log is read from that one, and marked as kept. A fork gets its copied beginning back, and with it another branch.
      let odd = rows.filter(row => !fits(row, was))
      if (odd.length) { const now = plain((await logs.ask(args)).output); odd = odd.filter(row => !fits(row, now)) }
      if (odd.length || ids(rows) !== ids(was)) differs.push(`${seed} KEPT ${args.slice(3).join(' ')}: ${ids(rows) === ids(was) ? '' : 'OTHER SESSIONS '}${odd.map(row => row['sessionId'])} (${gone.map(file => file.slice(w.home.length)).join(', ')})`)
    }
    if (wanted) appendFileSync(process.env['SEEDS_OUT'] ?? 'seeds.txt', `SEED ${seed} ${JSON.stringify(told)}\n${differs.map(line => '  ' + line + '\n').join('')}`)
    else {
      expect(differs).toEqual([])
      expect(told['database']).toBeGreaterThan(30)
    }
  } finally {
    for (const { pid } of servers) process.kill(pid, 'SIGKILL')
    await w.end()
  }
}, 120_000)
