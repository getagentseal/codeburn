import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readLease } from '../src/archive/one-writer.js'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'

const file = archiveFixture()
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
})

const week = ['status', '--format', 'menubar-json', '--period', 'week', '--provider', 'all', '--no-timeline', '--no-optimize']
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/// The writer idle after a 10k-log build: its live heap, and its resident set with its code (here run through tsx) and
/// what the build's worker threads left with the allocator.
const IDLE_HEAP_MB = 150
const IDLE_RSS_MB = 700

function run(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } })
  children.push(child)
  return child
}

async function answer(args: string[], env: Record<string, string> = {}) {
  const child = run(args, env)
  let out = ''
  let err = ''
  child.stdout!.on('data', chunk => { out += chunk })
  child.stderr!.on('data', chunk => { err += chunk })
  const [code] = await once(child, 'exit')
  expect(code, err).toBe(0)
  return JSON.parse(out) as Record<string, unknown>
}

const only = () => ({ CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: '1' })
const oldWay = () => answer(week, { CODEBURN_ARCHIVE: 'off', CODEBURN_CACHE_DIR: join(process.env.HOME!, `old-${Date.now()}`) })
const withoutAsOf = ({ asOf: _asOf, ...rest }: Record<string, unknown>) => rest

function traced(): Record<string, unknown>[] {
  const path = join(process.env.CODEBURN_CACHE_DIR!, 'logs', 'notebook-trace.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

async function until<T>(what: string, check: () => T | undefined | false, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

/// A writer child as serve starts one; resolves once its first step has landed.
async function startWriter(env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--notebook-writer'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ...only(), ...env },
  })
  children.push(child)
  await until('the first writer step', () => traced().some(line => line.ev === 'writer.step' && line.pid === child.pid))
  return child
}

/// A serve helper as a surface runs one; `ask` resolves with the request's final frame.
async function serveHelper(env: Record<string, string>) {
  const helper = run(['serve'], env)
  let buffer = ''
  let ready = false
  const waiting = new Map<number, (frame: Record<string, unknown>) => void>()
  helper.stdout!.on('data', chunk => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      if (frame.ready) ready = true
      if ('ok' in frame) waiting.get(frame.id)?.(frame)
    }
  })
  await until('serve ready', () => ready)
  let id = 0
  const ask = (args: string[]) => new Promise<Record<string, unknown>>(resolve => {
    const at = ++id
    waiting.set(at, resolve)
    helper.stdin!.write(JSON.stringify({ id: at, args }) + '\n')
  })
  const close = async () => {
    helper.stdin!.end()
    await once(helper, 'exit')
  }
  return { ask, close }
}

const rssMB = (pid: number) => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024)

function logs() {
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1r', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2r', 20, at(0, 0, 2))))
  writeFileSync(file('b'), jsonl(prompt('b1', at(1, 9)), reply('b1r', 40, at(1, 9, 1))))
  codexRollout('c1', at(2, 11), process.env.HOME!, 'codex prompt')
}

it('with a writer running, two other processes read its last commit without a step or the lock, with the same totals and asOf, as the old way answers', async () => {
  logs()
  const old = rounded(await oldWay())
  await startWriter({ CODEBURN_NOTEBOOK_WRITER_BEAT_MS: '600000' })
  const lease = readLease()!
  const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
  const answers = await Promise.all([answer(week, { ...only(), CODEBURN_TRIPWIRE_FILE: tripwire }), answer(week, { ...only(), CODEBURN_TRIPWIRE_FILE: tripwire })])
  expect(answers[0]!.asOf).toBe(lease.asOf)
  expect(answers[1]!.asOf).toBe(lease.asOf)
  expect(rounded(answers[0])).toEqual(rounded(answers[1]))
  for (const each of answers) expect(alignNumbers(old, rounded(withoutAsOf(each)))).toEqual(old)
  const counts = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(counts).toHaveLength(2)
  for (const count of counts) expect(count).toMatchObject({ steps: 0, waits: 0, built: 0, claudeSteps: 0, oldParse: { answer: 0, build: 0 }, feed: {} })
  // One of them rendered the shape from that commit; the other, asking as it rendered, took that render.
  expect(counts.map(count => count.answered).sort()).toEqual([0, 1])
  expect(traced().filter(line => line.ev === 'answer.render')).toMatchObject([{ kept: true }])
  // Neither reader took the writer lock, even for a moment.
  const pids = new Set(counts.map(count => count.pid))
  expect(traced().filter(line => pids.has(line.pid) && line.ev === 'lock')).toEqual([])
  expect(traced().filter(line => pids.has(line.pid) && line.ev === 'answer').every(line => line.writer === true)).toBe(true)
}, 180_000)

