import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { loadPricing } from '../src/models.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'
import { expectClean } from './helpers/archive-checks.js'
import { configure, menubarArgs, startServe } from './helpers/serve-client.js'

const file = archiveFixture()

/// Enough logs that a build takes long enough to overlap another process.
function writeLogs(files: number, turns: number, from = 0) {
  for (let index = 0; index < files; index++) {
    const lines = []
    for (let turn = from; turn < from + turns; turn++) {
      const time = new Date(Date.now() - (index % 5) * 86400_000 - (turn + 1) * 1000).toISOString()
      lines.push({ ...prompt(`p${index}-${turn}`, time), message: { role: 'user', content: `turn ${turn}: ${'context '.repeat(60)}` } })
      lines.push(reply(`r${index}-${turn}`, 10 + turn % 50, time, [{ type: 'text', text: 'answer '.repeat(80) }]))
    }
    appendFileSync(file(`log${index}`), jsonl(...lines))
  }
}

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], { env: { ...process.env, ...env } })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  return once(child, 'close').then(([code]) => ({ code: code as number, stdout, stderr }))
}
const build = () => run(['src/cli.ts', 'archive', 'build', '--provider', 'claude', '--format', 'json'])
/// A build either wrote or found another holding the write lock and stopped.
const builtOrBusy = (result: { code: number; stderr: string }) => {
  if (result.code !== 0) expect(result.stderr).toMatch(/another archive build is (already )?running/i)
}
const buildChild = () => run(['src/shadow/build-child.ts'])

const normal = (period: string) => {
  const result = cli(...menubarArgs(period))
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout).current as { calls: number; cost: number }
}
const same = (current: Record<string, unknown>, expected: { calls: number; cost: number }, label: string) => {
  expect(current.calls, label).toBe(expected.calls)
  expect(current.cost as number, label).toBeCloseTo(expected.cost, 9)
}
const projects = () => dirname(file())

it('lets one of two builds started together write, and the other waits its turn or stops cleanly', async () => {
  await loadPricing()
  writeLogs(30, 60)
  const results = await Promise.all([build(), build()])
  const won = results.filter(result => result.code === 0)
  expect(won.length).toBeGreaterThan(0)
  results.forEach(builtOrBusy)
  expect((await buildArchive()).complete).toBe(true)
  expectClean(projects())

  // The background build child, twice at once, as two helpers would start it.
  configure({ experimentalArchiveRead: true })
  writeLogs(30, 20, 60)
  recordBuild({ time: new Date(Date.now() - 3600_000).toISOString(), seconds: 0, filesRead: 0, complete: true })
  const children = await Promise.all([buildChild(), buildChild()])
  expect(children.map(child => child.code)).toEqual([0, 0])
  await vi.waitFor(async () => {
    const last = readShadowStatus().lastBuild
    if (!last?.complete) expect((await buildChild()).code).toBe(0)
    expect(readShadowStatus().lastBuild?.complete).toBe(true)
  }, { timeout: 60_000, interval: 100 })
  expect((await buildArchive()).complete).toBe(true)
  expectClean(projects())
}, 120_000)

it('answers every read during a build like the old path', async () => {
  await loadPricing()
  writeLogs(10, 30)
  expect((await buildArchive()).complete).toBe(true)
  configure({ experimentalArchiveRead: true })
  writeLogs(30, 60, 30)
  const periods = ['today', 'week', 'month', '30days']
  const expected = Object.fromEntries(periods.map(period => [period, normal(period)]))
  // A build was just recorded, so the helper starts no step of its own to take the write lock from the build below.
  recordBuild({ time: new Date().toISOString(), seconds: 0, filesRead: 1, complete: true })
  const serve = await startServe()
  try {
    const building = build()
    let done = false
    void building.then(() => { done = true })
    let reads = 0
    let during = 0
    while (!done || reads < 8) {
      if (!done) during++
      const period = periods[reads++ % periods.length]!
      same((await serve.request(menubarArgs(period))).output.current, expected[period]!, `read ${reads} ${period}`)
    }
    builtOrBusy(await building)
    // A slow runner answers fewer reads before the build ends; at least the first one starts during it.
    expect(during).toBeGreaterThan(0)
  } finally { await serve.close() }
  expectClean(projects())
}, 120_000)

it('keeps two helpers and a one-shot status in step with the old path while the logs grow', async () => {
  await loadPricing()
  writeLogs(10, 20)
  expect((await buildArchive()).complete).toBe(true)
  configure({ experimentalArchiveRead: true })
  recordBuild({ time: new Date(Date.now() - 3600_000).toISOString(), seconds: 0, filesRead: 0, complete: true })
  const helpers = [await startServe(), await startServe()]
  try {
    for (let round = 0; round < 6; round++) {
      writeLogs(10, 5, 20 + round * 5)
      // A build by hand overlaps the helpers' own builds.
      const building = round % 2 ? build() : undefined
      const expected = normal('week')
      const answers = await Promise.all([
        ...helpers.map(helper => helper.request(menubarArgs('week')).then(reply => reply.output.current)),
        run(['src/cli.ts', ...menubarArgs('week')]).then(result => {
          expect(result.code, result.stderr).toBe(0)
          return JSON.parse(result.stdout).current as Record<string, unknown>
        }),
      ])
      answers.forEach((answer, index) => same(answer, expected, `round ${round} reader ${index}`))
      if (building) builtOrBusy(await building)
    }
  } finally {
    for (const helper of helpers) await helper.close()
  }
  expect((await buildArchive()).complete).toBe(true)
  expectClean(projects())
}, 120_000)
