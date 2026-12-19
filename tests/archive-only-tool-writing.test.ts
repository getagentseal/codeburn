import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetTripwire, tripwireCounts } from '../src/archive/only.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { shadowSettings } from '../src/shadow/capture.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { archiveFixture, at, codexRollout } from './fixtures/archive.js'
import { alignNumbers, rounded, statusRequest } from './helpers/menubar-equality.js'

// The Codex provider resolves its folder from HOME once, at import, as the fixture does.
const codexHome = join(process.env.HOME!, '.codex')

afterEach(() => {
  delete process.env.CODEBURN_ARCHIVE
  shadowSettings({})
  resetTripwire()
})

describe('notebook-only while another tool writes its log', () => {
  archiveFixture()
  const argv = ['--provider', 'all', '--no-optimize', '--no-timeline']

  async function payload() {
    const { periodInfo, opts } = statusRequest(argv, 'today' as never)
    clearSessionCache()
    return rounded(await buildMenubarPayloadForRange(periodInfo, opts)) as { current: { calls: number } }
  }

  it('answers from what its own step stored, as the old way reads the log a moment earlier', async () => {
    await loadPricing()
    vi.stubEnv('CODEBURN_TZ', 'UTC')
    const started = at(0, 0, 1)
    codexRollout('live', started, process.env.HOME!, 'codex prompt')
    const dir = join(codexHome, 'sessions', ...toDateString(new Date(started)).split('-'))
    const log = join(dir, readdirSync(dir)[0]!)
    process.env.CODEBURN_ARCHIVE = 'only'
    expect((await payload()).current.calls).toBe(1)
    delete process.env.CODEBURN_ARCHIVE
    // A Codex session reporting a request every few milliseconds for up to 40 seconds.
    const writer = spawn(process.execPath, ['-e', `
      const { appendFileSync } = require('node:fs')
      const [path, timestamp] = process.argv.slice(1)
      const until = Date.now() + 40_000
      for (let i = 2; Date.now() < until; i++) {
        appendFileSync(path, JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
          last_token_usage: { input_tokens: 1000, output_tokens: 200 }, total_token_usage: { total_tokens: 1200 * i } } } }) + '\\n')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
      }`, log, started], { stdio: 'ignore' })
    try {
      await new Promise(resolve => setTimeout(resolve, 300))
      process.env.CODEBURN_ARCHIVE = 'only'
      resetTripwire()
      const began = Date.now()
      const answer = await payload()
      delete process.env.CODEBURN_ARCHIVE
      const { steps, declines } = tripwireCounts()
      writer.kill()
      await new Promise(resolve => writer.once('exit', resolve))
      expect(Date.now() - began).toBeLessThan(30_000)
      expect(steps).toBeLessThanOrEqual(2)
      expect(Object.keys(declines)).toEqual(['source-changed'])
      // The old way, on the log cut to the requests the answer holds.
      const calls = answer.current.calls
      expect(calls).toBeGreaterThan(1)
      const lines = readFileSync(log, 'utf8').split('\n')
      writeFileSync(log, lines.slice(0, 4 + calls - 1).join('\n') + '\n')
      vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'old-cache'))
      const expected = await payload()
      expect(alignNumbers(expected, answer)).toEqual(expected)
    } finally {
      writer.kill()
    }
  }, 120_000)
})
