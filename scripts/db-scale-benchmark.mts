/**
 * npm run build:cli
 * node --import tsx scripts/db-scale-benchmark.mts --sessions 1000 --turns 10 --rounds 2
 *
 * Counts are per provider. The mixed corpus exercises shared reports while
 * appending one new exchange to one existing file at a time. No real home,
 * credentials, network requests or persisted caches are needed.
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isolated, jsonl, write } from '../tests/fixtures/served/index.js'
import { comparePayload } from './db-parity-compare.js'

const { values } = parseArgs({ options: {
  cli: { type: 'string' },
  sessions: { type: 'string', default: '1000' },
  turns: { type: 'string', default: '10' },
  rounds: { type: 'string', default: '1' },
  provider: { type: 'string', default: 'both' },
  'safety-ms': { type: 'string', default: '2000' },
} })
const cli = values.cli ? resolve(values.cli) : fileURLToPath(new URL('../dist/cli.js', import.meta.url))
if (!existsSync(cli)) throw new Error('Build the CLI before benchmarking')
const sessions = Number(values.sessions)
const turns = Number(values.turns)
const rounds = Number(values.rounds)
const safetyMs = Number(values['safety-ms'])
for (const [name, count] of Object.entries({ sessions, turns, rounds, 'safety-ms': safetyMs })) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`Expected a positive integer --${name}`)
}
if (safetyMs < 250 || safetyMs > 86_400_000) throw new Error('Invalid safety interval')
const providers = (['claude', 'codex'] as const).filter(p => values.provider === 'both' || values.provider === p)
if (!providers.length) throw new Error('Expected --provider claude, codex or both')
type Provider = typeof providers[number]
const day = '2026-09-20'
const epoch = Date.parse(day)
const iso = (index: number) => new Date(epoch + 1000 * index).toISOString()
const report = ['sessions', '--format', 'json', '--from', day, '--to', iso(turns + rounds).slice(0, 10), '--provider', 'all']
const timeout = 600_000
const root = mkdtempSync(join(tmpdir(), 'codeburn-scale-'))
const home = join(root, 'home')
const claude = join(home, '.claude')
const codex = join(home, '.codex')

function file(provider: Provider, id: string) {
  return provider === 'claude'
    ? join(claude, 'projects', '-work-scale', id + '.jsonl')
    : join(codex, 'sessions', '2026', '09', '20', 'rollout-' + id + '.jsonl')
}

function exchange(provider: Provider, id: string, index: number) {
  const timestamp = iso(index)
  const cwd = '/work/scale'
  if (provider === 'claude') {
    const common = { timestamp, sessionId: id, cwd }
    return jsonl(
      { ...common, type: 'user', message: { role: 'user', content: 'next step' } },
      { ...common, type: 'assistant', message: {
        role: 'assistant', type: 'message', id: id + '-' + index, model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20 },
      } },
    )
  }
  const tokens = (n: number) => ({
    input_tokens: 100 * n, cached_input_tokens: 10 * n, output_tokens: 20 * n, reasoning_output_tokens: 0, total_tokens: 120 * n,
  })
  const event = (payload: object) => ({ timestamp, type: 'event_msg', payload })
  const header = index === 0 ? jsonl({
    timestamp, type: 'session_meta', payload: { id, cwd, originator: 'codex-cli', model: 'gpt-5.3-codex' },
  }) : ''
  return header + jsonl(
    event({ type: 'task_started' }),
    event({ type: 'user_message', message: 'next step' }),
    event({ type: 'token_count', info: { last_token_usage: tokens(1), total_token_usage: tokens(index + 1) } }),
    event({ type: 'task_complete' }),
  )
}

async function benchmark() {
  const probe = join(root, 'offline.mjs')
  writeFileSync(probe, "globalThis.fetch = async () => { throw new Error('Offline benchmark') }")
  const entry = ['--import', pathToFileURL(probe).href, cli]
  const env = {
    PATH: root, TMP: root, TEMP: root, TMPDIR: root,
    ...isolated(home, { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex }),
    CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
    CODEBURN_DB_PATH: join(root, 'usage.sqlite'),
  }
  for (const provider of providers) {
    for (let i = 0; i < sessions; i++) {
      const id = provider + '-' + i
      let body = ''
      for (let turn = 0; turn < turns; turn++) body += exchange(provider, id, turn)
      write(file(provider, id), body)
    }
  }

  const total = sessions * providers.length
  let calls = total * turns
  let previous: unknown[] | undefined
  function read(legacy: boolean) {
    const args = legacy ? report : ['db', 'preview', ...report]
    const result = spawnSync(process.execPath, [...entry, ...args], {
      env: legacy ? { ...env, CODEBURN_DB_PATH: undefined, CODEBURN_CACHE_DIR: join(root, 'legacy-' + calls) } : env,
      encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout, killSignal: 'SIGKILL',
    })
    if (result.status !== 0 || result.error) throw new Error(legacy ? 'Legacy read failed' : 'Database read failed')
    const rows: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(rows) || rows.length !== total) throw new Error('Unexpected report size')
    return rows
  }

  console.log(JSON.stringify({ providers, sessionsPerProvider: sessions, turnsPerSession: turns, rounds, safetyMs }))
  const launch = performance.now()
  const worker = spawn(process.execPath, [...entry, 'db', 'watch', '--safety-ms', String(safetyMs)], {
    env, stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
  })
  const closed = new Promise<void>(resolve => {
    worker.once('exit', () => resolve())
    worker.once('error', () => resolve())
  })
  worker.once('error', () => worker.stdout!.destroy())
  const output = createInterface({ input: worker.stdout! })
  const events = output[Symbol.asyncIterator]()
  let degraded = false
  async function measure(provider?: Provider, round = 0) {
    const id = provider + '-' + (sessions - 1)
    const data = provider ? exchange(provider, id, turns + round) : ''
    const start = provider ? performance.now() : launch
    if (provider) {
      appendFileSync(file(provider, id), data)
      calls++
    }
    const timer = setTimeout(() => worker.kill('SIGKILL'), timeout)
    try {
      for (;;) {
        const line = await events.next()
        if (line.done) throw new Error('Worker closed before ready or exceeded timeout')
        const event = JSON.parse(line.value)
        if (event.event === 'watch-warning') degraded = true
        else if (event.event === 'ready') {
          if (event.pending) continue
          const ready = performance.now()
          if (event.sessions !== total || event.calls !== calls) {
            throw new Error(`Expected ${total} sessions and ${calls} calls, got ${event.sessions} and ${event.calls}`)
          }
          const actual = read(false)
          const end = performance.now()
          // Keep the expensive clean-room comparison outside the timed interval.
          const diff = comparePayload(read(true), actual)
          const exact = !diff.different && !diff.rounding
          const changed = !previous || JSON.stringify(previous) !== JSON.stringify(actual)
          const { scope, projectedSessions, reusedSessions, elapsedMs } = event
          console.log(JSON.stringify({
            phase: provider ? 'append' : 'launch', provider, round: provider ? round + 1 : undefined,
            calls, scope, projectedSessions, reusedSessions, degraded, elapsedMs,
            readyMs: ready - start, readMs: end - ready, visibleMs: end - start, exact, changed,
          }))
          if (!exact || !changed) throw new Error('Stale or mismatched session report')
          previous = actual
          return
        } else if (!['started', 'refreshing'].includes(event.event)) throw new Error('Unexpected event: ' + event.event)
      }
    } finally { clearTimeout(timer) }
  }
  try {
    await measure()
    for (let round = 0; round < rounds; round++) for (const provider of providers) await measure(provider, round)
  } finally {
    output.close()
    if (worker.connected) worker.disconnect()
    const timer = setTimeout(() => worker.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(timer)
  }
}

try {
  await benchmark()
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 3 })
}
