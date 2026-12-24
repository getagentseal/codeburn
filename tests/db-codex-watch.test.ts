import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import type { SessionRow } from '../src/sessions-report.js'
import { isolated, jsonl, run, write } from './fixtures/served/index.js'

const report = ['sessions', '--format', 'json', '--provider', 'codex', '--from', '2026-04-16', '--to', '2026-04-16']

function header(id: string) {
  return jsonl({
    type: 'session_meta', timestamp: '2026-04-16T10:00:00Z',
    payload: { id, cwd: '/work/' + id, originator: 'codex-cli', model: 'gpt-5.3-codex' },
  })
}

// A complete task lets the normal Codex decoder checkpoint the previous task.
// Preserve both the last request and cumulative counters across the appends.
function task(index: number, input: number, cumulative: number) {
  const timestamp = `2026-04-16T10:0${index}:00Z`
  const event = (type: string, fields = {}) => ({ type: 'event_msg', timestamp, payload: { type, ...fields } })
  const usage = (tokens: number, count: number) => ({
    input_tokens: tokens, cached_input_tokens: 10 * count, output_tokens: 20 * count,
    reasoning_output_tokens: 0, total_tokens: tokens + 20 * count,
  })
  return jsonl(
    event('task_started'),
    event('user_message', { message: 'step ' + index }),
    event('token_count', { info: { last_token_usage: usage(input, 1), total_token_usage: usage(cumulative, index) } }),
    event('task_complete'),
  )
}

it('keeps both Codex rollouts exact across two appends and a same-size rewrite', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-codex-watch-'))
  const codex = join(home, 'codex')
  const dir = join(codex, 'sessions', '2026', '04', '16')
  const active = join(dir, 'rollout-active.jsonl')
  const initial = header('active') + task(1, 100, 100) + task(2, 200, 300)
  write(active, initial)
  write(join(dir, 'rollout-idle.jsonl'), header('idle') + task(1, 400, 400))
  const env = {
    ...isolated(home), PATH: home, TMPDIR: home, TEMP: home, TMP: home, CODEX_HOME: codex,
    CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
  }
  const sqlite = { ...env, CODEBURN_DB_PATH: join(home, 'usage.sqlite') }
  const worker = spawn(process.execPath, [
    '--import', 'tsx', 'src/cli.ts', 'db', 'watch', '--safety-ms', '500',
  ], { env: sqlite, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(worker, 'close')
  const events = createInterface({ input: worker.stdout })[Symbol.asyncIterator]()
  async function check(stage: string, calls: number) {
    const timeout = setTimeout(() => worker.kill('SIGKILL'), 15_000)
    try {
      for (;;) {
        const line = await events.next()
        if (line.done) throw new Error('Codex worker exited before publishing')
        const message = JSON.parse(line.value)
        if (message.event === 'retry') throw new Error('Codex refresh failed')
        if (message.event !== 'ready' || message.pending) continue
        break
      }
    } finally {
      clearTimeout(timeout)
    }
    // A cold reference cannot inherit an incorrect checkpoint from the worker.
    const expected = run({ ...env, CODEBURN_CACHE_DIR: join(home, 'ref-' + stage) }, ...report)
    const actual: SessionRow[] = run(sqlite, 'db', 'preview', ...report)
    expect(actual).toEqual(expected)
    expect(actual.map(row => row.calls).sort((a, b) => a - b)).toEqual([1, calls])
    return actual
  }
  try {
    await check('initial', 2)
    const third = task(3, 300, 600)
    appendFileSync(active, third)
    await check('third', 3)
    appendFileSync(active, task(4, 400, 1000))
    const before = await check('fourth', 4)
    write(active, initial + third + task(4, 700, 1300))
    expect(await check('rewrite', 4)).not.toEqual(before)
  } finally {
    worker.kill('SIGKILL')
    await closed
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 75_000)

it('distinguishes a quiet Today from a late record appended to yesterday’s Codex rollout', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-codex-today-'))
  const codex = join(home, 'codex')
  const file = join(codex, 'sessions', '2026', '04', '16', 'rollout-resumed.jsonl')
  const args = ['status', '--period', 'today', '--format', 'menubar-json', '--no-optimize', '--no-timeline', '--no-pull-requests']
  const env = {
    ...isolated(home), CODEX_HOME: codex, CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0',
    CODEBURN_FX_NO_FETCH: '1', CODEBURN_PARITY_CLOCK: '2026-04-17T15:00:00Z',
    NODE_OPTIONS: '--import=./scripts/db-parity-clock.mjs',
  }
  const sqlite = { ...env, CODEBURN_DB_PATH: join(home, 'usage.sqlite') }
  function check(stage: string, count: number) {
    run(sqlite, 'db', 'refresh')
    const actual = run(sqlite, 'db', 'preview', ...args)
    const reference = run({ ...env, CODEBURN_CACHE_DIR: join(home, stage) }, ...args)
    expect(actual).toEqual(reference)
    const row = actual.current.providerDetails.find((d: { id: string }) => d.id === 'codex')
    expect(row).toMatchObject({ calls: count, hasUsage: count > 0 })
    expect(row.lastRecordedDay).toBe(count ? undefined : '2026-04-16')
    expect(actual.current.calls).toBe(count)
    return row
  }
  try {
    write(file, header('resumed') + task(1, 100, 100))
    check('before', 0)
    appendFileSync(file, jsonl({ type: 'event_msg', timestamp: '2026-04-17T09:00:00Z',
      payload: { type: 'token_count', info: null } }))
    check('limits-only', 0)
    appendFileSync(file, task(2, 200, 300).replaceAll('2026-04-16', '2026-04-17'))
    const after = check('after', 1)
    expect(after).toMatchObject({ inputTokens: 190, cacheReadTokens: 10, outputTokens: 20 })
    expect(check('restart', 1)).toEqual(after)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 60_000)
