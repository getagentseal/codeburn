// Made-up homes with what real ones have, thrown together by a number: the same number gives the same home. For holding the answers of the
// database against those of the logs.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { jsonl, write } from './fixtures/served/index.js'

/** The clock of these homes stands at 13:00 of this day. */
export const LAST = Date.parse('2026-09-22T13:00:00.000Z')
const [HOUR, DAY] = [3_600_000, 86_400_000]

export function dice(seed: number) {
  let state = seed * 7919 + 13
  const roll = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
  return { roll, chance: (of: number) => roll() < of, below: (n: number) => Math.floor(roll() * n), pick: <T>(from: readonly T[]): T => from[Math.floor(roll() * from.length)]! }
}
export type Dice = ReturnType<typeof dice>

const MODELS = ['claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-opus-4-6', 'claude-opus-4-6', 'claude-haiku-4-5', 'mystery-9', '<synthetic>']
const ASKS = ['fix the bug in the parser', 'refactor the reader', 'add a test for the reader', 'explain how it works', 'go on', 'write the docs', 'why does it crash', 'add a button']

/** Folders with remotes, a second checkout of one, a worktree, a folder in a repository, and folders that are not there. */
function folders(home: string) {
  const at = (name: string) => join(home, 'work', name)
  const repo = (path: string, remote?: string) => {
    mkdirSync(join(path, '.git'), { recursive: true })
    writeFileSync(join(path, '.git', 'config'), remote ? `[remote "origin"]\n\turl = ${remote}\n` : '[core]\n')
    writeFileSync(join(path, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  }
  repo(at('app'), 'git@github.com:acme/app.git')
  repo(at('app-again'), 'https://github.com/acme/app')
  repo(at('tool'), 'https://github.com/acme/tool.git')
  repo(at('other/tool'))
  for (const folder of ['app/sub', 'plain', 'plain/sub', 'app-tree', 'app/.git/worktrees/app-tree']) mkdirSync(at(folder), { recursive: true })
  writeFileSync(join(at('app-tree'), '.git'), `gitdir: ${at('app/.git/worktrees/app-tree')}\n`)
  writeFileSync(join(at('app/.git/worktrees/app-tree'), 'commondir'), '../..\n')
  writeFileSync(join(at('app/.git/worktrees/app-tree'), 'HEAD'), 'ref: refs/heads/tree\n')
  return [...['app', 'app/sub', 'app-tree', 'app-again', 'tool', 'other/tool', 'plain', 'plain/sub'].map(at), '/work/gone', '/work/gone/sub']
}

type Row = Record<string, unknown>

/** `grow` lets one log go on and may copy it, `remove` deletes some: for a home that was read before. */
export function randomHome(home: string, seed: number): { grow(): void; remove(): void } {
  const { roll, chance, below, pick } = dice(seed)
  const pulls = dice(seed + 20_000)
  const places = folders(home)
  const few = places.filter(() => chance(0.6))
  const place = () => pick(few.length > 1 ? few : places)
  const projects = join(home, '.claude', 'projects')
  const slug = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, '-')
  const files: string[] = []
  let calls = 0
  let agents = 0
  const usageOf = () => {
    // Some replies cost the same.
    const n = chance(0.15) ? 1 + below(3) : 10 + ++calls
    return { input_tokens: 1000 * n + 7, output_tokens: 100 * n + 3, cache_read_input_tokens: 5000 * n + 11, cache_creation_input_tokens: chance(0.5) ? 300 * n : 0, ...(chance(0.05) ? { speed: 'fast' } : {}) }
  }

  /** A log that grows by turns. Every row says where it works and on which branch. */
  function log(session: string, begin: number, folder: string, more: Row = {}) {
    const rows: Row[] = []
    const branches = pick([[null], ['main'], ['main', 'feature/a', 'fix'], [null, 'late'], ['main', null]])
    const state = { at: begin, folder, branch: pick(branches) }
    const say = (type: string, message: unknown, extra: Row = {}) => {
      rows.push({ type, sessionId: session, cwd: state.folder, ...(state.branch === null ? {} : { gitBranch: state.branch }), timestamp: new Date(state.at).toISOString(), message, ...more, ...extra })
    }
    const wait = (most: number) => { state.at += 1000 + below(most) }
    const file = () => join(state.folder, pick(['a.ts', 'b.ts']))
    const tool = (): Row => pick<() => Row>([
      () => ({ name: 'Edit', input: { file_path: file(), old_string: 'a', new_string: 'b' } }), () => ({ name: 'Edit', input: { file_path: file(), old_string: 'a', new_string: 'c' } }),
      () => ({ name: 'Write', input: { file_path: file(), content: 'x' } }), () => ({ name: 'Bash', input: { command: pick(['npm test', 'git commit -m x', 'rg foo', 'npm run build']) } }),
      () => ({ name: 'Read', input: { file_path: file() } }), () => ({ name: 'TodoWrite', input: { todos: [] } }), () => ({ name: 'EnterPlanMode', input: {} }), () => ({ name: 'mcp__ctx__search', input: { q: 'x' } }),
    ])()
    const reply = (content: Row[], extra: Row = {}) => {
      const model = pick(MODELS)
      const message = { id: 'm' + ++calls, type: 'message', role: 'assistant', model, content, usage: model === '<synthetic>' ? { input_tokens: 0, output_tokens: 0 } : usageOf() }
      // A reply is written while it grows.
      if (chance(0.1)) say('assistant', { ...message, usage: { ...message.usage, output_tokens: 1 } }, extra)
      say('assistant', message, extra)
    }
    const turn = (launch?: () => void) => {
      if (chance(0.25)) state.folder = place()
      if (chance(0.3)) state.branch = pick(branches)
      wait(chance(0.3) ? 40 * HOUR : 6 * HOUR)
      if (chance(0.25)) state.at = Math.max(state.at, state.at - state.at % DAY + DAY - 1 - below(HOUR / 4))
      say('user', { role: 'user', content: pick(ASKS) })
      for (let n = below(5); n >= 0; n--) {
        if (chance(0.12)) state.folder = place()
        if (chance(0.08)) state.branch = pick(branches)
        wait(chance(0.15) ? 5 * HOUR : HOUR / 6)
        const tools = Array.from({ length: below(3) }, (_, i) => ({ type: 'tool_use', id: `tu-${calls}-${i}`, ...tool() }))
        reply(tools.length ? tools : [{ type: 'text', text: chance(0.1) ? 'I made a mistake, let me fix that' : 'ok' }])
        if (launch && chance(0.15)) launch()
      }
    }
    return { rows, state, say, turn, reply, wait }
  }

  const save = (file: string, rows: Row[]) => { write(file, jsonl(...rows)); files.push(file) }
  const sessions: Array<{ id: string; folder: string; rows: Row[] }> = []
  for (let s = 0; s < 5 + below(4); s++) {
    const id = 's' + s
    const own = place()
    const begin = chance(0.2) ? LAST - (25 + below(30)) * DAY : LAST - below(15 * DAY)
    const at = (session: string, folder: string) => join(projects, slug(folder), session + '.jsonl')
    const it = log(id, begin, own)
    // Some logs begin as a copy of another one.
    const from = sessions.length && chance(0.2) ? pick(sessions) : undefined
    if (from) {
      const copied = from.rows.slice(0, 1 + below(from.rows.length))
      const keep = chance(0.5)
      it.rows.push(...copied.map(row => keep ? row : { ...row, sessionId: id }))
      it.state.at = Date.parse(String(copied.at(-1)!['timestamp']))
    }
    const launch = () => {
      const agent = 'g' + ++agents
      it.wait(HOUR / 60)
      if (pulls.chance(0.3)) {
        const prNumber = 1 + pulls.below(3)
        it.say('pr-link', undefined, { prNumber, prUrl: `https://github.com/acme/app/pull/${prNumber}`, prRepository: 'acme/app' })
      }
      it.reply([{ type: 'tool_use', id: 'launch-' + agent, name: chance(0.5) ? 'Agent' : 'Task', input: { subagent_type: 'Explore', description: agent, prompt: agent } }])
      if (chance(0.7)) it.say('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'launch-' + agent, content: 'ok' }] }, { toolUseResult: { status: 'completed', agentId: agent } })
      const child = log(id, it.state.at + below(chance(0.2) ? 30 * HOUR : HOUR / 6), chance(0.7) ? it.state.folder : place(), { isSidechain: true, agentId: agent })
      for (let n = below(2); n >= 0; n--) child.turn()
      const path = join(projects, slug(own), id, 'subagents', `agent-${agent}`)
      save(path + '.jsonl', child.rows)
      if (chance(0.8)) write(path + '.meta.json', JSON.stringify({ agentType: 'Explore', description: 'Look at it', toolUseId: 'launch-' + agent }))
    }
    for (let n = 1 + below(6); n >= 0; n--) it.turn(launch)
    // A session that goes on in the log of another folder, under the same name.
    if (chance(0.12)) {
      const cut = 1 + below(it.rows.length - 1)
      save(at(id, own), it.rows.slice(0, cut))
      const next = place()
      if (next === own) it.rows.length = cut
      else save(at(id, next), it.rows.slice(chance(0.5) ? cut : 0))
    } else save(at(id, own), it.rows)
    sessions.push({ id, folder: own, rows: it.rows })
  }
  codexLogs(home, { roll, chance, below, pick }, place, save)
  if (chance(0.6)) copilotLogs(home, { roll, chance, below, pick }, place, save)

  return {
    grow() {
      const goesOn = pick(files)
      if (goesOn.includes('.claude') && chance(0.5)) {
        const last = JSON.parse(readFileSync(goesOn, 'utf8').trim().split('\n').at(-1)!)
        const it = log(last.sessionId, Math.max(Date.parse(last.timestamp), LAST - 2 * DAY), last.cwd, last.agentId ? { isSidechain: true, agentId: last.agentId } : {})
        it.turn()
        appendFileSync(goesOn, jsonl(...it.rows))
      }
      if (chance(0.2)) copyFileSync(goesOn, goesOn.replace(/\.jsonl$/, '-copy.jsonl'))
    },
    remove() {
      for (let n = below(3); n >= 0; n--) rmSync(files.splice(below(files.length), 1)[0]!)
    },
  }
}

/** Codex: several turns, folders that change between them, copies of a thread, and threads of an agent. */
function codexLogs(home: string, { chance, below, pick }: Dice, place: () => string, save: (file: string, rows: Row[]) => void) {
  const threads: Array<{ id: string; rows: Row[]; at: number; total: number }> = []
  let n = 0
  for (let s = below(5); s > 0; s--) {
    const id = `0199-${s}`
    const from = threads.length ? pick(threads) : undefined
    const [fork, child] = [from && chance(0.3), from && chance(0.3)]
    let folder = place()
    let at = LAST - below(18 * DAY)
    let total = 0
    let day = 5 + s
    const rows: Row[] = [{ type: 'session_meta', timestamp: new Date(at).toISOString(), payload: { id, timestamp: new Date(at).toISOString(), cwd: folder, originator: 'codex_cli_rs', cli_version: '0.144.0',
      ...(chance(0.5) ? { git: { branch: pick(['main', 'codex/x']), repository_url: 'https://github.com/acme/app.git' } } : {}), ...(fork ? { forked_from_id: from!.id } : {}),
      ...(child ? { source: { subagent: { thread_spawn: { parent_thread_id: from!.id, depth: 1, agent_nickname: 'Ada', agent_role: 'worker' } } } } : {}) } }]
    if (fork) {
      at = Math.max(at, from!.at)
      total = from!.total
      if (from!.rows.length % 2) rows.push(...from!.rows)
      else {
        // Codex gives what it repeats the time of the fork, and may take longer over it than a reader takes for a copy. The fork is read last.
        day += 10
        rows[0]!['timestamp'] = new Date(at).toISOString()
        for (const row of from!.rows) rows.push({ ...row, timestamp: new Date(at += 400).toISOString() })
      }
    }
    for (let turn = 1 + below(5); turn >= 0; turn--) {
      at += 1000 + below(chance(0.3) ? 40 * HOUR : 4 * HOUR)
      if (chance(0.2)) folder = place()
      const when = () => new Date(at).toISOString()
      rows.push({ type: 'turn_context', timestamp: when(), payload: { turn_id: `${id}-${turn}`, model: pick(['gpt-5.4', 'gpt-5.3-codex']), cwd: folder } },
        { type: 'response_item', timestamp: when(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: pick(ASKS) }] } })
      for (let call = below(3); call >= 0; call--) {
        at += 1000 + below(chance(0.1) ? 8 * HOUR : HOUR / 6)
        if (chance(0.6)) rows.push({ type: 'response_item', timestamp: when(), payload: { type: 'function_call', name: pick(['apply_patch', 'exec_command']), call_id: `c-${id}-${n}`, arguments: JSON.stringify({ cmd: 'npm test' }) } })
        const [input, output] = chance(0.15) ? [700, 90] : [500 * ++n, 70 * n]
        total += input + output
        rows.push({ type: 'event_msg', timestamp: when(), payload: { type: 'token_count', info: {
          last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output },
          total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: total } } } })
      }
    }
    threads.push({ id, rows: rows.slice(1), at, total })
    save(join(home, '.codex', 'sessions', '2026', '09', String(day).padStart(2, '0'), `rollout-${id}.jsonl`), rows)
  }
}