it('serve answers from the writer\'s commit and its reply frame carries the same asOf as the payload', async () => {
  logs()
  await startWriter({ CODEBURN_NOTEBOOK_WRITER_BEAT_MS: '600000' })
  const helper = run(['serve'], { ...only(), CODEBURN_NOTEBOOK_WRITER: '0' })
  let buffer = ''
  const frames: Record<string, unknown>[] = []
  helper.stdout!.on('data', chunk => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      frames.push(JSON.parse(buffer.slice(0, at)))
      buffer = buffer.slice(at + 1)
    }
  })
  await until('serve ready', () => frames.some(frame => frame.ready))
  helper.stdin!.write(JSON.stringify({ id: 1, args: week.slice() }) + '\n')
  const reply = await until('the reply', () => frames.find(frame => frame.id === 1 && 'ok' in frame))
  expect(reply.ok).toBe(true)
  const payload = JSON.parse(String(reply.output))
  expect(reply.asOf).toBe(readLease()!.asOf)
  expect(payload.asOf).toBe(reply.asOf)
  helper.stdin!.end()
  await once(helper, 'exit')
}, 180_000)

it('picks up a line appended to a log within its interval, and answers it as the old way does', async () => {
  logs()
  await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000' })
  const before = await answer(week, only())
  appendFileSync(file('a'), jsonl(prompt('a3', at(0, 0, 3)), reply('a3r', 500, at(0, 0, 4))))
  const appended = Date.now()
  const step = await until('a step after the append', () => traced().find(line => line.ev === 'writer.step' && line.committed === true && Date.parse(String(line.t)) > appended), 20_000)
  // Watcher latency, the half-second gather and the interval: a few seconds at most.
  expect(Date.parse(String(step.t)) - appended).toBeLessThan(5000)
  const after = await answer(week, only())
  expect(Date.parse(String(after.asOf))).toBeGreaterThanOrEqual(appended - 1000)
  expect(JSON.stringify(after)).not.toBe(JSON.stringify(before))
  const old = rounded(await oldWay())
  expect(alignNumbers(old, rounded(withoutAsOf(after)))).toEqual(old)
}, 180_000)

it('a killed writer is taken over by a serve helper within a few seconds', async () => {
  logs()
  const env = { ...only(), CODEBURN_NOTEBOOK_WRITER: '1', CODEBURN_NOTEBOOK_WRITER_CHECK_MS: '500' }
  const helpers = [run(['serve'], env), run(['serve'], env)]
  for (const helper of helpers) helper.stdout!.resume()
  const first = await until('a writer', () => { const lease = readLease(); return lease && traced().some(line => line.ev === 'writer.step' && line.pid === lease.pid) ? lease : undefined })
  process.kill(first.pid, 'SIGKILL')
  const killed = Date.now()
  const next = await until('another writer', () => { const lease = readLease(); return lease && lease.pid !== first.pid && traced().some(line => line.ev === 'writer' && line.state === 'start' && line.pid === lease.pid) ? lease : undefined }, 20_000)
  expect(Date.now() - killed).toBeLessThan(6000)
  expect(traced().find(line => line.ev === 'writer' && line.state === 'start' && line.pid === next.pid)).toMatchObject({ handover: true, fromPid: first.pid })
  // One writer: every other child it started found the lock held, or never started.
  const starts = traced().filter(line => line.ev === 'writer' && line.state === 'start').map(line => line.pid)
  expect(new Set(starts)).toEqual(new Set([first.pid, next.pid]))
  for (const helper of helpers) helper.stdin!.end()
  await Promise.all(helpers.map(helper => once(helper, 'exit')))
  await until('the writer to stop with its helpers', () => !readLease())
}, 180_000)

