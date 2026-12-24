// Homes made by chance, with what real ones have seldom: turns over midnight and in two folders, worktrees, agents before and long after their
// parent, forks and copies of logs, another account, work later than the clock, equal costs.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { identityLogPath, shortHash } from '../src/claude-identity.js'
import { buildHome } from './db-provider-samples.js'
import { jsonl, write } from './fixtures/served/index.js'

type Row = Record<string, any>
const url = (n: number, repo = 'acme/app') => `https://github.com/${repo}/pull/${n}`
const DAY = 86_400_000
const CLOCK = Date.parse('2026-09-22T13:00:00.000Z')
const OTHER_TOOLS = readdirSync('tests/fixtures/served').map(file => basename(file, '.ts')).filter(name => name !== 'index' && name !== 'codex')
const LONG = Array.from({ length: 4 }, (_, i) => `Please ${i} ${'check the whole change with great care and report what is wrong '.repeat(2 + i)}`.trim())

export async function randomHome(seed: number, home: string) {
  let state = seed * 7919
  const rnd = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648
  const chance = (p: number) => rnd() < p
  // Every second home has much more of what is rare.
  const rarely = (p: number) => chance(seed % 2 ? p : Math.min(0.6, p * 3))
  const pick = <T,>(from: readonly T[]): T => from[Math.floor(rnd() * from.length)]!
  const iso = (ms: number) => new Date(Math.round(ms)).toISOString()

  // Folders that are only a name in a log, and real ones: a repository with a worktree and a folder inside, and a plain folder.
  const real = (name: string) => { const path = join(home, 'work', name); mkdirSync(path, { recursive: true }); return path }
  const [repo, tree, inside, plain] = [real('repo'), real('tree'), real('repo/part'), real('plain')]
  mkdirSync(join(repo, '.git', 'worktrees', 'tree'), { recursive: true })
  write(join(tree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'tree')}\n`)
  const every = ['/work/app', '/work/tool', '/work/lib', '/work/app/sub', repo, tree, inside, plain]
  const folders = [pick(every), pick(every), pick(every), pick(every)]

  let n = 0
  const evenly = chance(0.2)
  const tokens = () => { n++; return evenly && chance(0.6) ? 3 : n }
  const model = () => pick(['claude-sonnet-4-5', 'claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5', 'made-up-model'])
  const command = () => pick<() => string | undefined>([
    () => undefined, () => undefined, () => 'npm test', () => `git push origin feat/${pick(['a', 'b'])}`, () => `gh pr create --head feat/${pick(['a', 'b'])} --title "x"`,
    () => `gh pr view ${pick([1, 2, 3])}`, () => `gh pr merge ${pick([1, 2, 3])}`, () => 'git commit -m x', () => `codex exec "${pick(LONG)}"`, () => `cd /x && codex exec "${pick(LONG).replaceAll(' ', '  ')}"`,
  ])()
  // Now and then shortly before midnight, now and then far away.
  const moment = (from: number, days: number) => {
    const at = from + rnd() * days * DAY
    return chance(0.3) ? Math.floor(at / DAY) * DAY + DAY - rnd() * 9e5 : at
  }

  const files: string[] = []
  const logs: Array<{ id: string; cwd: string; rows: Row[] }> = []
  const claudeLog = (id: string, cwd: string, rows: Row[], folder = cwd, sub?: string) => {
    const path = join(home, '.claude', 'projects', folder.replaceAll(/[/.]/g, '-'), ...sub ? [id, 'subagents', `agent-${sub}.jsonl`] : [id + '.jsonl'])
    // In every fourth home some logs do not say where they worked.
    const nameless = seed % 4 === 3 && files.length % 3 === seed % 3
    write(path, jsonl(...nameless ? rows.map(({ cwd: _, ...row }) => row) : rows))
    files.push(path)
    return path
  }
  let agents = 0
  const reply = (at: string, id: string, content: unknown[], by = model()) => {
    const t = tokens()
    return { type: 'assistant', timestamp: at, message: { id, type: 'message', role: 'assistant', model: by, content, usage: { input_tokens: 1000 * t + 7, output_tokens: 100 * t + 3, cache_read_input_tokens: 5000 * t + 11 } } }
  }
  const session = (id: string, start: number, folder: string) => {
    const rows: Row[] = []
    let cwd = folder
    let at = start
    const say = (row: Row, more: Row = {}) => rows.push({ sessionId: id, cwd, gitBranch: pick(['main', 'main', 'feat/a']), ...row, ...more })
    const step = (most: number) => iso(at += 1000 + rnd() * most)
    for (let turns = 1 + Math.floor(rnd() * 6); turns > 0; turns--) {
      if (rarely(0.25)) cwd = pick(folders)
      if (!rarely(0.05)) say({ type: 'user', timestamp: step(chance(0.3) ? 40 * 36e5 : 6 * 36e5), message: { role: 'user', content: chance(0.2) ? `see ${url(pick([1, 2, 3, 4]))}` : 'go on ' + turns } })
      if (rarely(0.04)) continue
      for (let calls = Math.floor(rnd() * 4); calls >= 0; calls--) {
        if (rarely(0.15)) cwd = pick(folders)
        const run = command()
        say(reply(step(chance(0.2) ? 5 * 36e5 : 6e5), 'm' + ++n, run ? [{ type: 'tool_use', id: 'tu-' + n, name: 'Bash', input: { command: run } }] : [{ type: 'text', text: 'ok' }]))
        if (chance(0.2)) say({ type: 'pr-link', timestamp: step(1000), prNumber: 1, prUrl: url(pick([1, 2, 3, 4, 5]), pick(['acme/app', 'acme/app', 'acme/tool'])) })
        if (rarely(0.03)) say({ type: 'ai-title', timestamp: step(1000), aiTitle: 'Title ' + n })
        if (chance(0.25)) {
          const agent = 'g' + ++agents
          say(reply(step(6e5), 'm' + ++n, [{ type: 'tool_use', id: 'launch-' + agent, name: 'Agent', input: { subagent_type: 'Explore', description: agent, prompt: agent } }], 'claude-opus-4-6'))
          if (chance(0.7)) say({ type: 'user', timestamp: step(1000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'launch-' + agent, content: 'ok' }] } }, { toolUseResult: { status: 'completed', agentId: agent } })
          if (rarely(0.05)) continue
          const child: Row[] = []
          let when = at + (rarely(0.1) ? -rnd() * 20 * 36e5 : rnd() * (chance(0.2) ? 60 * 36e5 : 6e5))
          const later = () => iso(when += 1000 + rnd() * (chance(0.2) ? 9 * 36e5 : 6e5))
          let there = cwd
          const own = (row: Row) => child.push({ sessionId: id, cwd: there, gitBranch: 'main', isSidechain: true, agentId: agent, ...row })
          own({ type: 'user', timestamp: later(), message: { role: 'user', content: 'x' } })
          for (let k = Math.floor(rnd() * 4); k >= 0; k--) {
            if (rarely(0.1)) there = pick(folders)
            const text = command()
            own(reply(later(), 'm' + ++n, text ? [{ type: 'tool_use', id: 'tu-' + n, name: 'Bash', input: { command: text } }] : [{ type: 'text', text: 'ok' }]))
            if (rarely(0.07)) own({ type: 'pr-link', timestamp: later(), prNumber: 1, prUrl: url(pick([1, 2, 6])) })
          }
          const path = claudeLog(id, there, child, folder, agent)
          if (!rarely(0.1)) write(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'Explore', description: pick(['Look at it', 'Review PR 1', 'Fix PR #2 now', 'See ' + url(4)]), toolUseId: 'launch-' + agent }))
        }
      }
    }
    // What Claude billed and never wrote down.
    if (rarely(0.15)) {
      const models: Record<string, Row> = {}
      for (const { message } of rows) {
        if (!message?.usage) continue
        const sum = models[message.model] ??= { inputTokens: 900, outputTokens: 90, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
        sum['inputTokens'] += message.usage.input_tokens; sum['outputTokens'] += message.usage.output_tokens; sum['cacheReadInputTokens'] += message.usage.cache_read_input_tokens
      }
      rows.push({ type: 'cost-state', sessionId: id, startTime: 1, modelUsage: models })
    }
    logs.push({ id, cwd: folder, rows })
    claudeLog(id, folder, rows)
  }
  for (let s = 0; s < 7; s++) session('s' + s, chance(0.2) ? moment(Date.parse('2026-05-20T00:00:00.000Z'), 90) : chance(0.15) ? moment(CLOCK - 0.5 * DAY, 0.8) : moment(CLOCK - 15 * DAY, 13), pick(folders))
  // A fork begins with the replies of another session. A copy is the same session once more, in another folder or as it was earlier.
  for (let f = 0; f < 2; f++) if (chance(0.6)) {
    const from = pick(logs), id = 'f' + f
    const rows: Row[] = from.rows.slice(0, 1 + Math.floor(rnd() * from.rows.length)).filter(row => row['type'] !== 'cost-state')
      .map(row => ({ ...row, sessionId: id, ...(chance(0.8) && { forkedFrom: { sessionId: from.id, messageUuid: 'u' } }) }))
    if (!rows.length) continue
    let at = Math.max(...rows.map(row => Date.parse(row['timestamp'])))
    for (let k = Math.floor(rnd() * 3); k > 0; k--) {
      rows.push({ type: 'user', sessionId: id, cwd: from.cwd, timestamp: iso(at += rnd() * 8 * 36e5), message: { role: 'user', content: 'other way' } })
      rows.push({ sessionId: id, cwd: from.cwd, ...reply(iso(at += rnd() * 36e5), 'm' + ++n, [{ type: 'text', text: 'ok' }]) })
    }
    claudeLog(id, from.cwd, rows, chance(0.7) ? from.cwd : pick(folders))
  }
  if (chance(0.4)) {
    const from = pick(logs), other = folders.find(folder => folder !== from.cwd)
    if (other) claudeLog(from.id, from.cwd, chance(0.5) ? from.rows : from.rows.slice(0, 1 + Math.floor(rnd() * from.rows.length)), other)
  }

  const codexLog = (id: string, turns: Array<{ at: number; text: string; run?: string }>, cwd: string, parent?: { kind: 'agent' | 'fork'; id: string }) => {
    let input = 0, output = 0
    const meta = { id, timestamp: iso(turns[0]!.at), cwd, originator: 'codex_cli_rs', cli_version: '0.144.0',
      ...(parent?.kind === 'fork' && { forked_from_id: parent.id }),
      ...(parent?.kind === 'agent' && { source: { subagent: { thread_spawn: { parent_thread_id: parent.id, depth: 1, agent_nickname: 'Ada', agent_role: 'worker' } } } }) }
    const path = join(home, '.codex', 'sessions', '2026', '09', '18', `rollout-${id}.jsonl`)
    files.push(path)
    write(path, jsonl({ type: 'session_meta', timestamp: iso(turns[0]!.at), payload: meta }, ...turns.flatMap(({ at, text, run }, i) => {
      const t = tokens()
      input += 700 * t; output += 90
      const time = iso(at)
      return [
        { type: 'turn_context', timestamp: time, payload: { turn_id: `${id}-${i}`, model: pick(['gpt-5.4', 'gpt-5.3-codex']), cwd: rarely(0.1) ? pick(folders) : cwd, ...(chance(0.5) && { effort: pick(['low', 'high']) }) } },
        { type: 'response_item', timestamp: time, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
        ...(run ? [{ type: 'response_item', timestamp: time, payload: { type: 'function_call', name: 'exec_command', call_id: `c-${id}-${i}`, arguments: JSON.stringify({ cmd: run }) } }] : []),
        { type: 'event_msg', timestamp: iso(at + rnd() * 36e5), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 700 * t, cached_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: 700 * t + 90 },
          total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output } } } },
      ]
    })))
  }
  for (let c = 0; c < 8; c++) {
    let at = moment(CLOCK - 14 * DAY, 14)
    codexLog('c' + c, Array.from({ length: 1 + Math.floor(rnd() * 4) }, (_, i) => ({ at: i ? at += 1000 + rnd() * 30 * 36e5 : at, text: chance(0.3) ? `see ${url(pick([1, 2, 3, 4, 5]))}` : chance(0.5) ? pick(LONG) : 'go on', run: command() })),
      pick(folders), c && chance(0.35) ? { kind: pick(['agent', 'fork'] as const), id: 'c' + Math.floor(rnd() * c) } : undefined)
  }

  if (chance(0.7)) write(join(home, '.config', 'codeburn', basename(identityLogPath())), JSON.stringify({ version: 1, labels: {}, entries: Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, i) => (
    { configDir: join(home, '.claude'), accountHash: shortHash('a' + i), orgHash: shortHash('o' + i), observedAt: iso(CLOCK - 15 * DAY + i * 6 * DAY + (i + rnd()) * DAY), label: 'Account ' + i, plan: pick(['Pro', 'Max 5x']) })) }))
  const env: Record<string, string> = {}
  const more = new Set([pick(['grok', 'cursor', 'cursor-agent', 'copilot']), pick(OTHER_TOOLS), pick(OTHER_TOOLS)])
  for (const tool of more) Object.assign(env, await buildHome(tool, home))
  return {
    env,
    /** Deletes some logs of Claude and Codex. */
    remove() { const gone = new Set([pick(files), pick(files)]); for (const file of gone) rmSync(file); return [...gone] },
  }
}