/** Copilot says where and on which branch a session works, and when that changes. */
function copilotLogs(home: string, { chance, below, pick }: Dice, place: () => string, save: (file: string, rows: Row[]) => void) {
  for (let s = 1 + below(3); s > 0; s--) {
    const id = 'p' + s
    let at = LAST - below(12 * DAY)
    const when = () => new Date(at).toISOString()
    const branch = () => pick([{}, { branch: 'main' }, { branch: 'copilot/x' }])
    const rows: Row[] = [{ type: 'session.start', timestamp: when(), data: { sessionId: id, startTime: when(), context: { cwd: place(), ...branch() } } }]
    for (let n = below(6); n >= 0; n--) {
      at += 1000 + below(chance(0.3) ? 30 * HOUR : 5 * HOUR)
      if (chance(0.25)) rows.push({ type: 'session.context_changed', timestamp: when(), data: { cwd: place(), ...branch() } })
      rows.push({ type: 'user.message', timestamp: when(), data: { content: pick(ASKS), interactionId: `${id}-${n}` } },
        { type: 'assistant.message', timestamp: when(), id: `${id}-e${n}`, data: { messageId: `${id}-m${n}`, model: 'gpt-5.4', outputTokens: 100 + below(500), apiCallId: `${id}-api-${n}`, interactionId: `${id}-${n}`,
          toolRequests: chance(0.5) ? [{ toolCallId: `${id}-t${n}`, name: pick(['edit', 'bash', 'view']), arguments: { path: 'a.ts', command: 'npm test' } }] : [] } })
    }
    save(join(home, '.copilot', 'session-state', id, 'events.jsonl'), rows)
  }
}

