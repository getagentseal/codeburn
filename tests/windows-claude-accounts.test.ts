import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cli = vi.hoisted(() => ({ invoke: vi.fn(), events: new Map<string, () => void>() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: cli.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: () => void) => { cli.events.set(name, handler); return () => {} }),
}))
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }))
vi.stubGlobal('window', globalThis)

import type { AccountsReport, ClaudeAccount } from '../windows/src/lib/claudeAccounts'
import { DEFAULT_DOCK_PREFS, type DockPrefs } from '../windows/src/lib/dockPrefs'
import { EMPTY_QUOTA, type QuotaState } from '../windows/src/lib/quota'

const NOW = Date.parse('2026-12-23T12:00:00Z')
const HOUR = 3_600_000
const at = (offset: number) => new Date(NOW + offset).toISOString()
const limits = (five: number, week: number, fiveResets = 2 * HOUR, more: { label: string; usedPct: number }[] = []) => [
  { label: '5-hour', usedPct: five, resetsAt: at(fiveResets) },
  { label: 'Weekly', usedPct: week, resetsAt: at(80 * HOUR) },
  ...more,
]

const LIST: AccountsReport = {
  claudeProfiles: [
    { id: 'claude-config:01', label: 'Private', path: 'C:\\Users\\invented\\.claude' },
    { id: 'claude-config:02', label: 'claude-work', path: 'C:\\Users\\invented\\.claude-work', account: { id: 'aaaa1111', label: 'Work', named: true } },
    { id: 'claude-config:03', label: 'Client', path: 'C:\\Users\\invented\\.claude-client' },
    { id: 'claude-config:04', label: 'Trial', path: 'C:\\Users\\invented\\.claude-trial' },
  ],
  claudeAccounts: [{ id: 'bbbb2222', label: 'Old team', lastReading: { at: at(-72 * HOUR), plan: 'Team', windows: limits(8, 12, -HOUR) } }],
}
const [PRIVATE, WORK, CLIENT, TRIAL] = LIST.claudeProfiles!
const ANSWER: AccountsReport = {
  claudeProfiles: [
    { ...PRIVATE, available: true, plan: 'Pro', windows: limits(22, 34) },
    { ...WORK, available: true, plan: 'Max 20x', windows: limits(100, 63, 2 * HOUR, [{ label: 'Weekly · Sonnet', usedPct: 20 }, { label: 'Weekly · Opus', usedPct: 97 }]) },
    { ...CLIENT, available: true, plan: 'Team', windows: limits(5, 6) },
    { ...TRIAL, available: false, windows: [], state: 'noLogin' },
  ],
}
const answering = (row: Partial<NonNullable<AccountsReport['claudeProfiles']>[number]>): AccountsReport => ({
  claudeProfiles: ANSWER.claudeProfiles!.map(profile => profile.id === CLIENT.id ? { ...CLIENT, windows: [], available: false, ...row } : profile),
})

const quota = (claude: object = { available: true }, over: Partial<QuotaState> = {}): QuotaState => ({
  ...EMPTY_QUOTA, providers: [{ id: 'claude', name: 'Claude', windows: [], ...claude } as QuotaState['providers'][number]], fetchedAt: NOW - HOUR, ...over,
})
const prefs = (over: Partial<DockPrefs> = {}): DockPrefs => ({ ...DEFAULT_DOCK_PREFS, enabled: true, ...over })

/// The elements a tree of components without hooks draws, since the root has no react-dom.
function drawn(node: ReactNode): ReactElement<{ className?: string; children?: ReactNode; style?: { height?: number } }>[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return []
    if (typeof child.type === 'function') return drawn((child.type as (props: object) => ReactNode)(child.props))
    return [child, ...drawn(child.props.children)]
  })
}
const words = (node: ReactNode) => drawn(node)
  .map(({ props }) => Children.toArray(props.children))
  .filter(children => children.length > 0 && children.every(child => typeof child !== 'object'))
  .map(children => children.join(''))

