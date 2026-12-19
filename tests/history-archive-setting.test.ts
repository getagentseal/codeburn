import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { getConfigFilePath } from '../src/config.js'
import { archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function run(...args: string[]) {
  const cmd = cli('history-archive', ...args)
  expect(cmd.status, cmd.stderr).toBe(0)
  return cmd.stdout
}

it('switches history archive reads on and off and reports the archive size on disk', async () => {
  const off = JSON.parse(run('--format', 'json'))
  expect(off).toEqual({ on: false, bytes: 0 })
  expect(existsSync(getConfigFilePath())).toBe(false)
  expect(run()).toContain('History archive: off (default)')

  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  expect((await buildArchive()).complete).toBe(true)
  expect(JSON.parse(run('on', '--format', 'json'))).toEqual({ on: true, bytes: expect.any(Number) })
  expect(JSON.parse(readFileSync(getConfigFilePath(), 'utf8')).experimentalArchiveRead).toBe(true)
  const text = run()
  expect(text).toContain('History archive: on')
  expect(text).toMatch(/Size on disk: \d+(\.\d)? (KB|MB)/)

  writeFileSync(getConfigFilePath(), JSON.stringify({ experimentalArchiveRead: true, cursorSync: false }))
  expect(JSON.parse(run('off', '--format', 'json')).on).toBe(false)
  expect(JSON.parse(readFileSync(getConfigFilePath(), 'utf8'))).toEqual({ cursorSync: false })
  expect(JSON.parse(run('--format', 'json')).bytes).toBeGreaterThan(0)

  const bad = cli('history-archive', 'maybe')
  expect(bad.status).toBe(1)
  expect(bad.stderr).toContain('Usage: codeburn history-archive [on|off]')
}, 60_000)
