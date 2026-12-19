import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { REDIRECTED } from '../tests/setup/env-isolation-vars.js'

const cli = 'dist/cli.js'
const args = ['status', '--provider', 'claude', '--format', 'menubar-json', '--period', '30days']
const warmup = 20
const samples = 100
const quietWatch = process.argv.includes('--quiet-watch')
const measureMemory = !process.argv.includes('--no-probe')
const probe = `
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  if (${quietWatch}) {
    fs.watch = () => ({ on() {}, close() {} })
    syncBuiltinESMExports()
  }
  if (process.send) process.on('message', () => process.send(process.memoryUsage()))
`

function history(home: string, experimentalArchiveShadow: boolean) {
  const config = join(home, '.config', 'codeburn')
  const project = join(home, '.claude', 'projects', 'sample')
  mkdirSync(config, { recursive: true })
  mkdirSync(project, { recursive: true })
  writeFileSync(join(config, 'config.json'), JSON.stringify({ experimentalArchiveShadow }))
  for (let day = 0; day < 30; day++) {
    const timestamp = new Date(Date.now() - day * 86400000).toISOString()
    const usage = { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 230, cache_creation_input_tokens: 300 }
    const message = { type: 'message', role: 'assistant', id: 'm' + day, model: 'claude-sonnet-4-5', content: [], usage }
    const row = { sessionId: 's' + day, timestamp, type: 'assistant', message }
    writeFileSync(join(project, day + '.jsonl'), JSON.stringify(row) + '\n')
  }
}

async function measure(home: string, enabled: boolean) {
  history(home, enabled)
  const env = {
    ...Object.fromEntries(REDIRECTED.map(key => [key, home])),
    TZ: 'UTC', TMPDIR: home, CODEBURN_CACHE_DIR: join(home, 'cache'),
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_FX_NO_FETCH: '1',
  }
  if (enabled) execFileSync(process.execPath, ['dist/shadow/build-child.js'], { env })
  const preload = quietWatch || measureMemory ? ['--import', 'data:text/javascript,' + encodeURIComponent(probe)] : []
  const child = spawn(process.execPath, [...preload, cli, 'serve', '--stdio'], {
    env, stdio: ['pipe', 'pipe', 'inherit', measureMemory ? 'ipc' : 'ignore'],
  })
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  const latency: number[] = []
  const drained: number[] = []
  const rss: number[] = []
  let hits = 0
  let generation = 0
  try {
    assert(JSON.parse((await lines.next()).value!).ready)
    for (let id = 1; id <= warmup + samples; id++) {
      const start = performance.now()
      child.stdin!.write(JSON.stringify({ id, args }) + '\n')
      let reply
      do { reply = JSON.parse((await lines.next()).value!) } while ('progress' in reply)
      const elapsed = performance.now() - start
      assert(reply.ok && reply.id === id)
      // Comparison follows the stdout write. An IPC round trip includes that work and samples current RSS.
      if (measureMemory) {
        const memory = once(child, 'message')
        child.send('memory')
        const [usage] = await memory
        if (id > warmup) {
          drained.push(performance.now() - start)
          rss.push(usage.rss / 2 ** 20)
        }
      }
      if (id > warmup) {
        latency.push(elapsed)
        if (generation === reply.generation.n) hits++
      }
      generation = reply.generation.n
      assert.equal(JSON.parse(reply.output).current.calls, 30)
    }
  } finally {
    child.stdin!.end()
    if (child.connected) child.disconnect()
    await exited
  }
  if (enabled) {
    const command = [cli, 'archive', 'shadow', '--format', 'json']
    const stats = JSON.parse(execFileSync(process.execPath, command, { env, encoding: 'utf8', stdio: 'pipe' }))
    assert.equal(stats.requestsCompared, warmup + samples, JSON.stringify(stats))
    assert.equal(stats.daysCompared, 30 * stats.requestsCompared)
    assert.equal(stats.mismatches, 0)
  }
  return { latency, drained, rss, hits }
}

function percentile(values: number[], p: number) {
  return values.sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]
}

const cache = resolve('.cache')
mkdirSync(cache, { recursive: true })
const root = mkdtempSync(join(cache, 'shadow-bench-'))
try {
  const trials = []
  for (const enabled of [false, true, true, false, false, true]) {
    trials.push({ enabled, ...await measure(join(root, String(trials.length)), enabled) })
  }
  for (const enabled of [false, true]) {
    const runs = trials.filter(t => t.enabled === enabled)
    const latency = runs.flatMap(t => t.latency)
    const drained = runs.flatMap(t => t.drained)
    console.log({
      enabled, quietWatch, samples: latency.length, memoHits: runs.reduce((n, t) => n + t.hits, 0),
      p50ms: percentile(latency, 0.5), p95ms: percentile(latency, 0.95),
      ...(measureMemory && {
        drainedP50ms: percentile(drained, 0.5), drainedP95ms: percentile(drained, 0.95),
        medianRssMiB: percentile(runs.flatMap(t => t.rss), 0.5),
      }),
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
