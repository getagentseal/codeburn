import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, it, vi } from 'vitest'
import { startWorker } from '../src/archive/pipeline.js'
import { resetTrace, scrub, setTraceMaxBytes, trace, TRACE_FILE, TRACE_MAX_BYTES } from '../src/archive/trace.js'
import { archiveFixture, jsonl, reply } from './fixtures/archive.js'

// The notebook trace on synthetic logs: what each surface did, nothing it read, and no change to an answer.
const file = archiveFixture()
afterEach(() => resetTrace())

const SECRET = 'zebra-quartz-prompt-4711'
const EMAIL = 'someone.private@example.org'

/// A Claude session whose prompt is the string the trace must never hold.
function session(name: string, minutesAgo: number) {
  const at = (offset: number) => new Date(Date.now() - (minutesAgo - offset) * 60_000).toISOString()
  writeFileSync(file(name), jsonl(
    { type: 'user', sessionId: name, timestamp: at(0), uuid: `${name}-p`, message: { role: 'user', content: `${SECRET} mail ${EMAIL}` } },
    reply(`${name}-r`, 40, at(1)),
  ))
}

const tracePath = () => join(process.env.CODEBURN_CACHE_DIR!, 'logs', TRACE_FILE)
type Line = { ev: string; surface: string; pid: number; ppid: number; run: string; t: string; [key: string]: unknown }
const lines = (path = tracePath()): Line[] => existsSync(path)
  ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Line) : []

function cli(env: Record<string, string | undefined>, ...args: string[]) {
  const out = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, CODEBURN_ARCHIVE_STEP_SECONDS: '0', ...env },
  })
  expect(out.status, out.stderr).toBe(0)
  return out
}

async function serveStatus(env: Record<string, string>, args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, ...env } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const read = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await read.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!) as Record<string, unknown>
  }
  expect(await next()).toMatchObject({ ready: true })
  child.stdin.write(jsonl({ id: 1, args }))
  let frame
  do { frame = await next() } while ('progress' in frame)
  expect(frame, log).toMatchObject({ ok: true, id: 1 })
  child.stdin.end()
  expect((await exit)[0], log).toBe(0)
  return frame
}

async function mcpUsage(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/cli.ts', 'mcp'],
    env: { ...process.env as Record<string, string>, ...env }, stderr: 'pipe',
  })
  const client = new Client({ name: 'trace-test', version: '1' })
  await client.connect(transport)
  const result = await client.callTool({ name: 'get_usage', arguments: { period: 'today' } })
  await client.close()
  expect(result.isError, JSON.stringify(result)).toBeFalsy()
  return result
}

const only = { CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: '1' }
const events = (all: Line[], surface: string) => new Set(all.filter(line => line.surface === surface).map(line => line.ev))

