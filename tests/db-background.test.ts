import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadCache } from '../src/session-cache.js'
import { isolated, jsonl, run, write } from './fixtures/served/index.js'

// A real foreground worker watches a disposable provider root. Use the source
// launcher in test runs so an unrelated or stale dist cannot mask a regression.
let home: string
let dbPath: string
let file: string
let env: Record<string, string>
const workers = new Set<ReturnType<typeof watch>>()
const history = ['sessions', '--format', 'json', '--from', '2026-09-19', '--to', '2026-09-19']
const report = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-21']

function turn(sessionId: string, index: number, input: number, day = `2026-09-2${index % 2}`) {
  const common = { sessionId, cwd: '/work/app', timestamp: `${day}T12:0${index}:00Z` }
  return jsonl(
    { ...common, type: 'user', message: { role: 'user', content: 'fix the parser' } },
    {
      ...common, type: 'assistant',
      message: {
        role: 'assistant', type: 'message', id: sessionId + index, model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: 10 },
      },
    },
  )
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-watch-'))
  dbPath = join(home, 'database', 'usage.sqlite')
  file = join(home, '.claude', 'projects', '-work-app', 'first.jsonl')
  env = {
    ...isolated(home),
    PATH: home, TMPDIR: home, TMP: home, TEMP: home,
    CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  }
  vi.stubEnv('CODEBURN_CACHE_DIR', env.CODEBURN_CACHE_DIR)
  write(file, turn('first', 0, 100))
})

afterEach(async () => {
  await Promise.all([...workers].map(worker => worker.kill()))
  workers.clear()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

function watch() {
  const child = spawn(process.execPath, [
    '--import', 'tsx', 'src/cli.ts', 'db', 'watch', '--safety-ms', '1000',
  ], { env: { ...env, CODEBURN_DB_PATH: dbPath }, stdio: ['ignore', 'pipe', 'pipe'] })
  const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2000) })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let begun = false
  const worker = {
    async until(event: string) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
      try {
        for (;;) {
          const line = await events.next()
          if (line.done) throw new Error(`Worker exited before ${event}: ${stderr}`)
          const message = JSON.parse(line.value)
          // A safety scan and a file event can race. The first publication
          // explicitly tells us when another refresh is already pending.
          if (message.event === 'ready' && message.pending) continue
          // An event can be told twice, and the update for the second finds nothing new.
          if (begun && message.event === 'ready' && message.pass === 'none') continue
          if (message.event === 'ready') begun = true
          if (message.event === event) return message
          if (!['started', 'refreshing', 'watch-warning'].includes(message.event)) {
            throw new Error(`Unexpected ${message.event} while waiting for ${event}: ${stderr}`)
          }
        }
      } finally {
        clearTimeout(timer)
      }
    },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    },
  }
  workers.add(worker)
  return worker
}

/// The report as the database gives it.
const stored = () => run({ ...env, CODEBURN_DB_PATH: dbPath }, 'db', 'preview', ...report)

/// `kept`: the session of a deleted log stays in the database. The old way knows only what is left, so the report
/// is the one from before the delete.
async function checkPublication(inputs: number[], kept?: { cached: number[]; report: unknown[] }) {
  // Check legacy storage before running the reference command. It must have
  // been populated by the worker, not by an on-demand parse during this test.
  const legacy = await loadCache(undefined, false, 'claude')
  const cached = Object.values(legacy.providers.claude.files)
    .flatMap(file => file.turns.flatMap(turn => turn.calls.map(call => call.usage.inputTokens)))
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(db.prepare('SELECT input_tokens FROM calls WHERE counted = 1 ORDER BY input_tokens').all().map(row => row.input_tokens)).toEqual(inputs)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
  }
  expect(cached.sort((a, b) => a - b)).toEqual(kept?.cached ?? inputs)
  const actual = stored()
  const expected = kept?.report ?? run({ ...env, CODEBURN_CACHE_DIR: mkdtempSync(join(home, 'reference-')) }, ...report)
  expect(actual).toEqual(expected)
  expect(actual.length).toBeGreaterThan(0)
}

