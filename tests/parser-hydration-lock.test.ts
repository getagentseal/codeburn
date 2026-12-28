// Advisory hydration-lock coordination in parseAllSessions. When the on-disk
// cache is cold and another LIVE process already holds a fresh lock, a second
// process waits for release then reads the now-warm cache instead of re-parsing.
// Stale / dead-pid locks are ignored and replaced. The lock is an optimization,
// never a correctness gate.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { clearSessionCache, onScanProgress, parseAllSessions, type ScanProgressEvent } from '../src/parser.js'
import { beginColdHydration, exitAfterCacheCleanup, loadCache, markCacheDirty, saveCache, sessionCacheDir, type SharedReading } from '../src/session-cache.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'

let tmpHome: string
let cacheDir: string

// A pid that is alive and is not us. pid 1 is init on POSIX but does not exist
// on Windows, where probing it reports ESRCH and the lock would read as dead.
const LIVE_FOREIGN_PID = process.ppid

function lockPath(): string {
  return `${sessionCacheDir()}.hydrating.lock`
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function totalOutput(projects: Awaited<ReturnType<typeof parseAllSessions>>): number {
  return projects
    .flatMap(p => p.sessions)
    .flatMap(s => s.turns)
    .flatMap(t => t.assistantCalls)
    .reduce((sum, c) => sum + c.usage.outputTokens, 0)
}

async function writeClaudeSession(output: number): Promise<void> {
  const dir = join(tmpHome, 'projects', 'proj')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'sess.jsonl'), JSON.stringify({
    type: 'assistant',
    sessionId: 'sess',
    timestamp: '2026-05-15T10:00:00Z',
    cwd: '/tmp/proj',
    message: {
      id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [], usage: { input_tokens: 100, output_tokens: output },
    },
  }) + '\n')
}

beforeEach(async () => {
  clearSessionCache()
  tmpHome = await mkdtemp(join(tmpdir(), 'cb-hydlock-home-'))
  cacheDir = await mkdtemp(join(tmpdir(), 'cb-hydlock-cache-'))
  process.env['CLAUDE_CONFIG_DIR'] = tmpHome
  process.env['CODEBURN_CACHE_DIR'] = cacheDir
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(tmpHome, 'desktop-sessions')
})

afterEach(async () => {
  clearSessionCache()
  vi.restoreAllMocks()
  await rm(tmpHome, { recursive: true, force: true })
  await rm(cacheDir, { recursive: true, force: true })
})

