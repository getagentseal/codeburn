import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetTripwire } from '../src/archive/only.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

describe('notebook-only while a log is being written', () => {
  const file = archiveFixture()
  const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

  async function payload(period: string) {
    const { periodInfo, opts } = statusRequest(argv, period as never)
    clearSessionCache()
    return rounded(await buildMenubarPayloadForRange(periodInfo, opts))
  }

  it('answers from a log appended faster than a step, as the old way reads the same bytes', async () => {
    await loadPricing()
    const log = file('live')
    const lines: string[] = []
    for (let i = 0; i < 3000; i++) lines.push(jsonl(prompt(`p${i}`, at(0, 0, 1)), reply(`r${i}`, 20, at(0, 0, 2))))
    writeFileSync(log, lines.join(''))
    // The notebook is built and current before the writer starts.
    process.env.CODEBURN_ARCHIVE = 'only'
    await payload('today')
    delete process.env.CODEBURN_ARCHIVE
    // A writer that adds a prompt and a reply every few milliseconds, like a live Claude Code session.
    // The lines go through a file: a 150 KB argument is past what Linux and Windows let a spawn pass.
    const templates = join(process.env.HOME!, 'writer-lines.json')
    writeFileSync(templates, JSON.stringify([
      JSON.stringify({ ...prompt('ID', at(0, 0, 3)), message: { role: 'user', content: 'x'.repeat(150_000) } }) + '\n',
      JSON.stringify(reply('ID', 20, at(0, 0, 4))) + '\n',
    ]))
    const writer = spawn(process.execPath, ['-e', `
      const { appendFileSync, readFileSync } = require('node:fs')
      const [path, templates] = process.argv.slice(1)
      const [p, r] = JSON.parse(readFileSync(templates, 'utf8'))
      for (let i = 0; ; i++) {
        appendFileSync(path, p.replace('ID', 'wp' + i) + r.replace('ID', 'wr' + i))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
      }`, log, templates], { stdio: 'ignore' })
    try {
      await new Promise(resolve => setTimeout(resolve, 300))
      process.env.CODEBURN_ARCHIVE = 'only'
      resetTripwire()
      const answer = await payload('today') as { current: { calls: number } }
      delete process.env.CODEBURN_ARCHIVE
      writer.kill()
      await new Promise(resolve => writer.once('exit', resolve))
      // The old way, on the log cut to the calls the answer holds.
      const calls = answer.current.calls
      expect(calls).toBeGreaterThan(3000)
      const kept = readFileSync(log, 'utf8').split('\n').slice(0, calls * 2).join('\n') + '\n'
      writeFileSync(log, kept)
      vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
      const expected = await payload('today')
      expect(alignNumbers(expected, answer)).toEqual(expected)
    } finally {
      writer.kill()
    }
  }, 120_000)
})
