import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { claudeConfigSourceId } from '../src/providers/claude.js'
import { fetchClaudeQuota } from '../src/quota/claude.js'
import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import { MAX_READING_AGE_MS } from '../src/quota/last-reading.js'
import type { QuotaProvider } from '../src/quota/types.js'

let cache: string

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'codeburn-last-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  cache = mkdtempSync(join(tmpdir(), 'codeburn-last-cache-'))
  process.env.CODEBURN_CACHE_DIR = cache
})

const T0 = new Date('2026-12-08T10:00:00Z')
const T1 = new Date('2026-12-08T12:00:00Z')

const live: QuotaProvider = {
  provider: 'codex', connection: 'connected', planLabel: 'Plus', footerLines: [], primary: null,
  details: [{ label: 'Weekly', percent: 0.42, resetsAt: '2026-12-10T00:00:00.000Z' }],
}
const down: QuotaProvider = {
  provider: 'codex', connection: 'transientFailure', planLabel: null, footerLines: [], primary: null, details: [],
}

describe('last quota reading', () => {
  it('shows the stored reading, marked as of its time, when the live one fails', async () => {
    await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => live }], remember: true, now: () => T0 })
    const report = await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => down }], remember: true, now: () => T1 })
    const row = report.providers[0]!
    expect(row).toMatchObject({ available: false, windows: [], error: 'Temporarily unavailable.' })
    expect(row.lastReading).toEqual({
      at: T0.toISOString(), plan: 'Plus',
      windows: [{ label: 'Weekly', usedPct: 42, resetsAt: '2026-12-10T00:00:00.000Z' }],
    })
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).toContain('Codex (Plus)')
    expect(table).toContain('Not live: Codex could not be reached just now.')
    expect(table).toContain(`As of ${T0.toLocaleString()} (2 h ago):`)
    expect(table).toMatch(/Weekly\s+│\s+42%/)
  })

  it('says a window has reset instead of showing its old percentage', async () => {
    await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => live }], remember: true, now: () => T0 })
    const report = await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => down }], remember: true })
    const later = new Date('2026-12-11T00:00:00Z')
    const table = renderQuotaTable(report, { color: false, now: later })
    expect(table).toContain('Has reset since this reading')
    expect(table).not.toContain('42%')
  })

  it('does not attach a stored reading to a live row or keep one without remember', async () => {
    await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => live }], now: () => T0 })
    expect(() => readFileSync(join(cache, 'quota-last-readings.json'))).toThrow()
    const report = await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => live }], remember: true, now: () => T0 })
    expect(report.providers[0]!.lastReading).toBeUndefined()
  })

  it('keeps only figures, window names, plan, reset times and the label', async () => {
    const token = 'sk-ant-oat01-NOT-A-REAL-TOKEN'
    const credential = JSON.stringify({ claudeAiOauth: { accessToken: token, rateLimitTier: 'max_5x', subscriptionType: 'max' } })
    const usage = {
      five_hour: { utilization: 12, resets_at: '2026-12-08T15:00:00Z' },
      seven_day: { utilization: 34, resets_at: '2026-12-12T00:00:00Z' },
      account: { uuid: '11111111-2222-3333-4444-555555555555', email_address: 'person@example.com' },
    }
    const configDir = join(process.env.HOME!, '.claude')
    const read = async () => (await fetchClaudeQuota({
      configDir,
      allowKeychain: false,
      wslCredentialPaths: () => [],
      readFile: async () => credential,
      fetch: (async () => new Response(JSON.stringify(usage), { status: 200 })) as unknown as typeof fetch,
    })).quota
    await collectQuota({ readers: [{ id: 'claude', name: 'Claude', read }], remember: true, now: () => T0 })
    const text = readFileSync(join(cache, 'quota-last-readings.json'), 'utf8')
    for (const forbidden of [token, 'person@example.com', '11111111-2222-3333-4444-555555555555', 'Bearer', 'accessToken']) {
      expect(text).not.toContain(forbidden)
    }
    expect(JSON.parse(text)).toEqual({ version: 1, readings: {
      [claudeConfigSourceId(configDir)]: {
        at: T0.toISOString(), plan: 'Max 5x',
        windows: [
          { label: '5-hour', usedPct: 12, resetsAt: '2026-12-08T15:00:00.000Z' },
          { label: 'Weekly', usedPct: 34, resetsAt: '2026-12-12T00:00:00.000Z' },
        ],
      },
    } })
  })
})

describe('how long a stored reading is shown', () => {
  const signedOut: QuotaProvider = { ...down, connection: 'disconnected' }
  const codex = (quota: QuotaProvider) => [{ id: 'codex' as const, name: 'Codex', read: async () => quota }]
  const store = () => JSON.parse(readFileSync(join(cache, 'quota-last-readings.json'), 'utf8')).readings

  it('is dropped once the tool reports no login', async () => {
    await collectQuota({ readers: codex(live), remember: true, now: () => T0 })
    const report = await collectQuota({ readers: codex(signedOut), remember: true, now: () => T1 })
    expect(report.providers[0]!.state).toBe('noLogin')
    expect(report.providers[0]!.lastReading).toBeUndefined()
    expect(store().codex).toBeUndefined()
    const later = await collectQuota({ readers: codex(down), remember: true, now: () => T1 })
    expect(later.providers[0]!.lastReading).toBeUndefined()
  })

  it('is shown up to the maximum age and not after it', async () => {
    await collectQuota({ readers: codex(live), remember: true, now: () => T0 })
    const at = (ms: number) => new Date(T0.getTime() + ms)
    const within = await collectQuota({ readers: codex(down), remember: true, now: () => at(MAX_READING_AGE_MS) })
    expect(within.providers[0]!.lastReading?.at).toBe(T0.toISOString())
    const past = await collectQuota({ readers: codex(down), remember: true, now: () => at(MAX_READING_AGE_MS + 60_000) })
    expect(past.providers[0]!.lastReading).toBeUndefined()
    expect(renderQuotaTable(past, { color: false, now: at(MAX_READING_AGE_MS + 60_000) })).not.toContain('42%')
  })
})
