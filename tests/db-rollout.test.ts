import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { isolated, jsonl, run, write } from './fixtures/served/index.js'

const args = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-22', '--provider', 'claude']
type Reply = { ok: boolean, output: string }

function transcript(sessionId: string, input: number, index = 0) {
  const common = { sessionId, cwd: '/synthetic/work', timestamp: `2026-09-21T12:0${index}:00Z` }
  return jsonl(
    { ...common, type: 'user', message: { role: 'user', content: 'verify accounting' } },
    {
      ...common, type: 'assistant',
      message: { role: 'assistant', id: sessionId + index, type: 'message', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: 10 } },
    },
  )
}

it('keeps the original reader\'s exact answers with a worker, without one and after switching off', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'db-rollout-'))
  const database = join(fixture, 'db', 'usage.sqlite')
  const source = join(fixture, '.claude', 'projects', '-synthetic-work', 'example.jsonl')
  const env = {
    ...isolated(fixture), PATH: fixture, TMPDIR: fixture, TMP: fixture, TEMP: fixture,
    CLAUDE_CONFIG_DIR: join(fixture, '.claude'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
  }
  let cold = 0
  const recount = () => run({ ...env, CODEBURN_CACHE_DIR: join(fixture, 'reference-' + ++cold) }, ...args)
  async function launch(
    path: string | undefined,
    check: (ask: () => Promise<Reply>) => Promise<void>,
    extraEnv: Record<string, string> = {},
  ) {
    const host = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], {
      env: {
        ...env,
        ...(path ? { CODEBURN_DB_PATH: path } : { CODEBURN_DB: 'off' }),
        ...extraEnv,
      },
    })
    let errors = ''
    host.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-2000) })
    const closed = once(host, 'close')
    const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]()
    let serial = 0
    const ask = async (): Promise<Reply> => {
      const id = ++serial
      host.stdin.write(JSON.stringify({ id, args }) + '\n')
      for (;;) {
        const line = await lines.next()
        if (line.done) throw new Error('Resident CLI closed: ' + errors)
        const reply = JSON.parse(line.value)
        if (reply.id === id && 'ok' in reply) return reply
      }
    }
    try { await check(ask) }
    finally {
      host.stdin.end()
      const timer = setTimeout(() => host.kill('SIGKILL'), 5000)
      try { await closed } finally { clearTimeout(timer) }
    }
  }
  async function workerStopped() {
    await expect.poll(() => {
      const lock = acquireWorkerLock(database)
      lock?.release()
      return !!lock
    }, { timeout: 5000 }).toBe(true)
  }
  function published() {
    if (!existsSync(database) || !statSync(database).isFile()) return false
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='state'").get() &&
        !!db.prepare("SELECT value FROM state WHERE key='snapshot:ready'").get()?.value
    } finally { db.close() }
  }
  function payload(reply: Reply) {
    expect(reply.ok).toBe(true)
    return JSON.parse(reply.output)
  }
  try {
    write(source, transcript('example', 200))
    const initial = recount()
    expect(initial).toHaveLength(1)
    await launch(undefined, async ask => expect(payload(await ask())).toEqual(initial))
    expect(existsSync(database)).toBe(false)

    mkdirSync(database, { recursive: true })
    await launch(database, async ask => expect(payload(await ask())).toEqual(initial))
    rmdirSync(database)
    await launch(database, async ask => {
      expect(payload(await ask())).toEqual(initial)
      await expect.poll(() => published(), { timeout: 15_000 }).toBe(true)
      expect(payload(await ask())).toEqual(initial)
    })
    await workerStopped()

    // This is a local Claude report. The made-up key exercises the gate
    // without fetching Gateway usage or reading any real credentials.
    await launch(database, async ask => {
      expect(payload(await ask())).toEqual(initial)
      const free = acquireWorkerLock(database)
      expect(free).toBeTruthy()
      free?.release()
    }, { AI_GATEWAY_API_KEY: 'synthetic-only' })

    const lock = acquireWorkerLock(database)
    expect(lock).toBeTruthy()
    try {
      write(source, transcript('example', 200) + transcript('example', 300, 1))
      const changed = recount()
      expect(changed).not.toEqual(initial)
      await launch(database, async ask => expect(payload(await ask())).toEqual(changed))
    } finally { lock?.release() }

    const previous = statSync(database)
    write(source, transcript('example', 400))
    const rolledBack = recount()
    expect(rolledBack).not.toEqual(initial)
    await launch(undefined, async ask => expect(payload(await ask())).toEqual(rolledBack))
    expect(statSync(database).mtimeMs).toBe(previous.mtimeMs)
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) n FROM calls WHERE input_tokens=400').get()?.n).toBe(0)
    } finally { db.close() }
  } finally { rmSync(fixture, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
