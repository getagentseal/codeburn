// CodeBurn versions that parse differently share one cache folder: the menu bar,
// the desktop app and a terminal are often not on the same release. Each keeps
// its sessions in a directory of its own, starts from a copy of the newest one,
// and never reports data it has not read yet as no usage.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const publish = vi.hoisted(() => ({ links: true, before: null as ((path: string) => Promise<void>) | null }))

vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    link: async (from: string, to: string) => {
      if (!publish.links) throw Object.assign(new Error('link not supported'), { code: 'ENOTSUP' })
      await publish.before?.(to)
      return fs.link(from, to)
    },
    rename: async (from: string, to: string) => {
      await publish.before?.(to)
      return fs.rename(from, to)
    },
  }
})

import { rescueRoot } from '../src/history-rescue.js'
import { clearSessionCache, isSessionHydrationComplete, parseAllSessions, withColdFirstPaintFloor } from '../src/parser.js'
import { cleanupOrphanedTempFiles, computeEnvFingerprint, hasSessionsOfOtherVersion, isCacheComplete, isColdCacheOnDisk, loadCache, PROVIDER_PARSE_VERSIONS, sessionCacheDir } from '../src/session-cache.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'

const DAY = 24 * 60 * 60 * 1000
const claudeParser = PROVIDER_PARSE_VERSIONS['claude']!

let home: string
let cacheDir: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cb-versions-home-'))
  cacheDir = join(home, 'cache')
  vi.stubEnv('HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'))
  vi.stubEnv('CODEX_HOME', join(home, 'codex'))
  vi.stubEnv('QUICKWORK_HOME', join(home, 'quickwork'))
  vi.stubEnv('CODEBURN_CACHE_DIR', cacheDir)
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(home, 'desktop-sessions'))
  clearSessionCache()
})

afterEach(async () => {
  runVersion('current')
  vi.unstubAllEnvs()
  clearSessionCache()
  await rm(home, { recursive: true, force: true })
})

/** Continue as another CodeBurn version, one that reads Claude sessions its own way. */
function runVersion(name: string): void {
  PROVIDER_PARSE_VERSIONS['claude'] = name === 'current' ? claudeParser : `${claudeParser}+${name}`
  clearSessionCache()
}

const claudeFile = (name: string) => join(home, 'claude', 'projects', 'app', `${name}.jsonl`)

