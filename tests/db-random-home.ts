// A made-up home with sessions of Claude and its helpers, of Codex and of Copilot. Their times are random, so turns run over midnight, change the
// folder, edit and are corrected. The same number always gives the same home.
import { join } from 'node:path'
import { jsonl, write } from './fixtures/served/index.js'

const HOUR = 3_600_000
const FOLDERS = ['/work/app', '/work/tool', '/work/lib', '/work/app/sub']
const LONG = `Please ${'read the whole change with care and say what is wrong with it '.repeat(3)}`.trim()
const ASKS = ['go on', 'go on', 'no, that is wrong, undo it', 'fix the bug in the parser', 'add an export', 'write the tests', 'see https://github.com/acme/app/pull/2', LONG]
const COMMANDS = ['npm test', 'ls', 'git push origin feat/a', 'git push', 'gh pr create --title x', 'gh pr view 1', 'gh pr merge 2', 'git commit -m x', 'git diff main', `codex exec "${LONG}"`]
const FILES = ['/work/app/a.ts', '/work/app/b.ts', '/work/tool/c.ts']

export function randomHome(home: string, seed: number, end: string) {
  let state = seed * 7919
  let made = 0
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!
  const chance = (part: number) => random() < part
  const times = (most: number) => Array.from({ length: 1 + Math.floor(random() * most) }, (_, i) => i)
  const last = Date.parse(end)
  /** A clock that goes on by a random time, and stands still at the end. */
  const clock = (from: number) => {
    let at = from
    return { get at() { return at }, over: () => at >= last - 1000, later: (most: number) => new Date(at = Math.min(last, at + 1000 + Math.floor(random() * most))).toISOString() }
  }
  const start = () => last - 14 * 24 * HOUR + random() * 13 * 24 * HOUR
  const toolCall = () => pick([
    ...COMMANDS.map(command => ({ name: 'Bash', input: { command } })), ...FILES.map(file_path => ({ name: 'Edit', input: { file_path, old_string: 'a', new_string: 'b' } })),
    ...FILES.map(file_path => ({ name: 'Read', input: { file_path } })), { name: 'Skill', input: { skill: 'tidy' } }, { name: 'mcp__db__find', input: {} }, undefined, undefined,
  ])

  function claudeLog(session: string, folder: string, begin: number, turns: number, helper?: string) {
    const rows: unknown[] = []
    const { later, over } = clock(begin)
    let cwd = folder
    const line = (type: string, timestamp: string, fields: object) =>
      rows.push({ type, sessionId: session, cwd, gitBranch: 'main', timestamp, ...(helper && { isSidechain: true, agentId: helper }), ...fields })
    const reply = (timestamp: string, model: string, tool?: object) => {
      const id = `m${++made}`
      line('assistant', timestamp, { message: {
        id, type: 'message', role: 'assistant', model, content: [tool ? { type: 'tool_use', id: `tool-${id}`, ...tool } : { type: 'text', text: 'ok' }],
        usage: { input_tokens: 1000 * made + 7, output_tokens: 100 * made + 3, cache_read_input_tokens: 5000 * made + 11 },
      } })
    }
    for (let turn = 0; turn < turns && !over(); turn++) {
      if (chance(0.25)) cwd = pick(FOLDERS)
      line('user', later(chance(0.3) ? 40 * HOUR : 6 * HOUR), { message: { role: 'user', content: pick(ASKS) } })
      for (const _ of times(4)) {
        if (chance(0.15)) cwd = pick(FOLDERS)
        reply(later(chance(0.2) ? 5 * HOUR : HOUR / 6), chance(0.03) ? '<synthetic>' : pick(['claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5']), toolCall())
        if (chance(0.15)) {
          const number = pick([1, 2, 3])
          line('pr-link', later(1000), { prNumber: number, prUrl: `https://github.com/acme/app/pull/${number}`, prRepository: 'acme/app' })
        }
        if (helper || !chance(0.2)) continue
        const agent = `g${++made}`
        const launched = later(HOUR / 6)
        reply(launched, 'claude-opus-4-6', { id: `launch-${agent}`, name: 'Agent', input: { subagent_type: 'Explore', description: agent, prompt: agent } })
        line('user', launched, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `launch-${agent}`, content: 'ok' }] }, toolUseResult: { status: 'completed', agentId: agent } })
        const log = join(home, '.claude', 'projects', folder.replaceAll('/', '-'), session, 'subagents', `agent-${agent}`)
        write(`${log}.jsonl`, claudeLog(session, cwd, Date.parse(launched) + (chance(0.2) ? 30 * HOUR : 1000) * random(), 1, agent))
        write(`${log}.meta.json`, JSON.stringify({ agentType: 'Explore', description: pick(['Look at it', 'Review PR 1']), toolUseId: `launch-${agent}` }))
      }
    }
    return jsonl(...rows)
  }
  for (const i of Array.from({ length: 7 }, (_, i) => i)) {
    const folder = pick(FOLDERS)
    write(join(home, '.claude', 'projects', folder.replaceAll('/', '-'), `s${i}.jsonl`), claudeLog(`s${i}`, folder, start(), 2 + Math.floor(random() * 6)))
  }

  for (const id of ['c0', 'c1', 'c2', 'c3']) {
    const { later } = clock(start())
    const begin = later(1000)
    const cwd = pick(FOLDERS)
    const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }
    write(join(home, '.codex', 'sessions', '2026', '09', '20', `rollout-${id}.jsonl`), jsonl(
      { type: 'session_meta', timestamp: begin, payload: { id, timestamp: begin, cwd, originator: 'codex_cli_rs', cli_version: '0.144.0' } },
      ...times(5).flatMap(turn => {
        const timestamp = later(20 * HOUR)
        return [
          { type: 'turn_context', timestamp, payload: { turn_id: `${id}-${turn}`, model: 'gpt-5.4', cwd } },
          { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: pick(ASKS) }] } },
          ...times(3).flatMap(call => {
            const input = 700 * ++made
            total.input_tokens += input
            total.output_tokens += 90
            total.total_tokens += input + 90
            const at = later(chance(0.3) ? 5 * HOUR : HOUR / 6)
            return [
              { type: 'response_item', timestamp: at, payload: { type: 'function_call', name: 'exec_command', call_id: `${id}-${turn}-${call}`, arguments: JSON.stringify({ cmd: pick(COMMANDS) }) } },
              { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: { ...total }, last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: input + 90 } } } },
            ]
          }),
        ]
      })))
  }

  for (const id of ['p0', 'p1']) {
    const { later } = clock(start())
    const begin = later(1000)
    write(join(home, '.copilot', 'session-state', id, 'events.jsonl'), jsonl(
      { type: 'session.start', timestamp: begin, data: { sessionId: id, startTime: begin, context: { cwd: pick(FOLDERS) } } },
      ...times(5).flatMap(turn => [
        { type: 'user.message', timestamp: later(20 * HOUR), data: { content: pick(ASKS), interactionId: `${id}-${turn}` } },
        ...times(3).map(() => ({ type: 'assistant.message', timestamp: later(chance(0.3) ? 5 * HOUR : HOUR / 6), id: `e${++made}`, data: {
          messageId: `m${made}`, model: pick(['gpt-5.4', 'claude-sonnet-4-5']), outputTokens: 100 * made, apiCallId: `a${made}`, interactionId: `${id}-${turn}`,
          toolRequests: chance(0.4) ? [{ toolCallId: `t${made}`, name: 'edit', arguments: { path: pick(FILES) } }] : [],
        } })),
      ])))
  }
}
