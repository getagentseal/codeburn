import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { sessionCacheDir } from '../src/session-cache.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, openWriter } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { toDateString } from '../src/daily-cache.js'
import { CACHE_SCHEMA_VERSION } from '../src/models.js'
import { archiveChangeNumber } from '../src/shadow/memo.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

async function requests(enabled: boolean, queries: string[][], clock: number, configOverrides = {}, between?: (index: number) => Promise<void>) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: enabled, ...configOverrides }))
  const trace = join(process.env.HOME!, enabled ? 'read.log' : 'normal.log')
  writeFileSync(trace, '')
  const probe = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const now = ${clock}
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    }
    const stream = fs.createReadStream
    fs.createReadStream = (path, opts) => {
      if (String(path).startsWith(${JSON.stringify(dirname(file()))})) fs.appendFileSync(${JSON.stringify(trace)}, 'source-offset=' + (opts?.start ?? 0) + '\\n')
      return stream(path, opts)
    }
    syncBuiltinESMExports()
  `
  const env = { ...process.env }
  if (!enabled) env.CODEBURN_CACHE_DIR = join(env.HOME!, 'normal')
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probe),
    'src/cli.ts', 'serve', '--stdio'], { env })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  const outputs: string[] = []
  try {
    expect(await next()).toMatchObject({ ready: true })
    for (const [index, args] of queries.entries()) {
      const id = index + 1
      child.stdin.write(jsonl({ id, args: ['status', '--format', ...(args[0] === 'json' ? args : ['menubar-json', '--no-optimize', '--no-timeline', ...args])] }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id })
      outputs.push(frame.output)
      await between?.(index)
    }
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return { outputs, offsets: [...readFileSync(trace, 'utf8').matchAll(/source-offset=(\d+)/g)].map(match => Number(match[1])) }
}

// Today alone is answered on the normal path (serveRoute), so it is not among these.
it('matches every menu period and desktop overview from the first request while reading only the live suffix', async () => {
  const now = new Date().toISOString()
  const past = new Date(Date.now() - 3 * 86400_000)
  const day = toDateString(past)
  const old = past.toISOString()
  const resumed = jsonl(prompt('prior', old), reply('prior', 42, old))
  writeFileSync(file('a'), resumed)
  writeFileSync(file('b'), resumed + jsonl(prompt('today', now), reply('today', 123, now)))
  writeFileSync(file('gone'), jsonl(prompt('gone', old), reply('gone', 25, old)))
  const sessions = join(process.env.HOME!, '.codex', 'sessions', ...day.split('-'))
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'rollout-other.jsonl'), jsonl(
    { type: 'session_meta', timestamp: old, payload: { session_id: 'other', model: 'gpt-5.5', cwd: sessions, originator: 'codex_cli_rs' } },
    { type: 'response_item', timestamp: old, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'work' }] } },
    { type: 'event_msg', timestamp: old, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1000, output_tokens: 200 }, total_token_usage: { total_tokens: 1200 },
    } } },
  ))
  expect((await buildArchive()).complete).toBe(true)
  rmSync(file('gone'))
  const offset = statSync(file('b')).size
  appendFileSync(file('b'), jsonl(reply('live', 77, now)))
  const queries = ['week', '30days', 'month', 'all', 'lifetime'].map(period => ['--provider', 'all', '--period', period])
  // A past Claude day is answered by the session path (main.ts `past-range`), so this one is all providers.
  queries.push(['--provider', 'all', '--day', day], ['--period', 'week', '--no-pull-requests'])
  queries.push(['--days', day + ',' + toDateString(new Date())])
  const clock = Date.now()
  const normal = await requests(false, queries, clock)
  expect(normal.offsets).toContain(0)
  expect(JSON.parse(normal.outputs[1]).current.calls).toBe(4)

  // Keep the background build from swallowing the tail before the first request.
  const { db } = openWriter(archivePath())
  try {
    const actual = await requests(true, queries, clock)
    await vi.waitFor(() => expect(readShadowStatus().read).toMatchObject({ answered: queries.length, fallbacksByReason: {} }))
    expect(actual.offsets[0]).toBe(offset)
    expect(actual.offsets).not.toContain(0)
    for (const [i, output] of actual.outputs.entries()) expect(output, queries[i].join(' ')).toBe(normal.outputs[i])
  } finally { db.close() }
}, 30_000)

it('retains the durable historical day when its only source has disappeared', async () => {
  const clock = Date.now()
  const old = new Date(clock - 95 * 86400_000).toISOString()
  writeFileSync(file('gone'), jsonl(prompt('gone', old), reply('gone', 25, old)))
  writeFileSync(file(), jsonl(reply('live', 7, new Date(clock).toISOString())))
  const queries = [['--period', 'lifetime']]
  const seed = await requests(false, queries, clock)
  expect(JSON.parse(seed.outputs[0]).current.calls).toBe(2)
  cpSync(join(process.env.HOME!, 'normal'), process.env.CODEBURN_CACHE_DIR!, { recursive: true })
  // Durable days survive while the session cache starts cold, the case the archive answers.
  rmSync(join(sessionCacheDir(), 'envelope.json'))
  expect((await buildArchive()).complete).toBe(true)
  rmSync(file('gone'))
  const normal = await requests(false, queries, clock)
  expect(JSON.parse(normal.outputs[0]).current.calls).toBe(2)
  const actual = await requests(true, queries, clock)
  expect(readShadowStatus().read.answered).toBe(1)
  expect(actual.outputs).toEqual(normal.outputs)
}, 30_000)

it('matches project, tool, category and model breakdowns on both sides of midnight', async () => {
  const clock = Date.now()
  const midnight = new Date(clock)
  midnight.setHours(0, 0, 0, 0)
  const before = new Date(midnight.getTime() - 1).toISOString()
  const after = midnight.toISOString()
  const other = join(dirname(dirname(file())), 'second')
  mkdirSync(other, { recursive: true })
  const edit = { type: 'tool_use', name: 'Edit', id: 'edit', input: { file_path: 'file.ts' } }
  const read = { type: 'tool_use', name: 'Read', id: 'read', input: { file_path: 'file.ts' } }
  writeFileSync(file(), jsonl(
    { ...prompt('a', before), cwd: dirname(file()) },
    reply('old', 10, before, [edit]),
    reply('new', 20, after, [read]),
  ))
  const task = reply('other', 100, after, [{ ...edit, id: 'second-edit' }])
  task.message.model = 'claude-opus-4-5'
  writeFileSync(join(other, 'other.jsonl'), jsonl(
    { ...prompt('b', after), sessionId: 'other', cwd: other, message: { role: 'user', content: 'Fix broken tests' } },
    { ...task, sessionId: 'other' },
  ))
  expect((await buildArchive()).complete).toBe(true)
  const queries = [
    ['--period', '30days'], ['--day', toDateString(new Date(before))],
    ['--period', 'week'], ['--period', 'lifetime', '--provider', 'claude'],
    ['--period', 'week', '--project', 'second'],
  ]
  const normal = await requests(false, queries, clock)
  const actual = await requests(true, queries, clock)
  // The project-filtered status is not a proven shape, so it stays on the normal path (serveRoute).
  expect(readShadowStatus().read).toMatchObject({ answered: queries.length - 1, fallbacksByReason: {} })
  expect(JSON.parse(normal.outputs[0]).current.calls).toBe(3)
  expect(JSON.parse(normal.outputs[1]).current.calls).toBe(1)
  for (const [i, output] of actual.outputs.entries()) {
    expect(JSON.parse(output), queries[i].join(' ')).toEqual(JSON.parse(normal.outputs[i]))
  }
}, 30_000)

it.each(['bundled', 'configured'])('answers the first request after a CLI build with %s prices', async mode => {
  const clock = Date.now()
  const now = new Date(clock).toISOString()
  writeFileSync(file(), jsonl(prompt('p', now), reply('m', 10, now)))
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  const overrides = mode === 'configured' ? { modelAliases: { custom: 'claude-sonnet-4-5' } } : {}
  writeFileSync(config, JSON.stringify(overrides))
  if (mode === 'configured') {
    vi.stubEnv('CODEBURN_TZ', 'Asia/Tokyo')
    mkdirSync(process.env.CODEBURN_CACHE_DIR!, { recursive: true })
    writeFileSync(join(process.env.CODEBURN_CACHE_DIR!, 'litellm-pricing.json'), JSON.stringify({
      version: CACHE_SCHEMA_VERSION, timestamp: clock, data: {},
    }))
  }
  const fetch = `
    const fetch = globalThis.fetch
    globalThis.fetch = async url => {
      if (String(url).startsWith('data:')) return fetch(url)
      if (!String(url).includes('litellm')) throw new Error('offline')
      return Response.json({
        'claude-sonnet-4-5': { input_cost_per_token: 0.001, output_cost_per_token: 0.003 }
      })
    }
  `
  vi.stubEnv('NODE_OPTIONS', '--import=data:text/javascript,' + encodeURIComponent(fetch))
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '')
  // The comparison runs whatever this machine's memory.
  vi.stubEnv('CODEBURN_SAMPLE_BUDGET', 'off')
  expect(archive('build', '--provider', 'claude').complete).toBe(true)
  const { outputs } = await requests(true, [['--provider', 'claude', '--period', 'week']], clock, overrides)
  expect(JSON.parse(outputs[0]).current.calls).toBe(1)
  const { read } = readShadowStatus()
  expect(read.fallbacksByReason).toEqual({})
  expect(read).toMatchObject({ answered: 1, sampled: 1, failed: 0, mismatches: 0 })
})

it('answers each poll while another process holds the archive exclusively, as compaction or a step may', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  expect((await buildArchive()).complete).toBe(true)
  const queries = [['--provider', 'all', '--period', '30days'], ['--provider', 'all', '--period', 'week'], ['--provider', 'claude', '--period', 'lifetime']]
  const clock = Date.now()
  const normal = await requests(false, queries, clock)
  const db = openSqlite(archivePath(), false)
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE state SET complete=complete")
    const started = Date.now()
    const actual = await requests(true, queries, clock)
    expect(actual.outputs).toEqual(normal.outputs)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(readShadowStatus().read).toMatchObject({ answered: 0, fallbacksByReason: { 'archive-unavailable': queries.length } })
  } finally {
    db.exec('ROLLBACK')
    db.close()
  }
}, 30_000)

it('reads the archive again on the next request after one read met a brief lock', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 31, now)))
  expect((await buildArchive()).complete).toBe(true)
  // The helper's own build would move the archive; this test is about a lock with nothing committed.
  recordBuild({ time: now, seconds: 0, filesRead: 1, complete: true })
  const queries = ['week', '30days', 'month'].map(period => ['--provider', 'all', '--period', period])
  const clock = Date.now()
  const normal = await requests(false, queries, clock)
  const change = archiveChangeNumber()
  const before = change()
  let db: ReturnType<typeof openSqlite> | undefined
  const release = () => {
    db?.exec('ROLLBACK')
    db?.close()
    db = undefined
  }
  try {
    // Held for the second read only, after the helper found the archive ready.
    const actual = await requests(true, queries, clock, {}, async index => {
      if (index === 0) {
        db = openSqlite(archivePath(), false)
        db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE state SET complete=complete")
      } else if (index === 1) {
        release()
        // Long enough for the helper's readiness check, which runs between requests.
        await new Promise(resolve => setTimeout(resolve, 1500))
      }
    })
    expect(actual.outputs).toEqual(normal.outputs)
    expect(change()).toBe(before)
    expect(readShadowStatus().read).toMatchObject({ answered: 2, fallbacksByReason: { 'archive-unavailable': 1 } })
  } finally { release() }
}, 30_000)