it('migrates a warm legacy cache and republishes exact reports on append, rewrite, discovery and deletion', async () => {
  write(join(home, '.claude', 'projects', '-work-app', 'old.jsonl'), turn('old', 0, 50, '2026-09-19'))
  const old = run(env, ...history)
  expect(old).toHaveLength(1)
  expect(run(env, ...report)).toHaveLength(1)
  expect(existsSync(dbPath)).toBe(false)
  const worker = watch()
  await worker.until('ready')
  await checkPublication([50, 100])

  appendFileSync(file, turn('first', 1, 200))
  const updated = await worker.until('ready')
  expect(updated).toMatchObject({ pass: 'all' })
  expect(run({ ...env, CODEBURN_DB_PATH: dbPath }, 'db', 'preview', ...history)).toEqual(old)
  await checkPublication([50, 100, 200])

  // Change the token count without changing the byte length or message ID.
  write(file, turn('first', 0, 100) + turn('first', 1, 350))
  await worker.until('ready')
  await checkPublication([50, 100, 350])

  const second = join(home, '.claude', 'projects', '-work-app', 'second.jsonl')
  write(second, turn('second', 0, 500))
  await worker.until('ready')
  await checkPublication([50, 100, 350, 500])

  const before = stored()
  unlinkSync(second)
  await worker.until('ready')
  await checkPublication([50, 100, 350, 500], { cached: [50, 100, 350], report: before })
}, 90_000)

it('recovers after a crash during refresh and ingests changes made while stopped exactly once', async () => {
  const first = watch()
  await first.until('ready')
  await watch().until('busy')
  // Hold the writer slot while the next change is detected so a tiny fixture
  // cannot complete its entire publication before the process is killed.
  const blocker = new DatabaseSync(dbPath)
  try {
    blocker.exec('BEGIN IMMEDIATE')
    appendFileSync(file, turn('first', 1, 200))
    await first.until('refreshing')
    await first.kill()
    blocker.exec('ROLLBACK')
  } finally {
    blocker.close()
  }
  appendFileSync(file, turn('first', 2, 300))
  const restarted = watch()
  await restarted.until('ready')
  await checkPublication([100, 200, 300])
}, 60_000)

it('reads only a log that grew today, and does any other pass in a process of its own', async () => {
  const today = new Date().toISOString().slice(0, 10)
  const now = (index: number, input: number) => turn('first', index, input).replaceAll(/"timestamp":"[^"]*"/g, `"timestamp":"${new Date().toISOString()}"`)
  const rows = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', today]
  const worker = watch()
  expect(await worker.until('ready')).toMatchObject({ pass: 'all', why: ['first update'] })
  for (const [index, input] of [[1, 200], [2, 300]] as const) {
    appendFileSync(file, now(index, input))
    expect(await worker.until('ready')).toMatchObject({ pass: 'files', logs: 1, calls: index + 1 })
    expect(run({ ...env, CODEBURN_DB_PATH: dbPath }, 'db', 'preview', ...rows)).toEqual(run({ ...env, CODEBURN_CACHE_DIR: join(home, `reference-${index}`) }, ...rows))
  }
}, 60_000)

it('refreshes one provider and preserves the other provider across consecutive changes', async () => {
  const amp = (await import('./fixtures/served/amp.js')).default(home)
  Object.assign(env, amp)
  const worker = watch()
  await worker.until('ready')
  const check = (scope: string) => {
    const actual = run({ ...env, CODEBURN_DB_PATH: dbPath }, 'db', 'preview', ...report)
    expect(actual).toEqual(run({ ...env, CODEBURN_CACHE_DIR: join(home, 'reference-' + scope) }, ...report))
    expect(actual.length).toBeGreaterThan(1)
  }
  appendFileSync(file, turn('first', 1, 200))
  expect((await worker.until('ready')).why).toContain('claude')
  check('claude')
  const thread = join(home, 'amp', 'threads', 'T-c.json')
  write(thread, JSON.stringify({ id: 'T-c', messages: [
    { role: 'user', content: 'new input' },
    { role: 'assistant', messageId: 1, usage: { model: 'claude-opus-4-6', timestamp: '2026-09-20T14:00:00Z', inputTokens: 7, outputTokens: 10 } },
  ] }))
  expect((await worker.until('ready')).why).toContain('amp')
  check('amp')
}, 60_000)