describe('parseAllSessions hydration lock', () => {
  it('waits for a live foreign lock, then serves the warm cache instead of re-parsing', async () => {
    // Warm the cache once from a real on-disk session (output 50), capture the
    // exact cache structure, then tamper the cached output to a sentinel (999)
    // that could ONLY come from reading the cache — a fresh parse of the
    // unchanged source file would yield 50.
    await writeClaudeSession(50)
    expect(totalOutput(await parseAllSessions(undefined, 'claude'))).toBe(50)

    const tampered = await readCacheOnDisk()
    for (const section of Object.values(tampered.providers)) {
      for (const file of Object.values(section.files)) {
        for (const turn of file.turns) for (const call of turn.calls) call.usage.outputTokens = 999
      }
    }

    // Go cold: remove the versioned cache and drop the in-memory cache so the
    // next parse genuinely cold-starts and consults the lock.
    await rm(sessionCacheDir(), { recursive: true })
    clearSessionCache()

    // A fresh lock held by another live process. The cold parse must block on it.
    await writeFile(lockPath(), JSON.stringify({ pid: LIVE_FOREIGN_PID, at: Date.now() }))

    let resolved = false
    const promise = parseAllSessions(undefined, 'claude').then(r => { resolved = true; return r })

    await delay(50)
    // Still waiting on the foreign lock — it has not re-parsed and returned.
    expect(resolved).toBe(false)

    // The "first process" finishes: it leaves the warm (tampered) cache behind
    // and releases the lock. The waiter wakes, reloads, and serves the cache.
    await writeCacheOnDisk(tampered)
    await unlink(lockPath())

    const result = await promise
    expect(resolved).toBe(true)
    expect(totalOutput(result)).toBe(999)
    // The waiter never held the lock, so nothing to clean up on its side.
    expect(existsSync(lockPath())).toBe(false)
  })

  it('ignores and replaces a stale lock, parsing normally and releasing in a finally', async () => {
    await writeClaudeSession(50)

    // A stale lock (timestamp well past the freshness window) must be ignored,
    // replaced, and the parse proceeds normally.
    await mkdir(cacheDir, { recursive: true })
    await writeFile(lockPath(), JSON.stringify({ pid: LIVE_FOREIGN_PID, at: Date.now() - 20 * 60_000 }))

    const result = await parseAllSessions(undefined, 'claude')
    expect(totalOutput(result)).toBe(50)
    // Lock released in the finally.
    expect(existsSync(lockPath())).toBe(false)
    // The parse warmed the versioned cache: the envelope is what publishes it,
    // so the directory merely existing proves nothing.
    expect(existsSync(join(sessionCacheDir(), 'envelope.json'))).toBe(true)
  })

  it('ignores a fresh lock whose pid is dead', async () => {
    await writeClaudeSession(50)

    // Fresh timestamp but a pid that does not exist (ESRCH): treated as dead,
    // ignored, replaced, and the parse proceeds normally.
    await mkdir(cacheDir, { recursive: true })
    await writeFile(lockPath(), JSON.stringify({ pid: 2_147_483_646, at: Date.now() }))

    const result = await parseAllSessions(undefined, 'claude')
    expect(totalOutput(result)).toBe(50)
    expect(existsSync(lockPath())).toBe(false)
  })

  it('takes over a lock whose live holder dies mid-wait, then cleans it up', async () => {
    await writeClaudeSession(50)
    await mkdir(cacheDir, { recursive: true })

    // A fresh lock held by a live process: the cold parse starts waiting.
    await writeFile(lockPath(), JSON.stringify({ pid: LIVE_FOREIGN_PID, at: Date.now() }))
    let resolved = false
    const promise = parseAllSessions(undefined, 'claude').then(r => { resolved = true; return r })
    await delay(60)
    expect(resolved).toBe(false) // still blocked on the live foreign lock

    // The holder is SIGKILLed mid-scan: its pid goes dead and its lock is left
    // behind (no clean release). The waiter must detect the dead pid, take over
    // (re-parse under its own lock), and remove the leftover on release.
    await writeFile(lockPath(), JSON.stringify({ pid: 2_147_483_646, at: Date.now() }))

    const result = await promise
    expect(resolved).toBe(true)
    // Took over and re-parsed the source (50) rather than trusting a partial cache.
    expect(totalOutput(result)).toBe(50)
    // No leftover lock: the takeover acquired it and released it in the finally.
    expect(existsSync(lockPath())).toBe(false)
  })

  it('tells the ones that wait how far it is and which tool it is on', async () => {
    await writeClaudeSession(50)
    const shared: unknown[] = []
    // The listener hears an event before the lock does, so it sees what the one before said.
    onScanProgress(event => { if (event.kind !== 'keepalive') shared.push(JSON.parse(readFileSync(lockPath(), 'utf-8')).reading) })
    try { await parseAllSessions(undefined, 'claude') } finally { onScanProgress(null) }
    expect(shared[0]).toEqual({ done: 0, total: 0 })
    expect(shared).toContainEqual({ done: 0, total: 0, tool: 'claude' })
    expect(existsSync(lockPath())).toBe(false)
    expect(existsSync(`${lockPath()}.tmp`)).toBe(false)
  })

  it('gives the ones that wait a sign of life while it saves', async () => {
    await writeClaudeSession(50)
    await parseAllSessions(undefined, 'claude')
    const cache = await loadCache()
    const lock = await beginColdHydration(true), told = () => JSON.parse(readFileSync(lockPath(), 'utf-8'))
    lock.share({ done: 9, total: 9 }, true)
    const before = told(), later = Date.now() + 5_000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    markCacheDirty(cache, 'claude')
    await saveCache(cache)
    expect(told()).toEqual({ ...before, at: later })
    await lock.release()
  })

  const share = (reading: SharedReading, pid = LIVE_FOREIGN_PID): Promise<void> => writeFile(lockPath(), JSON.stringify({ pid, at: Date.now(), reading }))

  it('passes on how far the other process is while it waits', async () => {
    await writeClaudeSession(50)
    await share({ done: 0, total: 0 })
    const heard: ScanProgressEvent[] = [], hears = async (count: number) => { while (heard.length < count) await delay(20) }
    onScanProgress(event => { heard.push(event) })
    try {
      const waiting = parseAllSessions(undefined, 'claude')
      await hears(2)
      await share({ done: 30, total: 90, tool: 'codex' })
      await hears(5)
      await share({ done: 60, total: 90, tool: 'codex' })
      await hears(7)
      expect(heard.slice(2)).toEqual([
        { kind: 'providers', providers: [], cold: true, bytes: { all: 90 }, isElsewhere: true },
        { kind: 'tick', provider: 'all', done: 0, total: 0, bytes: { done: 30, total: 90 } },
        { kind: 'provider', provider: 'codex', state: 'start' },
        { kind: 'tick', provider: 'all', done: 0, total: 0, bytes: { done: 60, total: 90 } },
        { kind: 'provider', provider: 'codex', state: 'start' },
      ])
      // Between two tools it is on none.
      await share({ done: 90, total: 90 })
      await hears(9)
      expect(heard.slice(7)).toEqual([
        { kind: 'tick', provider: 'all', done: 0, total: 0, bytes: { done: 90, total: 90 } },
        { kind: 'provider', provider: 'codex', state: 'done' },
      ])
      await unlink(lockPath())
      expect(totalOutput(await waiting)).toBe(50)
    } finally { onScanProgress(null) }
  })

  it('waits as long as the other process moves on, and takes over when it stands still', async () => {
    await share({ done: 0, total: 9 })
    let isOver = false
    const news: Array<SharedReading | null> = []
    const turn = beginColdHydration(true, reading => { news.push(reading) }, 3).then(handle => { isOver = true; return handle })
    for (let done = 1; done < 9; done++) {
      await delay(250)
      await share({ done, total: 9 })
    }
    expect(isOver).toBe(false)
    // Whoever takes over goes on from what the other one has saved.
    const handle = await turn
    expect(news.slice(-2)).toEqual([{ done: 8, total: 9 }, null])
    expect(handle.waited).toBe(true)
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).pid).toBe(process.pid)
    expect(await handle.maySave()).toBe(true)
    await handle.release()
    expect(existsSync(lockPath())).toBe(false)
  })

  it('leaves the lock and the saved sessions alone once another process took over, or is done with it', async () => {
    await writeClaudeSession(50)
    const others = JSON.stringify({ pid: LIVE_FOREIGN_PID, at: 1, reading: { done: 1, total: 9 } })
    for (const lock of [others, null]) {
      clearSessionCache()
      onScanProgress(event => {
        if (event.kind !== 'provider' || event.state !== 'start') return
        if (lock) writeFileSync(lockPath(), lock)
        else unlinkSync(lockPath())
      })
      try { expect(totalOutput(await parseAllSessions(undefined, 'claude'))).toBe(50) } finally { onScanProgress(null) }
      expect(existsSync(lockPath()) ? readFileSync(lockPath(), 'utf-8') : null).toBe(lock)
      expect(Object.keys((await loadCache()).providers)).toEqual([])
      await rm(lockPath(), { force: true })
    }
  })

  it('keeps the lock until the last reading of this process is over', async () => {
    const [one, two] = [await beginColdHydration(true), await beginColdHydration(true)]
    await one.release()
    expect(await two.maySave()).toBe(true)
    await two.release()
    expect(existsSync(lockPath())).toBe(false)
  })

  it('does not take a lock that can not be read for a moment', async () => {
    await writeFile(lockPath(), '')
    const turn = beginColdHydration(true, undefined, 4)
    await delay(100)
    await share({ done: 1, total: 9 })
    await delay(400)
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).pid).toBe(LIVE_FOREIGN_PID)
    // Nor does it wait for ever for one that stays like that.
    await writeFile(lockPath(), '')
    expect((await turn).waited).toBe(true)
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).pid).toBe(process.pid)
  })

  it('leaves no lock when the program exits the moment it is created', async () => {
    vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    for (let i = 0; i < 20; i++) {
      const turn = beginColdHydration(true)
      while (!existsSync(lockPath())) await new Promise(resolve => { setImmediate(resolve) })
      exitAfterCacheCleanup(130)
      const left = existsSync(lockPath()) && readFileSync(lockPath(), 'utf-8')
      await (await turn).release()
      expect(left).toBe(false)
    }
  })
})
