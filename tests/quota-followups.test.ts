import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import * as accounts from '../src/quota/accounts.js'
import { renameClaudeAccount } from '../src/quota/accounts.js'
import { collectQuota, renderQuotaTable, toCommandProvider, type ProviderReader } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

let home: string
let mainDir: string

const T0 = new Date('2026-12-08T10:00:00Z')
const T1 = new Date('2026-12-08T12:00:00Z')
const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const A = createHash('sha256').update(UUID_A).digest('hex').slice(0, 12)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-followups-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CODEBURN_CACHE_DIR = mkdtempSync(join(tmpdir(), 'codeburn-followups-cache-'))
  mainDir = join(home, '.claude')
  mkdirSync(mainDir, { recursive: true })
})

function signIn(dir: string, accountUuid: string): void {
  writeFileSync(dir === mainDir ? join(home, '.claude.json') : join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid } }))
}

function identityLabel(hash: string, label: string): void {
  mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
  writeFileSync(join(home, '.config', 'codeburn', 'identity-log.v1.json'), JSON.stringify({
    version: 1, labels: { [hash]: label },
    entries: [{ accountHash: hash, label: '', observedAt: T0.toISOString(), configDir: mainDir }],
  }))
}

const live = (percent: number): QuotaProvider => ({
  provider: 'claude', connection: 'connected', planLabel: 'Pro', footerLines: [], primary: null,
  details: [{ label: 'Weekly', percent, resetsAt: null }],
})
const failing: QuotaProvider = { provider: 'claude', connection: 'transientFailure', primary: null, details: [], planLabel: null, footerLines: [] }

function run(read: ProviderReader, now: Date, extra: Partial<Parameters<typeof collectQuota>[0]> = {}) {
  return collectQuota({
    readers: [{ id: 'claude', name: 'Claude', read }],
    claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => now, ...extra,
  })
}

describe('quota follow-ups', () => {
  it('1. a typed label beats the identity label, which beats the default and a folder label', async () => {
    identityLabel(A, 'From identity')
    signIn(mainDir, UUID_A)
    await run(async () => live(0.4), T0)
    signIn(mainDir, UUID_B)
    expect((await run(async () => live(0.5), T1)).claudeAccounts?.[0]?.label).toBe('From identity')
    await renameClaudeAccount(A, 'Typed')
    expect((await run(async () => live(0.5), T1)).claudeAccounts?.[0]?.label).toBe('Typed')

    const work = join(home, '.claude-work')
    mkdirSync(work)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    signIn(work, UUID_A)
    const report = await run(async () => live(0.5), T1, { claudeProfileReader: async () => live(0.4) })
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).toContain('Claude · Typed (Pro)')
    expect(table).not.toContain('claude-work')
  })

  it('2. a reading kept for a folder whose account is unknown says so', async () => {
    await run(async () => live(0.4), T0)
    const row = (await run(async () => failing, T1)).providers[0]!
    expect(row.lastReading).toBeDefined()
    expect(row.message).toContain('CodeBurn cannot tell which Claude account is signed in here')
  })

  it('3. an unreadable settings file does not show the live account twice', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => live(0.4), T0)
    writeFileSync(join(home, '.claude.json'), '{ not json')
    const report = await run(async () => live(0.4), T1)
    expect(report.claudeAccounts).toBeUndefined()
    expect(report.providers[0]!.notes?.[0]).toContain('CodeBurn cannot tell which Claude account this is')
  })

  it('4. the access-denied step names no platform', () => {
    const row = toCommandProvider('cursor', 'Cursor', { provider: 'cursor', connection: 'accessDenied', primary: null, details: [], planLabel: null, footerLines: [] })
    expect(row.message).toBe('CodeBurn was not allowed to read the Cursor login. Run this again and allow access when your system asks.')
  })

  it('5. a refused API key asks to check the key, not to sign in', () => {
    const row = toCommandProvider('zai', 'Z.ai', { provider: 'zai', connection: 'terminalFailure', primary: null, details: [], planLabel: null, footerLines: ['Z.ai rejected this API key.'] })
    expect(row.message).toBe('Z.ai rejected this API key. Check the Z.ai API key CodeBurn reads, then run this again.')
  })

  it('6. the account list prints folder paths cleaned', async () => {
    const odd = join(home, 'odd\x1b[31mred\x07│name')
    // Windows cannot hold a folder with control characters in its name; the listing never needs it to exist.
    if (process.platform !== 'win32') mkdirSync(odd)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, odd].join(delimiter)
    const listing = await (accounts as Record<string, unknown> & { claudeAccountsListing: () => Promise<string> }).claudeAccountsListing()
    expect(listing).toContain(join(home, 'oddred name'))
    expect(listing).not.toMatch(/[\x1b\x07│]/)
  })
})