it('refreshes agent metadata even when the transcript is unchanged', async () => {
  const { buildHome } = await import('./db-provider-samples.js')
  Object.assign(env, await buildHome('claude', home))
  const meta = join(home, '.claude', 'projects', '-work-app', 'sess-1', 'subagents', 'agent-a1.meta.json')
  const description = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      return db.prepare("SELECT agent_description FROM sessions WHERE native_id='agent-a1'").get()?.agent_description
    } finally { db.close() }
  }
  const worker = watch()
  await worker.until('ready')
  expect(description()).toBe('Review the parser fix')
  write(meta, JSON.stringify({ agentType: 'Explore', description: 'Updated review', toolUseId: 'toolu_a1' }))
  const updated = await worker.until('ready')
  expect(updated.pass).toBe('files')
  expect(description()).toBe('Updated review')
  const before = statSync(meta)
  write(meta, JSON.stringify({ agentType: 'Explore', description: 'Revised review', toolUseId: 'toolu_a1' }))
  utimesSync(meta, before.atime, before.mtime)
  appendFileSync(file, turn('first', 1, 200))
  await worker.until('ready')
  expect(description()).toBe('Revised review')
  unlinkSync(meta)
  await worker.until('ready')
  expect(description()).toBeNull()
}, 60_000)

it('recovers a split record in a large shared project after a restart without replaying completed calls', async () => {
  const peer = join(home, '.claude', 'projects', '-work-app', 'peer.jsonl')
  write(peer, turn('peer', 0, 110).replace('fix the parser', 'x'.repeat(2 ** 20 + 1)))
  const first = watch()
  await first.until('ready')
  await checkPublication([100, 110])
  const next = turn('peer', 1, 210)
  const cut = next.indexOf('"input_tokens"') + 6
  expect(cut).toBeGreaterThan(6)
  appendFileSync(peer, next.slice(0, cut))
  appendFileSync(file, turn('first', 1, 200))
  await first.until('ready')
  await checkPublication([100, 110, 200])
  await first.kill()
  appendFileSync(peer, next.slice(cut))
  appendFileSync(file, turn('first', 2, 300))
  await watch().until('ready')
  await checkPublication([100, 110, 200, 210, 300])
}, 90_000)

it('keeps all project slices of a single transcript until that transcript changes', async () => {
  const split = join(home, '.claude', 'projects', '-work-app', 'split.jsonl')
  write(split, turn('split', 0, 50) + turn('split', 1, 150).replaceAll('/work/app', '/work/other'))
  const worker = watch()
  await worker.until('ready')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(db.prepare('SELECT count(*) n FROM session_slices').get()?.n).toBe(3)
    appendFileSync(file, turn('first', 1, 200))
    expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
    await checkPublication([50, 100, 150, 200])
    write(split, turn('split', 0, 250))
    expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
    expect(db.prepare('SELECT count(*) n FROM session_slices').get()?.n).toBe(2)
    await checkPublication([100, 200, 250])
  } finally { db.close() }
}, 60_000)

it('takes in one rewritten session among 1,000 unchanged Claude transcripts', async () => {
  for (let i = 0; i < 1000; i++) {
    write(join(home, '.claude', 'projects', '-work-app', `old-${i}.jsonl`), turn(`old-${i}`, 0, 50, '2026-09-19'))
  }
  const worker = watch()
  await worker.until('ready')
  write(file, turn('first', 0, 350))
  expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(db.prepare('SELECT count(*) n, sum(input_tokens) tokens FROM calls').get()).toMatchObject({ n: 1001, tokens: 50350 })
    unlinkSync(file)
    expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
    expect(db.prepare('SELECT count(*) n, sum(input_tokens) tokens FROM calls').get()).toMatchObject({ n: 1001, tokens: 50350 })
    // The kept session no longer takes a place in the order the logs are read.
    expect(db.prepare(`SELECT min(r.file_rank) lo, max(r.file_rank) hi, count(DISTINCT r.file_rank) n FROM session_records r
      JOIN sessions s ON s.id = r.session_id WHERE s.retained_since IS NULL`).get())
      .toMatchObject({ lo: 0, hi: 999, n: 1000 })
    expect(db.prepare("SELECT count(DISTINCT value) n FROM state WHERE key LIKE 'session:claude%'").get()?.n).toBe(1001)
  } finally { db.close() }
}, 60_000)

