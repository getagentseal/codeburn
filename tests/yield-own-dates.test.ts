import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, expect, it } from 'vitest'

let home: string

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-yield-dates-'))
  const dir = join(home, '.claude', 'projects', '-Users-gone-app')
  await mkdir(dir, { recursive: true })
  for (const day of ['2026-05-04', '2026-05-12']) {
    await writeFile(join(dir, `s-${day}.jsonl`), JSON.stringify({
      type: 'assistant', timestamp: `${day}T12:00:00.000Z`, sessionId: `s-${day}`, cwd: '/Users/gone/app',
      message: { type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', id: day, content: [], usage: { input_tokens: 90000, output_tokens: 12000 } },
    }) + '\n')
  }
})

afterAll(() => rm(home, { recursive: true, force: true }))

const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'yield', '--format', 'json', ...args], {
  cwd: process.cwd(), encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), TZ: 'UTC' },
})

it('yield checks own dates, as the desktop app asks it to', () => {
  const done = run('--period', 'week', '--from', '2026-05-01', '--to', '2026-05-07')
  expect(done.stderr).toBe('')
  const report = JSON.parse(done.stdout)
  expect(report.period).toMatchObject({ start: '2026-05-01T00:00:00.000Z', end: '2026-05-07T23:59:59.999Z' })
  expect(report.details.map((detail: { sessionId: string }) => detail.sessionId)).toEqual(['s-2026-05-04'])
})

it('yield names a date it cannot read', () => {
  const done = run('--from', '2026-05-41')
  expect(done.status).toBe(1)
  expect(done.stderr).toContain('Error:')
})
