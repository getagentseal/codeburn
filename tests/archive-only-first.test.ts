import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { resetTripwire } from '../src/archive/only.js'
import { getDateRange } from '../src/cli-date.js'
import { toDateString } from '../src/daily-cache.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'
import { fillerLogs } from './helpers/notebook-steps.js'

const file = archiveFixture()
afterEach(() => resetTripwire())

const cli = (args: string[], env: Record<string, string>) =>
  spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } })

async function finished(child: ReturnType<typeof cli>) {
  let out = ''
  let err = ''
  child.stdout!.on('data', chunk => { out += chunk })
  child.stderr!.on('data', chunk => { err += chunk })
  const [code] = await once(child, 'exit')
  expect(code, err).toBe(0)
  return rounded(JSON.parse(out))
}

// The logs last written on or after a day: only these can hold that day.
function logsFrom(day: string) {
  const dirs = [join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'filler'), join(process.env.CLAUDE_CONFIG_DIR!, 'projects')]
  let count = 0
  for (const dir of dirs) for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    if (toDateString(statSync(join(dir, name)).mtime) >= day) count++
  }
  return count
}

for (const period of ['today', 'week', '30days'] as const) {
  it(`a first run answers ${period} as the old way after reading only the logs that can hold its days`, async () => {
    writeFileSync(file('a'), jsonl(prompt('a1', at(0, 0, 1)), reply('a1', 20, at(0, 0, 2))))
    // A year of older logs, one a day from three days ago.
    fillerLogs(120, 3)
    const args = ['report', '--period', period, '--format', 'json']
    const old = await finished(cli(args, { CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') }))
    const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
    const answer = await finished(cli(args, { CODEBURN_ARCHIVE: 'only', CODEBURN_TRIPWIRE_FILE: tripwire, CODEBURN_ARCHIVE_STEP_SECONDS: '0' }))
    expect(alignNumbers(old, answer)).toEqual(old)
    const [line] = readFileSync(tripwire, 'utf8').trim().split('\n').map(text => JSON.parse(text))
    const needed = logsFrom(toDateString(getDateRange(period).range.start))
    // Newest first, one log a step: the build stops at the first step after the period's last log.
    expect(line.built).toBeGreaterThanOrEqual(needed)
    expect(line.built).toBeLessThanOrEqual(needed + 1)
    expect(line).toMatchObject({ oldParse: { answer: 0 }, errors: {} })
  }, 180_000)
}

function serve(env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { env: { ...process.env, ...env } })
  let buffer = ''
  let err = ''
  const waiting = new Map<string, (message: { ok?: boolean; output?: string; error?: unknown }) => void>()
  let ready: () => void
  const up = new Promise<void>(resolve => { ready = resolve })
  child.stderr!.on('data', chunk => { err += chunk })
  child.stdout!.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.ready) ready!()
      if ('ok' in message) waiting.get(message.id)?.(message)
    }
  })
  return {
    child,
    err: () => err,
    async ask(id: string, args: string[]) {
      await up
      const reply = new Promise<{ ok?: boolean; output?: string; error?: unknown }>(resolve => waiting.set(id, resolve))
      child.stdin!.write(JSON.stringify({ id, args }) + '\n')
      return reply
    },
  }
}

it('a builder that stops at its own period leaves the rest to a waiting helper, which answers; every log is read once', async () => {
  writeFileSync(file('a'), jsonl(prompt('a1', at(0, 0, 1)), reply('a1', 20, at(0, 0, 2))))
  fillerLogs(120, 3)
  const report = ['report', '--period', 'today', '--format', 'json']
  const menubar = ['status', '--format', 'menubar-json', '--period', 'today', '--no-timeline', '--no-optimize', '--no-pull-requests']
  const oldEnv = { CODEBURN_CACHE_DIR: join(process.env.HOME!, 'old-cache') }
  const oldReport = await finished(cli(report, oldEnv))
  const oldMenubar = await finished(cli(menubar, oldEnv))
  const tripwire = join(process.env.HOME!, 'tripwire.jsonl')
  const only = { CODEBURN_ARCHIVE: 'only', CODEBURN_TRIPWIRE_FILE: tripwire, CODEBURN_ARCHIVE_STEP_SECONDS: '0' }
  const helper = serve(only)
  try {
    const [answer, served] = await Promise.all([
      finished(cli(report, only)),
      Promise.race([helper.ask('r1', menubar), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer: ${helper.err().slice(-500)}`)), 150_000))]),
    ])
    expect(alignNumbers(oldReport, answer)).toEqual(oldReport)
    expect(served.ok, String(served.error)).toBe(true)
    expect(alignNumbers(oldMenubar, rounded(JSON.parse(served.output!)))).toEqual(oldMenubar)
  } finally {
    helper.child.stdin!.end()
    helper.child.kill()
  }
  await once(helper.child, 'exit')
  const last = new Map<number, { built: number }>()
  for (const line of readFileSync(tripwire, 'utf8').trim().split('\n')) {
    const entry = JSON.parse(line)
    last.set(entry.pid, entry)
  }
  expect([...last.values()].reduce((sum, entry) => sum + entry.built, 0)).toBe(121)
}, 240_000)
