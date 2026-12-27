import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// The reader keeps the fetch it finds when it loads. An invented login's answer is the number in its token.
vi.hoisted(() => {
  globalThis.fetch = (async (_: string, init: { headers: Record<string, string> }) => new Response(JSON.stringify({
    seven_day: { utilization: Number(init.headers.Authorization!.split('-').at(-1)), resets_at: null },
  }))) as typeof fetch
})

import { recordClaudePlan } from '../src/claude-identity.js'
import { claudeConfigSourceId } from '../src/providers/claude.js'
import { addClaudeAccount, claudeAccounts, claudeAccountsReport, rememberedClaudeAccounts, removeClaudeAccount, renameClaudeAccount } from '../src/quota/accounts.js'
import { fetchClaudeQuota } from '../src/quota/claude.js'
import { collectQuota, hiddenAccountsNote, quotaCommandOptions, renderQuotaTable, type ProviderReader } from '../src/quota/index.js'
import { loadLastReadings, MAX_READING_AGE_MS } from '../src/quota/last-reading.js'
import type { ProviderName, QuotaProvider } from '../src/quota/types.js'
import { setWslHomes } from '../src/wsl.js'

let home: string
let cache: string
let mainDir: string

const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const marker = (uuid: string) => createHash('sha256').update(uuid).digest('hex').slice(0, 12)
const A = marker(UUID_A)
const B = marker(UUID_B)
const T0 = new Date('2026-12-08T10:00:00Z')
const T1 = new Date('2026-12-08T12:00:00Z')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-remembered-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  cache = mkdtempSync(join(tmpdir(), 'codeburn-remembered-cache-'))
  process.env.CODEBURN_CACHE_DIR = cache
  mainDir = join(home, '.claude')
  mkdirSync(mainDir, { recursive: true })
})

/** Claude's own settings file naming the account signed in to a folder. */
function signIn(dir: string, uuid: string): void {
  writeFileSync(dir === mainDir ? join(home, '.claude.json') : join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }))
}

function connected(plan: string, percent: number, resetsAt: string | null = null): QuotaProvider {
  return {
    provider: 'claude', connection: 'connected', planLabel: plan, footerLines: [], primary: null,
    details: [{ label: '5-hour', percent: percent / 2, resetsAt: null }, { label: 'Weekly', percent, resetsAt }],
  }
}

function run(read: ProviderReader, now: Date, extra: { id: ProviderName; name: string; read: ProviderReader }[] = []) {
  return collectQuota({
    readers: [{ id: 'claude', name: 'Claude', read }, ...extra],
    claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => now,
  })
}

