import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

const linkCalls = vi.hoisted(() => ({ n: 0 }))

vi.mock('fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof import('fs/promises')>()
  return {
    ...mod,
    link: vi.fn(async (from: string, to: string) => {
      if (++linkCalls.n > 5) throw Object.assign(new Error('retry bound exceeded'), { code: 'EACCES' })
      return mod.link(from, to)
    }),
  }
})

const { DAILY_CACHE_VERSION, currentTzKey, dailyCachePath, loadDailyCache } = await import('../src/daily-cache.js')

let dir: string
let prevDir: string | undefined

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'daily-cache-symlink-'))
  prevDir = process.env['CODEBURN_CACHE_DIR']
  process.env['CODEBURN_CACHE_DIR'] = dir
  linkCalls.n = 0
})

afterEach(async () => {
  if (prevDir === undefined) delete process.env['CODEBURN_CACHE_DIR']
  else process.env['CODEBURN_CACHE_DIR'] = prevDir
  await rm(dir, { recursive: true, force: true })
})

describe('daily cache adoption', () => {
  it('returns the adopted cache when the canonical name is a dangling symlink', async () => {
    const day = {
      date: '2026-01-05', cost: 1, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: 1, outputTokens: 1,
      cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
    }
    await writeFile(join(dir, 'daily-cache.json'), JSON.stringify({
      version: DAILY_CACHE_VERSION - 1, savingsConfigHash: '', tzKey: currentTzKey(), lastComputedDate: '2026-01-05', days: [day],
    }))
    try {
      await symlink(join(dir, 'missing-target.json'), dailyCachePath())
    } catch {
      return
    }
    const cache = await loadDailyCache()
    expect(linkCalls.n).toBeLessThanOrEqual(2)
    expect(cache.days.map(d => d.date)).toEqual(['2026-01-05'])
  }, 10_000)
})