/// Claude logs over 100 projects and 300 days, one call each.
function manyLogs(count: number) {
  for (let index = 0; index < count; index++) {
    const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', `p${index % 100}`)
    if (index < 100) mkdirSync(dir, { recursive: true })
    const daysAgo = index % 300
    const path = join(dir, `s-${index}.jsonl`)
    writeFileSync(path, jsonl({ ...prompt(`u${index}`, at(daysAgo, 10)), sessionId: `s-${index}` }, { ...reply(`m${index}`, 10 + index % 50, at(daysAgo, 10, 1)), sessionId: `s-${index}` }))
    if (daysAgo) utimesSync(path, new Date(at(daysAgo, 11)), new Date(at(daysAgo, 11)))
  }
}

it('with a writer, a read over 10k logs takes under 100 ms once a reader rendered its shape for this commit, and equals that render', async () => {
  manyLogs(10_000)
  await startWriter()
  const timed = async () => {
    const read = await answer(week, only())
    const line = traced().filter(entry => entry.ev === 'answer' && entry.writer === true).at(-1)!
    return { read, line }
  }
  // The first read of a shape renders it from the last commit and keeps it for every reader of that commit.
  const first = await timed()
  expect(first.line.rendered).toBeUndefined()
  expect(traced().filter(entry => entry.ev === 'answer.render')).toMatchObject([{ kept: true, period: 'week' }])
  const reads = [await timed(), await timed(), await timed()]
  for (const { read, line } of reads) {
    expect(line.rendered).toBe(true)
    expect(rounded(read)).toEqual(rounded(first.read))
  }
  const ms = reads.map(({ line }) => Number(line.ms)).sort((a, b) => a - b)
  if (process.env.ONE_WRITER_MS_FILE) appendFileSync(process.env.ONE_WRITER_MS_FILE, JSON.stringify({ committed: first.line.ms, rendered: ms }) + '\n')
  expect(ms[1]).toBeLessThan(100)
}, 300_000)