describe('remembered Claude accounts', () => {
  it('two accounts seen one after the other in one folder give one live block and one "as of" block', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    const report = await run(async () => connected('Max 5x', 0.8), T1)

    expect(report.providers[0]!.account).toEqual({ id: B, label: `account ${B.slice(0, 4)}` })
    expect(report.claudeAccounts).toEqual([{
      id: A, label: `account ${A.slice(0, 4)}`, state: 'otherAccountSignedIn',
      lastReading: { at: T0.toISOString(), plan: 'Pro', windows: [{ label: '5-hour', usedPct: 20 }, { label: 'Weekly', usedPct: 40 }], folder: claudeConfigSourceId(mainDir) },
    }])
    const table = renderQuotaTable(report, { color: false, now: T1 })
    expect(table).toMatch(new RegExp(`Claude · account ${B.slice(0, 4)} \\(Max 5x\\)\\s+│\\s+5-hour`))
    expect(table).toMatch(/Weekly\s+│\s+80%/)
    expect(table).toContain(`Claude · account ${A.slice(0, 4)} (Pro)`)
    expect(table).toContain('Not live: Another account is signed in on this machine now.')
    expect(table).toContain(`As of ${T0.toLocaleString()} (2 h ago):`)
    expect(table).toMatch(/Weekly\s+│\s+40%/)
  })

  it('says a remembered window has reset instead of showing its old percentage', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4, '2026-12-08T11:00:00.000Z'), T0)
    signIn(mainDir, UUID_B)
    const table = renderQuotaTable(await run(async () => connected('Max 5x', 0.8), T1), { color: false, now: T1 })
    expect(table).toMatch(/Weekly\s+│\s+│\s+Has reset since this reading/)
    expect(table).not.toMatch(/Weekly\s+│\s+40%/)
  })

  it('files the reading under the account marker and keeps no identifier in the clear', async () => {
    const uuid = '11111111-2222-3333-4444-555555555555'
    const token = 'sk-ant-oat01-NOT-A-REAL-TOKEN'
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: uuid, emailAddress: 'person@example.com', displayName: 'Pat Person', organizationName: 'Example Org' },
    }))
    writeFileSync(join(mainDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionType: 'pro' } }), { mode: 0o600 })
    const usage = { seven_day: { utilization: 34, resets_at: '2026-12-12T00:00:00Z' } }
    // The production reader, minus the Keychain: fetch the usage, then record the plan.
    const read: ProviderReader = async () => {
      const quota = (await fetchClaudeQuota({
        configDir: mainDir, allowKeychain: false, wslCredentialPaths: () => [],
        fetch: (async () => new Response(JSON.stringify(usage), { status: 200 })) as unknown as typeof fetch,
      })).quota
      await recordClaudePlan(mainDir, quota.planLabel!)
      return quota
    }
    await run(read, T0)
    const text = readFileSync(join(cache, 'quota-last-readings.json'), 'utf8')
    for (const forbidden of [uuid, 'person@example.com', 'Pat Person', 'Example Org', token]) expect(text).not.toContain(forbidden)
    expect(Object.keys(JSON.parse(text).readings)).toEqual([`claude-account:${marker(uuid)}`])
  })

  it('shows one account seen through two folders once', async () => {
    const work = join(home, '.claude-work')
    mkdirSync(work)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    signIn(mainDir, UUID_A)
    signIn(work, UUID_A)
    const report = await collectQuota({
      readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Pro', 0.4) }],
      claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => T0,
      claudeProfileReader: async () => connected('Pro', 0.4),
    })
    expect(report.claudeAccounts).toBeUndefined()
    const table = renderQuotaTable(report, { color: false, now: T0 })
    expect(table.match(/Claude ·/g)).toHaveLength(1)
    expect(table.match(/Weekly/g)).toHaveLength(1)
  })

  it('shows the live reading when one account is signed in to two folders and the first folder fails', async () => {
    const work = join(home, '.claude-work')
    mkdirSync(work)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    signIn(mainDir, UUID_A)
    signIn(work, UUID_A)
    const failing: QuotaProvider = { provider: 'claude', connection: 'transientFailure', primary: null, details: [], planLabel: null, footerLines: [] }
    try {
      const report = await collectQuota({
        readers: [{ id: 'claude', name: 'Claude', read: async () => failing }],
        claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => T0,
        claudeProfileReader: async () => connected('Pro', 0.4),
      })
      const table = renderQuotaTable(report, { color: false, now: T0 })
      expect(table.match(/Claude ·/g)).toHaveLength(1)
      expect(table).toMatch(/Weekly\s+│\s+40%/)
      expect(table).not.toContain('could not be reached')
    } finally {
      delete process.env.CLAUDE_CONFIG_DIRS
    }
  })

  it('a run that reads only the first folder does not list an account signed in to another folder', async () => {
    const work = join(home, '.claude-work')
    mkdirSync(work)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    signIn(mainDir, UUID_A)
    signIn(work, UUID_B)
    try {
      await collectQuota({
        readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Pro', 0.4) }],
        claudeProfileDetail: 'full', claudeToday: async () => new Map(), remember: true, now: () => T0,
        claudeProfileReader: async () => connected('Max 5x', 0.8),
      })
      for (const options of [quotaCommandOptions({ json: true, tty: false }), quotaCommandOptions({ json: false, tty: false })]) {
        const report = await collectQuota({ ...options, readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Pro', 0.4) }], now: () => T1 })
        expect(report.claudeAccounts).toBeUndefined()
        const table = renderQuotaTable(report, { color: false, now: T1 })
        expect(table).not.toContain('cannot tell which account')
        expect(table).not.toContain('Max 5x')
      }
    } finally {
      delete process.env.CLAUDE_CONFIG_DIRS
    }
  })

  it('keeps the single-account output byte for byte', async () => {
    signIn(mainDir, UUID_A)
    const codex = { id: 'codex' as const, name: 'Codex', read: async (): Promise<QuotaProvider> => ({ ...connected('Plus', 0.5), provider: 'codex' }) }
    await run(async () => connected('Pro', 0.4), T0, [codex])
    const report = await run(async () => connected('Pro', 0.4), T1, [codex])
    expect(JSON.stringify(report)).toBe(JSON.stringify({
      providers: [
        { id: 'claude', name: 'Claude', available: true, plan: 'Pro', windows: [{ label: '5-hour', usedPct: 20 }, { label: 'Weekly', usedPct: 40 }] },
        { id: 'codex', name: 'Codex', available: true, plan: 'Plus', windows: [{ label: '5-hour', usedPct: 25 }, { label: 'Weekly', usedPct: 50 }] },
      ],
    }))
    expect(renderQuotaTable(report, { color: false })).toBe([
      '┌────────────────┬──────────┬────────┬──────────┐',
      '│  Provider      │  Window  │  Used  │  Resets  │',
      '├────────────────┼──────────┼────────┼──────────┤',
      '│  Claude (Pro)  │  5-hour  │   20%  │          │',
      '│                │  Weekly  │   40%  │          │',
      '│  Codex (Plus)  │  5-hour  │   25%  │          │',
      '│                │  Weekly  │   50%  │          │',
      '└────────────────┴──────────┴────────┴──────────┘',
    ].join('\n'))
  })

  it('lists, renames and removes remembered accounts; a removed one returns when seen live', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    await run(async () => connected('Max 5x', 0.8), T1)

    expect((await rememberedClaudeAccounts()).map(a => a.id).sort()).toEqual([A, B].sort())
    expect((await claudeAccounts()).map(s => s.path)).toEqual([mainDir])
    await renameClaudeAccount(A.slice(0, 6), 'Old job')
    expect(renderQuotaTable(await run(async () => connected('Max 5x', 0.8), T1), { color: false, now: T1 })).toContain('Claude · Old job (Pro)')

    await removeClaudeAccount(A.slice(0, 6))
    expect((await run(async () => connected('Max 5x', 0.8), T1)).claudeAccounts).toBeUndefined()

    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.3), T1)
    expect((await rememberedClaudeAccounts()).map(a => a.id).sort()).toEqual([A, B].sort())
  })
})

