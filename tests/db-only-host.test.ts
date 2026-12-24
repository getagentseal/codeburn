import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, expect, it } from 'vitest'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const today = ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize', '--no-timeline', '--no-pull-requests']
const homes: string[] = []
const running: ReturnType<typeof serve>[] = []

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'only-host-'))
  homes.push(home)
  return {
    ...isolated(home), PATH: home, TMPDIR: home, TEMP: home, TMP: home,
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
  }
}

function serve(env: Record<string, string>, command = ['serve', '--stdio']) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...command], { env })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  let id = 0
  const host = {
    next,
    async ask(args = today) {
      child.stdin.write(JSON.stringify({ id: ++id, args }) + '\n')
      for (;;) {
        const frame = await next()
        if ('ok' in frame) return frame
      }
    },
    async stop() {
      if (!child.stdin.writableEnded) child.stdin.end()
      await closed
    },
  }
  running.push(host)
  return host
}

afterEach(async () => {
  await Promise.all(running.splice(0).map(host => host.stop()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

it('gives two hosts one background writer through simultaneous Claude and Codex appends', async () => {
  const env = fixture()
  const timestamp = new Date(Date.now() - 5000).toISOString()
  const [year, month, day] = timestamp.slice(0, 10).split('-')
  const claude = join(env.CLAUDE_CONFIG_DIR, 'projects', '-synthetic', 'a.jsonl')
  const codex = ['b', 'c'].map(id => join(env.CODEX_HOME, 'sessions', year, month, day, 'rollout-' + id + '.jsonl'))
  const common = { sessionId: 'a', cwd: '/synthetic', timestamp }
  const turn = (n: number) => jsonl(
    { ...common, type: 'user', message: { role: 'user', content: 'check' } },
    { ...common, type: 'assistant', message: { role: 'assistant', type: 'message', id: 'a' + n,
      model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100 + n, output_tokens: 10 } } },
  )
  const usage = (n: number) => jsonl(
    { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'check' } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      total_token_usage: { input_tokens: 100 * n, output_tokens: 10 * n, total_tokens: 110 * n },
    } } },
  )
  write(claude, turn(1))
  codex.forEach((path, i) => write(path, jsonl({ type: 'session_meta', timestamp,
    payload: { session_id: 'codex-' + i, cwd: '/synthetic', model: 'gpt-5.3-codex' } }) + usage(1)))
  const archive = join(env.CODEX_HOME, 'archived_sessions', 'rollout-b.jsonl')
  write(archive, readFileSync(codex[0]!))
  const hosts = [serve(env), serve(env)]
  for (const host of hosts) expect(await host.next()).toMatchObject({ ready: true })
  await hosts[0]!.ask()
  const reader = serve(env, ['db', 'serve', '--stdio'])
  async function settled(calls: number) {
    let publication: string | undefined
    await expect.poll(async () => {
      const reply = await reader.ask()
      publication = reply.key
      return reply.ok && JSON.parse(reply.output).current.calls
      // While many files are written on the machine, macOS tells every program of a change seconds late. The look that
      // comes once a minute finds it then.
    }, { timeout: 75_000, interval: 100 }).toBe(calls)
    return publication
  }
  const initial = await settled(3)
  expect(acquireWorkerLock(env.CODEBURN_DB_PATH)).toBeNull()
  appendFileSync(claude, turn(2))
  for (const path of codex) appendFileSync(path, usage(2))
  expect(await settled(6)).not.toBe(initial)
  expect(acquireWorkerLock(env.CODEBURN_DB_PATH)).toBeNull()
  // The hosts answer without the database, with the same calls.
  for (const host of hosts) expect(JSON.parse((await host.ask()).output).current.calls).toBe(6)
  await Promise.all(hosts.map(host => host.stop()))
  await expect.poll(() => {
    const lock = acquireWorkerLock(env.CODEBURN_DB_PATH)
    lock?.release()
    return !!lock
  }, { timeout: 5000 }).toBe(true)
}, 180_000)
