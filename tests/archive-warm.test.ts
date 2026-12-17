import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { warmFile } from '../src/archive/warm.js'
import { getConfigFilePath } from '../src/config.js'
import { readShadowStatus } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it('reads a file through to its end, and nothing when it is missing', async () => {
  const path = join(process.env.HOME!, 'blob')
  writeFileSync(path, Buffer.alloc(3 * (1 << 20) + 17, 7))
  expect(await warmFile(path)).toBe(3 * (1 << 20) + 17)
  expect(await warmFile(join(process.env.HOME!, 'missing'))).toBe(0)
})

it('skips a file that is already in memory when asked to warm only a cold one, and stops when told to', async () => {
  const path = join(process.env.HOME!, 'blob')
  writeFileSync(path, Buffer.alloc(3 * (1 << 20), 7))
  expect(await warmFile(path, { onlyIfCold: true })).toBe(0)
  const stop = new AbortController()
  stop.abort()
  expect(await warmFile(path, { signal: stop.signal })).toBe(0)
})

// The pass runs on a worker thread: record each one started for the archive and the bytes it reports.
function probeOpens(trace: string) {
  return `
    import fs from 'node:fs'
    import threads from 'node:worker_threads'
    import { syncBuiltinESMExports } from 'node:module'
    const Worker = threads.Worker
    threads.Worker = class extends Worker {
      constructor(code, options) {
        super(code, options)
        if (String(options?.workerData?.path).endsWith('archive.sqlite')) {
          this.once('message', total => fs.appendFileSync(${JSON.stringify(trace)}, 'warmed=' + total + '\\n'))
        }
      }
    }
    syncBuiltinESMExports()
  `
}

// The first archive read after a reboot otherwise waits on scattered page reads of a cold file.
async function servedWarm(enabled: boolean) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: enabled }))
  const trace = join(process.env.HOME!, enabled ? 'warm-on.log' : 'warm-off.log')
  writeFileSync(trace, '')
  const probe = probeOpens(trace)
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probe),
    'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  try {
    const first = await lines.next()
    expect(JSON.parse(first.value!), log).toMatchObject({ ready: true })
    if (enabled) await vi.waitFor(() => expect(readFileSync(trace, 'utf8')).toMatch(/warmed=\d+/), { timeout: 10_000 })
    else await new Promise(resolve => setTimeout(resolve, 1000))
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return [...readFileSync(trace, 'utf8').matchAll(/warmed=(\d+)/g)].map(match => Number(match[1]))
}

it('looks at the archive once when a helper that answers from it starts, and not otherwise', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 42, now)))
  expect((await buildArchive()).complete).toBe(true)
  expect(await servedWarm(false)).toEqual([])
  // The archive was just written, so it is still in memory and the pass reads nothing.
  expect(await servedWarm(true)).toEqual([0])
}, 30_000)

// The first request a helper gets would otherwise open the archive and look at every log first.
async function servedSetup(enabled: boolean) {
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveRead: enabled }))
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, CODEBURN_VERBOSE: '1' } })
  const exit = once(child, 'exit')
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  try {
    expect(JSON.parse((await lines.next()).value!), log).toMatchObject({ ready: true })
    if (enabled) await vi.waitFor(() => expect(log).toMatch(/archive setup ready=/), { timeout: 10_000 })
    else await new Promise(resolve => setTimeout(resolve, 1500))
  } finally {
    child.stdin.end()
    expect((await exit)[0], log).toBe(0)
  }
  return [...log.matchAll(/archive setup ready=(\w+)/g)].map(match => match[1])
}

it('opens the archive and looks at the logs once when a helper that answers from it starts, before any request', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 42, now)))
  expect((await buildArchive()).complete).toBe(true)
  expect(await servedSetup(false)).toEqual([])
  expect(await servedSetup(true)).toEqual(['true'])
}, 30_000)

it('has a step look at the archive it is about to write before its own modules load, and wait for that pass after planning', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 42, now)))
  expect((await buildArchive()).complete).toBe(true)
  const config = getConfigFilePath()
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ experimentalArchiveShadow: true }))
  writeFileSync(file('b'), jsonl(prompt('b', now), reply('b', 7, now)))
  const trace = join(process.env.HOME!, 'warm-step.log')
  writeFileSync(trace, '')
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(probeOpens(trace)),
    'src/shadow/build-child.ts'], { env: { ...process.env } })
  // The archive was just written, so it is still in memory and the pass reads nothing.
  expect(readFileSync(trace, 'utf8')).toBe('warmed=0\n')
  expect(readShadowStatus().lastBuild).toMatchObject({ complete: true, filesRead: 1 })
}, 60_000)
