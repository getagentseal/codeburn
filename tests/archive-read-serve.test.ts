import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter } from '../src/archive/database.js'
import { getConfigFilePath } from '../src/config.js'
import { toDateString } from '../src/daily-cache.js'
import { readShadowStatus } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

async function requests(enabled: boolean, queries: string[][]) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: enabled }))
  const trace = join(process.env.HOME!, enabled ? 'read.log' : 'normal.log')
  writeFileSync(trace, '')
  const probe = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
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
  const next = async () => JSON.parse((await lines.next()).value!)
  const outputs: string[] = []
  try {
    expect(await next()).toMatchObject({ ready: true })
    for (const [index, args] of queries.entries()) {
      const id = index + 1
      child.stdin.write(jsonl({ id, args: ['status', '--format', 'menubar-json', '--no-optimize', ...args] }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id })
      outputs.push(frame.output.replace(/"generated":"[^"]+"/g, '"generated":""'))
    }
  } finally {
    child.stdin.end()
    await exit
  }
  return { outputs, offsets: [...readFileSync(trace, 'utf8').matchAll(/source-offset=(\d+)/g)].map(match => Number(match[1])) }
}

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
  const queries = ['today', 'week', '30days', 'month', 'all', 'lifetime'].map(period => ['--provider', 'all', '--period', period])
  queries.push(['--provider', 'claude', '--day', day], ['--period', 'week', '--no-timeline', '--no-pull-requests'])
  const normal = await requests(false, queries)
  expect(normal.offsets).toContain(0)
  expect(JSON.parse(normal.outputs[0]).current.calls).toBe(2)
  expect(JSON.parse(normal.outputs[2]).current.calls).toBe(4)

  // Keep the background build from swallowing the tail before the first request.
  const { db } = openWriter(archivePath())
  try {
    const actual = await requests(true, queries)
    await vi.waitFor(() => expect(readShadowStatus().read).toMatchObject({ answered: queries.length, fallbacksByReason: {} }))
    expect(actual.offsets[0]).toBe(offset)
    expect(actual.offsets).not.toContain(0)
    for (const [i, output] of actual.outputs.entries()) expect(output, queries[i].join(' ')).toBe(normal.outputs[i])
  } finally { db.close() }
}, 30_000)
