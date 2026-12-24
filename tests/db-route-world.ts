// A made-up install the way a real one starts: a home of its own, no CODEBURN_DB_PATH. The resident server is asked with the database and
// without it, each with a cache folder of its own.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { ROUTE_REASONS } from '../src/db/route-reasons.js'
import { residentEnv } from './db-resident.js'
import { jsonl, run, write } from './fixtures/served/index.js'

export const CLOCK = '2026-09-22T13:00:00.000Z'
export type Frame = { ok: boolean; output: string; error?: string; source?: string; reason?: string; asOf?: string; generation: { n: number; at: string } }
type Env = Record<string, string>
export type Server = { pid: number; ask(args: string[], more?: object): Promise<Frame>; close(): Promise<unknown> }

/** `clock`: the time that stands still in every program of this install, or 'real'. */
export function world(clock = CLOCK) {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-route-'))
  const file = databaseHome(process.platform, residentEnv(home), home)
  const env: Env = { ...residentEnv(home), CODEBURN_CURSOR_SYNC: '0', CODEBURN_FX_NO_FETCH: '1',
    ...(clock === 'real' ? {} : { CODEBURN_PARITY_CLOCK: clock, NODE_OPTIONS: `--import=${new URL('../scripts/db-parity-clock.mjs', import.meta.url).href}` }) }
  const servers: Server[] = []
  function server(extra: Env, ...command: string[]): Server {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...command, 'serve', '--stdio'], { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let id = 0
    const server = {
      pid: child.pid!,
      async ask(args: string[], more?: object): Promise<Frame> {
        child.stdin.write(JSON.stringify({ id: ++id, args, ...more }) + '\n')
        for (;;) {
          const line = await lines.next()
          if (line.done) throw new Error('The server closed before replying')
          const frame = JSON.parse(line.value)
          if (frame.id === id && 'ok' in frame) return frame
        }
      },
      close() { child.stdin.end(); return closed },
    }
    servers.push(server)
    return server
  }
  return {
    home, file, env,
    config: (value: unknown) => write(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify(value)),
    refresh: (extra: Env = {}) => run({ ...env, ...extra }, 'db', 'refresh'),
    /** It starts no worker, but for one that is asked for: CODEBURN_DB_BACKGROUND '1'. */
    server: (extra: Env = {}) => server({ CODEBURN_DB_BACKGROUND: '0', ...extra }),
    /** The old way alone. */
    logs: (extra: Env = {}) => server({ CODEBURN_DB: 'off', CODEBURN_CACHE_DIR: join(home, 'cache-of-the-old-way'), ...extra }),
    /** The reader of the database that builds sessions, for what the resident server of the old way refuses. */
    sessions: () => server({ CODEBURN_DB_FAST: '0' }, 'db'),
    /** What a worker leaves beside the database. `waiting`: how many milliseconds ago it heard of each change. */
    note(waiting: Record<string, number> = {}, lookedAgo = 0, pid = process.pid) {
      const now = Date.parse(clock)
      write(file + '.worker.json', JSON.stringify({ pid, waiting: Object.fromEntries(Object.entries(waiting).map(([name, ago]) => [name, now - ago])) }))
      utimesSync(file + '.worker.json', new Date(now - lookedAgo), new Date(now - lookedAgo))
    },
    async end() {
      await Promise.all(servers.map(s => s.close()))
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

/** Whole numbers and text are equal. Other numbers are within a relative 1e-9: the two ways add money in a different order. */
export function alike(a: unknown, b: unknown, at = '$'): void {
  if (typeof a === 'number' && typeof b === 'number' && !(Number.isInteger(a) && Number.isInteger(b))) {
    expect(Math.abs(a - b), `${at}: ${a} and ${b}`).toBeLessThanOrEqual(Math.max(1e-12, 1e-9 * Math.max(Math.abs(a), Math.abs(b))))
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    expect(Object.keys(a), at).toEqual(Object.keys(b))
    for (const [key, value] of Object.entries(a)) alike(value, (b as Record<string, unknown>)[key], `${at}.${key}`)
  } else expect(a, at).toBe(b)
}

/** Asks both and holds the answers against each other. Returns 'database', or the reason of the logs. */
export async function both(mine: Server, logs: Server, args: string[]): Promise<string | undefined> {
  const [answer, old] = [await mine.ask(args), await logs.ask(args)]
  const at = args.join(' ')
  expect(answer.ok, `${at}: ${answer.error} ${answer.reason}`).toBe(true)
  expect(old.source, at).toBeUndefined()
  alike(JSON.parse(answer.output), JSON.parse(old.output), at)
  expect(Date.parse(answer.asOf!), at).not.toBeNaN()
  if (answer.source === 'database') {
    expect(answer.reason).toBeUndefined()
    return 'database'
  }
  expect(answer.source, at).toBe('logs')
  if (answer.reason) expect(ROUTE_REASONS).toContain(answer.reason)
  return answer.reason
}

export type Reply = { id: string; at: string; asked?: string; model?: string; usage?: Record<string, number>; ask?: string; edit?: boolean; cwd?: string; branch?: string | null }
/** A Claude log: every reply with the prompt before it (`ask: ''` for a further reply of the same turn, `asked` for a prompt of some time before). */
export function claude(home: string, session: string, replies: Reply[], cwd = '/work/app') {
  const rows: unknown[] = []
  for (const r of replies) {
    const meta = { sessionId: session, cwd: r.cwd ?? cwd, gitBranch: r.branch === undefined ? 'main' : r.branch }
    if (r.ask !== '') rows.push({ ...meta, type: 'user', timestamp: r.asked ?? r.at, message: { role: 'user', content: r.ask ?? 'fix the parser ' + r.id } })
    rows.push({ ...meta, type: 'assistant', timestamp: r.at, message: { id: r.id, type: 'message', role: 'assistant', model: r.model ?? 'claude-sonnet-4-5',
      content: [r.edit ? { type: 'tool_use', id: 'tu-' + r.id, name: 'Edit', input: { file_path: '/work/app/a.ts', old_string: 'a', new_string: 'b' } } : { type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000, output_tokens: 100, ...r.usage } } })
  }
  write(join(home, '.claude', 'projects', cwd.replaceAll('/', '-'), session + '.jsonl'), jsonl(...rows))
}

/** One Copilot session with one request a time. */
export function copilot(home: string, times: string[]) {
  write(join(home, '.copilot', 'session-state', 's1', 'events.jsonl'), jsonl(
    { type: 'session.start', timestamp: times[0], data: { sessionId: 's1', startTime: times[0], context: { cwd: '/work/app' } } },
    ...times.flatMap((timestamp, i) => [
      { type: 'user.message', timestamp, data: { content: 'fix it', interactionId: 'p' + i } },
      { type: 'assistant.message', timestamp, id: 'e' + i, data: { messageId: 'm' + i, model: 'gpt-5.4', outputTokens: 100 + i, apiCallId: 'api-' + i, interactionId: 'p' + i, toolRequests: [] } },
    ])))
}

/** One Codex session with one request a time. */
export function codex(folder: string, id: string, times: string[]) {
  const event = (timestamp: string, type: string, fields = {}) => ({ type: 'event_msg', timestamp, payload: { type, ...fields } })
  const usage = (n: number) => ({ input_tokens: 100 * n, cached_input_tokens: 0, output_tokens: 10 * n, reasoning_output_tokens: 0, total_tokens: 110 * n })
  write(join(folder, 'sessions', '2026', '09', '20', `rollout-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: times[0], payload: { id, cwd: '/work/' + id, originator: 'codex-cli', model: 'gpt-5.3-codex' } },
    ...times.flatMap((at, i) => [event(at, 'task_started'), event(at, 'user_message', { message: 'step ' + i }),
      event(at, 'token_count', { info: { last_token_usage: usage(1), total_token_usage: usage(i + 1) } }), event(at, 'task_complete')])))
}
