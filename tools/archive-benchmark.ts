import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { CLEARED, REDIRECTED } from '../tests/setup/env-isolation-vars.js'

const cache = resolve('.cache')
const cli = resolve('dist/cli.js')
const readMode = process.argv.includes('--read')
const quietWatch = process.argv.includes('--quiet-watch')
mkdirSync(cache, { recursive: true })
const corpus = process.argv[2] === '--measure' ? JSON.parse(process.argv[3]) : undefined
const root = corpus?.root ?? mkdtempSync(join(cache, 'archive-bench-'))
const stateRoot = join(dirname(root), basename(root) + '-shadow-state')
for (const name of CLEARED) delete process.env[name]
for (const name of REDIRECTED) process.env[name] = root
Object.assign(process.env, {
  TMPDIR: root, TZ: 'UTC', CLAUDE_CONFIG_DIR: root, CODEBURN_CACHE_DIR: root,
  CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_FX_NO_FETCH: '1',
})

const project = join(root, 'projects', '-synthetic')
const cwd = readMode ? project : '/synthetic'
const usage = { input_tokens: 92, output_tokens: 430, cache_read_input_tokens: 10000, cache_creation_input_tokens: 1200 }
const instructions = 'Always run the parser tests after editing source files.\n'.repeat(100)
const testLog = Array.from({ length: 720 }, (_, i) => `ok ${i} - parsing example ${i} with nested text blocks\n`).join('')
const source = 'export function parse(text: string) { return JSON.parse(text) }\n'.repeat(200)
let lines = 0
let dumpBytes = 0
let dumps = 0
let serial = 0

function session(sessionId: string, large: boolean, now = false): string {
  const id = serial++
  const historical = readMode ? Date.now() - (1 + id % 28) * 86400000 : Date.UTC(2026, 9, 1 + id % 28)
  const timestamp = new Date(now ? Date.now() : historical).toISOString()
  const common = { sessionId, timestamp, cwd }
  let body = ''
  function add(type: string, data: object) {
    const row = JSON.stringify({ type, ...common, uuid: 'uuid-' + lines++, ...data }) + '\n'
    if (type.startsWith('api-request')) {
      dumps++
      dumpBytes += row.length
    }
    body += row
  }
  function reply(content: object[]) {
    add('assistant', { message: { id: 'msg-' + lines, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', usage, content } })
  }
  add('user', { message: { role: 'user', content: 'Run the parser suite and explain the failures.' } })
  add('api-request', { body: large ? testLog.slice(0, 15000) : instructions.slice(0, 128) })
  if (large) {
    add('attachment', { attachment: { type: 'instructions', path: 'GUIDE.md', content: instructions } })
    reply([
      { type: 'thinking', thinking: 'Check the file and run the suite.', signature: randomBytes(384).toString('base64') },
      { type: 'tool_use', id: 'read-' + id, name: 'Read', input: { file_path: join(cwd, 'parser.ts') } },
      { type: 'tool_use', id: 'run-' + id, name: 'Bash', input: { command: 'npm test' } },
    ])
    add('user', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-' + id, content: source }] },
      toolUseResult: { type: 'text', file: { content: source, filePath: join(cwd, 'parser.ts') } },
    })
    add('api-request-blob', { payload: testLog.slice(0, 20000) })
    const stdout = 'run ' + id + '\n' + testLog
    add('user', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'run-' + id, content: stdout }] },
      toolUseResult: { stdout, stderr: '' },
    })
    add('user', { message: { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: randomBytes(12288).toString('base64') } },
    ] } })
    add('api-request-shape', { body: testLog.slice(0, 18000) })
  }
  reply([{ type: 'text', text: 'All examples passed.' }])
  return body
}

function generate(file: string, bytes: number) {
  const path = join(project, file + '.jsonl')
  let pending = ''
  while (bytes > 0) {
    const block = session(file, true)
    let padding = 0
    if (bytes - block.length < 190000) padding = bytes - block.length
    assert(padding >= 0)
    pending += block.slice(0, -1) + ' '.repeat(padding) + '\n'
    bytes -= block.length + padding
    if (!bytes || pending.length > 4_000_000) {
      appendFileSync(path, pending)
      pending = ''
    }
  }
}

function prepare() {
  mkdirSync(project, { recursive: true })
  const mainBytes = process.argv.includes('--large') ? 3 * 1024 ** 3 : 1_000_000_000
  generate('main', mainBytes)
  assert.equal(statSync(join(project, 'main.jsonl')).size, mainBytes)
  generate('large-a', 64_000_000)
  generate('large-b', 32_000_000)
  for (let i = 3; i < 10_000; i++) appendFileSync(join(project, i + '.jsonl'), session(String(i), false))
  const bytes = readdirSync(project).reduce((sum, name) => sum + statSync(join(project, name)).size, 0)
  return { root, mainBytes, bytes, lines, serial, dumps, dumpBytes }
}