it('transfers a newly shared ID in discovery order and leaves it with the owner when its log is gone', async () => {
  const other = join(home, '.claude', 'projects', '-work-app', 'other.jsonl')
  write(other, turn('other', 0, 200))
  const worker = watch()
  await worker.until('ready')
  // Replace only the ID. The earlier file now wins even though the later
  // file already had this ID in its cached calls.
  write(file, turn('first', 0, 350).replace('"id":"first0"', '"id":"other0"'))
  await worker.until('ready')
  await checkPublication([350])
  const before = stored()
  unlinkSync(file)
  await worker.until('ready')
  await checkPublication([350], { cached: [200], report: before })
}, 60_000)

it.each(['delete', 'rewrite'])('counts a fork prefix once after a %s of its original', async change => {
  const branch = join(home, '.claude', 'projects', '-work-app', 'fork.jsonl')
  const prefix = turn('first', 0, 100).replaceAll('"sessionId":"first"', '"sessionId":"fork"')
  expect(prefix).toContain('"id":"first0"')
  write(join(home, '.claude', 'projects', '-work-app', 'unrelated.jsonl'), turn('unrelated', 0, 400))
  write(branch, prefix + turn('fork', 1, 200))
  const worker = watch()
  await worker.until('ready')
  await checkPublication([100, 200, 400])
  const before = stored()
  if (change === 'delete') unlinkSync(file)
  else write(file, turn('first', 2, 300))
  const updated = await worker.until('ready')
  expect(updated).toMatchObject({ pass: 'all' })
  if (change === 'delete') await checkPublication([100, 200, 400], { cached: [100, 200, 400], report: before })
  else await checkPublication([100, 200, 300, 400])
}, 60_000)

it('keeps parent and delegated calls distinct across a simultaneous update and restart', async () => {
  const { buildHome } = await import('./db-provider-samples.js')
  Object.assign(env, await buildHome('claude', home))
  const root = join(home, '.claude', 'projects', '-work-app')
  const child = join(root, 'sess-1', 'subagents', 'agent-a1.jsonl')
  const worker = watch()
  await worker.until('ready')
  await checkPublication([60, 80, 100, 100, 500, 900])
  const updates = turn('sess-1', 3, 510).trim().split('\n').map(line => ({
    ...JSON.parse(line), isSidechain: true, agentId: 'a1',
  }))
  appendFileSync(child, jsonl(...updates))
  appendFileSync(join(root, 'sess-1.jsonl'), turn('sess-1', 5, 120))
  await worker.until('ready')
  const expected = [60, 80, 100, 100, 120, 500, 510, 900]
  await checkPublication(expected)
  await worker.kill()
  await watch().until('ready')
  await checkPublication(expected)
}, 90_000)

it('keeps a session across two files right when either changes', async () => {
  const root = join(home, '.claude', 'projects', '-work-app')
  const later = join(home, '.claude', 'projects', '-work-second', 'shared.jsonl')
  write(join(root, 'shared.jsonl'), turn('shared', 0, 50))
  write(later, turn('shared', 1, 150))
  const worker = watch()
  await worker.until('ready')
  appendFileSync(file, turn('first', 1, 200))
  expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
  await checkPublication([50, 100, 150, 200])
  write(later, turn('shared', 1, 250))
  expect(await worker.until('ready')).toMatchObject({ pass: 'all' })
  await checkPublication([50, 100, 200, 250])
}, 60_000)
