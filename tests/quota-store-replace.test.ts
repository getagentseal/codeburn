import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const renames = vi.hoisted(() => ({ refuse: 0, calls: 0 }))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      renames.calls++
      if (renames.refuse > 0) {
        renames.refuse--
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return actual.rename(from, to)
    },
  }
})

import { saveLastReadings } from '../src/quota/last-reading.js'

let cache: string
const reading = { codex: { at: '2026-12-01T00:00:00.000Z', windows: [{ label: '5-hour', usedPct: 30 }] } }

beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), 'codeburn-store-replace-'))
  process.env.CODEBURN_CACHE_DIR = cache
  renames.refuse = 0
  renames.calls = 0
})

describe('replacing the readings store', () => {
  it.runIf(process.platform === 'win32')('tries again when Windows refuses the rename because another run holds the store', async () => {
    renames.refuse = 2
    await saveLastReadings(reading)
    expect(renames.calls).toBe(3)
    expect(JSON.parse(readFileSync(join(cache, 'quota-last-readings.json'), 'utf8')).readings).toEqual(reading)
    expect(readdirSync(cache)).toEqual(['quota-last-readings.json'])
  })

  it('leaves no temporary file when the store cannot be replaced', async () => {
    mkdirSync(join(cache, 'quota-last-readings.json'))
    await expect(saveLastReadings(reading)).rejects.toThrow()
    expect(readdirSync(cache)).toEqual(['quota-last-readings.json'])
  })
})