/** Every log was last changed when it says its last line was written. */
export function dateLogs(home: string): void {
  for (const folder of ['.claude', '.codex', '.copilot']) {
    if (!existsSync(join(home, folder))) continue
    for (const name of readdirSync(join(home, folder), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'))) {
      const path = join(home, folder, name)
      const at = Math.max(...[...readFileSync(path, 'utf8').matchAll(/"timestamp":"([^"]+)"/g)].map(([, time]) => Date.parse(time!))) / 1000
      utimesSync(path, at, at)
    }
  }
}

export type Asked = { what: string; args: string[] }

/** The questions of the Spend and Compare screens: whole days near and far, of all tools and of one. */
export function randomQuestions(seed: number, { tools, models, rows, folders: ids }: { tools: string[]; models: Record<string, string[]>; rows: string[]; folders: string[] }): Asked[] {
  const { chance, below, pick } = dice(seed + 5000)
  const day = (back: number) => new Date(LAST - back * DAY).toISOString().slice(0, 10)
  const span = (most: number, long: number) => { const to = below(most); return [day(to + below(long)), day(to)] as const }
  const ranges = [['--period', 'today'], ['--period', 'week'], ['--period', '30days'], ['--period', 'all'], ['--period', 'lifetime'],
    ...[1, 2 + below(4), 6 + below(8)].map(back => ['--from', day(back), '--to', day(back)]),
    ...[span(6, 4), span(12, 8), span(30, 30)].map(([from, to]) => ['--from', from, '--to', to])]
  const pairs = [[], ...Array.from({ length: 4 }, () => {
    const [a, b] = [span(16, 7), span(8, 7)]
    return ['--from-a', a[0], '--to-a', a[1], '--from-b', b[0], '--to-b', b[1]]
  }), ['--from-a', day(1), '--to-a', day(1), '--from-b', day(0), '--to-b', day(0)]]
  const asked: Asked[] = []
  const task = () => ['--category', pick(['coding', 'debugging', 'refactoring', 'testing', 'feature', 'conversation'])]
  for (const tool of ['all', ...tools]) {
    const of = ['--provider', tool]
    for (const range of ranges) {
      const two = ['--model-a', pick(models[tool]!), '--model-b', pick(models[tool]!)]
      asked.push({ what: 'flow', args: ['spend', '--format', 'flow-json', ...range, ...of] }, { what: 'branches', args: ['spend', '--format', 'branch-json', ...range, ...of] },
        { what: 'cohort', args: ['compare', '--format', 'cohort-json', ...range, ...of] },
        { what: 'cohort of two', args: ['compare', '--format', 'cohort-json', ...range, ...of, ...two, ...(chance(0.3) ? task() : []), ...(chance(0.3) ? ['--project-id', pick(ids)] : [])] },
        { what: 'compare', args: ['compare', '--format', 'json', ...range, ...of] }, { what: 'compare of two', args: ['compare', '--format', 'json', ...range, ...of, ...two] })
    }
    for (const pair of pairs) {
      asked.push({ what: 'periods', args: ['compare-periods', '--format', 'json', ...pair, ...of, ...(chance(0.3) ? ['--no-with-history'] : [])] },
        { what: 'drill of a project', args: ['compare-periods', '--format', 'sessions', ...pair, ...of, '--dimension', 'project', '--key', pick(ids)] },
        { what: 'drill of a model', args: ['compare-periods', '--format', 'sessions', ...pair, ...of, '--dimension', 'model', '--key', pick(rows)] })
    }
  }
  return asked
}
