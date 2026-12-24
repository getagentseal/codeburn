import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireWorkerLock } from '../src/db/worker-lock.js'

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-worker-lock-'))
  path = join(dir, 'usage.sqlite')
})
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

it('protects an absent database without initializing it or blocking normal database writes', () => {
  const target = join(dir, 'private', 'usage.sqlite')
  const owner = acquireWorkerLock(target)!
  try {
    expect(readdirSync(join(dir, 'private'))).toEqual(['usage.sqlite.worker.lock'])
    expect(statSync(target + '.worker.lock').size).toBe(0)
    if (process.platform !== 'win32') expect(statSync(target + '.worker.lock').mode & 0o077).toBe(0)
    expect(acquireWorkerLock(target)).toBeNull()
    const other = acquireWorkerLock(path)!
    other.release()
    const usage = new DatabaseSync(target)
    try { usage.exec('BEGIN IMMEDIATE; ROLLBACK') } finally { usage.close() }
  } finally { owner.release() }

  const next = acquireWorkerLock(target)!
  try {
    owner.release()
    expect(acquireWorkerLock(target)).toBeNull()
  } finally { next.release() }
})

it('reserves the writer slot while a competing starter still holds a shared lock', () => {
  // Reproduce the brief overlap between opening a file and reserving it.
  const reader = new DatabaseSync(path + '.worker.lock')
  try {
    reader.exec('BEGIN; SELECT count(*) FROM sqlite_schema')
    const winner = acquireWorkerLock(path)
    try {
      expect(winner).not.toBeNull()
      expect(acquireWorkerLock(path)).toBeNull()
    } finally { winner?.release() }
  } finally { reader.close() }
})

function contend() {
  const child = fork(join(process.cwd(), 'tests/fixtures/db-lock-worker.ts'), [path], { execArgv: ['--import', 'tsx'] })
  const acquired = new Promise<boolean>((resolve, reject) => {
    child.once('error', reject)
    child.once('message', value => resolve(value === true))
    child.once('exit', () => reject(new Error('Worker exited before reporting ownership')))
  })
  return { child, acquired }
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
}

it('elects a single process on first launch and recovers immediately after a forced exit', async () => {
  const workers = [contend(), contend(), contend()]
  try {
    const results = await Promise.all(workers.map(worker => worker.acquired))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(acquireWorkerLock(path)).toBeNull()
    await stop(workers[results.indexOf(true)]!.child)
    const replacement = acquireWorkerLock(path)!
    try {
      expect(statSync(path + '.worker.lock').size).toBe(0)
      expect(acquireWorkerLock(path)).toBeNull()
    } finally { replacement.release() }
  } finally { await Promise.all(workers.map(worker => stop(worker.child))) }
}, 15_000)

it('keeps unrelated content intact and distinguishes setup errors from contention', () => {
  const lock = path + '.worker.lock'
  writeFileSync(lock, 'existing data')
  expect(() => acquireWorkerLock(path)).toThrow(/empty worker lock/)
  expect(readFileSync(lock, 'utf8')).toBe('existing data')
  writeFileSync(lock, '')
  writeFileSync(lock + '-journal', 'existing journal')
  expect(() => acquireWorkerLock(path)).toThrow(/sidecar/)
  expect(readFileSync(lock + '-journal', 'utf8')).toBe('existing journal')
})

it.skipIf(process.platform === 'win32')('rejects links to other files', () => {
  const lock = path + '.worker.lock'
  writeFileSync(path, '')
  symlinkSync(path, lock)
  expect(() => acquireWorkerLock(path)).toThrow(/empty worker lock/)
  rmSync(lock)
  linkSync(path, lock)
  expect(() => acquireWorkerLock(path)).toThrow(/empty worker lock/)
})
