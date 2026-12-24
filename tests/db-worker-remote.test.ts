// The resident worker of a real install (no CODEBURN_DB_PATH, an empty home) while a repository gets or changes its remote.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { residentEnv, worker } from './db-resident.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
let dir: string
let run: ReturnType<typeof worker> | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-remote-'))
  dir = join(home, 'work', 'app')
  mkdirSync(dir, { recursive: true })
  git('init', '-q')
})
// A clean-up that is given up goes on and removes the folder of the next test, so it gets time on a busy machine.
afterEach(async () => {
  await run?.stop()
  run = undefined
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 60_000)

const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env: residentEnv(home), stdio: 'pipe' })
const log = () => join(home, '.claude', 'projects', '-work-app', 's1.jsonl')
let n = 0
const call = () => {
  const row = { sessionId: 's1', cwd: dir, timestamp: new Date().toISOString() }
  return jsonl({ ...row, type: 'user', message: { role: 'user', content: 'fix it' } }, { ...row, type: 'assistant', message: {
    id: `m${++n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20 } } })
}
const remotes = () => {
  const db = new DatabaseSync(join(home, 'Library', 'Application Support', 'CodeBurn', 'Data', 'usage.sqlite'), { readOnly: true })
  try { return db.prepare('SELECT DISTINCT own_origin AS o FROM path_origins WHERE own_origin IS NOT NULL').all().map(row => row['o']) } finally { db.close() }
}

it.skipIf(process.platform !== 'darwin').each([['another remote', true], ['a first remote', false]])('takes in %s, and reads single logs again after that', async (_, had) => {
  if (had) git('remote', 'add', 'origin', 'https://example.com/old/app.git')
  write(log(), call())
  run = worker(home, 2000)
  expect(await run.updates()).toEqual(['all'])
  expect(remotes()).toEqual(had ? ['example.com/old/app'] : [])
  appendFileSync(log(), call())
  expect(await run.updates()).toEqual(['files'])
  git('remote', had ? 'set-url' : 'add', 'origin', 'https://example.com/new/app.git')
  appendFileSync(log(), call())
  // The line can be read alone before the worker looks at the folders again.
  const news = await run.updates()
  if (!news.includes('all')) news.push(...await run.updates())
  expect(news.at(-1)).toBe('all')
  expect(remotes()).toEqual(['example.com/new/app'])
  for (let i = 0; i < 3; i++) {
    appendFileSync(log(), call())
    expect(await run.updates()).toEqual(['files'])
  }
}, 120_000)

it.skipIf(process.platform !== 'darwin')('takes in another remote without a line', async () => {
  git('remote', 'add', 'origin', 'https://example.com/old/app.git')
  write(log(), call())
  run = worker(home, 2000)
  expect(await run.updates()).toEqual(['all'])
  git('remote', 'set-url', 'origin', 'https://example.com/new/app.git')
  expect(await run.updates()).toEqual(['all'])
  expect(remotes()).toEqual(['example.com/new/app'])
}, 120_000)
