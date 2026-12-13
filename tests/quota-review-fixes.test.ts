import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { claudeAccounts, removeClaudeAccount, renameClaudeAccount } from '../src/quota/accounts.js'
import * as quota from '../src/quota/index.js'
import { collectQuota, renderQuotaTable, toCommandProvider, type ProviderReader } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

let home: string
let cache: string
let mainDir: string

const T0 = new Date('2026-12-08T10:00:00Z')
const T1 = new Date('2026-12-08T12:00:00Z')
const ORG = 'cccccccc-3333-4333-8333-333333333333'
const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const hash = (uuid: string) => createHash('sha256').update(uuid).digest('hex').slice(0, 12)
const A = hash(UUID_A)
const B = hash(UUID_B)
const storeFile = () => join(cache, 'quota-last-readings.json')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-review-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  cache = join(mkdtempSync(join(tmpdir(), 'codeburn-review-cache-')), 'fresh')
  process.env.CODEBURN_CACHE_DIR = cache
  mainDir = join(home, '.claude')
  mkdirSync(mainDir, { recursive: true })
})

function signIn(dir: string, accountUuid: string, organizationUuid?: string): void {
  writeFileSync(dir === mainDir ? join(home, '.claude.json') : join(dir, '.claude.json'),
    JSON.stringify({ oauthAccount: { accountUuid, ...(organizationUuid ? { organizationUuid } : {}) } }))
}

function connected(plan: string, percent: number): QuotaProvider {
  return {
    provider: 'claude', connection: 'connected', planLabel: plan, footerLines: [], primary: null,
    details: [{ label: 'Weekly', percent, resetsAt: null }],
  }
}
const failing: QuotaProvider = { provider: 'claude', connection: 'transientFailure', primary: null, details: [], planLabel: null, footerLines: [] }

function run(read: ProviderReader, now: Date) {
  return collectQuota({
    readers: [{ id: 'claude', name: 'Claude', read }],
    claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => now,
  })
}

describe('1. the signed-in account comes from Claude\'s settings file, even when the read fails', () => {
  it('never shows the previous account\'s figure as the signed-in one', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    const report = await run(async () => failing, T1)
    expect(report.providers[0]!.lastReading).toBeUndefined()
    expect(report.providers[0]!.account?.id).toBe(B)
    expect(report.claudeAccounts?.map(a => [a.id, a.state])).toEqual([[A, 'otherAccountSignedIn']])
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).toContain(`Claude · account ${B.slice(0, 4)}`)
    expect(table).toContain('Another account is signed in on this machine now.')
  })

  it('claims nothing about who is signed in when the settings file names no account', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    rmSync(join(home, '.claude.json'))
    const report = await run(async () => failing, T1)
    expect(report.providers[0]!.lastReading).toBeUndefined()
    expect(report.claudeAccounts?.map(a => a.state)).toEqual(['signedInAccountUnknown'])
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).toContain('Not live: CodeBurn cannot tell which account is signed in')
    expect(table).not.toContain('Another account is signed in')
  })
})

describe('2. no folder name or label in the store', () => {
  it('keys a folder without an account by its source id and stores no label', async () => {
    const odd = join(home, 'pat@example.com')
    mkdirSync(odd)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, odd].join(delimiter)
    await collectQuota({
      readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Pro', 0.4) }],
      claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => T0,
      claudeProfileReader: async () => connected('Max 5x', 0.8),
    })
    const text = readFileSync(storeFile(), 'utf8')
    expect(text).not.toContain('pat@example.com')
    expect(text).not.toContain(home)
    const readings = Object.entries(JSON.parse(text).readings) as [string, Record<string, unknown>][]
    expect(readings.length).toBeGreaterThan(0)
    expect(readings.every(([key, reading]) => key.startsWith('claude-config:') && !('label' in reading))).toBe(true)
  })
})

describe('3. per-folder reads only in a terminal', () => {
  it('reads every folder for a terminal table, and only the first folder otherwise', () => {
    const options = (quota as Record<string, unknown>).quotaCommandOptions as (o: { json: boolean; claudeProfiles?: boolean; tty: boolean }) => { claudeProfileDetail?: string }
    expect(options({ json: false, tty: true }).claudeProfileDetail).toBe('full')
    expect(options({ json: false, tty: false }).claudeProfileDetail).toBe('list')
    expect(options({ json: true, tty: true }).claudeProfileDetail).toBe('list')
    expect(options({ json: true, claudeProfiles: true, tty: false }).claudeProfileDetail).toBe('full')
  })
})