let store: typeof import('../windows/src/lib/claudeAccounts')
let shown: ClaudeAccount[]
let answers: Record<string, () => unknown>
const runs = (command: string) => cli.invoke.mock.calls.filter(([name]) => name === command).length

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW })
  vi.resetModules()
  cli.invoke.mockReset()
  answers = { claude_accounts: () => LIST, read_claude_accounts: () => ANSWER }
  cli.invoke.mockImplementation(async (name: string) => answers[name]?.())
  store = await import('../windows/src/lib/claudeAccounts')
  store.subscribeClaudeAccounts(next => { shown = next })
})

const read = (minutes = 0, state = quota(), dock = prefs()) => {
  vi.setSystemTime(NOW + minutes * 60_000)
  return store.refreshClaudeAccounts(state, dock)
}

describe('the Claude accounts on the Windows card', () => {
  it('lists the folders in stored order, then the remembered accounts, each under its name', async () => {
    await read()
    const card = store.cardAccounts(shown, quota())
    expect(card.map(({ name }) => name)).toEqual(['Private', 'Work', 'Client', 'Trial', 'Old team'])
    expect(card.map(({ reading }) => reading?.plan)).toEqual(['Pro', 'Max 20x', 'Team', undefined, 'Team'])
    expect(card.map(account => store.accountWindow(account, 'Weekly', NOW)?.usedPct)).toEqual([34, 63, 6, undefined, 12])
  })

  it('shows an old reading as old, a passed reset as unknown, and no reading as none', async () => {
    answers.read_claude_accounts = () => answering({ state: 'loginExpired', lastReading: { at: at(-3 * HOUR), plan: 'Team', windows: limits(8, 12) } })
    await read()
    const [, work, client, trial, old] = store.cardAccounts(shown, quota())
    expect(store.isCurrent(work.reading!, NOW)).toBe(true)
    expect(store.isCurrent(work.reading!, NOW + 16 * 60_000)).toBe(false)
    expect(store.isCurrent(client.reading!, NOW)).toBe(false)
    expect(store.ageLabel(client.reading!.at, NOW)).toBe('3h ago')
    expect(trial).toMatchObject({ reading: null, isSignedOut: true })
    expect(store.accountWindow(old, '5-hour', NOW)).toBeNull()
  })

  it('reads every account in one run, at most every ten minutes, and never two at once', async () => {
    let release = () => {}
    answers.read_claude_accounts = () => new Promise(resolve => { release = () => resolve(ANSWER) })
    const first = read()
    await vi.waitFor(() => expect(runs('read_claude_accounts')).toBe(1))
    await store.refreshClaudeAccounts(quota(), prefs(), NOW + 48 * HOUR)
    expect(runs('read_claude_accounts')).toBe(1)
    release()
    await first
    answers.read_claude_accounts = () => ANSWER
    await read(9)
    expect(runs('read_claude_accounts')).toBe(1)
    await read(11)
    expect(runs('read_claude_accounts')).toBe(2)
  })

  it.each([['loginExpired', 10], ['unavailable', 60], ['rejected', 60]])('waits after %s for %i minutes', async (state, minutes) => {
    answers.read_claude_accounts = () => answering({ state })
    await read()
    await read(minutes - 1)
    expect(runs('read_claude_accounts')).toBe(1)
    await read(minutes + 1)
    expect(runs('read_claude_accounts')).toBe(2)
  })

  it('keeps the last answer as an old one when a read fails, and waits an hour', async () => {
    await read()
    answers.read_claude_accounts = () => { throw 'no answer' }
    await read(11)
    const work = store.cardAccounts(shown, quota())[1]
    expect(store.accountWindow(work, 'Weekly', NOW)?.usedPct).toBe(63)
    expect(store.isCurrent(work.reading!, NOW)).toBe(false)
    await read(70)
    expect(runs('read_claude_accounts')).toBe(2)
    await read(72)
    expect(runs('read_claude_accounts')).toBe(3)
  })

  it('reads nothing while the card cannot show it', async () => {
    const twoFolders = LIST.claudeProfiles!.map(({ id, label }) => ({ id, label: label!, available: true, windows: [] }))
    await read(0, quota(), prefs({ enabled: false }))
    await read(0, quota(), prefs({ providers: ['codex'] }))
    await read(0, quota({ available: true }, { claudeProfiles: twoFolders }), prefs({ claudeProfiles: 'separate' }))
    await read(0, quota({ available: false }))
    await read(0, quota({ available: false, error: 'Timed out.', state: 'unavailable' }))
    await read(0, quota({ available: true }, { retrying: true }))
    expect(cli.invoke).not.toHaveBeenCalled()
  })

  it('reads no login for one account or with a CLI that has no list, and the card stays as it is', async () => {
    answers.claude_accounts = () => ({ claudeProfiles: [PRIVATE], claudeAccounts: [] })
    await read()
    expect(store.cardAccounts(shown, quota())).toEqual([])
    answers.claude_accounts = () => { throw "codeburn CLI exited exit code: 1: error: unknown option '--format'" }
    await read(11)
    await read(12)
    expect(runs('claude_accounts')).toBe(2)
    expect(runs('read_claude_accounts')).toBe(0)
  })

  it('takes the newer reading of the quota poll for the login it names, wherever that row is', async () => {
    await read()
    const weeks = (claude: object) => store.cardAccounts(shown, quota({ available: true, windows: limits(23, 41), ...claude }, { fetchedAt: NOW + 1 }))
      .map(account => store.accountWindow(account, 'Weekly', NOW)?.usedPct)
    expect(weeks({ account: WORK.account })).toEqual([34, 41, 6, undefined, 12])
    expect(weeks({ account: { id: 'cccc3333' } })).toEqual([34, 63, 6, undefined, 12])
    expect(weeks({})).toEqual([34, 63, 6, undefined, 12])
  })

  it('lists another login at the next poll, whatever the wait, and reads it at once', async () => {
    answers.read_claude_accounts = () => answering({ state: 'unavailable' })
    await read()
    await read(1, quota({ available: true }, { fetchedAt: NOW + 1 }))
    expect([runs('claude_accounts'), runs('read_claude_accounts')]).toEqual([2, 1])
    await read(2, quota({ available: true }, { fetchedAt: NOW + 1 }))
    expect(runs('claude_accounts')).toBe(2)
    answers.claude_accounts = () => ({ claudeProfiles: [PRIVATE, { ...WORK, account: { id: 'cccc3333', label: 'Personal', named: true } }] })
    await read(3, quota({ available: true }, { fetchedAt: NOW + 2 }))
    expect(shown.map(({ name }) => name)).toEqual(['Private', 'Personal'])
    expect(runs('read_claude_accounts')).toBe(2)
    answers.claude_accounts = () => LIST
    await read(4, quota({ available: true }, { fetchedAt: NOW + 3 }))
    expect(shown[1].name).toBe('Work')
    expect(runs('read_claude_accounts')).toBe(2)
  })

  it('hides a remembered account only while its folder is read live without a known login', async () => {
    const [old] = LIST.claudeAccounts!
    answers.claude_accounts = () => ({ ...LIST, claudeAccounts: [{ ...old, lastReading: { ...old.lastReading!, folder: PRIVATE.id } }] })
    answers.read_claude_accounts = () => ({ claudeProfiles: [{ ...PRIVATE, available: false, windows: [], state: 'noLogin' }] })
    await read()
    const names = () => store.cardAccounts(shown, quota()).map(({ name }) => name)
    expect(names()).toContain('Old team')
    answers.read_claude_accounts = () => ANSWER
    await read(11)
    expect(names()).not.toContain('Old team')
  })

  it('shows the last numbers of an earlier login when it is back', async () => {
    answers.claude_accounts = () => ({
      claudeProfiles: [PRIVATE, { ...WORK, account: { id: 'cccc3333', label: 'Personal', named: true } }],
      claudeAccounts: [{ id: WORK.account!.id, label: 'Work', lastReading: { at: at(-HOUR), windows: limits(1, 30) } }],
    })
    await store.loadClaudeAccounts()
    answers.claude_accounts = () => ({ claudeProfiles: [PRIVATE, WORK] })
    await store.loadClaudeAccounts()
    expect(shown.map(({ name }) => name)).toEqual(['Private', 'Work'])
    expect(store.accountWindow(shown[1], 'Weekly', NOW)?.usedPct).toBe(30)
    expect(store.isCurrent(shown[1].reading!, NOW)).toBe(false)
  })

  it('takes the newer reading of two folders with one login', () => {
    const copy = (name: string, minutes: number): ClaudeAccount => ({
      id: name, name, folder: name, accountId: 'aaaa1111', isSignedOut: false, reading: { plan: null, windows: [], at: NOW - minutes * 60_000, isLive: true },
    })
    const other: ClaudeAccount = { ...copy('Other', 1), accountId: 'cccc3333' }
    for (const minutes of [1, 20]) {
      expect(store.cardAccounts([copy('Old copy', 40), copy('Work', minutes), other], quota()).map(({ name }) => name)).toEqual(['Work', 'Other'])
    }
  })

  it('never shows a login that changed between the list and the answer under the old name', async () => {
    answers.read_claude_accounts = () => ({ claudeProfiles: [{ ...WORK, account: { id: 'cccc3333', label: 'Personal' }, available: true, windows: limits(1, 88) }] })
    await read()
    expect(shown[1]).toMatchObject({ name: 'Work', reading: null })
  })

  it('calls an old share without a reset time unknown, and a current one not', () => {
    const idle = (minutes: number): ClaudeAccount => ({
      id: '1', name: 'Idle', folder: 'C:\\idle', accountId: null, isSignedOut: false,
      reading: { plan: null, windows: [{ label: '5-hour', usedPct: 0 }], at: NOW - minutes * 60_000, isLive: true },
    })
    expect(store.accountWindow(idle(5), '5-hour', NOW)).not.toBeNull()
    expect(store.accountWindow(idle(5 * 24 * 60), '5-hour', NOW)).toBeNull()
  })

  it('keeps the newest list when an older one answers last', async () => {
    const held: (() => void)[] = []
    const list = (label: string) => () => new Promise(resolve => { held.push(() => resolve({ claudeProfiles: [PRIVATE, { ...CLIENT, label }] })) })
    answers.claude_accounts = list('Client')
    const older = store.loadClaudeAccounts()
    answers.claude_accounts = list('Studio')
    const newer = store.loadClaudeAccounts()
    held[1]()
    await newer
    held[0]()
    await older
    expect(shown[1].name).toBe('Studio')
  })

  it('shows one account signed in through two folders once, as the live one', async () => {
    const account = { id: 'aaaa1111', label: 'account aaaa' }
    answers.claude_accounts = () => ({ claudeProfiles: [PRIVATE, { ...CLIENT, account }, { ...WORK, account }] })
    answers.read_claude_accounts = () => ({ claudeProfiles: [
      { ...CLIENT, account, available: false, windows: [], state: 'loginExpired' },
      { ...WORK, account, available: true, windows: limits(1, 2) },
    ] })
    await read()
    expect(store.cardAccounts(shown, quota()).map(({ folder }) => folder)).toEqual([PRIVATE.path, WORK.path])
  })

  it('drops a reading once another account is signed in to the folder', async () => {
    await read()
    answers.claude_accounts = () => ({ claudeProfiles: [PRIVATE, { ...WORK, account: { id: 'cccc3333', label: 'account cccc' } }] })
    await store.loadClaudeAccounts()
    expect(shown.map(({ reading }) => reading?.plan)).toEqual(['Pro', undefined])
  })
})

