import { existsSync } from 'fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { rescueRoot } from '../src/history-rescue.js'
import { clearSessionCache, filesParsedFromSourceCount, hasPendingShardPublish, isCompleteSessionSnapshotAvailable, parseAllSessions, setShardPublishCoalescing } from '../src/parser.js'
import type { ParsedProviderCall } from '../src/providers/types.js'
import { clearLoadCacheMemo, sessionCacheDir } from '../src/session-cache.js'
import { publishedMembers, publishedPieces, readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'
import { replaceSource } from './helpers/replace-source.js'
import { setHome } from './setup/home.js'

const test = vi.hoisted(() => ({
  /// A second tool, read after Claude: how many answers each of its files holds.
  other: new Map<string, number>(),
  /// The program ends as soon as it makes the report of the sessions, as it does when it is out of memory.
  endsInReport: false,
  failedSaves: 0,
  coworkFails: false,
  whileReading: undefined as (() => Promise<void>) | undefined,
  whileSaving: undefined as (() => Promise<void>) | undefined,
}))

vi.mock('../src/classifier.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/classifier.js')>()
  return {
    ...actual,
    classifyTurn(...args: Parameters<typeof actual.classifyTurn>) {
      if (test.endsInReport && !args[0].sessionId.startsWith('cowork')) throw new Error('out of memory')
      return actual.classifyTurn(...args)
    },
  }
})

vi.mock('../src/session-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/session-cache.js')>()
  return {
    ...actual,
    async saveCache(...args: Parameters<typeof actual.saveCache>) {
      if (test.failedSaves > 0) { test.failedSaves--; throw new Error('disk full') }
      await test.whileSaving?.()
      return actual.saveCache(...args)
    },
  }
})

vi.mock('../src/providers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/index.js')>()
  return {
    ...actual,
    async discoverAllSessionsWithFailures(filter?: string) {
      const found = await actual.discoverAllSessionsWithFailures(filter)
      await test.whileReading?.()
      return { ...found, sources: [...found.sources, ...[...test.other.keys()].map(path => ({ path, project: 'p', provider: 'other' }))] }
    },
    async getProvider(name: string) {
      if (name === 'claude' && test.coworkFails) throw Object.assign(new Error('not allowed'), { code: 'EACCES' })
      if (name !== 'other') return actual.getProvider(name)
      return {
        name: 'other',
        displayName: 'Other',
        modelDisplayName: (model: string) => model,
        toolDisplayName: (tool: string) => tool,
        async discoverSessions() { return [] },
        createSessionParser: ({ path }: { path: string }) => ({
          async *parse(): AsyncGenerator<ParsedProviderCall> {
            for (let i = 0; i < test.other.get(path)!; i++) {
              yield {
                provider: 'other', model: 'gpt-5', inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
                costUSD: 0.01, tools: [], bashCommands: [], timestamp: `2026-07-18T13:0${i}:00.000Z`, speed: 'standard', deduplicationKey: `${path}-${i}`, userMessage: 'p', sessionId: path,
              } as ParsedProviderCall
            }
          },
        }),
      }
    },
  }
})

let home: string
let cache: string

const answers = async (): Promise<number> =>
  (await parseAllSessions()).flatMap(project => project.sessions).reduce((sum, session) => sum + session.apiCalls, 0)

/// Read again from the start each time: a new file, and not one that has grown.
async function write(path: string, text: string): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true })
  await replaceSource(path, next => writeFile(next, text))
  return path
}