it('a notebook-only CLI read, a serve read and an MCP call each leave their start, read, step, phase and end lines', async () => {
  session('first', 30)
  session('second', 20)
  // Each surface starts from no notebook, so each steps one.
  const cache = process.env.CODEBURN_CACHE_DIR!
  const at = (name: string) => ({ ...only, CODEBURN_CACHE_DIR: join(cache, name) })
  cli(at('cli'), 'status', '--format', 'json')
  await serveStatus(at('serve'), ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize'])
  await mcpUsage(at('mcp'))
  const traceOf = (name: string) => lines(join(cache, name, 'logs', TRACE_FILE))
  const all = [...traceOf('cli'), ...traceOf('serve'), ...traceOf('mcp')]
  const dump = (surfaces: string[]) => JSON.stringify(all.filter(line => surfaces.includes(line.surface)).map(({ t, pid, ppid, run, ...rest }) => rest))

  const cliEvents = events(all, 'cli')
  for (const ev of ['start', 'answer.start', 'read', 'step', 'lock', 'tools', 'build', 'phase', 'mem', 'phases', 'answer', 'end']) expect(cliEvents, ev).toContain(ev)
  const start = all.find(line => line.surface === 'cli' && line.ev === 'start')!
  expect(start).toMatchObject({ command: 'status', format: 'json', mode: 'only' })
  expect(start.run).toMatch(/^[0-9a-f]{8}$/)
  const end = all.find(line => line.surface === 'cli' && line.ev === 'end')!
  expect(end).toMatchObject({ code: 0 })
  expect(end.wallMs).toBeGreaterThan(0)
  expect(end.peakRssMb).toBeGreaterThan(0)
  expect((end.tripwire as { oldParse: { answer: number } }).oldParse.answer).toBe(0)
  // The first read declined on a missing notebook, a step built it, and the read after it answered.
  const reads = all.filter(line => line.surface === 'cli' && line.ev === 'read')
  expect(reads[0]).toMatchObject({ answered: false, reason: 'archive-missing' })
  expect(reads.at(-1)).toMatchObject({ answered: true })
  expect(all.find(line => line.surface === 'cli' && line.ev === 'step')).toMatchObject({ reason: 'archive-missing', outcome: 'built' })
  expect(all.find(line => line.surface === 'cli' && line.ev === 'lock')).toMatchObject({ state: 'taken' })
  expect(all.find(line => line.surface === 'cli' && line.ev === 'answer')).toMatchObject({ by: 'notebook', mode: 'only' })

  // Serve: its own start, the request and how it was answered, wherever the read ran (in the helper or its answer child).
  const serveEvents = events(all, 'serve')
  for (const ev of ['start', 'serve.request', 'serve.answer', 'serve.done', 'end']) expect(serveEvents, ev).toContain(ev)
  expect(all.find(line => line.surface === 'serve' && line.ev === 'serve.request')).toMatchObject({ command: 'status', period: 'today', format: 'menubar-json' })
  const served = all.filter(line => line.surface === 'serve' || line.surface === 'serve-answer-child').map(line => line.ev)
  for (const ev of ['read', 'step', 'phase']) expect(served, `${ev} ${dump(['serve', 'serve-answer-child'])}`).toContain(ev)

  const mcpEvents = events(all, 'mcp')
  for (const ev of ['start', 'mcp.call', 'read', 'step', 'phase', 'mcp.reply', 'end']) expect(mcpEvents, `${ev} ${dump(['mcp'])}`).toContain(ev)
  expect(all.find(line => line.surface === 'mcp' && line.ev === 'mcp.reply')).toMatchObject({ tool: 'get_usage', period: 'today', answer: 'payload' })
  // A line inside a call carries the call it belongs to.
  expect(all.find(line => line.surface === 'mcp' && line.ev === 'read')).toMatchObject({ call: 1 })

  // Nothing the logs hold reaches the trace: no prompt, no email, no path under the fixture's home.
  for (const name of ['cli', 'serve', 'mcp']) {
    const path = join(cache, name, 'logs', TRACE_FILE)
    const text = readFileSync(path, 'utf8')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(EMAIL)
    expect(text).not.toContain(process.env.HOME!)
    expect(text).not.toContain('first.jsonl')
    expect(statSync(path).mode & 0o777).toBe(0o600)
  }
}, 300_000)

it('a read worker thread traces under its own surface, in the process and run that started it', async () => {
  vi.stubEnv('CODEBURN_TRACE', '1')
  trace('test')
  const worker = startWorker('claude')
  try {
    const deadline = Date.now() + 20_000
    while (!lines().some(line => line.surface === 'worker') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    await worker.terminate()
  }
  const [main] = lines()
  const thread = lines().find(line => line.surface === 'worker')
  expect(thread).toMatchObject({ ev: 'start', pid: process.pid, run: main!.run })
  expect(thread!.thread).toBeGreaterThan(0)
}, 60_000)

it('writes nothing with the trace off, and CODEBURN_TRACE=0 wins over the config', async () => {
  session('first', 30)
  cli({ CODEBURN_ARCHIVE: 'only' }, 'status', '--format', 'json')
  expect(existsSync(join(process.env.CODEBURN_CACHE_DIR!, 'logs'))).toBe(false)
  const config = join(process.env.HOME!, '.config', 'codeburn')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'config.json'), JSON.stringify({ notebookTrace: true }))
  cli({ CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: '0' }, 'status', '--format', 'json')
  expect(existsSync(tracePath())).toBe(false)
  // The setting alone turns it on.
  cli({ CODEBURN_ARCHIVE: 'only' }, 'status', '--format', 'json')
  expect(lines().map(line => line.ev)).toContain('start')
}, 300_000)

it('answers byte for byte as with the trace off', async () => {
  session('first', 30)
  session('second', 10)
  const cache = process.env.CODEBURN_CACHE_DIR!
  const run = (dir: string, trace: string) => cli({ CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: trace, CODEBURN_CACHE_DIR: join(cache, dir) }, 'status', '--format', 'json').stdout
  const off = run('off', '0')
  const on = run('on', '1')
  expect(on).toBe(off)
  expect(JSON.parse(on)).toBeTruthy()
  expect(existsSync(join(cache, 'off', 'logs'))).toBe(false)
  expect(lines(join(cache, 'on', 'logs', TRACE_FILE)).length).toBeGreaterThan(0)
  // Once the notebook is built both read it again, and still agree.
  expect(run('on', '1')).toBe(run('off', '0'))
}, 300_000)

it('rotates past its cap and keeps two older files', () => {
  expect(TRACE_MAX_BYTES).toBe(200 * 1024 * 1024)
  vi.stubEnv('CODEBURN_TRACE', '1')
  setTraceMaxBytes(4096)
  for (let n = 0; n < 400; n++) trace('fill', { n, pad: 'x'.repeat(40) })
  const path = tracePath()
  for (const kept of [path, `${path}.1`, `${path}.2`]) {
    expect(existsSync(kept), kept).toBe(true)
    expect(statSync(kept).size).toBeLessThanOrEqual(4096)
  }
  expect(existsSync(`${path}.3`)).toBe(false)
  // The newest lines are in the live file, each whole.
  expect(lines(path).at(-1)).toMatchObject({ ev: 'fill', n: 399 })
  expect(lines(`${path}.1`).every(line => typeof line.ev === 'string')).toBe(true)
})

it('takes paths, emails and tokens out of the text it keeps', () => {
  const home = process.env.HOME!
  const text = scrub(`ENOENT: no such file, open '${home}/logs/projects/sample/first.jsonl' for ${EMAIL} sk-ant-abcdefghijklmnop 3/10 files\n    at readFile (/opt/codeburn/dist/main.js:120:7)`)
  expect(text).not.toContain(home)
  expect(text).not.toContain('first.jsonl')
  expect(text).not.toContain(EMAIL)
  expect(text).not.toContain('sk-ant-abcdefghijklmnop')
  expect(text).toMatch(/<path#[0-9a-f]{8}>/)
  // Counts and code frames stay readable.
  expect(text).toContain('3/10 files')
  expect(text).toContain('main.js:120:7')
})