describe('the hidden-accounts note', () => {
  it('is wrapped like other long messages instead of widening the table', () => {
    const note = hiddenAccountsNote(2)
    const table = renderQuotaTable({ providers: [
      { id: 'claude', name: 'Claude', available: true, windows: [{ label: '5-hour', usedPct: 10 }], notes: [note] },
    ] }, { color: false })
    expect(table).not.toContain(note)
    expect(table).toContain('CodeBurn cannot tell which Claude account this is, so 2')
    expect(Math.max(...table.split('\n').map(line => line.length))).toBeLessThan(100)
  })

  it('leaves notes that origin/main prints on one line as they are', async () => {
    const live = (provider: QuotaProvider['provider'], label: string, extra: Partial<QuotaProvider>): QuotaProvider => ({
      provider, connection: 'connected', primary: { label, percent: 0.42, resetsAt: null }, details: [{ label, percent: 0.42, resetsAt: null }], planLabel: null, footerLines: [], ...extra,
    })
    // Same readers as the script that printed quota-main-live-notes.txt from origin/main (75a1e572) code.
    const report = await collectQuota({ readers: [
      { id: 'grokbot', name: 'Grok Bot', read: async () => live('grokbot', 'Weekly', { footerLines: ['Source: Cursor dashboard (the account the Cursor app is signed into)'] }) },
      { id: 'codex', name: 'Codex', read: async () => live('codex', '5-hour', { notes: ['Limit resets · 3 available · 2 usable now · latest banked reset granted 2d ago · next expires in 5d'] }) },
    ] })
    expect(renderQuotaTable(report, { color: false }) + '\n').toBe(readFileSync(new URL('./fixtures/quota-main-live-notes.txt', import.meta.url), 'utf8'))
  })
})

describe('remembered accounts by age', () => {
  it('lists an account last read within the maximum age and not one read before it', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    const within = await run(async () => connected('Max 5x', 0.8), new Date(T0.getTime() + MAX_READING_AGE_MS))
    expect(within.claudeAccounts?.map(account => account.id)).toEqual([A])
    const past = await run(async () => connected('Max 5x', 0.8), new Date(T0.getTime() + MAX_READING_AGE_MS + 60_000))
    expect(past.claudeAccounts).toBeUndefined()
  })
})

describe('a cache folder that cannot be written', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('still names each account and lists the remembered ones', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    signIn(work, UUID_B)
    process.env.CLAUDE_CONFIG_DIRS = [mainDir, work].join(delimiter)
    chmodSync(cache, 0o500)
    try {
      const report = await collectQuota({
        readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Max 5x', 0.8) }],
        claudeProfileDetail: 'full', claudeProfileReader: async () => connected('Max 5x', 0.2), claudeToday: async () => new Map(), remember: true, now: () => T1,
      })
      expect(report.claudeProfiles?.map(profile => profile.account?.id)).toEqual([B, B])
      expect(report.claudeAccounts?.map(account => account.id)).toEqual([A])
    } finally {
      chmodSync(cache, 0o700)
      delete process.env.CLAUDE_CONFIG_DIRS
    }
  })
})