describe('4. a damaged or newer store never breaks the command', () => {
  const down: ProviderReader = async () => ({ provider: 'codex', connection: 'transientFailure', primary: null, details: [], planLabel: null, footerLines: [] })

  it('drops entries that do not fit', async () => {
    mkdirSync(cache, { recursive: true })
    writeFileSync(storeFile(), JSON.stringify({ codex: { at: T0.toISOString(), windows: 5 }, version: 1, readings: { codex: { at: 'never', windows: 5 } } }))
    const report = await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: down }], remember: true, now: () => T1 })
    expect(report.providers[0]!.lastReading).toBeUndefined()
    expect(() => renderQuotaTable(report, { color: false })).not.toThrow()
  })

  it('leaves a store from a newer version alone', async () => {
    mkdirSync(cache, { recursive: true })
    const newer = JSON.stringify({ version: 99, readings: { codex: { at: T0.toISOString(), windows: [] } } })
    writeFileSync(storeFile(), newer)
    await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => ({ ...connected('Plus', 0.5), provider: 'codex' }) }], remember: true, now: () => T1 })
    expect(readFileSync(storeFile(), 'utf8')).toBe(newer)
  })
})

describe('5. markers that share their first characters', () => {
  it('labels with the shortest unique prefix and explains an ambiguous one', async () => {
    signIn(mainDir, UUID_A, ORG)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B, ORG)
    const report = await run(async () => connected('Pro', 0.5), T1)
    const old = report.claudeAccounts![0]!.id
    const now = report.providers[0]!.account!.id
    const unique = [...old].findIndex((c, i) => c !== now[i]) + 1
    expect(unique).toBeGreaterThan(4)
    expect(report.claudeAccounts![0]!.label).toBe(`account ${old.slice(0, unique)}`)
    expect(report.providers[0]!.account!.label).toBe(`account ${now.slice(0, unique)}`)
    await expect(removeClaudeAccount(old.slice(0, 6))).rejects.toThrow(/fits more than one remembered account/)
    await expect(removeClaudeAccount('nothing-like-this')).rejects.toThrow(/No listed folder or remembered account matches "nothing-like-this". The choices are:/)
    await expect(renameClaudeAccount(old.slice(0, unique), 'Old')).resolves.toBe(old)
  })
})

describe('6. labels are made safe for a terminal', () => {
  it('strips escapes, control and table characters and caps the length, when set and when printed', async () => {
    const work = join(home, '.claude-work')
    mkdirSync(work)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    await renameClaudeAccount(work, '\x1b[31mRed\x1b[0m\nname │┌ ' + 'x'.repeat(60))
    const config = JSON.parse(readFileSync(join(home, '.config', 'codeburn', 'config.json'), 'utf8'))
    expect(config.claudeConfigLabels[work]).toBe(`Red name ${'x'.repeat(31)}`)
    config.claudeConfigLabels[work] = 'raw\x07\x1b]0;title\x07 label│'
    writeFileSync(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify(config))
    expect((await claudeAccounts()).find(source => source.path === work)!.label).toBe('raw label')
  })
})

describe('7. the store is private', () => {
  // Windows keeps no POSIX mode bits: the store is private there through the access list of the profile folder.
  it.skipIf(process.platform === 'win32')('writes the file 0600 inside the 0700 folder it creates', async () => {
    await collectQuota({ readers: [{ id: 'codex', name: 'Codex', read: async () => ({ ...connected('Plus', 0.5), provider: 'codex' }) }], remember: true, now: () => T0 })
    expect(statSync(storeFile()).mode & 0o777).toBe(0o600)
    expect(statSync(cache).mode & 0o777).toBe(0o700)
  })
})