it('a CLI with no writer alive steps the notebook itself, as before, and a dead writer\'s lease changes nothing', async () => {
  logs()
  const old = rounded(await oldWay())
  // A lease left by a writer that is gone.
  const { leasePath } = await import('../src/archive/one-writer.js')
  const { mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  mkdirSync(dirname(leasePath()), { recursive: true })
  writeFileSync(leasePath(), JSON.stringify({ version: 1, pid: 999_999, since: new Date().toISOString(), intervalMs: 5000, asOf: new Date().toISOString(), beatAt: new Date().toISOString() }))
  const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
  const read = await answer(week, { ...only(), CODEBURN_TRIPWIRE_FILE: tripwire })
  expect(read.asOf).toBeUndefined()
  expect(alignNumbers(old, rounded(read))).toEqual(old)
  const [count] = readFileSync(tripwire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(count.steps).toBeGreaterThan(0)
  expect(count.built).toBeGreaterThan(0)
}, 180_000)

it('renders a shape only when a reader asks for it, once per commit whoever asks, and never one nobody asks for again', async () => {
  logs()
  const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000' })
  const today = week.map(token => token === 'week' ? 'today' : token)
  // Asked once, before every commit below.
  await answer(week.map(token => token === 'week' ? '30days' : token), only())
  const asked = new Date().toISOString()
  const rounds = 5
  let polls = 0
  for (let round = 0; round < rounds; round++) {
    const appended = Date.now()
    appendFileSync(file('b'), jsonl(prompt(`p${round}`, at(0, 0, 10 + round)), reply(`r${round}`, 30 + round, at(0, 0, 11 + round))))
    await until('the commit', () => traced().some(line => line.ev === 'writer.step' && line.committed === true && Date.parse(String(line.t)) > appended), 20_000)
    // Two surfaces polling the same two shapes.
    const reads = await Promise.all([answer(week, only()), answer(today, only()), answer(week, only()), answer(today, only())])
    polls += reads.length
    for (const read of reads) expect(read.asOf).toBe(readLease()!.asOf)
    expect(rounded(reads[0])).toEqual(rounded(reads[2]))
    expect(rounded(reads[1])).toEqual(rounded(reads[3]))
  }
  const lines = traced().filter(line => String(line.t) >= asked)
  // A render is a read of the last commit, in the writer or in a reader.
  const renders = lines.filter(line => line.ev === 'writer.render' || (line.ev === 'answer' && line.writer === true && line.rendered !== true && line.pid !== writer.pid))
  expect(polls).toBe(rounds * 4)
  expect(renders.length).toBeLessThanOrEqual(rounds * 2)
  const kept = lines.filter(line => line.ev === 'answer.render').map(line => `${line.key}:${line.commit}`)
  expect(new Set(kept).size).toBe(kept.length)
  expect(lines.filter(line => line.ev === 'writer.render' || (line.ev === 'answer.render' && line.period === '30days'))).toEqual([])
  const old = rounded(await oldWay())
  expect(alignNumbers(old, rounded(withoutAsOf(await answer(week, only()))))).toEqual(old)
}, 300_000)

it('after a killed writer, a helper\'s answers carry the new writer\'s asOf, never a memoized answer from the gap', async () => {
  // Claude logs alone: the new writer's first step finds the notebook as the helper left it and commits nothing.
  writeFileSync(file('a'), jsonl(prompt('a1', at(3, 9)), reply('a1r', 30, at(3, 10)), prompt('a2', at(0, 0, 1)), reply('a2r', 20, at(0, 0, 2))))
  writeFileSync(file('b'), jsonl(prompt('b1', at(1, 9)), reply('b1r', 40, at(1, 9, 1))))
  const helper = await serveHelper({ ...only(), CODEBURN_NOTEBOOK_WRITER: '0' })
  const first = await startWriter({ CODEBURN_NOTEBOOK_WRITER_BEAT_MS: '600000' })
  expect((await helper.ask(week.slice())).asOf).toBe(readLease()!.asOf)
  process.kill(first.pid!, 'SIGKILL')
  await once(first, 'exit')
  // No writer: the helper steps the notebook itself and answers without an asOf; once its root watchers are armed a
  // repeat comes from its memo.
  let gap: Record<string, unknown>[] = []
  for (let tries = 0; tries < 10; tries++) {
    await sleep(1000)
    gap = [await helper.ask(week.slice()), await helper.ask(week.slice())]
    if ((gap[1]!.generation as { n: number }).n === (gap[0]!.generation as { n: number }).n) break
  }
  expect((gap[1]!.generation as { n: number }).n).toBe((gap[0]!.generation as { n: number }).n)
  for (const reply of gap) expect(reply.asOf).toBeUndefined()
  const next = await startWriter({ CODEBURN_NOTEBOOK_WRITER_BEAT_MS: '600000' })
  expect(readLease()!.pid).toBe(next.pid)
  for (let read = 0; read < 3; read++) {
    const reply = await helper.ask(week.slice())
    expect(reply.ok).toBe(true)
    expect(reply.asOf).toBe(readLease()!.asOf)
    expect(JSON.parse(String(reply.output)).asOf).toBe(reply.asOf)
    expect(rounded(withoutAsOf(JSON.parse(String(reply.output))))).toEqual(rounded(withoutAsOf(JSON.parse(String(gap[0]!.output)))))
  }
  await helper.close()
}, 180_000)

it('the writer drops what its steps held and hands the pages back once steps stop', async () => {
  manyLogs(10_000)
  const writer = await startWriter({ CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000', CODEBURN_NOTEBOOK_WRITER_SETTLE_MS: '3000' })
  for (let round = 0; round < 3; round++) {
    const appended = Date.now()
    appendFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'p0', 's-0.jsonl'), jsonl({ ...reply(`x${round}`, 40, at(0, 0, 20 + round)), sessionId: 's-0' }))
    await until('the commit', () => traced().some(line => line.ev === 'writer.step' && line.committed === true && Date.parse(String(line.t)) > appended), 20_000)
    await answer(week, only())
  }
  const settled = Date.now()
  await until('the settled collections', () => traced().filter(line => line.ev === 'writer.collect' && line.pid === writer.pid && Date.parse(String(line.t)) > settled && Number(line.pass) >= 1).length, 60_000)
  const peak = Math.max(...traced().filter(line => line.ev === 'writer.step' && line.pid === writer.pid).map(line => Number(line.rssMB)))
  const collected = traced().filter(line => line.ev === 'writer.collect' && line.pid === writer.pid).at(-1)!
  const idle = rssMB(writer.pid!)
  if (process.env.ONE_WRITER_MS_FILE) appendFileSync(process.env.ONE_WRITER_MS_FILE, JSON.stringify({ peakMB: peak, idleMB: idle, collected }) + '\n')
  // Without a render the writer's live heap is its code and a step's leftovers; idle, its pages go back.
  expect(Number(collected.heapMB)).toBeLessThan(IDLE_HEAP_MB)
  expect(idle).toBeLessThan(IDLE_RSS_MB)
}, 300_000)
