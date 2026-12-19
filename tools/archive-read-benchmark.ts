import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readdirSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

type Corpus = { cli: string; root: string; stateRoot: string; project: string; bytes: number; call: () => string }

export async function benchmarkReads({ cli, root, stateRoot, project, bytes, call }: Corpus) {
  // A freshly generated corpus otherwise looks like 10,000 live sessions.
  const yesterday = new Date(Date.now() - 86400000)
  for (const file of readdirSync(project)) utimesSync(join(project, file), yesterday, yesterday)
  const live = join(project, '3.jsonl')
  const firstCall = call()
  appendFileSync(live, firstCall)
  const initialSize = statSync(live).size
  const config = join(root, '.config', 'codeburn')
  mkdirSync(config, { recursive: true })

  async function measure(enabled: boolean) {
    const cacheDir = join(stateRoot, enabled ? 'on' : 'off')
    const env = { ...process.env, CODEBURN_CACHE_DIR: cacheDir }
    writeFileSync(join(config, 'config.json'), JSON.stringify({ experimentalArchiveRead: enabled }))
    if (enabled) {
      const build = execFileSync(process.execPath, [cli, 'archive', 'build', '--provider', 'claude', '--format', 'json'], { env })
      assert(JSON.parse(build.toString()).complete)
    }
    const start = performance.now()
    const child = spawn(process.execPath, [cli, 'serve', '--stdio'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
    const exited = once(child, 'exit')
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
    let id = 0
    async function request(period: string, started = performance.now()) {
      const args = ['status', '--format', 'menubar-json', '--provider', 'all', '--period', period, '--no-optimize']
      child.stdin!.write(JSON.stringify({ id: ++id, args }) + '\n')
      let reply
      do { reply = JSON.parse((await lines.next()).value!) } while ('progress' in reply)
      const ms = performance.now() - started
      assert(reply.id === id && reply.ok, reply.error)
      const { current, hydration } = JSON.parse(reply.output)
      assert.notEqual(hydration?.complete, false)
      return { ms, calls: current.calls, generation: reply.generation.n, peakReplyRssMiB: reply.usage.rssMb }
    }
    async function grow(period: string) {
      // Preserve the first sample's input and age out the normal parser's
      // ten-second burst memo before measuring the next poll.
      await delay(10_100)
      appendFileSync(live, call())
      await delay(250)
      return request(period)
    }
    let measurements
    try {
      assert(JSON.parse((await lines.next()).value!).ready)
      const first = await request('today', start)
      const growing = await grow('today')
      assert.equal(first.calls, 1)
      assert.equal(growing.calls, 2, JSON.stringify({ enabled, first, growing }))
      assert(growing.generation > first.generation)
      const sixMonths = await request('all')
      const growingLifetime = await grow('lifetime')
      assert.equal(growingLifetime.calls, sixMonths.calls + 1)
      measurements = { first, growing, sixMonths, growingLifetime }
    } finally {
      child.stdin!.end()
      await exited
      truncateSync(live, initialSize)
    }
    if (enabled) {
      const stats = execFileSync(process.execPath, [cli, 'archive', 'shadow', '--format', 'json'], { env })
      const { read } = JSON.parse(stats.toString())
      assert.equal(read.answered, id, JSON.stringify(read))
      assert.equal(read.sampled, 1, JSON.stringify(read))
      assert.equal(read.mismatches, 0, JSON.stringify(read))
      return { ...measurements, read }
    }
    return measurements
  }

  const off = await measure(false)
  const on = await measure(true)
  assert.equal(on.growingLifetime.calls, off.growingLifetime.calls)
  console.log(JSON.stringify({ bytes: bytes + Buffer.byteLength(firstCall), off, on }, null, 2))
}
