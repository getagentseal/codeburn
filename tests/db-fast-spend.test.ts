// The Spend screens and the two other compare screens from the stored sums. Every answer must be the one the logs give.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { alike, both, claude, codex, copilot, world, type Reply, type Server } from './db-route-world.js'
import { jsonl, run, write } from './fixtures/served/index.js'

let w: ReturnType<typeof world>
let mine: Server
let logs: Server
let sessions: Server
/** The worker looked a moment later than the clock that stands still says, so that a file event which the system delivers late does not count. */
const note = (waiting: Record<string, number> = {}, of = w) => of.note(waiting, -1000)

const at = (day: number, time: string) => `2026-09-${String(day).padStart(2, '0')}T${time}:00.000Z`
const usage = (n: number) => ({ input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11, cache_creation_input_tokens: 300 * n })
const [opus, sonnet, haiku] = ['claude-opus-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5']

/** Two folders and what one session did in both, an edit over midnight, branches that change, a model without a price, a log of a month ago, and
 * three tools. */
beforeAll(async () => {
  w = world()
  let n = 0
  const reply = (day: number, time: string, more: Partial<Reply> = {}): Reply => ({ id: 'm' + ++n, at: at(day, time), usage: usage(n), ...more })
  claude(w.home, 'app', [
    reply(16, '08:00', { model: opus, edit: true, branch: null }), reply(16, '09:00', { branch: 'main' }), reply(17, '09:00', { edit: true, branch: 'feature' }),
    reply(19, '23:59', { model: opus, edit: true, branch: 'feature' }), reply(20, '00:01', { ask: '', model: opus, edit: true, branch: 'feature' }),
    reply(20, '09:00', { model: haiku, branch: 'main' }), reply(22, '10:00', { model: opus, edit: true }), reply(22, '10:01', { ask: '', edit: true }),
  ])
  claude(w.home, 'both', [
    reply(18, '10:00', { edit: true }), reply(18, '11:00', { cwd: '/work/lib', edit: true, model: opus }), reply(21, '11:00', { cwd: '/work/lib' }),
    reply(21, '23:58', { asked: at(21, '23:50'), edit: true, model: haiku }), reply(22, '00:02', { ask: '', cwd: '/work/lib', model: haiku }),
  ])
  claude(w.home, 'lib', [reply(14, '10:00', { model: 'mystery-9' }), reply(15, '10:00', { edit: true }), reply(21, '10:00', { model: opus, edit: true, branch: 'fix' })], '/work/lib')
  claude(w.home, 'old', [{ ...reply(1, '10:00', { edit: true }), at: '2026-08-10T10:00:00.000Z' }], '/work/old')
  claude(w.home, 'gone', [reply(17, '12:00', { edit: true, model: opus }), reply(20, '12:00')], '/work/app')
  const repo = join(w.home, 'work', 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = https://example.com/one/repo.git\n')
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  claude(w.home, 'repo', [reply(18, '12:00', { branch: null }), reply(20, '12:00', { branch: null, edit: true }), reply(21, '12:00', { branch: 'late' })], repo)
  codex(join(w.home, '.codex'), 'x', [at(15, '10:00'), at(20, '10:00'), at(21, '10:00')])
  codex(join(w.home, '.codex'), 'kept', [at(17, '10:00'), at(20, '11:00')])
  copilot(w.home, [at(21, '12:00'), at(22, '12:00')])
  w.refresh()
  note()
  mine = w.server()
  logs = w.logs()
  sessions = w.sessions()
}, 120_000)
afterAll(() => w.end(), 60_000)

const on = (from: number, to = from) => ['--from', at(from, '').slice(0, 10), '--to', at(to, '').slice(0, 10)]
const ranges = [['--period', 'today'], on(20), on(19), on(21), on(16, 22), ['--period', '30days'], ['--period', 'all'], ['--period', 'lifetime'], ['--from', '2026-09-02', '--to', '2026-09-03']]
const tools = [[], ['--provider', 'claude'], ['--provider', 'codex'], ['--provider', 'copilot']]

const flow = ['spend', '--format', 'flow-json']
const periods = ['compare-periods', '--format', 'json']
const drill = ['compare-periods', '--format', 'sessions']
const branches = ['spend', '--format', 'branch-json']
const cohort = ['compare', '--format', 'cohort-json']
const against = (a: [number, number], b: [number, number]) => [['--from-a', a[0]], ['--to-a', a[1]], ['--from-b', b[0]], ['--to-b', b[1]]].flatMap(([flag, day]) => [String(flag), at(Number(day), '').slice(0, 10)])
const pairs = [[], against([19, 19], [20, 20]), against([14, 17], [18, 21]), against([21, 21], [22, 22]), against([1, 11], [12, 22]), against([2, 3], [4, 5]), against([16, 19], [17, 20]), against([13, 15], [14, 16])]

/** Asks both ways, and says which questions the database did not take. */
async function missed(questions: string[][], other = logs) {
  const left: string[] = []
  for (const question of questions) {
    const source = await both(mine, other, question)
    if (source !== 'database') left.push(`${question.join(' ')}: ${source}`)
  }
  return left
}
const each = (command: string[], options: string[][]) => tools.flatMap(tool => options.map(option => [...command, ...option, ...tool]))
/** The two Codex sessions cost the same there, each in a folder of its own, and the store does not say which one was met first. */
const level = (command: string[]) => [[], ['--provider', 'codex']].flatMap(tool => [on(20), on(16, 22)].map(range => `${[...command, ...range, ...tool].join(' ')}: question`))

describe('from the database', () => {
  it('Spend flow', async () => {
    expect(await missed(each(flow, ranges))).toEqual([])
  }, 60_000)

  it('Spend by branch', async () => {
    expect(await missed(each(branches, ranges))).toEqual(level(branches))
    const { projects } = JSON.parse((await mine.ask([...branches, ...on(16, 20)])).output)
    // A branch that was named only after these days, and a repository by its remote.
    expect(projects.find((project: { label: string }) => project.label === 'repo')).toMatchObject({ originKey: 'example.com/one/repo', branches: [{ branch: null }] })
  }, 60_000)

  it('Compare in cohort mode', async () => {
    const two = ['--model-a', opus!, '--model-b', sonnet!]
    const questions = [cohort, [...cohort, ...two], [...cohort, ...two, '--category', 'coding'], [...cohort, ...two, '--category', 'debugging'], [...cohort, ...two, '--project-id', '/work/lib'],
      [...cohort, '--model-a', haiku!, '--model-b', opus!]]
    const left = []
    for (const question of [...each(cohort, ranges), ...questions.slice(1).flatMap(question => ranges.flatMap(range => [[], ['--provider', 'claude']].map(tool => [...question, ...range, ...tool])))]) {
      // A model without work in the range is a mistake, which the logs word.
      const old = await logs.ask(question)
      if (old.ok) left.push(...await missed([question]))
      else expect(await mine.ask(question)).toMatchObject({ ok: false, error: old.error })
    }
    // Today starts in the middle of a turn that went on in another folder. The stored turns do not say which of the two has the edit then.
    expect(left.filter(question => !question.includes('--period today'))).toEqual(level(cohort))
    expect(left).toHaveLength(2 * questions.length + 4)
  }, 60_000)

  it('Compare periods', async () => {
    expect(await missed(each(periods, [...pairs, [...pairs[2]!, '--no-with-history']]), sessions)).toEqual([])
  }, 60_000)

  it('the sessions behind a line of Compare periods', async () => {
    const lines = [['project', '/work/app'], ['project', '/work/lib'], ['project', '/nowhere'], ['model', 'Opus 4.6'], ['model', 'Sonnet 4.5'], ['model', 'mystery-9'], ['model', 'none']]
    expect(await missed(lines.flatMap(([dimension, key]) => each([...drill, '--dimension', dimension!, '--key', key!], pairs)), sessions)).toEqual([])
  }, 60_000)
})

it('gives the period answers of the command', async () => {
  for (const question of [[...periods, ...pairs[2]!], [...drill, ...pairs[4]!, '--dimension', 'model', '--key', 'Opus 4.6']]) {
    const answer = await mine.ask(question)
    expect(answer.source).toBe('database')
    alike(JSON.parse(answer.output), run({ ...w.env, CODEBURN_DB: 'off', CODEBURN_CACHE_DIR: join(w.home, 'cache-of-the-old-way') }, ...question))
  }
}, 60_000)

it('leaves a project filter, a part of a day and a moved folder to the logs', async () => {
  const project = ['--project', 'app']
  expect(await both(mine, logs, [...flow, '--period', 'week', ...project])).toBe('filter')
  expect(await both(mine, logs, [...flow, '--to', '2026-09-20'])).toBe('days')
  expect(await both(mine, logs, [...cohort, '--period', 'week', ...project])).toBe('filter')
  expect(await both(mine, logs, [...branches, '--period', 'week', ...project])).toBe('filter')
  note({ repositories: 0 })
  expect(await both(mine, logs, [...branches, '--period', 'week'])).toBe('question')
  note({ folders: 0 })
  expect(await both(mine, logs, [...flow, '--period', 'week'])).toBe('question')
  expect(await both(mine, logs, [...cohort, '--period', 'week'])).toBe('question')
  // What the resident server never took goes to a program of its own again.
  for (const question of [[...periods, ...pairs[2]!], [...drill, ...pairs[2]!, '--dimension', 'project', '--key', '/work/app']]) {
    expect(await mine.ask(question)).toMatchObject({ ok: false, refused: true, source: 'logs', reason: 'question' })
    note()
    expect(await mine.ask([...question, ...project])).toMatchObject({ ok: false, refused: true, source: 'logs', reason: 'filter' })
    expect(await logs.ask(question)).toMatchObject({ ok: false, refused: true })
    note({ folders: 0 })
  }
  note()
}, 60_000)

it('shows the finer time of a first or last call as its tool wrote it', async () => {
  const other = world()
  try {
    const fine = (day: number, digits: string) => at(day, '10:00').replace('000Z', digits + 'Z')
    codex(join(other.home, '.codex'), 'fine', [at(12, '10:00'), fine(17, '000123'), at(21, '10:00')])
    // Several in one millisecond, of which the first as a text is not the first in time: Z comes after every digit.
    codex(join(other.home, '.codex'), 'dense', [fine(17, '000900'), fine(17, '000'), fine(17, '000100'), fine(18, '000400'), fine(18, '000')])
    claude(other.home, 's', [{ id: 'm1', at: at(20, '09:00'), edit: true }])
    other.refresh()
    note({}, other)
    const [own, old] = [other.server(), other.logs()]
    for (const question of [branches, cohort, ['compare', '--format', 'json']]) {
      // The report by branch shows the time of one call, and nobody can say which of a millisecond is met first.
      const dense = question === branches ? 'question' : 'database'
      expect(await both(own, old, [...question, '--period', 'all'])).toBe(dense)
      expect(await both(own, old, [...question, ...on(16, 18)])).toBe(dense)
      expect(await both(own, old, [...question, ...on(12, 16)])).toBe('database')
    }
  } finally {
    await other.end()
  }
}, 60_000)

it('shows folders without work in the order of the logs', async () => {
  const other = world()
  try {
    // It only started an agent, for a pull request.
    const starter = (name: string) => {
      const row = (type: string, content: unknown, more = {}) => ({ type, sessionId: name, cwd: `/work/${name}`, timestamp: at(2, '09:00'), message: content, ...more })
      write(join(other.home, '.claude', 'projects', `-work-${name}`, `${name}.jsonl`), jsonl(
        row('user', { role: 'user', content: 'go' }),
        row('assistant', { id: name, type: 'message', role: 'assistant', model: sonnet, usage: usage(3), content: [{ type: 'tool_use', id: 'launch-' + name, name: 'Agent', input: { subagent_type: 'Explore', description: 'x', prompt: 'x' } }] }),
        row('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'launch-' + name, content: 'ok' }] }, { toolUseResult: { status: 'completed', agentId: 'agent' + name } }),
        { type: 'pr-link', sessionId: name, cwd: `/work/${name}`, timestamp: at(2, '09:01'), prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', prRepository: 'acme/app' }))
    }
    starter('later')
    claude(other.home, 's', [{ id: 'm1', at: at(21, '09:00'), edit: true }])
    other.refresh()
    starter('early')
    other.refresh()
    note({}, other)
    const own = other.server()
    expect(await both(own, other.logs(), [...cohort, ...on(21)])).toBe('database')
    expect(JSON.parse((await own.ask([...cohort, ...on(21)])).output).projects.map((project: { id: string }) => project.id)).toEqual(['/work/app', '/work/early', '/work/later'])
  } finally {
    await other.end()
  }
}, 60_000)

it('takes the spend before the first branch as that of an unknown one for a whole log of Claude, and of no other tool', async () => {
  const other = world()
  try {
    // The log names its branch in another folder, and Copilot on another day.
    claude(other.home, 'late', [{ id: 'm1', at: at(20, '09:00'), branch: null, usage: usage(1) }, { id: 'm2', at: at(21, '09:00'), cwd: '/work/lib', branch: 'late', usage: usage(2) }])
    const event = (id: string, time: string, context: object) => [{ type: 'session.context_changed', timestamp: time, data: { cwd: '/work/app', ...context } }, { type: 'user.message', timestamp: time, data: { content: 'fix it', interactionId: id } },
      { type: 'assistant.message', timestamp: time, id: 'e' + id, data: { messageId: 'm' + id, model: 'gpt-5.4', outputTokens: 100, apiCallId: 'api-' + id, interactionId: id, toolRequests: [] } }]
    write(join(other.home, '.copilot', 'session-state', 's1', 'events.jsonl'), jsonl({ type: 'session.start', timestamp: at(20, '10:00'), data: { sessionId: 's1', startTime: at(20, '10:00'), context: { cwd: '/work/app' } } },
      ...event('p1', at(20, '10:00'), {}), ...event('p2', at(21, '10:00'), { branch: 'copilot/x' })))
    other.refresh()
    note({}, other)
    const [fast, built, right] = [other.server(), other.sessions(), other.logs()]
    for (const range of [on(20), on(21), on(20, 21)]) for (const tool of tools) {
      const question = [...branches, ...range, ...tool]
      await both(fast, right, question)
      alike(JSON.parse((await built.ask(question)).output), JSON.parse((await right.ask(question)).output), question.join(' '))
    }
  } finally {
    await other.end()
  }
}, 60_000)

it('keeps the numbers of a session whose log is gone', async () => {
  const questions = [...each(flow, ranges), ...each(branches, ranges), ...each(cohort, ranges.slice(1)), ...each(periods, pairs), ...each([...drill, '--dimension', 'project', '--key', '/work/app'], pairs)]
  const answers = async () => { const all = []; for (const question of questions) all.push(await mine.ask(question)); return all }
  const before = await answers()
  rmSync(join(w.home, '.claude', 'projects', '-work-app', 'gone.jsonl'))
  rmSync(join(w.home, '.codex', 'sessions', '2026', '09', '20', 'rollout-kept.jsonl'))
  w.refresh()
  note()
  const after = await answers()
  // The logs do not have it any more, so what is asked of them loses it.
  const left = questions.filter((_, i) => after[i]!.source !== 'database')
  expect(left.map(question => question.join(' ') + ': question')).toEqual([...level(branches), ...level(cohort)])
  for (const [i, question] of questions.entries()) if (!left.includes(question)) alike(JSON.parse(after[i]!.output), JSON.parse(before[i]!.output), question.join(' '))
}, 120_000)