describe('adding and naming accounts', () => {
  it('reads an account added during a read at the next chance', async () => {
    let release = () => {}
    answers.read_claude_accounts = () => new Promise(resolve => { release = () => resolve(ANSWER) })
    const first = read()
    await vi.waitFor(() => expect(runs('read_claude_accounts')).toBe(1))
    answers.claude_accounts = () => ({ ...LIST, claudeProfiles: [...LIST.claudeProfiles!, { id: 'claude-config:05', label: 'New', path: 'C:\\new' }] })
    await store.addClaudeAccount('C:\\new')
    release()
    await first
    answers.read_claude_accounts = () => ANSWER
    await read(1)
    expect(runs('read_claude_accounts')).toBe(2)
  })

  it('goes through the CLI and reads an added folder at the next chance', async () => {
    await read()
    await store.renameClaudeAccount(shown[0], 'Home')
    await store.renameClaudeAccount(shown[1], 'Day job')
    await read(1)
    expect(runs('read_claude_accounts')).toBe(1)
    answers.claude_accounts = () => ({ ...LIST, claudeProfiles: [...LIST.claudeProfiles!, { id: 'claude-config:05', label: 'New', path: 'C:\\new' }] })
    cli.events.get('codeburn://claude-configs-changed')!()
    await vi.waitFor(() => expect(shown).toHaveLength(6))
    await read(2)
    expect(runs('read_claude_accounts')).toBe(2)
    await store.addClaudeAccount('C:\\new')
    expect(cli.invoke.mock.calls.filter(([name]) => /add|rename/.test(name))).toEqual([
      ['rename_claude_account', { account: PRIVATE.path, name: 'Home' }],
      ['rename_claude_account', { account: 'aaaa1111', name: 'Day job' }],
      ['add_claude_account', { folder: 'C:\\new' }],
    ])
  })

  it("shows the CLI's own words, and asks for an update when it is too old", () => {
    expect(store.cliMessage('codeburn CLI exited exit code: 1: \n  No such folder: C:\\x\n')).toBe('No such folder: C:\\x')
    expect(store.cliMessage('codeburn CLI exited exit status: 1: The label cannot be empty.')).toBe('The label cannot be empty.')
    expect(store.cliMessage('CLI not found')).toBe('CLI not found')
    expect(store.cliMessage("codeburn CLI exited exit code: 1: error: unknown option '--format'")).toBe('Update the CodeBurn CLI to add and name accounts.')
  })
})