const writeSession = (name: string, count: number): Promise<string> =>
  write(join(home, '.claude', 'projects', '-work-app', `${name}.jsonl`), Array.from({ length: count }, (_, i) => [
    { type: 'user', sessionId: name, timestamp: `2026-07-18T12:0${i}:00.000Z`, message: { role: 'user', content: `ask ${i}` } },
    { type: 'assistant', sessionId: name, timestamp: `2026-07-18T12:0${i}:30.000Z`, message: { id: `${name}-${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ]).flat().map(line => JSON.stringify(line) + '\n').join(''))

const writeOther = async (name: string, count: number): Promise<string> => {
  const path = await write(join(home, name), String(count))
  test.other.set(path, count)
  return path
}

const writeCowork = (count: number): Promise<string> =>
  write(join(home, 'desktop', 'app', 'workspace', 'usage-ledger', '2026-07-18.ndjson'), Array.from({ length: count }, (_, i) => JSON.stringify({
    ts: Date.parse(`2026-07-18T14:0${i}:00.000Z`), surface: 'cowork', sessionId: `cowork-${i}`, isError: false,
    models: { 'claude-sonnet-4-5': { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, webSearchRequests: 0, cost: { usd: 0.01, basis: 'list' } } },
  }) + '\n').join(''))

/// As the next program starts: with nothing but what is on disk.
function startAgain(): void {
  clearSessionCache()
  clearLoadCacheMemo()
}

/// Claude was read with other settings than now, such as another folder, so all of it is read again.
async function changeSettings(): Promise<void> {
  const saved = await readCacheOnDisk()
  saved.providers['claude']!.envFingerprint = '0000000000000000'
  await writeCacheOnDisk(saved)
}

/// What is saved comes from an earlier version that read Claude in another way.
async function update(): Promise<void> {
  await changeSettings()
  await rename(sessionCacheDir(), join(cache, 'session-cache.v10'))
}

const answersSaved = async (tool: string, path: string): Promise<number | undefined> =>
  (await publishedMembers(tool))[path]?.turns.flatMap(turn => turn.calls).length

async function safetyCopies(): Promise<string[]> {
  const dir = join(rescueRoot(cache), 'entries')
  if (!existsSync(dir)) return []
  const texts = await Promise.all((await readdir(dir)).map(name => readFile(join(dir, name), 'utf-8')))
  return texts.flatMap(text => text.split('\n').filter(Boolean).map(line => (JSON.parse(line) as { path: string }).path))
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cb-catch-up-home-'))
  cache = await mkdtemp(join(tmpdir(), 'cb-catch-up-cache-'))
  setHome(home)
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(home, 'desktop'))
  Object.assign(test, { other: new Map(), endsInReport: false, failedSaves: 0, coworkFails: false, whileReading: undefined, whileSaving: undefined })
  startAgain()
})

afterEach(async () => {
  setShardPublishCoalescing(false)
  startAgain()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
  await rm(cache, { recursive: true, force: true })
})

describe('catching up with sessions that have to be read again', () => {
  const writeAll = async (count: number): Promise<void> => {
    for (const name of ['a', 'b', 'c']) await writeSession(name, count)
    await writeCowork(count)
  }

  it.each(['first', 'new files', 'an update'])('saves what it read before it makes the report: %s', async kind => {
    if (kind !== 'first') {
      await writeAll(2)
      expect(await answers()).toBe(8)
      if (kind === 'an update') await update()
    }
    await writeAll(3)

    startAgain()
    test.endsInReport = true
    await expect(parseAllSessions()).rejects.toThrow('out of memory')

    startAgain()
    test.endsInReport = false
    const read = filesParsedFromSourceCount()
    expect(await answers()).toBe(12)
    expect(filesParsedFromSourceCount() - read).toBe(0)
  })

  it('in the reader behind the apps, saves both parts of one run or holds both back', async () => {
    const claude = await writeSession('a', 1), other = await writeOther('other', 1)
    expect(await answers()).toBe(2)
    const grow = async (count: number): Promise<number> => {
      await writeSession('a', count)
      await writeOther('other', count)
      clearSessionCache()
      return answers()
    }

    setShardPublishCoalescing(true)
    expect(await grow(2)).toBe(4)
    expect(hasPendingShardPublish()).toBe(false)
    expect([await answersSaved('claude', claude), await answersSaved('other', other)]).toEqual([2, 2])

    expect(await grow(3)).toBe(6)
    expect(hasPendingShardPublish()).toBe(true)
    expect([await answersSaved('claude', claude), await answersSaved('other', other)]).toEqual([2, 2])
  })
})

describe('the early save takes nothing from the rest', () => {
  it('a Cowork file that lost answers before a change of settings keeps its safety copy', async () => {
    await writeSession('a', 1)
    const cowork = await writeCowork(3)
    expect(await answers()).toBe(4)
    await changeSettings()
    await writeSession('a', 2)
    await writeCowork(1)

    startAgain()
    expect(await answers()).toBe(3)
    expect(await safetyCopies()).toEqual([cowork])
  })

  it('Cowork files that can\'t be read take no session with them', async () => {
    await writeSession('a', 1)
    await writeCowork(1)
    test.coworkFails = true
    expect(await answers()).toBe(1)
  })

  it('after a change of settings, a file older than the days asked for is not taken as read', async () => {
    await writeSession('a', 1)
    const cowork = await writeCowork(3)
    await utimes(cowork, new Date('2026-07-10'), new Date('2026-07-10'))
    expect(await answers()).toBe(4)
    await changeSettings()
    startAgain()
    test.endsInReport = true
    await expect(parseAllSessions({ start: new Date('2026-07-15'), end: new Date('2026-07-20') })).rejects.toThrow('out of memory')

    startAgain()
    test.endsInReport = false
    expect(await isCompleteSessionSnapshotAvailable({ start: new Date('2026-07-01'), end: new Date('2026-07-20') })).toBe(false)
    expect(await answers()).toBe(4)
  })

  it('a session of another tool whose saved day can\'t be read keeps its safety copy', async () => {
    await writeSession('a', 1)
    const other = await writeOther('one', 3), broken = await writeOther('two', 1)
    expect(await answers()).toBe(5)
    const piece = join(sessionCacheDir(), Object.values(await publishedPieces('other'))[0]!)
    const day = JSON.parse(await readFile(piece, 'utf-8')) as Record<string, { turns: unknown }>
    const text = JSON.stringify(day[broken])
    await writeFile(piece, (await readFile(piece, 'utf-8')).replace(text, text.replace('"turns":[', '"turns":{').replace(/\]([^\]]*)$/, '}$1')))
    await writeSession('a', 2)
    await writeOther('one', 1)

    startAgain()
    expect(await answers()).toBe(4)
    expect(await safetyCopies()).toContain(other)
  })

  it.each(['whileReading', 'whileSaving'] as const)('what another process saved in the meantime is still there when this one ends: %s', async when => {
    await writeSession('a', 1)
    expect(await answers()).toBe(1)
    await writeSession('a', 2)
    startAgain()
    test[when] = async () => {
      test[when] = undefined
      const theirs = await readCacheOnDisk()
      theirs.providers['late'] = { envFingerprint: 'x', files: {} }
      await writeCacheOnDisk(theirs)
    }
    test.endsInReport = true
    await expect(parseAllSessions()).rejects.toThrow('out of memory')
    expect(Object.keys((await readCacheOnDisk()).providers).sort()).toEqual(['claude', 'late'])
  })

  it('an early save that fails costs nothing: the other tools are read, and the last save has it all', async () => {
    const claude = await writeSession('a', 1), other = await writeOther('other', 1)
    expect(await answers()).toBe(2)
    await writeSession('a', 2)
    await writeOther('other', 2)
    startAgain()
    test.failedSaves = 1
    expect(await answers()).toBe(4)
    expect([await answersSaved('claude', claude), await answersSaved('other', other)]).toEqual([2, 2])
  })
})