async function run(input: ReturnType<typeof prepare>) {
  const { mainBytes, dumps, dumpBytes } = input
  lines = input.lines
  serial = input.serial
  const { buildArchive } = await import('../src/archive/build.js')
  const { archivePath } = await import('../src/archive/database.js')
  const { days } = await import('../src/archive/queries.js')
  const database = archivePath()
  const folder = dirname(database)
  const bytes = readdirSync(project).reduce((sum, name) => sum + statSync(join(project, name)).size, 0)
  async function measure(expected: number) {
    const start = performance.now()
    const result = await buildArchive()
    const seconds = (performance.now() - start) / 1000
    assert.deepEqual(result.errors, [])
    assert(result.complete)
    assert.equal(result.filesFound, 10_000)
    assert.equal(result.bytesRead, expected)
    return { ...result, seconds }
  }

  const eventLoopBefore = performance.eventLoopUtilization()
  const first = await measure(bytes)
  const eventLoop = performance.eventLoopUtilization(eventLoopBefore)
  const mainThreadUtilization = eventLoop.utilization
  const peakMiB = process.resourceUsage().maxRSS / 1024
  const archiveBytes = readdirSync(folder).reduce((sum, name) => sum + statSync(join(folder, name)).size, 0)
  const dbBytes = statSync(database).size
  console.log({ platform: process.platform, arch: process.arch, node: process.version, cpus: availableParallelism(),
    lines, dumps, dumpBytes, mainBytes, bytes, first, peakMiB, archiveBytes, dbBytes,
    ratio: archiveBytes / bytes, MBps: bytes / first.seconds / 1e6, mainThreadUtilization })
  const warm = await measure(0)
  assert.equal(warm.filesSkipped, 10_000)
  generate('main', 1_000_000)
  const append = await measure(1_000_000)
  assert.equal(append.filesRead, 1)
  const start = performance.now()
  const result = await days(database)
  const daysSeconds = (performance.now() - start) / 1000
  assert(result.complete)
  assert.equal(result.totals.calls, serial * 2 - 9997)
  console.log({ unchangedSeconds: warm.seconds, appendSeconds: append.seconds, daysSeconds, calls: result.totals.calls })
}

const statusArgs = ['status', '--provider', 'claude', '--format', 'menubar-json', '--period', '30days']
const helperProbe = (path: string) => `
  import { appendFileSync } from 'node:fs'
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import { isMainThread } from 'node:worker_threads'
  if (${quietWatch}) {
    fs.watch = () => ({ on() {}, close() {} })
    syncBuiltinESMExports()
  }
  const file = ${JSON.stringify(path)}
  const script = process.argv[1] ?? ''
  const kind = script.endsWith('/build-child.js') ? 'helper' : process.env.CODEBURN_BENCHMARK_PROCESS === 'cli' && script.endsWith('/cli.js') ? 'cli' : undefined
  const started = performance.now()
  const startedAt = Date.now()
  if (isMainThread && kind) process.on('exit', () => appendFileSync(file, JSON.stringify({ kind, seconds: (performance.now() - started) / 1000, startedAt, endedAt: Date.now(), cpuSeconds: (process.resourceUsage().userCPUTime + process.resourceUsage().systemCPUTime) / 1e6, peakRssMiB: process.resourceUsage().maxRSS / 1024 }) + '\\n'))
`

