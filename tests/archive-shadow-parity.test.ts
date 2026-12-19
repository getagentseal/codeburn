import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const clock = `const now = Date.parse('2026-04-11T12:00:00Z')
globalThis.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [now])) }
  static now() { return now }
}`
const query = ['--provider', 'claude', '--period', '30days']

function run(args: string[], input?: string) {
  const cmd = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', 'data:text/javascript,' + encodeURIComponent(clock),
    'src/cli.ts', ...args,
  ], { encoding: 'utf8', input, timeout: 10_000 })
  expect(cmd.status, cmd.stderr).toBe(0)
  return cmd.stdout
}

it.each([false, true])('preserves main output with experimentalArchiveShadow=%s', experimentalArchiveShadow => {
  const config = join(process.env.HOME!, '.config', 'codeburn')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'config.json'), JSON.stringify({ experimentalArchiveShadow }))
  const today = '2026-04-11T09:00:00Z'
  writeFileSync(file(), jsonl(prompt('p1'), reply('m1'), prompt('p2', today), reply('m2', 17, today)))
  utimesSync(file(), new Date(today), new Date(today))
  if (experimentalArchiveShadow) archive('build', '--provider', 'claude')

  const args = ['status', '--format', 'menubar-json', ...query]
  const frames = run(['serve', '--stdio'], jsonl({ id: 1, args })).trim().split('\n')
  const answer = JSON.parse(frames.at(-1)!)
  expect(answer.ok, answer.error).toBe(true)
  const report = run(['report', '--format', 'json', ...query])

  // SHA-256 of the unmodified payloads from main (0609682c) with the same clock and file mtime.
  expect(JSON.parse(answer.output).current.calls).toBe(2)
  expect(createHash('sha256').update(answer.output).digest('hex')).toBe('4ef106640d80f3606a13055fb94964d35f2ffff070fb8f30b8eb1a0ec5fbd710')
  expect(createHash('sha256').update(report).digest('hex')).toBe('dd52cfeef78ac4b6b71de23c3caaa43e9bb8af2412c7c196ffd3493965d5f28f')
  if (experimentalArchiveShadow) expect(archive('shadow')).toMatchObject({ requestsCompared: 1, daysCompared: 2, mismatches: 0 })
  else expect(existsSync(join(process.env.CODEBURN_CACHE_DIR!, 'archive'))).toBe(false)
})