describe('claude-accounts list --format json', () => {
  it('lists the folders and only the accounts no folder is signed in to, with ids rename takes', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    await run(async () => connected('Max 5x', 0.8), T1)
    const folder = { id: claudeConfigSourceId(mainDir), label: 'Default Claude', path: mainDir }
    const before = await claudeAccountsReport(T1)
    expect(before.claudeProfiles).toEqual([{ ...folder, account: { id: B, label: `account ${B.slice(0, 4)}` } }])
    expect(before.claudeAccounts.map(({ id, lastReading }) => [id, lastReading.plan, lastReading.at])).toEqual([[A, 'Pro', T0.toISOString()]])
    await renameClaudeAccount(before.claudeProfiles[0]!.account!.id, 'Work')
    await renameClaudeAccount(before.claudeAccounts[0]!.id, 'Private')
    const after = await claudeAccountsReport(T1)
    expect(after.claudeProfiles[0]!.account).toEqual({ id: B, label: 'Work', named: true })
    expect(after.claudeAccounts[0]!.label).toBe('Private')
  })

  it('names an account that was never read, and leaves out a reading older than a month', async () => {
    signIn(mainDir, UUID_A)
    await renameClaudeAccount((await claudeAccountsReport(T0)).claudeProfiles[0]!.account!.id, 'New')
    expect((await claudeAccountsReport(T0)).claudeProfiles[0]!.account).toEqual({ id: A, label: 'New', named: true })
    await run(async () => connected('Pro', 0.4), T0)
    signIn(mainDir, UUID_B)
    expect((await claudeAccountsReport(new Date(T0.getTime() + MAX_READING_AGE_MS))).claudeAccounts).toHaveLength(1)
    expect((await claudeAccountsReport(new Date(T0.getTime() + MAX_READING_AGE_MS + 1))).claudeAccounts).toEqual([])
  })

  it('leaves out a folder that is gone', async () => {
    const gone = join(home, '.claude-gone')
    mkdirSync(gone)
    await addClaudeAccount(gone)
    rmSync(gone, { recursive: true })
    expect((await claudeAccountsReport(T0)).claudeProfiles.map(({ path }) => path)).toEqual([mainDir])
  })

  it('names no account when another one signed in during the read', async () => {
    signIn(mainDir, UUID_A)
    await run(async () => connected('Pro', 0.4), T0)
    const report = await run(async () => {
      signIn(mainDir, UUID_B)
      return connected('Pro', 0.6)
    }, T1)
    expect(report.providers[0]!.account).toBeUndefined()
    expect((await rememberedClaudeAccounts()).map(({ id, lastReading }) => [id, lastReading.at])).toEqual([[A, T0.toISOString()]])
  })

  describe('with the real reader', () => {
    const read = () => collectQuota({ ...quotaCommandOptions({ json: true, claudeProfiles: true, tty: false, provider: 'claude' }), claudeToday: async () => new Map() })
    const login = (file: string, percent: number, hours: number) => writeFileSync(file, JSON.stringify({
      claudeAiOauth: { accessToken: `invented-${percent}`, expiresAt: Date.now() + hours * 3_600_000, subscriptionType: 'pro' },
    }), { mode: 0o600 })
    const week = (row: { windows?: { label: string; usedPct: number }[] }) => row.windows?.find(({ label }) => label === 'Weekly')?.usedPct

    it('reads the first folder that is on disk', async () => {
      signIn(mainDir, UUID_A)
      await run(async () => connected('Pro', 0.4), new Date())
      const work = join(home, '.claude-work')
      mkdirSync(work)
      await addClaudeAccount(work)
      signIn(work, UUID_B)
      login(join(work, '.credentials.json'), 77, 5)
      rmSync(mainDir, { recursive: true })
      const [claude] = (await read()).providers
      expect([claude!.account?.id, week(claude!)]).toEqual([B, 77])
      expect((await claudeAccountsReport()).claudeProfiles.map(({ account }) => account?.id)).toEqual([B])
    })

    it('keeps a login inside WSL out of the first folder, and names no account for the row it may answer', async () => {
      const wsl = join(home, 'wsl')
      mkdirSync(join(wsl, '.claude'), { recursive: true })
      setWslHomes([wsl])
      onTestFinished(() => setWslHomes(undefined))
      signIn(mainDir, UUID_A)
      signIn(join(wsl, '.claude'), UUID_B)
      login(join(mainDir, '.credentials.json'), 12, 2)
      for (const file of [join(wsl, '.claude', '.credentials.json'), `${wsl}\\.claude\\.credentials.json`]) login(file, 88, 6)
      const report = await read()
      expect(report.claudeProfiles!.map(row => [row.account?.id, week(row)])).toEqual([[A, 12], [B, 88]])
      expect([report.providers[0]!.account, week(report.providers[0]!)]).toEqual([undefined, 88])
      expect((await loadLastReadings()).readings['claude']).toMatchObject({ windows: [{ label: 'Weekly', usedPct: 88 }] })
    })
  })

  it('cuts a long name before an emoji, not through it', async () => {
    const long = 'x'.repeat(39)
    await renameClaudeAccount(mainDir, `${long}\u{1F600}`)
    expect((await claudeAccounts())[0]!.label).toBe(long)
  })
})