describe('the drawn card', () => {
  it('gives each account its row and states, and scrolls past four', async () => {
    answers.read_claude_accounts = () => answering({ state: 'loginExpired', lastReading: { at: at(-3 * HOUR), plan: 'Team', windows: limits(8, 12) } })
    await read()
    const { Accounts } = await import('../windows/src/Dock')
    const { accountListHeight, glanceMetrics } = await import('../windows/src/dockGeometry')
    const g = glanceMetrics(1)
    const card = Accounts({ g, accounts: store.cardAccounts(shown, quota()), now: NOW })
    const text = `|${words(card).join('|')}|`
    expect(text).toContain('|Work|Max 20x|100%|100%|2h 0m|63%|63%|3d 8h|Weekly · Opus 97%, Weekly · Sonnet 20%|')
    expect(text).toContain('|Client|Team · 3h ago|8%|2h 0m|12%|3d 8h|')
    expect(text).toContain('|Trial|Not connected|')
    expect(text).toContain('|Old team|Team · 3d ago|Unknown|12%|3d 8h|')
    expect(drawn(card).find(({ props }) => props.className === 'dock-accounts')?.props.style?.height).toBe(31 + 44 + 31 + 31 + 3 * 8)
    expect(accountListHeight(g, [1, 2])).toBe(83)
  })
})
