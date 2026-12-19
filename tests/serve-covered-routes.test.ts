// The resident helper answers the menu bar's and the desktop's covered status
// shapes in its own process: no archive answer child and no normal-path
// takeover child start for them, and an old app's timeline-on request goes to
// the normal path without either. It answers the other periods ahead, and
// hands idle memory back without the client seeing anything.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { buildArchive, buildArchivedTools } from '../src/archive/build.js'
import { getConfigFilePath } from '../src/config.js'
import { recordBuild } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

// Records every child the helper's main thread starts. Worker threads (the
// shadow sampler's comparison) are not the request path and are left out.
const probe = (trace: string) => `
  import cp from 'node:child_process'
  import fs from 'node:fs'
  import { isMainThread } from 'node:worker_threads'
  import { syncBuiltinESMExports } from 'node:module'
  if (isMainThread) {
    for (const name of ['spawn', 'execFile', 'fork']) {
      const original = cp[name]
      cp[name] = function (command, args, ...rest) {
        fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify([name, ...(Array.isArray(args) ? args : [])]) + '\\n')
        return original.call(this, command, args, ...rest)
      }
    }
    syncBuiltinESMExports()
  }
`

async function helper(env: Record<string, string> = {}) {
  const trace = join(process.env.HOME!, 'children.log')
  writeFileSync(trace, '')
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probe(trace)),
    'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, ...env } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const line = await lines.next()
    expect(line.done, log).toBe(false)
    return JSON.parse(line.value!)
  }
  expect(await next()).toMatchObject({ ready: true })
  let id = 0
  return {
    async ask(args: string[]) {
      const asked = ++id
      child.stdin.write(jsonl({ id: asked, args }))
      let frame
      do { frame = await next() } while ('progress' in frame)
      expect(frame, log).toMatchObject({ ok: true, id: asked })
      return frame as { output: string; generation: { n: number } }
    },
    children: () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]),
    async close() {
      child.stdin.end()
      expect((await exit)[0], log).toBe(0)
      return log
    },
  }
}

const answerChild = (argv: string[]) => argv.includes('--archive-answers')
const takeoverChild = (argv: string[]) => argv[0] === 'execFile' && argv.includes('status')
const periods = ['today', 'week', '30days', 'month', 'all', 'lifetime']
const menubar = ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline']

async function archived() {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p1', now), reply('r1', 50, now)))
  expect((await buildArchive()).complete).toBe(true)
  // Every tool the reads take from the archive is built, as after the helper's first step.
  for (const tool of await buildArchivedTools()) expect(tool.complete, tool.name).toBe(true)
  // A step of the helper's own would commit during the test, on a slow runner after the first answer, and have the
  // answers derived again; this test builds the archive itself.
  recordBuild({ time: now, seconds: 0, filesRead: 1, complete: true })
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: true }))
}

it('sends an old app\'s timeline-on request to the normal path without an archive or takeover child', async () => {
  await archived()
  const serve = await helper()
  try {
    await serve.ask(['status', '--format', 'menubar-json', '--provider', 'all', '--period', 'today', '--no-optimize'])
    // The takeover child would start after its delay.
    await new Promise(resolve => setTimeout(resolve, 3_500))
    expect(serve.children().filter(argv => answerChild(argv) || takeoverChild(argv))).toEqual([])
  } finally {
    await serve.close()
  }
}, 30_000)

it('starts no archive answer or takeover child for covered shapes, and answers every longer period ahead', async () => {
  await archived()
  const serve = await helper()
  try {
    const first = await serve.ask([...menubar, '--provider', 'all', '--period=week'])
    // Ahead answers are silent; give them time to fill the other four longer periods, which a Windows runner takes longer to do.
    await new Promise(resolve => setTimeout(resolve, process.platform === 'win32' ? 20_000 : 6_000))
    for (const period of periods.filter(period => period !== 'today')) {
      const frame = await serve.ask([...menubar, '--provider', 'all', '--period', period])
      expect(frame.generation.n, period).toBeLessThanOrEqual(first.generation.n + 4)
    }
    // Today is answered on the normal path when the client asks for it, never ahead.
    const today = await serve.ask([...menubar, '--provider', 'all', '--period', 'today'])
    expect(today.generation.n).toBeGreaterThan(first.generation.n + 4)
    await serve.ask(['status', '--format', 'menubar-json', '--period', 'month', '--no-timeline', '--no-optimize', '--no-pull-requests'])
    await serve.ask([...menubar, '--provider', 'claude', '--period', 'today', '--no-pull-requests'])
    await new Promise(resolve => setTimeout(resolve, 3_500))
    expect(serve.children().filter(argv => answerChild(argv) || takeoverChild(argv))).toEqual([])
  } finally {
    await serve.close()
  }
}, 60_000)

it('answers today on the normal path and its period switches ahead from the archive', async () => {
  await archived()
  const serve = await helper()
  try {
    const first = await serve.ask([...menubar, '--provider', 'all', '--period', 'today'])
    // A Windows runner takes longer to fill the ahead answers.
    await new Promise(resolve => setTimeout(resolve, process.platform === 'win32' ? 20_000 : 6_000))
    // Asked newest-first, answers derived on demand would number upward; the ahead answers were derived in switch order.
    const longer = periods.filter(period => period !== 'today').reverse()
    const generations = []
    for (const period of longer) generations.push((await serve.ask([...menubar, '--provider', 'all', '--period', period])).generation.n)
    expect(generations).toEqual(longer.map((_, index) => first.generation.n + longer.length - index))
    expect(serve.children().filter(argv => answerChild(argv) || takeoverChild(argv))).toEqual([])
  } finally {
    await serve.close()
  }
}, 60_000)

it('hands idle memory back between polls without an error, a stray frame or a new process', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('p1', now), reply('r1', 50, now)))
  const serve = await helper({ CODEBURN_SERVE_IDLE_MS: '400', CODEBURN_SERVE_IDLE_RSS_MB: '1' })
  try {
    const args = [...menubar, '--provider', 'all', '--period', 'today']
    // Once the root watchers are armed a repeat is a memo hit; a loaded runner can take some seconds to arm them.
    let first, repeat
    for (let tries = 0; ; tries++) {
      await new Promise(resolve => setTimeout(resolve, 1_000))
      first = await serve.ask(args)
      repeat = await serve.ask(args)
      if (repeat.generation.n === first.generation.n || tries === 10) break
    }
    expect(repeat.generation.n).toBe(first.generation.n)
    // A recycle re-derives only argv polled within the idle window, so the client keeps polling inside it until the
    // recycle has re-derived the polled answer behind its back; a loaded runner recycles late.
    let second = repeat
    for (let polls = 0; second.generation.n === first.generation.n && polls < 60; polls++) {
      await new Promise(resolve => setTimeout(resolve, 200))
      second = await serve.ask(args)
    }
    expect(second.generation.n).toBeGreaterThan(first.generation.n)
    expect(JSON.parse(second.output).current).toEqual(JSON.parse(first.output).current)
  } finally {
    const log = await serve.close()
    expect(log).toBe('')
  }
}, 60_000)