describe('8. every message has a plain sentence and a step', () => {
  const row = (connection: QuotaProvider['connection'], footerLines: string[] = []) =>
    toCommandProvider('kimi', 'Kimi', { provider: 'kimi', connection, primary: null, details: [], planLabel: null, footerLines })

  it('unavailable, access denied and rejected', () => {
    expect(row('transientFailure').message).toBe('Kimi could not be reached just now. Wait a minute, then run this again.')
    expect(row('accessDenied').message).toBe('CodeBurn was not allowed to read the Kimi login. Run this again and allow access when your system asks.')
    expect(row('terminalFailure').message).toBe('Kimi turned the request down. Sign in to Kimi again, then run this again.')
    expect(row('terminalFailure', ['Kimi rejected the session. Sign in again, then click Retry.']).message)
      .toBe('Kimi rejected the session. Sign in again, then run this again.')
    expect(row('transientFailure').error).toBe('Temporarily unavailable.')
  })

  it('a connected tool with no windows keeps what it showed before', () => {
    const live = row('connected')
    expect(live.state).toBeUndefined()
    expect(renderQuotaTable({ providers: [live] }, { color: false })).toContain('Not connected')
  })

  it('a connected tool with no windows drops the capped reading kept from before', async () => {
    const copilot = (percents: number[]) => ({ id: 'copilot' as const, name: 'GitHub Copilot', read: async (): Promise<QuotaProvider> => ({
      provider: 'copilot', connection: 'connected', primary: null, planLabel: null, footerLines: [],
      details: percents.map(percent => ({ label: 'Premium requests', percent, resetsAt: null })),
    }) })
    await collectQuota({ readers: [copilot([0.3])], remember: true, now: () => T0 })
    const report = await collectQuota({ readers: [copilot([])], remember: true, now: () => T1 })
    expect(report.providers[0]).toMatchObject({ available: true, windows: [] })
    expect(report.providers[0]!.lastReading).toBeUndefined()
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).not.toContain('Not live')
    expect(table).not.toContain('30%')
    expect(JSON.parse(readFileSync(storeFile(), 'utf8')).readings.copilot).toBeUndefined()
  })
})

describe('10. a tool with simply no login is one short line and one footer', () => {
  const answer = (provider: QuotaProvider['provider'], connection: QuotaProvider['connection'], footerLines: string[] = []): ProviderReader =>
    async () => ({ provider, connection, primary: null, details: [], planLabel: null, footerLines })

  it('prints what origin/main printed for it, names it under the table, and keeps the full message in the JSON', async () => {
    const report = await collectQuota({ readers: [
      { id: 'codex', name: 'Codex', read: answer('codex', 'disconnected') },
      { id: 'gemini', name: 'Gemini', read: answer('gemini', 'disconnected') },
      { id: 'kimi', name: 'Kimi', read: answer('kimi', 'terminalFailure', ['Kimi rejected the session. Sign in again, then click Retry.']) },
    ] })
    const table = renderQuotaTable(report, { color: false })
    expect(table).toMatch(/│  Codex\s+│  Not connected\s+│/)
    expect(table).toMatch(/│  Gemini\s+│  Not connected\s+│/)
    expect(table).not.toContain('No Codex login found')
    expect(table).toContain('Kimi rejected the session.')
    expect(table.split('\n').at(-1)).toBe('No login found for Codex, Gemini. Run codeburn quota --format json to see where CodeBurn looked.')
    expect(report.providers[0]).toMatchObject({ state: 'noLogin', message: expect.stringContaining('No Codex login found') })
  })

  it('adds no footer when every tool has a login', () => {
    const table = renderQuotaTable({ providers: [{ id: 'codex', name: 'Codex', available: true, windows: [{ label: 'Weekly', usedPct: 5 }] }] }, { color: false })
    expect(table.split('\n').at(-1)).toMatch(/^└/)
  })
})

describe('9. small ones', () => {
  it('rewrites the store only when a figure changed or the reading is ten minutes old', async () => {
    signIn(mainDir, UUID_A)
    const at = () => JSON.parse(readFileSync(storeFile(), 'utf8')).readings[`claude-account:${A}`].at
    await run(async () => connected('Pro', 0.4), T0)
    await run(async () => connected('Pro', 0.4), new Date(T0.getTime() + 2 * 60_000))
    expect(at()).toBe(T0.toISOString())
    const changed = new Date(T0.getTime() + 4 * 60_000)
    await run(async () => connected('Pro', 0.5), changed)
    expect(at()).toBe(changed.toISOString())
    const later = new Date(changed.getTime() + 11 * 60_000)
    await run(async () => connected('Pro', 0.5), later)
    expect(at()).toBe(later.toISOString())
  })

  it('says why the default folder cannot be removed', async () => {
    await expect(removeClaudeAccount(mainDir)).rejects.toThrow(`No folders are listed, so CodeBurn reads ${mainDir} on its own. There is nothing to remove.`)
  })
})
