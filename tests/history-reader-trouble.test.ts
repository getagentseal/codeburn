import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDateRange } from '../src/cli-date.js'
import { HistoryReader } from '../src/history-reader.js'
import { isSessionHydrationComplete, parseAllSessions } from '../src/parser.js'
import type { ProjectSummary } from '../src/types.js'

vi.mock('../src/parser.js', async original => ({ ...await original<typeof import('../src/parser.js')>(), parseAllSessions: vi.fn(), isSessionHydrationComplete: vi.fn() }))

const { range: today } = getDateRange('today'), { range: lifetime } = getDateRange('lifetime')

describe('a history that cannot be read', () => {
  let folder: string
  const before = process.env['CODEBURN_CACHE_DIR'], parse = vi.mocked(parseAllSessions), isComplete = vi.mocked(isSessionHydrationComplete)
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'trouble-'))
    process.env['CODEBURN_CACHE_DIR'] = folder
    parse.mockReset().mockResolvedValue([])
    isComplete.mockReset().mockReturnValue(true)
  })
  afterEach(async () => {
    if (before === undefined) delete process.env['CODEBURN_CACHE_DIR']
    else process.env['CODEBURN_CACHE_DIR'] = before
    await rm(folder, { recursive: true, force: true })
  })
  const open = (): HistoryReader => new HistoryReader(() => {}, () => true, true)

  it('gives the reason to whoever waits for older days, and still answers for the newest', async () => {
    parse.mockResolvedValueOnce([]).mockRejectedValue(new Error('the disk is full'))
    const reader = open(), older = reader.sessions(lifetime, 'all')!
    const reason = expect(older).rejects.toThrow('the disk is full')
    await reader.start()
    await reason
    expect(reader.state.hasFailed).toBe(true)
    await expect(reader.sessions(today, 'all')).resolves.toEqual([])
    reader.close()
  })

  it('shows nothing of Claude to someone who asks for another tool', async () => {
    const parent = { sessionId: 'parent', project: 'app', turns: [], mcpInventory: [], spawnPrSets: { agent: ['https://github.com/o/r/pull/1'] }, prLinks: ['https://github.com/o/r/pull/1'] }
    parse.mockResolvedValue([{ project: 'app', projectPath: '/w/app', sessions: [parent], totalCostUSD: 0, totalApiCalls: 0 } as unknown as ProjectSummary])
    const reader = open()
    await reader.start()
    expect((await reader.sessions(lifetime, 'claude')!)[0]!.subagentAnchors).toHaveLength(1)
    expect(await reader.sessions(lifetime, 'codex')).toEqual([])
    reader.close()
  })

  it('lets a question go when it is closed while it reads', async () => {
    let done = (_: ProjectSummary[]): void => {}
    parse.mockReturnValue(new Promise(resolve => { done = resolve }))
    const reader = open(), started = reader.start(), answer = expect(reader.sessions(lifetime, 'all')).rejects.toThrow('closed')
    await vi.waitFor(() => expect(parse).toHaveBeenCalledOnce())
    reader.close()
    await answer
    expect(reader.isReading).toBe(true)
    done([])
    await started
    expect(parse).toHaveBeenCalledOnce()
  })

  it('leaves nobody waiting when it is closed before anything was read', async () => {
    const reader = open(), answer = expect(reader.sessions(today, 'all')).rejects.toThrow('closed')
    reader.close()
    await reader.start()
    await answer
    expect(parse).not.toHaveBeenCalled()
  })

  it('is not complete from a failed reading until one ends well, and lets everybody wait for that', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const later = (): void => { vi.setSystemTime(Date.now() + 6000) }, reader = new HistoryReader(() => {}, () => false, true)
      await reader.start()
      expect(reader.isComplete).toBe(true)
      later()
      parse.mockRejectedValueOnce(new Error('the disk is full'))
      reader.lookAgain()
      await vi.waitFor(() => expect(reader.isReading).toBe(false))
      expect(reader.isComplete).toBe(false)

      later()
      let done = (_: ProjectSummary[]): void => {}, waiting = 2
      parse.mockReturnValueOnce(new Promise(resolve => { done = resolve }))
      const both = [reader.catchUp(), reader.catchUp()].map(caughtUp => caughtUp.then(() => { waiting-- }))
      await vi.waitFor(() => expect(reader.isReading).toBe(true))
      expect([waiting, reader.isComplete]).toEqual([2, false])
      done([])
      await Promise.all(both)
      expect(reader.isComplete).toBe(true)
      reader.close()
    } finally { vi.useRealTimers() }
  })

  it('lets nobody wait for news while what is held is recent, and never for two readings', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 5, 10, 12) })
    try {
      const reader = new HistoryReader(() => {}, () => false, true)
      await reader.start()
      const readings = parse.mock.calls.length
      let done = (_: ProjectSummary[]): void => {}
      parse.mockReturnValueOnce(new Promise(resolve => { done = resolve }))
      vi.setSystemTime(Date.now() + 4 * 60_000)
      reader.lookAgain()
      await reader.catchUp()
      expect(reader.isReading).toBe(true)

      vi.setSystemTime(Date.now() + 2 * 60_000)
      let isWaiting = true
      const caughtUp = reader.catchUp().then(() => { isWaiting = false })
      await new Promise(resolve => setImmediate(resolve))
      expect(isWaiting).toBe(true)
      done([])
      await caughtUp
      expect(parse).toHaveBeenCalledTimes(readings + 1)

      vi.setSystemTime(new Date(2026, 5, 11, 0, 1))
      await reader.catchUp()
      expect(parse).toHaveBeenCalledTimes(readings + 2)
      reader.close()
    } finally { vi.useRealTimers() }
  })

  it('says that something is missing when a tool could not be read, and looks again', async () => {
    isComplete.mockReturnValue(false)
    const reader = open()
    await reader.start()
    // Not for days that are still to come, so the page says that the figures may be old.
    expect(reader.hydration(today.start)).toEqual({ complete: false, deferredForFirstPaint: false })
    isComplete.mockReturnValue(true)
    const looked = parse.mock.calls.length
    vi.setSystemTime(Date.now() + 20_000)
    reader.lookAgain()
    await vi.waitFor(() => expect(reader.hydration(today.start).complete).toBe(true))
    expect(parse.mock.calls.length).toBe(looked + 1)
    vi.useRealTimers()
    reader.close()
  })
})
