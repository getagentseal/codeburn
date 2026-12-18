import { spawnSync } from 'node:child_process'
import { cpSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { archiveFixture, at, codexRollout, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const codexHome = join(process.env.HOME!, '.codex')
const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString()

it.each([
  ['report', ['report', '--format', 'json', '--period', 'all']],
  ['report lifetime', ['report', '--format', 'json', '--period', 'lifetime']],
  ['menubar all', ['status', '--format', 'menubar-json', '--period', 'all', '--no-optimize', '--no-timeline']],
  ['menubar lifetime', ['status', '--format', 'menubar-json', '--period', 'lifetime', '--no-optimize', '--no-timeline']],
  ['export', ['export', '--format', 'json', '--from', '2000-01-01', '--to', '2100-01-01', '-o', 'OUT']],
  ['yield', ['yield', '--format', 'json', '--period', 'all']],
])('%s shows days whose logs are gone as the old way shows them', (_, args) => {
  const home = process.env.HOME!
  const env = (mode: string) => ({ ...process.env, AI_GATEWAY_API_KEY: '', CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) })
  const run = (mode: string, ...a: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...a.map(x => x === 'OUT' ? join(home, `out-${mode}.json`) : x)], { encoding: 'utf8', timeout: 200_000, env: env(mode) })
  // Seed: the old way saves three old days, then their logs go away and a new day is logged.
  writeFileSync(file('old1'), jsonl({ ...prompt('o1', day(60)) }, reply('o1', 40, day(60)), prompt('o2', day(50)), reply('o2', 60, day(50)), prompt('o3', day(40)), reply('o3', 70, day(40))))
  const seed = run('off', 'report', '--format', 'json', '--period', 'all')
  expect(seed.status, seed.stderr).toBe(0)
  const saved = readdirSync(join(home, 'cache-off')).filter(name => name.startsWith('daily-cache'))
  expect(saved.length).toBeGreaterThan(0)
  rmSync(file('old1'))
  for (const name of readdirSync(join(home, 'cache-off'))) if (!saved.includes(name)) rmSync(join(home, 'cache-off', name), { recursive: true, force: true })
  writeFileSync(file('new1'), jsonl(prompt('n1', day(1)), reply('n1', 80, day(1))))
  for (const mode of ['off', 'only']) {
    if (mode === 'only') {
      mkdirSync(join(home, 'cache-only'), { recursive: true })
      for (const name of saved) copyFileSync(join(home, 'cache-off', name), join(home, 'cache-only', name))
    }
  }
  const off = run('off', ...args)
  const only = run('only', ...args)
  expect(off.status, off.stderr).toBe(0)
  expect(only.status, only.stderr).toBe(0)
  const strip = (text: string) => text.replace(/"(generated|generatedAt|idleSeconds)":[^,\n}]*/g, '')
  if (args[0] === 'export') {
    const read = (mode: string) => strip(readFileSync(join(home, `out-${mode}.json`), 'utf8'))
    expect(read('only')).toBe(read('off'))
    return
  }
  expect(strip(only.stdout)).toBe(strip(off.stdout))
  if (args[0] === 'report') expect(JSON.parse(off.stdout).daily.length).toBeGreaterThan(3)
}, 300_000)

it('shows a Codex session whose log is gone from the rescued history as the old way shows it', () => {
  const home = process.env.HOME!
  const env = (mode: string) => ({ ...process.env, CODEX_HOME: codexHome, AI_GATEWAY_API_KEY: '', CODEBURN_ARCHIVE: mode, CODEBURN_CACHE_DIR: join(home, 'cache-' + mode) })
  const run = (mode: string, ...a: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...a], { encoding: 'utf8', timeout: 200_000, env: env(mode) })
  const read = ['report', '--format', 'json', '--period', 'all']
  codexRollout('gone1', at(40, 11), home, 'old codex work')
  codexRollout('kept1', at(2, 11), home, 'new codex work')
  expect(run('off', ...read).status).toBe(0)
  rmSync(join(codexHome, 'sessions', ...new Date(at(40, 11)).toISOString().slice(0, 10).split('-')), { recursive: true, force: true })
  // The old way evicts the entry of the gone log into its rescue area on its next read.
  const first = run('off', ...read)
  expect(first.status, first.stderr).toBe(0)
  cpSync(join(home, 'cache-off'), join(home, 'cache-only'), { recursive: true })
  const off = run('off', ...read)
  const only = run('only', ...read)
  expect(only.status, only.stderr).toBe(0)
  const strip = (text: string) => text.replace(/"(generated|generatedAt)":[^,\n}]*/g, '')
  expect(strip(only.stdout)).toBe(strip(off.stdout))
  expect(JSON.parse(off.stdout).daily.length).toBe(2)
}, 300_000)
