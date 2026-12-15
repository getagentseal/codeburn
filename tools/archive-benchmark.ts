import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CLEARED, REDIRECTED } from '../tests/setup/env-isolation-vars.js'

const cache = resolve('.cache')
mkdirSync(cache, { recursive: true })
const corpus = process.argv[2] === '--measure' ? JSON.parse(process.argv[3]) : undefined
const root = corpus?.root ?? mkdtempSync(join(cache, 'archive-bench-'))
for (const name of CLEARED) delete process.env[name]
for (const name of REDIRECTED) process.env[name] = root
Object.assign(process.env, {
  TMPDIR: root, TZ: 'UTC', CLAUDE_CONFIG_DIR: root, CODEBURN_CACHE_DIR: root,
  CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_FX_NO_FETCH: '1',
})

const project = join(root, 'projects', '-synthetic')
const usage = { input_tokens: 92, output_tokens: 430, cache_read_input_tokens: 10000, cache_creation_input_tokens: 1200 }
const instructions = 'Always run the parser tests after editing source files.\n'.repeat(100)
const testLog = Array.from({ length: 720 }, (_, i) => `ok ${i} - parsing example ${i} with nested text blocks\n`).join('')
const source = 'export function parse(text: string) { return JSON.parse(text) }\n'.repeat(200)
let lines = 0
let dumpBytes = 0
let dumps = 0
let serial = 0

function session(sessionId: string, large: boolean): string {
  const id = serial++
  const timestamp = new Date(Date.UTC(2026, 9, 1 + id % 28)).toISOString()
  const common = { sessionId, timestamp, cwd: '/synthetic' }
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
      { type: 'tool_use', id: 'read-' + id, name: 'Read', input: { file_path: '/synthetic/parser.ts' } },
      { type: 'tool_use', id: 'run-' + id, name: 'Bash', input: { command: 'npm test' } },
    ])
    add('user', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-' + id, content: source }] },
      toolUseResult: { type: 'text', file: { content: source, filePath: '/synthetic/parser.ts' } },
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
  return { root, mainBytes, lines, serial, dumps, dumpBytes }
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

if (corpus) {
  await run(corpus)
} else {
  try {
    // Keep the generator's heap and RSS high-water mark out of the builder measurement.
    execFileSync(process.execPath, [...process.execArgv, process.argv[1], '--measure', JSON.stringify(prepare())], { stdio: 'inherit' })
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}