async function writeClaudeSession(name: string, output: number, prLink?: string): Promise<void> {
  await mkdir(dirname(claudeFile(name)), { recursive: true })
  await writeFile(claudeFile(name), [
    ...(prLink ? [{ type: 'pr-link', sessionId: name, prUrl: prLink, prNumber: 1, timestamp: '2026-05-15T09:59:00Z' }] : []),
    {
      type: 'assistant', sessionId: name, timestamp: '2026-05-15T10:00:00Z', cwd: '/tmp/app',
      message: { id: `msg-${name}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 100, output_tokens: output } },
    },
  ].map(line => JSON.stringify(line)).join('\n') + '\n')
}

/** One more reply in a session, as large as its first. */
async function continueSession(name: string): Promise<void> {
  await appendFile(claudeFile(name), (await readFile(claudeFile(name), 'utf-8')).replace(`msg-${name}`, `msg-${name}-2`))
}

async function outputTokens(provider = 'all'): Promise<number> {
  clearSessionCache()
  return (await parseAllSessions(undefined, provider))
    .flatMap(p => p.sessions).flatMap(s => s.turns).flatMap(t => t.assistantCalls)
    .reduce((sum, call) => sum + call.usage.outputTokens, 0)
}

/** Make the saved Claude sessions tell apart from a fresh read of their files. */
async function markSaved(output: number): Promise<void> {
  const cache = await readCacheOnDisk()
  for (const file of Object.values(cache.providers['claude']!.files)) for (const turn of file.turns) for (const call of turn.calls) call.usage.outputTokens = output
  await writeCacheOnDisk(cache)
}

/** Run on this many days, starting tomorrow. */
async function runForDays(count: number): Promise<void> {
  for (let day = 0; day < count; day++) {
    vi.setSystemTime(Date.now() + DAY)
    await cleanupOrphanedTempFiles()
  }
}

const refreshLock = () => `${sessionCacheDir()}.refresh.lock`

/** A live process other than this one, holding a lock. */
const holder = () => JSON.stringify({ pid: process.ppid, token: 'other', at: Date.now() })

/** Another process of this version refreshing, seen from this one's lock. */
async function whileAnotherRefreshes(fn: () => Promise<number>, publish: () => Promise<void> = async () => {}): Promise<number> {
  await writeFile(refreshLock(), holder())
  // On Windows a file written just now can be a few milliseconds newer than the clock.
  await new Promise(resolve => { setTimeout(resolve, 20) })
  const result = fn()
  await new Promise(resolve => { setTimeout(resolve, 200) })
  await publish()
  await unlink(refreshLock())
  return result
}

/** What a process with another CLAUDE_CONFIG_DIR leaves in the saved data. */
async function saveWithOtherSettings(): Promise<void> {
  const path = join(sessionCacheDir(), 'envelope.json')
  const envelope = JSON.parse(await readFile(path, 'utf-8'))
  envelope.nonce = 'other-settings'
  envelope.providers.claude.envFingerprint = 'other-settings'
  await writeFile(path, JSON.stringify(envelope))
}

const savedSessions = async () => Object.keys((await readCacheOnDisk()).providers['claude']!.files).sort()

async function rescuedSessions(): Promise<string[]> {
  const entries = join(rescueRoot(cacheDir), 'entries')
  const lines = (await Promise.all((await readdir(entries).catch(() => [])).map(name => readFile(join(entries, name), 'utf-8')))).join('')
  return lines.split('\n').filter(Boolean).map(line => (JSON.parse(line) as { path: string }).path).sort()
}

describe('two versions sharing a cache folder', () => {
  it('keep their own sessions, so neither reads them all again after the other ran', async () => {
    await writeClaudeSession('a', 50)
    expect(await outputTokens()).toBe(50)
    await markSaved(999)

    runVersion('other')
    expect(await outputTokens()).toBe(50)

    runVersion('current')
    expect(await outputTokens()).toBe(999)
  })

  it('do not wait for each other, and report what they read themselves', async () => {
    await mkdir(cacheDir)
    // Releases up to 0.9.29 hold these.
    for (const name of ['session-refresh.lock', 'hydrating.lock']) await writeFile(join(cacheDir, name), holder())
    await writeClaudeSession('a', 50)
    expect(await outputTokens()).toBe(50)
    await writeClaudeSession('b', 7)
    expect(await outputTokens()).toBe(57)
    expect(isSessionHydrationComplete()).toBe(true)
  })

  it('still serve what a process of the same version just saved, without reading again', async () => {
    await writeClaudeSession('a', 50)
    await outputTokens()
    await markSaved(999)
    expect(await whileAnotherRefreshes(outputTokens, () => continueSession('a'))).toBe(999)
  })
})

describe('what another process saved is read again when it cannot answer, never reported as no usage', () => {
  beforeEach(async () => {
    await writeClaudeSession('a', 50)
    await outputTokens()
  })

  it('after waiting for a process with other settings', async () => {
    expect(await whileAnotherRefreshes(outputTokens, saveWithOtherSettings)).toBe(50)
  })

  it('after waiting for a process that did not read what was there before', async () => {
    await writeClaudeSession('new', 7)
    expect(await whileAnotherRefreshes(outputTokens)).toBe(57)
    await continueSession('new')
    expect(await whileAnotherRefreshes(outputTokens)).toBe(64)
  })

  it('after waiting for a process that read a shorter period', async () => {
    expect(await whileAnotherRefreshes(outputTokens, async () => {
      const cache = await readCacheOnDisk()
      Object.assign(cache.providers['claude']!, { files: {}, completeFrom: Date.now() })
      await writeCacheOnDisk(cache)
    })).toBe(50)
  })

  it('when the refresh lock cannot be had', async () => {
    await saveWithOtherSettings()
    await mkdir(refreshLock())
    expect(await outputTokens()).toBe(50)
  })
})

describe('the first run of a version', () => {
  it('starts from the newest version: sessions it reads the same way are not read again', async () => {
    await writeClaudeSession('a', 50)
    await outputTokens()
    await markSaved(999)
    const plain = join(cacheDir, 'session-cache.v10')
    await rename(sessionCacheDir(), plain)
    const saved = await readdir(plain)

    expect(await outputTokens()).toBe(999)
    expect(await readdir(plain)).toEqual([...saved, 'unused-days'])
  })

  it('keeps a session with a pull request whose file is gone, also after a copy cut short or partly unreadable', async () => {
    await writeClaudeSession('a', 50)
    await writeClaudeSession('gone', 7, 'https://github.com/o/r/pull/1')
    expect(await outputTokens()).toBe(57)
    await unlink(claudeFile('gone'))
    const cache = await readCacheOnDisk()
    cache.providers['pi'] = { envFingerprint: 'x', files: {} }
    await writeCacheOnDisk(cache)
    const envelope = JSON.parse(await readFile(join(sessionCacheDir(), 'envelope.json'), 'utf-8'))
    const unreadable = join(sessionCacheDir(), envelope.providers.pi.index)
    await rm(unreadable)
    await mkdir(unreadable)

    runVersion('other')
    await readCacheOnDisk()
    await unlink(join(sessionCacheDir(), 'envelope.json'))
    expect(await outputTokens()).toBe(57)
    expect(await savedSessions()).toEqual([claudeFile('a'), claudeFile('gone')])
  })

  it('knows whether another version saved sessions, in every layout there was', async () => {
    await writeClaudeSession('a', 50)
    expect(await hasSessionsOfOtherVersion()).toBe(false)
    await outputTokens()
    await writeFile(join(dirname(sessionCacheDir()), 'session-cache.v7.json.12ab.tmp'), '')
    expect(await hasSessionsOfOtherVersion()).toBe(false)
    for (const name of ['session-cache.json', 'session-cache.v7.json', 'session-cache.v9', 'session-cache.v10', 'session-cache.v10-0123abcd']) {
      const other = join(dirname(sessionCacheDir()), name)
      await mkdir(other)
      expect(await hasSessionsOfOtherVersion(), name).toBe(true)
      await rm(other, { recursive: true })
    }
    runVersion('other')
    expect(await hasSessionsOfOtherVersion()).toBe(true)
  })

  it('counts as cold until all its own sessions are read', async () => {
    await writeClaudeSession('a', 50)
    await outputTokens()
    // A tool no longer installed, so nothing is left to read for it.
    const cache = await readCacheOnDisk()
    cache.providers['pi'] = { envFingerprint: 'x', files: {}, complete: true }
    await writeCacheOnDisk(cache)
    expect(await isColdCacheOnDisk()).toBe(false)

    runVersion('other')
    expect(await isColdCacheOnDisk()).toBe(true)
    expect(isCacheComplete(await readCacheOnDisk())).toBe(false)
    expect(await isColdCacheOnDisk()).toBe(true)

    // A first paint leaves older sessions for later, and saves.
    await writeClaudeSession('b', 7)
    const longAgo = new Date(Date.now() - 60 * DAY)
    await utimes(claudeFile('a'), longAgo, longAgo)
    const { result, deferredFiles } = await withColdFirstPaintFloor(new Date(), outputTokens)
    expect([result, deferredFiles]).toEqual([7, 1])
    expect(await isColdCacheOnDisk()).toBe(true)

    expect(await outputTokens()).toBe(57)
    expect(await isColdCacheOnDisk()).toBe(false)
    expect(isCacheComplete(await readCacheOnDisk())).toBe(true)
    expect((await readCacheOnDisk()).providers['pi']!.envFingerprint).toBe(computeEnvFingerprint('pi'))
  })
})

describe('the first run of a version', () => {
  afterEach(() => { Object.assign(publish, { links: true, before: null }) })

  it('never puts its copy over what a faster process has saved', async () => {
    await writeClaudeSession('a', 50)
    await outputTokens()
    runVersion('other')
    const envelope = join(sessionCacheDir(), 'envelope.json')
    const saved = JSON.stringify({ version: 10, complete: true, nonce: 'faster', providers: {} })
    publish.before = async path => { if (path === envelope) await writeFile(path, saved) }
    await loadCache()
    expect(await readFile(envelope, 'utf-8')).toBe(saved)
  })

  it('tries a file again that it could not copy at once', async () => {
    await writeClaudeSession('kept', 1, 'https://github.com/o/r/pull/1')
    await outputTokens()
    await unlink(claudeFile('kept'))
    runVersion('other')
    let refused = 0
    publish.before = async path => { if (path.includes('claude') && refused++ < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }
    expect(await outputTokens()).toBe(1)
    expect(refused).toBeGreaterThan(3)
  })

  it.each([['disk', 'ENOSPC'], ['quota', 'EDQUOT']])('saves nothing when a full %s cuts the copy short, so the next run finishes it', async (_, code) => {
    await writeClaudeSession('a', 50)
    await writeClaudeSession('kept', 1, 'https://github.com/o/r/pull/1')
    await outputTokens()
    await unlink(claudeFile('kept'))
    runVersion('other')
    // Both attempts to copy fail. There is room again for the small save after them.
    let refused = 0
    publish.before = async path => { if (path.includes('claude') && refused++ < 2) throw Object.assign(new Error('full'), { code }) }
    expect(await outputTokens()).toBe(50)
    expect(refused).toBe(2)
    expect(await outputTokens()).toBe(51)
  })

  it('starts from the copy where hard links are refused', async () => {
    await writeClaudeSession('kept', 1, 'https://github.com/o/r/pull/1')
    await outputTokens()
    await unlink(claudeFile('kept'))
    publish.links = false
    runVersion('other')
    expect(await outputTokens()).toBe(1)
  })
})

describe('versions out of use', () => {
  let other: string

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await writeClaudeSession('a', 50)
    await writeClaudeSession('kept', 1, 'https://github.com/o/r/pull/1')
    await outputTokens()
    runVersion('other')
    await writeClaudeSession('gone', 7)
    await outputTokens()
    other = sessionCacheDir()
    await unlink(claudeFile('gone'))
    await unlink(claudeFile('kept'))
    runVersion('current')
  })

  afterEach(() => { vi.useRealTimers() })

  it('never lose their own data to that of a version used since', async () => {
    expect(await outputTokens()).toBe(51)
    expect(await savedSessions()).toEqual([claudeFile('a'), claudeFile('kept')])
  })

  it('are deleted once this one ran on 14 days without them, and what may be the last copy is kept', async () => {
    await outputTokens()
    await runForDays(13)
    expect(existsSync(other)).toBe(true)
    await runForDays(1)
    expect(existsSync(other)).toBe(false)
    expect(existsSync(sessionCacheDir())).toBe(true)
    expect(await rescuedSessions()).toEqual([claudeFile('gone'), claudeFile('kept')])
  })

  it('are not those of a break, nor those that run without saving anything', async () => {
    await outputTokens()
    const own = sessionCacheDir()
    for (let month = 0; month < 3; month++) {
      vi.setSystemTime(Date.now() + 30 * DAY)
      await runForDays(8)
      runVersion('other')
      await runForDays(8)
      runVersion('current')
    }
    expect(existsSync(other)).toBe(true)
    expect(existsSync(own)).toBe(true)
  })

  it('leave their copy of a session that was cut shorter since, whatever this one holds', async () => {
    runVersion('other')
    await writeClaudeSession('a', 5000)
    await outputTokens()
    await writeClaudeSession('a', 5)
    runVersion('current')
    await outputTokens()
    await runForDays(14)
    expect(await rescuedSessions()).toContain(claudeFile('a'))
  })

  it('keep the history of a tool that prunes its own, even where its file is still there', async () => {
    runVersion('other')
    const cache = await readCacheOnDisk()
    cache.providers['claude']!.files[claudeFile('a')]!.durable = true
    await writeCacheOnDisk(cache)
    runVersion('current')
    await outputTokens()
    await runForDays(14)
    expect(await rescuedSessions()).toContain(claudeFile('a'))
  })

  it('stay when what they hold cannot be read or kept, and are tried again the next day', async () => {
    await outputTokens()
    await mkdir(dirname(rescueRoot(cacheDir)), { recursive: true })
    await writeFile(rescueRoot(cacheDir), '')
    await runForDays(14)
    expect(existsSync(other)).toBe(true)
    await unlink(rescueRoot(cacheDir))

    const index = join(other, JSON.parse(await readFile(join(other, 'envelope.json'), 'utf-8')).providers.claude.index)
    const text = await readFile(index)
    await writeFile(index, 'damaged')
    await runForDays(1)
    expect(existsSync(other)).toBe(true)

    await writeFile(index, text)
    await cleanupOrphanedTempFiles()
    expect(existsSync(other)).toBe(true)
    await runForDays(1)
    expect(existsSync(other)).toBe(false)
  })

  it('of another layout are left alone', async () => {
    const layout = join(cacheDir, 'session-cache.v11-00000000')
    await mkdir(layout)
    await writeFile(join(layout, 'envelope.json'), '{}')
    await outputTokens()
    await runForDays(14)
    expect(existsSync(layout)).toBe(true)
  })
})
