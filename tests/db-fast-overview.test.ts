// The Overview from the stored sums, asked as the desktop app asks it, against what the logs say.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { statusSelection } from '../src/cli-date.js'
import { configureSqliteUsage } from '../src/db/cli.js'
import { withUsageSnapshot } from '../src/db/context.js'
import { snapshot, withReportDatabase } from '../src/db/snapshot.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { alike, both, claude, CLOCK, codex, copilot, world, type Server } from './db-route-world.js'
import { jsonl, write } from './fixtures/served/index.js'

const overview = (...args: string[]) => ['status', '--format', 'menubar-json', ...args, '--no-timeline', '--no-optimize', '--no-pull-requests']
const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11 })

let w: ReturnType<typeof world>
let mine: Server
let logs: Server

type Tool = [name: string, input: Record<string, unknown>]
type Step = { id: string; at: string; ask?: string; tools?: Tool[]; model?: string; branch?: string; cwd?: string; n: number }
/** A Claude log whose replies use the given tools. */
function toolLog(file: string, session: string, steps: Step[], more = {}) {
  write(join(w.home, '.claude', 'projects', file), jsonl(...steps.flatMap(({ id, at, ask, tools = [], model = 'claude-sonnet-4-5', branch, cwd = '/work/tool', n }) => {
    const meta = { sessionId: session, cwd, timestamp: at, ...(branch && { gitBranch: branch }), ...more }
    return [
      ...(ask ? [{ ...meta, type: 'user', message: { role: 'user', content: ask } }] : []),
      { ...meta, type: 'assistant', message: { id, type: 'message', role: 'assistant', model, usage: usage(n),
        content: tools.length ? tools.map(([name, input], i) => ({ type: 'tool_use', id: `${id}-${i}`, name, input })) : [{ type: 'text', text: 'ok' }] } },
    ]
  })))
}
const edit = (file: string): Tool => ['Edit', { file_path: file, old_string: 'a', new_string: 'b' }]
const test: Tool = ['Bash', { command: 'npm test' }]

beforeAll(async () => {
  w = world()
  for (const [d, day] of ['2026-09-20', '2026-09-21', '2026-09-22'].entries()) claude(w.home, 's' + d, [
    { id: 'a' + d, at: `${day}T08:00:00.000Z`, usage: usage(3 * d + 1), model: 'claude-opus-4-6', edit: true },
    { id: 'b' + d, at: `${day}T09:00:00.000Z`, usage: usage(3 * d + 2), ask: 'explain how the reader works' },
    { id: 'c' + d, at: `${day}T10:00:00.000Z`, usage: usage(3 * d + 3), edit: true, ask: 'no, that is wrong, revert it' },
  ])
  // One turn from the evening into the night, with an edit on each side and a retry after midnight.
  toolLog('-work-tool/night.jsonl', 'night', [
    { id: 'n1', at: '2026-09-20T23:40:00.000Z', ask: 'add a new export command', tools: [edit('/work/tool/src/x.ts')], branch: 'night', n: 11 },
    { id: 'n2', at: '2026-09-20T23:58:00.000Z', ask: 'fix the failing parser test', tools: [test], branch: 'night', n: 12 },
    { id: 'n3', at: '2026-09-21T00:04:00.000Z', tools: [edit('/work/tool/src/x.ts')], branch: 'night', model: 'claude-haiku-4-5', n: 13 },
    { id: 'n4', at: '2026-09-21T00:06:00.000Z', tools: [test], branch: 'night', n: 14 },
    { id: 'n5', at: '2026-09-21T00:09:00.000Z', tools: [edit('/work/tool/src/x.ts')], branch: 'night', n: 15 },
    { id: 'n6', at: '2026-09-21T00:30:00.000Z', ask: 'thanks, and now the docs', tools: [edit('/work/tool/docs/a.md')], n: 16 },
  ])
  // Tools of every kind, a helper of the session, and a log that goes on in another folder.
  toolLog('-work-tool/kinds.jsonl', 'kinds', [
    { id: 'k1', at: '2026-09-18T10:00:00.000Z', ask: 'look at the open issues', tools: [['mcp__github__list_issues', {}], ['Skill', { skill: 'review' }]], branch: 'main', n: 21 },
    { id: 'k2', at: '2026-09-18T10:05:00.000Z', ask: 'let a helper do it', tools: [['Agent', { subagent_type: 'reviewer', description: 'x', prompt: 'y' }]], branch: 'side', n: 22 },
    { id: 'k3', at: '2026-09-18T11:00:00.000Z', ask: 'and now the other one', tools: [edit('/work/other/b.ts')], cwd: '/work/other', branch: 'main', n: 23 },
  ])
  toolLog('-work-tool/kinds/subagents/agent-h1.jsonl', 'kinds', [
    { id: 'h1', at: '2026-09-18T10:06:00.000Z', ask: 'y', tools: [edit('/work/tool/src/x.ts')], model: 'claude-haiku-4-5', n: 24 },
  ], { isSidechain: true, agentId: 'h1' })
  // A turn that goes on in another folder after midnight.
  toolLog('-work-tool/moves.jsonl', 'moves', [
    { id: 'm1', at: '2026-09-12T23:50:00.000Z', ask: 'fix the failing parser test', tools: [edit('/work/tool/src/y.ts')], n: 31 },
    { id: 'm2', at: '2026-09-13T00:05:00.000Z', tools: [edit('/work/other/c.ts')], cwd: '/work/other', n: 32 },
  ])
  codex(join(w.home, '.codex'), 'x', ['2026-09-20T10:00:00.000Z', '2026-09-21T10:00:00.000Z'])
  copilot(w.home, ['2026-09-21T12:00:00.000Z', '2026-09-22T12:00:00.000Z'])
  w.refresh()
  w.note()
  mine = w.server()
  logs = w.logs()
}, 120_000)
afterAll(() => w.end())

