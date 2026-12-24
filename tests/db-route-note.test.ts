import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { logFolders } from '../src/db/log-folders.js'
import { ALL, askForPlace, readWorkerNote, workerNote, workerRuns } from '../src/db/route-note.js'
import { noteWorker } from '../src/db/switch.js'
import { write } from './fixtures/served/index.js'

const start = Date.parse('2026-09-22T13:00:00Z')
let dir: string
let sure: boolean
let note: ReturnType<typeof workerNote>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-note-'))
  vi.stubEnv('CODEBURN_DB_PATH', join(dir, 'usage.sqlite'))
  vi.useFakeTimers({ now: start })
  sure = true
  note = workerNote(() => sure)
})
afterEach(() => {
  note.end()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})
const waiting = () => readWorkerNote()!.waiting
const change = (...providers: string[]) => note.changed({ providers, paths: [], full: false })

it('lets everything wait until the first update is done, and has not looked before', () => {
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: 0, waiting: { [ALL]: start } })
  note.begins()
  note.updated([])
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: 0, waiting: {} })
  vi.advanceTimersByTime(250)
  expect(readWorkerNote()!.looked).toBe(start + 250)
})

it('forgets a change only with an update that began after it', () => {
  note.begins()
  note.updated([])
  change('copilot')
  vi.advanceTimersByTime(1000)
  note.begins()
  vi.advanceTimersByTime(1000)
  change('claude', 'copilot')
  // The first is in the file now. The one that was heard while it was made is not, and it can have come at any time since it began.
  note.updated([])
  expect(waiting()).toEqual({ claude: start + 1000, copilot: start + 1000 })
  note.begins()
  note.updated([])
  expect(waiting()).toEqual({})
})

it('gives a change its own time once it has looked after the update', () => {
  note.begins()
  vi.advanceTimersByTime(3000)
  note.updated([])
  change('codex')
  expect(waiting()).toEqual({ codex: start })
  vi.advanceTimersByTime(1000)
  change('claude')
  expect(waiting()).toEqual({ codex: start, claude: start + 4000 })
})

it('keeps what an update left for later, with the time it was first heard of', () => {
  change('copilot', 'claude')
  vi.advanceTimersByTime(5000)
  note.begins()
  note.updated(['copilot'])
  expect(waiting()).toEqual({ copilot: start })
  vi.advanceTimersByTime(5000)
  change('copilot')
  expect(waiting()).toEqual({ copilot: start })
})

it('lets everything wait after a change that names no tool', () => {
  note.begins()
  note.updated([])
  note.changed({ providers: ['codex'], paths: [], full: true })
  expect(waiting()).toEqual({ codex: start, [ALL]: start })
})

it('names the time of its own last look while the system tells of nothing', () => {
  note.end()
  let seen: number | undefined
  note = workerNote(() => seen === undefined, () => seen)
  note.begins()
  note.updated([])
  vi.advanceTimersByTime(250)
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: start + 250, waiting: {} })
  const writes = note.writes()

  // It looked at every file ten minutes ago. What it finds next can be as old.
  seen = start - 600_000
  note.look()
  vi.advanceTimersByTime(20_000)
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: seen, waiting: {}, deaf: true })
  change('claude')
  expect(waiting()).toEqual({ claude: start - 600_000 })
  note.begins()
  seen = Date.now() - 1000
  note.updated([])
  vi.advanceTimersByTime(250)
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: seen, waiting: {}, deaf: true })
  // It writes its note all the same, so that it can hear itself again.
  for (let i = 0; i < 3; i++) { note.look(); vi.advanceTimersByTime(5000) }
  expect(note.writes()).toBeGreaterThanOrEqual(writes + 6)

  seen = undefined
  note.look()
  vi.advanceTimersByTime(250)
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: Date.now(), waiting: {} })
})

it('has looked only when every change was told, and asks again soon', () => {
  note.begins()
  note.updated([])
  sure = false
  vi.advanceTimersByTime(2000)
  expect(readWorkerNote()!.looked).toBe(0)
  sure = true
  vi.advanceTimersByTime(1000)
  expect(readWorkerNote()!.looked).toBeGreaterThan(start)
})

it('still counts as running while it cannot say that it heard of every change', () => {
  note.begins()
  note.updated([])
  const file = join(dir, 'usage.sqlite.worker.json')
  const before = statSync(file).ctimeMs
  sure = false
  // The clock of the file system is the real one.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  vi.advanceTimersByTime(12_000)
  expect(statSync(file).ctimeMs).toBeGreaterThan(before)
  expect(readWorkerNote()!.looked).toBe(0)
  vi.useRealTimers()
  expect(workerRuns()).toBe(true)
})

it('never shows the moment of writing as the time of the last look', () => {
  note.begins()
  note.updated([])
  vi.advanceTimersByTime(250)
  // Whoever has the file open while it is written anew reads the whole one before.
  const file = join(dir, 'usage.sqlite.worker.json')
  const { ino } = statSync(file)
  change('codex')
  expect(statSync(file).ino).not.toBe(ino)
  expect(readWorkerNote()).toEqual({ pid: process.pid, looked: start + 250, waiting: { codex: start + 250 } })
  expect(readdirSync(dir)).toEqual(['usage.sqlite.worker.json'])
})

it('is there only while its worker lives', () => {
  note.end()
  expect([existsSync(join(dir, 'usage.sqlite.worker.json')), readWorkerNote()]).toEqual([false, undefined])
  vi.useRealTimers()
  write(join(dir, 'usage.sqlite.worker.json'), JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid, waiting: {} }))
  expect(readWorkerNote()).toBeUndefined()
})

it.skipIf(process.platform === 'win32')('writes no file of its own through a link that lies in its place', () => {
  const file = join(dir, 'usage.sqlite')
  const log = join(dir, 'a-log-of-the-user.jsonl')
  for (const name of [`.worker.json`, `.worker.json.${process.pid}`, '.worker.newer', '.health.json', `.health.json.${process.pid}`]) {
    note.end()
    for (const link of [linkSync, symlinkSync]) {
      write(log, 'what the user has')
      rmSync(file + name, { force: true })
      link(log, file + name)
      note = workerNote(() => sure)
      change('codex')
      askForPlace()
      noteWorker('died')
      expect(readFileSync(log, 'utf8'), name).toBe('what the user has')
      note.end()
    }
  }
})

it('takes the folders a program was started in into account where a setting names one from there', () => {
  const from = (cwd: string, value: string, name = 'CLAUDE_CONFIG_DIR') => {
    vi.stubEnv(name, value)
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd)
    try { return logFolders() } finally { spy.mockRestore(); vi.unstubAllEnvs() }
  }
  expect(from('/a', './logs')).not.toBe(from('/b', './logs'))
  expect(from('/a', 'logs')).toBe(from('/a', 'logs'))
  expect(from('/a', ['/work/one', 'two'].join(delimiter), 'CLAUDE_CONFIG_DIRS')).not.toBe(from('/b', ['/work/one', 'two'].join(delimiter), 'CLAUDE_CONFIG_DIRS'))
  for (const same of [resolve('/logs'), '~/logs', '']) expect(from('/a', same)).toBe(from('/b', same))
  expect(from('/a', '50', 'CODEBURN_CURSOR_MAX_BUBBLES')).toBe(from('/b', '50', 'CODEBURN_CURSOR_MAX_BUBBLES'))
})