async function coldServe(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [cli, 'serve', '--stdio'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  const lines = (await import('node:readline')).createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  try {
    assert(JSON.parse((await lines.next()).value!).ready)
    const started = performance.now()
    child.stdin!.write(JSON.stringify({ id: 1, args: statusArgs }) + '\n')
    let reply: any
    do { reply = JSON.parse((await lines.next()).value!) } while ('progress' in reply)
    assert(reply.ok && reply.id === 1)
    return performance.now() - started
  } finally {
    child.stdin!.end()
    await exited
  }
}

async function background(input: ReturnType<typeof prepare>) {
  const config = join(root, '.config', 'codeburn')
  const probeFile = join(root, 'benchmark-processes.jsonl')
  mkdirSync(config, { recursive: true })
  const probe = 'data:text/javascript,' + encodeURIComponent(helperProbe(probeFile))
  writeFileSync(join(config, 'config.json'), JSON.stringify({ experimentalArchiveShadow: false }))
  const cacheDir = join(stateRoot, 'cache-on')
  const preload = [process.env.NODE_OPTIONS, '--import=' + probe].filter(Boolean).join(' ')
  const coldNoShadowMs = await coldServe({ ...process.env, CODEBURN_CACHE_DIR: cacheDir, NODE_OPTIONS: preload })
  assert(!existsSync(join(cacheDir, 'archive')), 'cold status unexpectedly created an archive')
  writeFileSync(join(config, 'config.json'), JSON.stringify({ experimentalArchiveShadow: true }))
  const coldShadowMs = await coldServe({ ...process.env, CODEBURN_CACHE_DIR: join(stateRoot, 'cache-cold-shadow'), NODE_OPTIONS: preload })
  process.env.CODEBURN_CACHE_DIR = cacheDir
  const { readShadowStatus } = await import('../src/shadow/stats.js')
  const env = { ...process.env, CODEBURN_CACHE_DIR: cacheDir, CODEBURN_BENCHMARK_PROCESS: 'serve', NODE_OPTIONS: preload }
  const fillStartedAt = Date.now()
  const child = spawn(process.execPath, [cli, 'serve', '--stdio'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  const lines = (await import('node:readline')).createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  const request = async (id: number) => {
    const started = performance.now()
    child.stdin!.write(JSON.stringify({ id, args: statusArgs }) + '\n')
    let reply: any
    do { reply = JSON.parse((await lines.next()).value!) } while ('progress' in reply)
    assert(reply.ok && reply.id === id)
    return { reply, ms: performance.now() - started }
  }
  try {
    assert(JSON.parse((await lines.next()).value!).ready)
    const cold = await request(1)
    let generation = cold.reply.generation.n
    let id = 2
    const memoized: number[] = []
    let stats = readShadowStatus()
    while (!stats.lastBuild?.complete) {
      const current = await request(id++)
      if (current.reply.generation.n === generation) memoized.push(current.ms)
      else generation = current.reply.generation.n
      await new Promise(resolve => setTimeout(resolve, 20))
      stats = readShadowStatus()
      assert(Date.now() - fillStartedAt < 300_000, 'background archive build timed out')
    }
    const readProcesses = () => {
      try {
        return readFileSync(probeFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    }
    let processes = readProcesses()
    const deadline = Date.now() + 1000
    const lastBuildAt = Date.parse(stats.lastBuild.time)
    while (!processes.some(process => process.kind === 'helper'
      && process.startedAt >= fillStartedAt && process.endedAt >= lastBuildAt) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
      processes = readProcesses()
    }
    const timedProcesses = processes.filter(process => process.startedAt >= fillStartedAt)
    const lastHelper = timedProcesses.filter(process => process.kind === 'helper').at(-1)
    assert(lastHelper, 'background helper did not report an exit')
    return {
      coldNoShadowMs, coldShadowMs, fillMs: lastHelper.endedAt - fillStartedAt,
      worstMemoizedMs: memoized.length ? Math.max(...memoized) : null,
      memoizedSamples: memoized.length, helper: stats.lastBuild, processes: timedProcesses,
      corpus: { bytes: input.bytes, lines: input.lines },
    }
  } finally {
    child.stdin!.end()
    await exited
  }
}

async function cliBuild() {
  const probeFile = join(root, 'benchmark-cli.jsonl')
  const probe = 'data:text/javascript,' + encodeURIComponent(helperProbe(probeFile))
  const env = {
    ...process.env, CODEBURN_CACHE_DIR: join(stateRoot, 'cache-cli'),
    CODEBURN_BENCHMARK_PROCESS: 'cli',
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=' + probe].filter(Boolean).join(' '),
  }
  const started = performance.now()
  const child = spawn(process.execPath, [cli, 'archive', 'build', '--provider', 'claude', '--format', 'json'], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  const [code] = await once(child, 'exit') as [number | null]
  assert.equal(code, 0)
  const processes = readFileSync(probeFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { ...processes[0], seconds: (performance.now() - started) / 1000 }
}

if (corpus) {
  if (readMode) {
    try {
      lines = corpus.lines
      serial = corpus.serial
      const { benchmarkReads } = await import('./archive-read-benchmark.js')
      await benchmarkReads({ cli, root, stateRoot, project, bytes: corpus.bytes, call: () => session('3', false, true) })
    } finally {
      rmSync(stateRoot, { force: true, recursive: true })
    }
  } else if (process.argv.includes('--background')) {
    try {
      const helper = await background(corpus)
      const cli = await cliBuild()
      console.log(JSON.stringify({ background: helper, cli }))
    } finally {
      rmSync(stateRoot, { force: true, recursive: true })
    }
  } else {
    await run(corpus)
  }
} else {
  try {
    // Keep the generator's heap and RSS high-water mark out of the builder measurement.
    const childArgs = [
      ...process.execArgv, process.argv[1], '--measure', JSON.stringify(prepare()),
      ...(process.argv.includes('--background') ? ['--background'] : []),
      ...(readMode ? ['--read'] : []),
      ...(quietWatch ? ['--quiet-watch'] : []),
    ]
    execFileSync(process.execPath, childArgs, { stdio: 'inherit' })
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}