const day = (from: string, to = from) => ['--period', 'week', '--from', from, '--to', to]

it('gives what the logs give, for every period, day and tool', async () => {
  let used = 0
  for (const range of [
    ['--period', 'today'], ['--period', 'week'], ['--period', '30days'], ['--period', 'month'], ['--period', 'all'], ['--period', 'lifetime'],
    day('2026-09-18'), day('2026-09-20'), day('2026-09-21'), day('2026-09-21', '2026-09-22'), day('2026-08-01', '2026-08-02'),
  ]) for (const provider of ['all', 'claude', 'codex', 'copilot']) {
    const args = overview(...range, '--provider', provider)
    expect(await both(mine, logs, args), args.join(' ')).toBe('database')
    if (JSON.parse((await mine.ask(args)).output).current.calls > 0) used++
  }
  expect(used).toBeGreaterThan(25)
}, 120_000)

it('has a row in every card the logs fill', async () => {
  const { current } = JSON.parse((await mine.ask(overview('--period', '30days'))).output)
  for (const card of ['topProjects', 'topSessions', 'topModels', 'topActivities', 'tools', 'skills', 'subagents', 'mcpServers', 'modelEfficiency', 'topReworkedFiles', 'byBranch', 'providerDetails'])
    expect(current[card].length, card).toBeGreaterThan(0)
  expect(current.workflow.corrections).toBe(3)
  expect(current.workflow.medianTimeToFirstEditMs).not.toBeNull()
  expect(current.retryTax.retries).toBeGreaterThan(0)
})

it('leaves days to the logs that begin with the second part of a turn, which is a turn of its own there', async () => {
  const turns = async (args: string[]) => JSON.parse((await mine.ask(args)).output).current.topActivities.reduce((sum: number, kind: { turns: number }) => sum + kind.turns, 0)
  for (const [range, source] of [[day('2026-09-12'), 'database'], [day('2026-09-12', '2026-09-13'), 'database'], [day('2026-09-13'), 'question'], [day('2026-09-13', '2026-09-14'), 'question']] as const) {
    for (const provider of ['all', 'claude']) {
      const args = overview(...range, '--provider', provider)
      expect(await both(mine, logs, args), args.join(' ')).toBe(source)
      // Of all tools together the logs show the saved day, which has the turn on the day before.
      expect(await turns(args), args.join(' ')).toBe(provider === 'all' && source === 'question' ? 0 : 1)
    }
  }
}, 60_000)

it('leaves to the logs what the stored sums do not hold', async () => {
  const today = ['--period', 'today']
  for (const args of [[...overview(...today), '--project', 'app'], [...overview(...today), '--exclude', 'app']]) {
    expect(await both(mine, logs, args), args.join(' ')).toBe('filter')
  }
  // A tool that never left anything.
  expect(await both(mine, logs, overview(...today, '--provider', 'gemini'))).toBe('question')
  for (const args of [[...overview(...today), '--scope', 'combined'], overview(...today).filter(arg => arg !== '--no-optimize')]) {
    const answer = await mine.ask(args)
    expect(answer, args.join(' ')).toMatchObject({ ok: true, source: 'logs' })
    expect(answer.reason, args.join(' ')).toBeUndefined()
  }
}, 60_000)

it('keeps a session whose log is gone, as the existing reader of the database does', async () => {
  rmSync(join(w.home, '.claude', 'projects', '-work-tool', 'night.jsonl'))
  w.refresh()
  const db = new DatabaseSync(w.file, { readOnly: true })
  expect(db.prepare('SELECT count(*) n FROM sessions WHERE retained_since IS NOT NULL').get()!.n).toBe(1)
  db.close()
  for (const [key, value] of Object.entries({ ...w.env, CODEBURN_DB_PATH: w.file })) if (key !== 'PATH' && key !== 'NODE_OPTIONS') vi.stubEnv(key, value)
  vi.setSystemTime(new Date(CLOCK))
  try {
    await configureSqliteUsage()
    for (const selection of [{ period: 'today' }, { period: 'week' }, { period: 'all' }, { day: '2026-09-20' }, { day: '2026-09-21' }]) for (const provider of ['all', 'claude']) {
      const { periodInfo } = statusSelection(selection)
      const opts = { provider, optimize: false, timeline: false, pullRequests: false }
      const at = JSON.stringify({ ...selection, provider })
      const [answer, existing] = await withReportDatabase(async source => [
        await snapshot(source, true).fast!.overview({ ...periodInfo, ...opts }),
        await withUsageSnapshot(snapshot(source), () => buildMenubarPayloadForRange(periodInfo, opts)),
      ])
      expect(answer, at).toBeDefined()
      alike(JSON.parse(JSON.stringify(answer)), JSON.parse(JSON.stringify(existing)), at)
    }
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
}, 60_000)

it('does not count a call of a deleted log on two days after a change of the time zone', async () => {
  const zone = { TZ: 'Asia/Tokyo' }
  w.refresh(zone)
  w.note()
  const [there, logsThere] = [w.server(zone), w.logs(zone)]
  for (const provider of ['all', 'claude']) expect(await both(there, logsThere, overview('--period', '30days', '--provider', provider)), provider).toBe('question')
  expect(await both(there, logsThere, overview('--period', '30days', '--provider', 'codex'))).toBe('database')
}, 60_000)
