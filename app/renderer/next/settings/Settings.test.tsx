// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearPolledMemo, usePolled } from '../../hooks/usePolled'
import { readDailyBudget } from '../../lib/budget'
import { projectVisible } from '../../lib/projectMatch'
import { readDisabledProviders } from '../../lib/providers'
import type { CombinedUsage, ProjectFilter, QuotaProvider, StatusJson, TrayPrefs } from '../../lib/types'
import { Settings as OldSettings, type SettingsPane } from '../../sections/Settings'
import { keep, useChange } from './parts'
import { SettingsPage } from './Settings'
import { readableTerms, readSync } from './sync'

const NAMES = [
  'getIdentity', 'getDevices', 'getDevicesScan', 'getShareStatus', 'removeDevice', 'getQuota', 'getPlans', 'setPlan', 'resetPlan', 'getOverview', 'getAliases', 'addAlias', 'removeAlias',
  'getPriceOverrides', 'setPriceOverride', 'removePriceOverride', 'getProjectFilter', 'setProjectFilter', 'getUnfilteredProjects', 'setCurrency', 'resetCurrency', 'chooseDirectory', 'exportData',
  'companionStatus', 'trayPrefs', 'setTrayAppPref', 'setTrayDockPref', 'setLaunchAtLogin', 'telemetryTrack', 'telemetryStatus', 'setTelemetryEnabled', 'openExternal', 'openIdeSettings',
  'getCursorSync', 'setCursorSync', 'syncAutoStatus', 'syncAutoEnable', 'syncAutoDisable', 'getUpdateStatus', 'onUpdateStatus', 'downloadUpdate', 'installUpdate',
] as const
type Name = typeof NAMES[number]
const mocks = vi.hoisted(() => ({}) as Record<string, ReturnType<typeof vi.fn>> & { platform?: string; host?: string })
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const stored = new Map<string, string>()
let full = false
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { if (full) throw new Error('QuotaExceededError'); stored.set(key, value) },
  removeItem: (key: string) => stored.delete(key),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() { return stored.size },
  clear: () => stored.clear(),
})

const OK = { ok: true, stdout: '', stderr: '', code: 0 }
const NO = { ok: false, stdout: '', stderr: 'config.json is locked', code: 1 }
const usage = (id: string, name: string, cost: number, sessions: number, extra = {}) => ({ id, name, local: id === 'local', cost, sessions, calls: 1, inputTokens: 1, outputTokens: 1, cacheCreateTokens: 0, cacheReadTokens: 0, totalTokens: 2, ...extra })
const DEVICES: CombinedUsage = {
  perDevice: [usage('local', 'alex-macbook', 120.1, 10), usage('mini', 'studio-mini', 41.2, 34), usage('attic', 'attic-box', 0, 0, { error: 'no answer from 192.0.2.7' })],
  combined: { cost: 161.3, calls: 2, sessions: 44, inputTokens: 2, outputTokens: 2, cacheCreateTokens: 0, cacheReadTokens: 0, totalTokens: 4, deviceCount: 3, reachableCount: 2 },
}
const STATUS: StatusJson = {
  currency: 'EUR', today: { cost: 0, savings: 0, calls: 0 }, month: { cost: 0, savings: 0, calls: 0 },
  plans: {
    claude: { id: 'claude-max', provider: 'claude', budget: 200, spent: 48, percentUsed: 24.4, status: 'under', projectedMonthEnd: 120, daysUntilReset: 19, periodStart: '2026-12-01', periodEnd: '2027-01-01' },
    cursor: { id: 'cursor-pro', provider: 'cursor', budget: 20, spent: 5, percentUsed: 25, status: 'under', projectedMonthEnd: 12, daysUntilReset: 19, periodStart: '2026-12-01', periodEnd: '2027-01-01' },
  },
} as unknown as StatusJson
const PROJECTS = [
  { name: 'web', path: '/Users/alex/work/web', cost: 28.09, sessions: 16 },
  { name: 'shop', path: '/Users/alex/shop', cost: 104.2, sessions: 1 },
  { name: 'scratch', path: '/Users/alex/scratch', cost: 0.004, sessions: 1 },
]
const OVERVIEW = { current: {
  providers: { claude: 12.34, grok: 4.5, codex: 0 },
  providerDetails: [{ id: 'claude', label: 'Claude', cost: 12.34, calls: 3 }, { id: 'grok', label: 'Grok Build', cost: 4.5, calls: 2, estimatedCostUSD: 4.5 }, { id: 'codex', label: 'Codex', cost: 0, calls: 0, hasUsage: false }],
  unpricedModels: [{ model: 'mystery-1', tokens: 45_000_000 }],
} }
const TRAY = {
  app: { metric: 'cost', menubarPeriod: 'today', accent: 'ember', trayBadge: false, usageRefreshSeconds: -1, quotaCadenceSeconds: 120, terminal: 'windowsTerminal' },
  dock: { enabled: true, preferred: 'claude', scale: 0.6, theme: 'graphite', gaugeShape: 'circle', providers: ['claude'], manualSelection: true },
  launchAtLogin: false,
} as unknown as TrayPrefs
const quota = (provider: string, connection: string, extra = {}) => ({ provider, connection, primary: null, details: [], planLabel: null, footerLines: [], ...extra }) as unknown as QuotaProvider
const SYNC = { configured: true, killed: false, currentMatches: true, accepted: { cadence: 'hourly', attribution: true, fingerprint: '7c1e44d09a5b62f38e', acceptedAt: '2026-12-19T14:02:00Z' }, receipts: [{ at: '2026-12-22T08:00:00Z', result: 'pushed' }, { at: '2026-12-21T08:00:00Z', result: 'error' }] }
const TERMS = 'Destination: https://sync.example.test/v1?tenant=north\nURL: https://sync.example.test/v1/ingest?key=abc\n  cost.usd   cost'

const user = userEvent.setup()
const onNavigate = vi.fn(), onConfigMutated = vi.fn(), onScopeChange = vi.fn()

/** The button of a part in the menu at the side. */
const inMenu = (name: string) => within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('button', { name })
const exportNow = () => within(card('Export your usage')).getByRole('button', { name: 'Export' })
/** Opens a part of the page as a person does. */
async function open(part: string, props: Partial<Parameters<typeof SettingsPage>[0]> = {}) {
  const view = render(<SettingsPage period="month" onNavigate={onNavigate} onConfigMutated={onConfigMutated} onScopeChange={onScopeChange} {...props} />)
  await user.click(await waitFor(() => inMenu(part)))
  return view
}
const card = (name: string | RegExp) => screen.getByRole('heading', { name }).closest('section')!
const row = (name: string | RegExp) => screen.getAllByText(name).map(el => el.closest<HTMLElement>('.cb-setting')).find(Boolean)!
const line = (name: string | RegExp) => row(name).textContent
const alerts = () => screen.queryAllByRole('alert').map(el => el.textContent)
const pick = (label: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name: label }), { target: { value } })

beforeEach(() => {
  for (const name of NAMES) mocks[name] = vi.fn(async () => OK)
  const answers: Partial<Record<Name, unknown>> = {
    getIdentity: { name: 'alex-macbook', fingerprint: 'AA:11:22:33:44:55:66:77' }, getDevices: DEVICES,
    getDevicesScan: { found: [{ name: 'spare', host: 'spare.local', port: 1, fingerprint: '7F:2A:19:88:55:44:33:C4', paired: false }, { name: 'studio-mini', host: 'm', port: 2, fingerprint: 'x', paired: true }] },
    getShareStatus: { sharing: true }, getQuota: [quota('claude', 'connected', { planLabel: 'Max 20x' }), quota('codex', 'disconnected')], getPlans: STATUS, getOverview: OVERVIEW,
    getAliases: [{ from: 'proxy-opus', to: 'claude-opus-4-8' }], getPriceOverrides: { overrides: [{ model: 'local/llama', inputPerM: 0.2, outputPerM: 0.6, cacheReadPerM: 0.05 }], configPath: '' },
    getProjectFilter: { project: [], exclude: [] }, getUnfilteredProjects: { projects: PROJECTS }, chooseDirectory: '/Users/alex/Exports', exportData: { ...OK, savedPath: '/Users/alex/Exports/codeburn-2026-12-23' },
    companionStatus: { supported: false, menuBar: false, sidebar: false, store: false }, trayPrefs: TRAY, telemetryStatus: { installId: 'x', country: null, enabled: false, defaultEnabled: true, onboarded: true },
    getCursorSync: true, syncAutoStatus: { configured: false, killed: false, receipts: [] }, getUpdateStatus: { currentVersion: '0.9.29', latestVersion: '0.9.29', updateAvailable: false, tag: null },
  }
  for (const [name, value] of Object.entries(answers)) mocks[name] = vi.fn(async () => value)
  mocks.onUpdateStatus = vi.fn(() => () => {})
  mocks.platform = 'darwin'
  delete mocks.host
  // The platform is read from the window, the calls through the module.
  ;(window as unknown as { codeburn: unknown }).codeburn = mocks
  full = false
  stored.clear()
  clearPolledMemo()
  document.documentElement.removeAttribute('data-theme')
  for (const spy of [onNavigate, onConfigMutated, onScopeChange]) spy.mockReset()
})
afterEach(() => { cleanup(); delete (window as unknown as { codeburn?: unknown }).codeburn })

describe('the way around', () => {
  it('opens each pane of before where its settings are now', async () => {
    const at: Record<SettingsPane, string> = { general: 'General', providers: 'Tools', projects: 'Projects', aliases: 'Models and prices', pricing: 'Models and prices', plans: 'Plans', devices: 'Computers', export: 'Export', sharing: 'Team sync', privacy: 'Privacy', menubar: 'Menu bar' }
    mocks.companionStatus = vi.fn(async () => ({ supported: true, menuBar: true, sidebar: true, store: false }))
    const view = render(<SettingsPage period="month" />)
    for (const [pane, name] of Object.entries(at)) {
      view.rerender(<SettingsPage period="month" initialPane={pane as SettingsPane} />)
      await waitFor(() => expect(inMenu(name)).toHaveAttribute('aria-current', 'page'))
      expect(document.querySelector('.cb-bar p')).toHaveTextContent(name)
    }
  })

  it('goes to the prices themselves when that pane was asked for', async () => {
    const jump = vi.fn()
    Element.prototype.scrollIntoView = jump
    render(<SettingsPage period="month" initialPane="aliases" />)
    await screen.findByRole('heading', { name: 'Your own prices' })
    expect(jump).not.toHaveBeenCalled()
    cleanup()
    render(<SettingsPage period="month" initialPane="pricing" />)
    await screen.findByRole('heading', { name: 'Your own prices' })
    expect(jump.mock.instances[0]).toBe(card('Your own prices').parentElement)
  })

  it('has the menu bar only where its settings are kept here', async () => {
    render(<SettingsPage period="month" initialPane="menubar" />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page'))
    expect(screen.queryByRole('button', { name: 'Menu bar' })).toBeNull()
    cleanup()
    delete mocks.companionStatus
    render(<SettingsPage period="month" />)
    expect(screen.queryByRole('button', { name: 'Menu bar' })).toBeNull()
    cleanup()
    mocks.companionStatus = vi.fn(async () => ({ supported: true, menuBar: false, sidebar: true }))
    render(<SettingsPage period="month" />)
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Menu bar' })).toBeNull()
  })

  it('leaves to an editor what the editor decides', async () => {
    mocks.host = 'vscode'
    render(<SettingsPage period="month" />)
    expect(screen.queryByRole('button', { name: 'Appearance' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Start with' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Update' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Open settings' }))
    expect(mocks.openIdeSettings).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('combobox', { name: 'Currency' })).toHaveValue('EUR')
    await user.click(screen.getByRole('button', { name: 'About' }))
    expect(screen.queryByText('Updates')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Keyboard' })).toBeNull()
  })
})

describe('a change', () => {
  it('runs one at a time, and has worked only without a refusal', async () => {
    const { result } = renderHook(() => useChange())
    let finish = (_: unknown) => {}
    const first = vi.fn(() => new Promise(resolve => { finish = resolve })), second = vi.fn(async () => OK)
    let one: Promise<boolean>, two: Promise<boolean>
    act(() => { one = result.current.run('No.', first); two = result.current.run('No.', second) })
    await act(async () => { expect(await two).toBe(false); finish(OK); expect(await one).toBe(true) })
    expect(second).not.toHaveBeenCalled()
    await act(async () => { expect(await result.current.run('No.', async () => NO)).toBe(false) })
    expect(result.current.failed).toEqual({ what: 'No.', reason: 'config.json is locked' })
  })

  it('is kept only when it can be read back', () => {
    expect(keep('a', '1')).toBe(true)
    const drop = vi.spyOn(stored, 'set').mockImplementation(() => stored)
    expect(keep('a', '2')).toBe(false)
    drop.mockRestore()
    full = true
    expect(keep('a', '1')).toBe(false)
  })
})

describe('General', () => {
  it('saves the currency, shows it at once and tells the rest of the app', async () => {
    render(<SettingsPage period="month" onConfigMutated={onConfigMutated} />)
    await screen.findByRole('combobox', { name: 'Currency' })
    let answer = (_: unknown) => {}
    mocks.setCurrency = vi.fn(() => new Promise(resolve => { answer = resolve }))
    pick('Currency', 'JPY')
    expect(mocks.setCurrency).toHaveBeenCalledWith('JPY')
    expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveValue('JPY')
    expect(screen.getByRole('combobox', { name: 'Currency' })).toBeDisabled()
    expect(onConfigMutated).not.toHaveBeenCalled()
    mocks.getPlans = vi.fn(async () => ({ ...STATUS, currency: 'JPY' }))
    await act(async () => { answer(OK) })
    expect(onConfigMutated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveValue('JPY')
    expect(alerts()).toEqual([])
  })

  it('follows a currency that is changed back somewhere else', async () => {
    const view = render(<SettingsPage period="month" />)
    const it = await screen.findByRole('combobox', { name: 'Currency' })
    const answer = async (currency: string, token: number) => { mocks.getPlans = vi.fn(async () => ({ ...STATUS, currency })); view.rerender(<SettingsPage period="month" refreshToken={token} />); await waitFor(() => expect(mocks.getPlans).toHaveBeenCalled()); await act(async () => {}) }
    mocks.getPlans = vi.fn(async () => ({ ...STATUS, currency: 'JPY' }))
    pick('Currency', 'JPY')
    await waitFor(() => expect(it).toBeEnabled())
    await answer('JPY', 1)
    expect(it).toHaveValue('JPY')
    await answer('EUR', 2)
    expect(it).toHaveValue('EUR')
  })

  it('goes back to the old currency when the new one was not saved, with the reason', async () => {
    mocks.setCurrency = vi.fn(async () => NO)
    render(<SettingsPage period="month" onConfigMutated={onConfigMutated} />)
    await screen.findByRole('combobox', { name: 'Currency' })
    pick('Currency', 'JPY')
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. The old value is back.config.json is locked')
    expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveValue('EUR')
    expect(onConfigMutated).not.toHaveBeenCalled()
  })

  it('offers US dollars only from another currency, and shows one that is not in the list', async () => {
    mocks.getPlans = vi.fn(async () => ({ ...STATUS, currency: 'BGN' }))
    render(<SettingsPage period="month" />)
    expect(await screen.findByRole('combobox', { name: 'Currency' })).toHaveValue('BGN')
    mocks.getPlans = vi.fn(async () => ({ ...STATUS, currency: 'USD' }))
    await user.click(screen.getByRole('button', { name: 'Back to US dollars' }))
    expect(mocks.resetCurrency).toHaveBeenCalledTimes(1)
    expect(mocks.setCurrency).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to US dollars' })).toBeNull())
  })

  it('says that the currency could not be read instead of showing one', async () => {
    mocks.getPlans = vi.fn(async () => { throw { kind: 'nonzero', message: 'codeburn stopped' } })
    render(<SettingsPage period="month" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('This could not be read.')
    expect(screen.queryByRole('combobox', { name: 'Currency' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back to US dollars' })).toBeNull()
  })

  it('keeps the first period, and says when it could not be kept', async () => {
    render(<SettingsPage period="month" />)
    expect(screen.getByRole('combobox', { name: 'Start with' })).toHaveValue('today')
    pick('Start with', '30days')
    expect(stored.get('codeburn.defaultPeriod')).toBe('30days')
    expect(alerts()).toEqual([])
    full = true
    pick('Start with', 'all')
    expect(alerts()).toEqual(['This could not be saved. It lasts until CodeBurn closes.'])
    expect(stored.get('codeburn.defaultPeriod')).toBe('30days')
  })

  it('changes which computers count, but not while projects are hidden', async () => {
    const view = render(<SettingsPage period="month" onScopeChange={onScopeChange} />)
    await user.click(screen.getByRole('button', { name: 'All computers' }))
    expect(onScopeChange).toHaveBeenCalledWith('combined')
    view.rerender(<SettingsPage period="month" onScopeChange={onScopeChange} projectFiltered />)
    expect(screen.getByRole('button', { name: 'All computers' })).toBeDisabled()
    expect(row('Computers')).toHaveTextContent('Paired computers send totals of all their projects')
  })

  it('shows the Claude account only where there are several', async () => {
    const configs = { selectedId: null, options: [{ id: 'work', label: 'Work', path: '' }, { id: 'home', label: 'Home', path: '' }] }
    const view = render(<SettingsPage period="month" />)
    expect(screen.queryByText('Claude account')).toBeNull()
    view.rerender(<SettingsPage period="month" claudeConfigs={configs as never} />)
    expect(line('Claude account')).toContain('All accounts')
    view.rerender(<SettingsPage period="month" claudeConfigs={configs as never} claudeConfigSource="home" />)
    expect(line('Claude account')).toContain('Home')
  })

  it('keeps only a limit that is a number above zero, as the warnings read it', async () => {
    render(<SettingsPage period="month" />)
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Cost' }))
    expect(row('Amount')).toHaveTextContent('No warning until there is an amount')
    const field = screen.getByRole('textbox')
    await user.type(field, '0')
    expect(alerts()).toEqual([])
    expect(readDailyBudget()).toBeNull()
    await user.type(field, '.5')
    expect(readDailyBudget()).toEqual({ kind: 'usd', value: 0.5 })
    expect(row('Amount')).toHaveTextContent('US dollars, at API prices')
    await user.click(screen.getByRole('button', { name: 'Tokens' }))
    expect(readDailyBudget()).toEqual({ kind: 'tokens', value: 0.5 })
    await user.clear(field)
    expect(readDailyBudget()).toBeNull()
    await user.type(field, 'many')
    await user.tab()
    expect(alerts()).toEqual(['Not saved. Enter a number above zero, with a point for decimals.'])
    expect(readDailyBudget()).toBeNull()
    await user.clear(field)
    await user.type(field, '40')
    await user.click(screen.getByRole('button', { name: 'Off' }))
    expect(readDailyBudget()).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('does not take a limit back that a person typed wrong after a good one', async () => {
    stored.set('codeburn.dailyBudget', '{"kind":"usd","value":40}')
    render(<SettingsPage period="month" />)
    const field = screen.getByRole('textbox')
    expect(field).toHaveValue('40')
    fireEvent.change(field, { target: { value: '40x' } })
    fireEvent.blur(field)
    expect(alerts()).toHaveLength(1)
    expect(readDailyBudget()).toEqual({ kind: 'usd', value: 40 })
    fireEvent.change(field, { target: { value: '0' } })
    expect(readDailyBudget()).toEqual({ kind: 'usd', value: 40 })
  })
})

describe('Appearance', () => {
  it('changes the theme at once and keeps it', async () => {
    await open('Appearance')
    const themes = within(screen.getByRole('group', { name: 'Theme' }))
    expect(themes.getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(themes.getByRole('button', { name: 'Dark' }))
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
    expect(stored.get('codeburn.theme')).toBe('dark')
    await user.click(themes.getByRole('button', { name: 'Same as the system' }))
    expect(document.documentElement).not.toHaveAttribute('data-theme')
    expect(stored.get('codeburn.theme')).toBe('system')
    expect(screen.getByRole('group', { name: 'Main color' })).toBeInTheDocument()
  })
})

describe('Tools', () => {
  it('lists what was used today and says apart what was not', async () => {
    await open('Tools')
    expect(await screen.findByRole('heading', { name: '3 tools found on this computer' })).toBeInTheDocument()
    expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all')
    expect(line('Claude')).toContain('$12.34 today')
    expect(line('Grok Build')).toContain('~$4.50 today')
    expect(line('Codex')).toContain('Not used today')
  })

  it('calls a tool with calls but no cost used, never $0', async () => {
    mocks.getOverview = vi.fn(async () => ({ current: { providers: {}, providerDetails: [{ id: 'codex', label: 'Codex', cost: 0, calls: 4 }] } }))
    await open('Tools')
    expect(await screen.findByRole('heading', { name: '1 tool found on this computer' })).toBeInTheDocument()
    expect(line('Codex')).toContain('Used today, no cost known')
    expect(document.body).not.toHaveTextContent('$0')
  })

  it('names a tool whose cost is not in the total', async () => {
    mocks.getOverview = vi.fn(async () => ({ current: { providers: {}, providerDetails: [{ id: 'claude', label: 'Claude', cost: 1, calls: 4 }, { id: 'copilot', label: 'Copilot', cost: 2, calls: 4, excludedFromTotal: true }] } }))
    await open('Tools')
    await screen.findByRole('heading', { name: '2 tools found on this computer' })
    expect(line('Copilot')).toContain('total')
    expect(line('Claude')).toBe('Claude$1.00 today')
  })

  it('turns the Cursor download off, and leaves it on when that was not saved', async () => {
    await open('Tools')
    const it = await screen.findByRole('switch', { name: 'Sync Cursor usage from cursor.com' })
    mocks.setCursorSync = vi.fn(async () => { throw new Error('read-only disk') })
    await user.click(it)
    expect(mocks.setCursorSync).toHaveBeenCalledWith(false)
    expect(it).toHaveAttribute('aria-checked', 'true')
    expect(alerts()).toEqual(['Not saved. The old value is back.read-only disk'])
    mocks.setCursorSync = vi.fn(async () => {})
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(alerts()).toEqual([])
  })

  it('has no switch while the command line switched it off', async () => {
    mocks.getOverview = vi.fn(async () => ({ ...OVERVIEW, cursorSync: { enabled: false } }))
    await open('Tools')
    const it = await screen.findByRole('switch', { name: 'Sync Cursor usage from cursor.com' })
    expect(it).toBeDisabled()
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(row('Off')).toHaveTextContent('CODEBURN_CURSOR_SYNC')
  })
})

describe('Projects', () => {
  const saved = () => mocks.setProjectFilter!.mock.calls.map(([filter]) => filter as ProjectFilter)

  it('lists the most expensive first and leaves out what cost nothing', async () => {
    await open('Projects')
    expect(await screen.findByRole('heading', { name: 'Every project is shown' })).toBeInTheDocument()
    expect(screen.getAllByRole('switch').map(el => el.getAttribute('aria-label'))).toEqual(['Show /Users/alex/shop', 'Show /Users/alex/work/web'])
    expect(line('/Users/alex/shop')).toContain('$104.20')
    expect(line('/Users/alex/shop')).toContain('1 session')
    expect(mocks.getUnfilteredProjects).toHaveBeenCalledTimes(1)
  })

  it('hides a project by its path and brings it back', async () => {
    await open('Projects')
    await user.click(await screen.findByRole('switch', { name: 'Show /Users/alex/shop' }))
    expect(saved()).toEqual([{ project: [], exclude: ['/Users/alex/shop'] }])
    expect(projectVisible(PROJECTS[1] as never, saved()[0]!)).toBe(false)
    expect(onConfigMutated).toHaveBeenCalledTimes(1)
    cleanup()
    mocks.getProjectFilter = vi.fn(async () => ({ project: ['web'], exclude: ['/Users/alex/shop', 'old'] }))
    await open('Projects')
    expect(await screen.findByRole('heading', { name: '2 projects are hidden' })).toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: 'Show /Users/alex/shop' }))
    // Also added to the only ones to show, or it would stay hidden.
    expect(saved().at(-1)).toEqual({ project: ['web', '/Users/alex/shop'], exclude: ['old'] })
    await user.click(screen.getByRole('button', { name: 'Show all' }))
    expect(saved().at(-1)).toEqual({ project: [], exclude: ['/Users/alex/shop', 'old'] })
  })

  it('hides every checkout of a project at once, and has the other pages read again', async () => {
    const both = { name: 'app', path: '/code/app', cost: 9, sessions: 2, checkouts: [{ name: 'app', path: '/code/app' }, { name: 'app-2', path: '/code/app-2' }] }
    mocks.getUnfilteredProjects = vi.fn(async () => ({ projects: [both] }))
    const fetch = vi.fn(async () => 'old')
    const other = renderHook(() => usePolled(fetch, [], { memoKey: 'other', intervalMs: null }))
    await waitFor(() => expect(other.result.current.data).toBe('old'))
    other.unmount()
    await open('Projects')
    await user.click(await screen.findByRole('switch', { name: 'Show /code/app' }))
    expect(saved()).toEqual([{ project: [], exclude: ['=/code/app'] }])
    expect(projectVisible(both as never, saved()[0]!)).toBe(false)
    expect(renderHook(() => usePolled(() => new Promise<string>(() => {}), [], { memoKey: 'other', intervalMs: null })).result.current.data).toBeNull()
  })

  it('keeps the first of two quick changes, though the saved list is still being read again', async () => {
    await open('Projects')
    const shop = await screen.findByRole('switch', { name: 'Show /Users/alex/shop' })
    let answer = (_: unknown) => {}
    mocks.getProjectFilter = vi.fn(() => new Promise(resolve => { answer = resolve }))
    await user.click(shop)
    expect(shop).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('switch', { name: 'Show /Users/alex/work/web' }))
    expect(saved().at(-1)).toEqual({ project: [], exclude: ['/Users/alex/shop', '/Users/alex/work/web'] })
    // What the tool answers counts, also when it is something else.
    await act(async () => answer({ project: [], exclude: ['/Users/alex/work/web'] }))
    expect(shop).toHaveAttribute('aria-checked', 'true')
  })

  it('brings a hidden project back that cost next to nothing', async () => {
    mocks.getProjectFilter = vi.fn(async () => ({ project: [], exclude: ['/Users/alex/scratch'] }))
    await open('Projects')
    expect(await screen.findByRole('switch', { name: 'Show /Users/alex/scratch' })).toHaveAttribute('aria-checked', 'false')
  })

  it('says a failed name beside the names, once', async () => {
    mocks.setProjectFilter = vi.fn(async () => { throw new Error('no space left') })
    await open('Projects')
    await user.type(within(await waitFor(() => card('Hide by name'))).getByRole('textbox'), 'x{Enter}')
    expect(alerts()).toHaveLength(1)
    expect(within(card('Hide by name')).getByRole('alert')).toHaveTextContent('no space left')
  })

  it('leaves the switch where it was when hiding did not work', async () => {
    mocks.setProjectFilter = vi.fn(async () => { throw new Error('no space left') })
    await open('Projects')
    const it = await screen.findByRole('switch', { name: 'Show /Users/alex/shop' })
    await user.click(it)
    expect((await screen.findByRole('alert')).textContent).toContain('no space left')
    expect(it).toHaveAttribute('aria-checked', 'true')
    expect(onConfigMutated).not.toHaveBeenCalled()
  })

  it('hides by name, and shows for each saved name what it matches', async () => {
    mocks.getProjectFilter = vi.fn(async () => ({ project: [], exclude: ['alex', '=/Users/alex/shop', 'gone'] }))
    await open('Projects')
    const names = within(await waitFor(() => card('Hide by name')))
    expect(names.getByText('alex').closest('.cb-setting')).toHaveTextContent('Matches 3 projects')
    expect(names.getByText('/Users/alex/shop').closest('.cb-setting')).toHaveTextContent('Matches 1 project')
    expect(names.getByText('gone').closest('.cb-setting')).toHaveTextContent('Matches no project on this computer')
    await user.click(names.getByRole('button', { name: 'Remove gone' }))
    expect(saved().at(-1)!.exclude).toEqual(['alex', '=/Users/alex/shop'])
    await user.type(names.getByRole('textbox'), ' gone ')
    expect(names.getByRole('button', { name: 'Hide' })).toBeDisabled()
    expect(names.getByText('This name is already in the list')).toBeInTheDocument()
    await user.clear(names.getByRole('textbox'))
    await user.type(names.getByRole('textbox'), ' sandbox {Enter}')
    expect(saved().at(-1)!.exclude).toEqual(['alex', '=/Users/alex/shop', 'gone', 'sandbox'])
    expect(names.getByRole('textbox')).toHaveValue('')
  })

  it('shows a few of very many, finds the others and then shows all', async () => {
    mocks.getUnfilteredProjects = vi.fn(async () => ({ projects: Array.from({ length: 300 }, (_, i) => ({ name: `p${i}`, path: `/code/p${i}`, cost: 300 - i, sessions: 2 })) }))
    await open('Projects')
    expect(await screen.findAllByRole('switch')).toHaveLength(25)
    const search = screen.getByRole('searchbox')
    await user.type(search, 'P29')
    expect(screen.getAllByRole('switch')).toHaveLength(11)
    expect(screen.getByText('11 of 300')).toBeInTheDocument()
    await user.type(search, 'nothing')
    expect(screen.queryAllByRole('switch')).toHaveLength(0)
    expect(screen.getByText('No project matches that search.')).toBeInTheDocument()
    await user.clear(search)
    await user.click(screen.getByRole('button', { name: 'Show all 300 projects' }))
    expect(screen.getAllByRole('switch')).toHaveLength(300)
  })
})

describe('Models and prices', () => {
  it('puts a model without a price into the form that fixes it', async () => {
    await open('Models and prices')
    expect(await screen.findByRole('heading', { name: 'mystery-1 has no price' })).toBeInTheDocument()
    expect(mocks.getOverview).toHaveBeenCalledWith('month', 'all')
    await user.click(screen.getByRole('button', { name: 'Counts as…' }))
    expect(screen.getByRole('textbox', { name: 'Name in use' })).toHaveValue('mystery-1')
    expect(screen.getByRole('textbox', { name: 'Counts as' })).toHaveFocus()
    await user.type(screen.getByRole('textbox', { name: 'Counts as' }), 'claude-opus-4-8{Enter}')
    expect(mocks.addAlias).toHaveBeenCalledWith('mystery-1', 'claude-opus-4-8')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name in use' })).toHaveValue(''))
    expect(onConfigMutated).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Enter a price…' }))
    expect(screen.getByRole('textbox', { name: 'Model' })).toHaveValue('mystery-1')
  })

  it('takes a name away without asking, and keeps what was typed when adding fails', async () => {
    mocks.addAlias = vi.fn(async () => NO)
    await open('Models and prices')
    await user.click(await screen.findByRole('button', { name: 'Remove proxy-opus' }))
    expect(mocks.removeAlias).toHaveBeenCalledWith('proxy-opus')
    await user.type(screen.getByRole('textbox', { name: 'Name in use' }), 'a')
    expect(within(card('Models under another name')).getByRole('button', { name: 'Add' })).toBeDisabled()
    await user.type(screen.getByRole('textbox', { name: 'Counts as' }), 'b{Enter}')
    expect((await screen.findByRole('alert')).textContent).toContain('config.json is locked')
    expect(screen.getByRole('textbox', { name: 'Name in use' })).toHaveValue('a')
  })

  it('sends only numbers above zero as a price, and marks the wrong ones', async () => {
    await open('Models and prices')
    const type = async (name: string, text: string) => { const field = screen.getByRole('textbox', { name }); await user.clear(field); if (text) await user.type(field, text) }
    await type('Model', ' own-1 ')
    await type('Input', '1.25')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await type('Output', '-3')
    await type('Cache read', '0')
    expect(alerts()).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(alerts()).toEqual(['Prices are numbers above zero, with a point for decimals.'])
    expect(screen.getByRole('textbox', { name: 'Output' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Cache read' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Input' })).toHaveAttribute('aria-invalid', 'false')
    expect(mocks.setPriceOverride).not.toHaveBeenCalled()
    await type('Output', '10')
    await type('Cache read', '')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(mocks.setPriceOverride).toHaveBeenCalledWith('own-1', { input: 1.25, output: 10 })
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Model' })).toHaveValue(''))
  })

  it('shows what is set and asks before a price goes', async () => {
    await open('Models and prices')
    expect(await screen.findByText('Input $0.2')).toBeInTheDocument()
    expect(line('local/llama')).toContain('Cache read $0.05')
    expect(line('local/llama')).not.toContain('Cache save')
    await user.click(screen.getByRole('button', { name: 'Remove local/llama' }))
    expect(mocks.removePriceOverride).not.toHaveBeenCalled()
    const ask = screen.getByRole('group', { name: /^Your price for local\/llama is removed/ })
    expect(within(ask).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(ask).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove local/llama' }))
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(mocks.removePriceOverride).toHaveBeenCalledWith('local/llama')
  })
})

describe('Computers', () => {
  it('shows this one, the ones nearby and the paired ones, each with what is known', async () => {
    await open('Computers')
    expect(await screen.findByText('AA:11:22:33:44:55:66:77')).toBeInTheDocument()
    expect(line('Sharing')).toContain('On')
    expect(screen.queryByText('codeburn share')).toBeNull()
    expect(line('spare')).toBe('spareFingerprint 7F:2A:…:C4')
    expect(within(card('Found nearby')).queryByText('studio-mini')).toBeNull()
    expect(screen.getByRole('heading', { name: '2 paired computers' })).toBeInTheDocument()
    expect(line('studio-mini')).toContain('$41.2034 sessions')
    expect(line('attic-box')).toContain("Can't be reached right nowno answer from 192.0.2.7")
    expect(line('attic-box')).not.toContain('$')
    expect(screen.getByText('Together $161.30 on 2 devices, at API prices')).toBeInTheDocument()
  })

  it('says how to share when it is off, and nothing certain when it is not known', async () => {
    mocks.getShareStatus = vi.fn(async () => ({ sharing: false }))
    await open('Computers')
    await waitFor(() => expect(line('Sharing')).toContain('Off'))
    expect(screen.getByText('codeburn share')).toBeInTheDocument()
    cleanup()
    mocks.getShareStatus = vi.fn(async () => { throw { kind: 'nonzero', message: 'busy' } })
    await open('Computers')
    await waitFor(() => expect(line('Sharing')).toBe("SharingCan't tell"))
    expect(screen.getByText('codeburn share')).toBeInTheDocument()
    cleanup()
    mocks.getShareStatus = vi.fn(() => new Promise(() => {}))
    await open('Computers')
    await screen.findByText('AA:11:22:33:44:55:66:77')
    expect(screen.queryByText('codeburn share')).toBeNull()
  })

  it('removes a paired computer after asking, and keeps it when that failed', async () => {
    mocks.removeDevice = vi.fn(async () => NO)
    await open('Computers')
    await user.click(await screen.findByRole('button', { name: 'Remove studio-mini' }))
    expect(screen.getByRole('group', { name: /^studio-mini leaves this list/ })).toBeInTheDocument()
    expect(mocks.removeDevice).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(mocks.removeDevice).toHaveBeenCalledWith('studio-mini')
    expect((await screen.findByRole('alert')).textContent).toContain('config.json is locked')
    expect(row('studio-mini')).toBeInTheDocument()
  })

  it('adds nothing together while only this one can be read', async () => {
    mocks.getDevices = vi.fn(async () => ({ ...DEVICES, combined: { ...DEVICES.combined, reachableCount: 1 } }))
    await open('Computers')
    await screen.findByRole('heading', { name: '2 paired computers' })
    expect(screen.queryByText(/^Together/)).toBeNull()
  })

  it('looks again when asked', async () => {
    mocks.getDevicesScan = vi.fn(async () => ({ found: [] }))
    await open('Computers')
    expect(await screen.findByText('None right now.')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Look again' }))
    await waitFor(() => expect(mocks.getDevicesScan).toHaveBeenCalledTimes(2))
  })
})

describe('Export', () => {
  it('needs a folder first, then saves with the id of the tool and says where', async () => {
    await open('Export')
    expect(exportNow()).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Choose…' }))
    expect(line('Folder')).toContain('/Users/alex/Exports')
    await user.click(screen.getByRole('button', { name: 'JSON' }))
    await screen.findByRole('option', { name: 'Grok Build' })
    pick('Tool', 'grok')
    await user.click(exportNow())
    expect(mocks.exportData).toHaveBeenCalledWith('json', 'grok', '/Users/alex/Exports')
    expect(await screen.findByText('Saved to /Users/alex/Exports/codeburn-2026-12-23')).toBeInTheDocument()
    // The folder is a real path and is never told to anyone.
    expect(JSON.stringify(mocks.telemetryTrack!.mock.calls)).not.toContain('/Users')
  })

  it('never says saved when it was not', async () => {
    mocks.exportData = vi.fn(async () => NO)
    await open('Export')
    await user.click(screen.getByRole('button', { name: 'Choose…' }))
    await user.click(exportNow())
    expect((await screen.findByRole('alert')).textContent).toContain('config.json is locked')
    expect(screen.queryByText(/^Saved to/)).toBeNull()
  })

  it('keeps the folder when choosing another is called off', async () => {
    await open('Export')
    await user.click(screen.getByRole('button', { name: 'Choose…' }))
    mocks.chooseDirectory = vi.fn(async () => null)
    await user.click(screen.getByRole('button', { name: 'Choose…' }))
    expect(line('Folder')).toContain('/Users/alex/Exports')
  })
})

describe('Team sync', () => {
  it('reads what the tool really answers', async () => {
    mocks.syncAutoStatus = vi.fn(async () => SYNC)
    expect(await readSync()).toEqual({ on: true, cadence: 'hourly', attribution: true, fingerprint: '7c1e44d09a5b62f38e', acceptedAt: '2026-12-19T14:02:00Z', matches: true, receipts: SYNC.receipts })
    mocks.syncAutoStatus = vi.fn(async () => ({ ...SYNC, killed: true }))
    expect((await readSync()).on).toBe(false)
    mocks.syncAutoStatus = vi.fn(async () => ({ enabled: true }))
    await expect(readSync()).rejects.toThrow()
  })

  it('shows of the address only the server', () => {
    expect(readableTerms(TERMS)).toBe('Server: sync.example.test\n  cost.usd   cost')
    expect(readableTerms('URL: not one')).toBe('Server: …')
  })

  it('is on, with what was accepted, and asks before it stops', async () => {
    mocks.syncAutoStatus = vi.fn(async () => SYNC)
    await open('Team sync')
    expect(await screen.findByRole('heading', { name: 'Team sync is on' })).toBeInTheDocument()
    expect(line('Send')).toBe('SendOnce an hour')
    expect(line('Fingerprint')).toContain('7c1e44d09a5b…')
    expect(document.body).not.toHaveTextContent(SYNC.accepted.fingerprint)
    expect(within(card('The last times')).getAllByText(/^Sent$|something failed/).map(el => [el.textContent, el.classList.contains('cb-alert')])).toEqual([['Sent', false], ['Not sent, something failed', true]])
    await user.click(screen.getByRole('button', { name: 'Stop team sync' }))
    expect(mocks.syncAutoDisable).not.toHaveBeenCalled()
    mocks.syncAutoStatus = vi.fn(async () => ({ configured: false, receipts: [] }))
    await user.click(screen.getByRole('button', { name: 'Stop team sync' }))
    expect(mocks.syncAutoDisable).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { name: 'Team sync is off' })).toBeInTheDocument()
  })

  it('is still on when it could not be stopped', async () => {
    mocks.syncAutoStatus = vi.fn(async () => SYNC)
    mocks.syncAutoDisable = vi.fn(async () => NO)
    await open('Team sync')
    await user.click(await screen.findByRole('button', { name: 'Stop team sync' }))
    await user.click(screen.getByRole('button', { name: 'Stop team sync' }))
    expect((await screen.findByRole('alert')).textContent).toContain('config.json is locked')
    expect(screen.getByRole('heading', { name: 'Team sync is on' })).toBeInTheDocument()
  })

  it('can only be accepted once exactly that is on screen', async () => {
    const answers: Array<(value: unknown) => void> = []
    mocks.syncAutoEnable = vi.fn(() => new Promise(resolve => { answers.push(resolve) }))
    await open('Team sync')
    await user.click(await screen.findByRole('button', { name: 'Set it up' }))
    const accept = () => screen.getByRole('button', { name: 'Accept and start' })
    expect(mocks.syncAutoEnable).toHaveBeenLastCalledWith('daily', false, false)
    expect(accept()).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Once an hour' }))
    expect(mocks.syncAutoEnable).toHaveBeenLastCalledWith('hourly', false, false)
    // The answer to the first question comes late and is not the one asked now.
    await act(async () => { answers[0]!({ ok: true, disclosure: 'daily terms' }) })
    expect(accept()).toBeDisabled()
    await act(async () => { answers[1]!({ ok: true, disclosure: TERMS }) })
    expect(screen.getByText(/Server: sync\.example\.test/)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('key=abc')
    await user.click(accept())
    expect(mocks.syncAutoEnable).toHaveBeenLastCalledWith('hourly', false, true)
    mocks.syncAutoStatus = vi.fn(async () => SYNC)
    await act(async () => { answers[2]!(OK) })
    expect(await screen.findByRole('heading', { name: 'Team sync is on' })).toBeInTheDocument()
  })

  it('never says it is on when accepting failed', async () => {
    mocks.syncAutoEnable = vi.fn(async (_c: string, _a: boolean, accept: boolean) => accept ? NO : { ok: true, disclosure: TERMS })
    await open('Team sync')
    await user.click(await screen.findByRole('button', { name: 'Set it up' }))
    await user.click(await waitFor(() => { const it = screen.getByRole('button', { name: 'Accept and start' }); expect(it).toBeEnabled(); return it }))
    expect(alerts()).toEqual(['Team sync was not turned on.config.json is locked'])
    expect(screen.queryByRole('heading', { name: 'Team sync is on' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('heading', { name: 'Team sync is off' })).toBeInTheDocument()
  })

  it('says why it cannot be set up', async () => {
    mocks.syncAutoEnable = vi.fn(async () => ({ ok: false, stderr: 'run codeburn sync setup first' }))
    await open('Team sync')
    await user.click(await screen.findByRole('button', { name: 'Set it up' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Team sync can't be set up yet.run codeburn sync setup first")
    expect(screen.getByRole('button', { name: 'Accept and start' })).toBeDisabled()
  })

  it('calls nothing changed that the tool could not compare', async () => {
    mocks.syncAutoStatus = vi.fn(async () => ({ ...SYNC, currentMatches: undefined }))
    await open('Team sync')
    expect(await screen.findByRole('heading', { name: 'Team sync is on' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'What would be sent has changed' })).toBeNull()
  })

  it('starts from what was accepted when that has changed', async () => {
    mocks.syncAutoStatus = vi.fn(async () => ({ ...SYNC, currentMatches: false }))
    await open('Team sync')
    expect(await screen.findByRole('heading', { name: 'What would be sent has changed' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Read it' }))
    expect(mocks.syncAutoEnable).toHaveBeenLastCalledWith('hourly', true, false)
  })
})

describe('Privacy', () => {
  it('says for each way out whether it is open, also when it cannot tell', async () => {
    mocks.syncAutoStatus = vi.fn(async () => { throw new Error('old tool') })
    await open('Privacy')
    await waitFor(() => expect(line('Team sync')).toContain("Can't tell"))
    expect(line('Paired computers')).toContain('Computers you paired can read your usage over your network')
    cleanup()
    mocks.syncAutoStatus = vi.fn(async () => SYNC)
    mocks.getShareStatus = vi.fn(async () => ({ sharing: false }))
    await open('Privacy')
    await waitFor(() => expect(line('Paired computers')).toContain('No other computer can read your usage from here'))
    await waitFor(() => expect(row(/^On\. It is sent to your team/)).toBeInTheDocument())
  })

  it('leads to where each is changed', async () => {
    await open('Privacy')
    await user.click(await screen.findByRole('button', { name: 'Manage: Paired computers' }))
    expect(screen.getByRole('button', { name: 'Computers' })).toHaveAttribute('aria-current', 'page')
    await user.click(screen.getByRole('button', { name: 'Privacy' }))
    await user.click(screen.getByRole('button', { name: 'Manage: Team sync' }))
    expect(screen.getByRole('button', { name: 'Team sync' })).toHaveAttribute('aria-current', 'page')
    await user.click(screen.getByRole('button', { name: 'Privacy' }))
    await user.click(within(card('What is kept here')).getByRole('button', { name: 'Export' }))
    expect(screen.getByRole('heading', { name: 'Export your usage' })).toBeInTheDocument()
  })

  it('tells that statistics are on only once they are, and says nothing on the way out', async () => {
    let status = { installId: 'x', country: null, enabled: false, defaultEnabled: true, onboarded: true, persisted: true }
    mocks.setTelemetryEnabled = vi.fn(async (enabled: boolean) => status = { ...status, enabled })
    await open('Privacy')
    const it = await screen.findByRole('switch', { name: 'Anonymous usage statistics' })
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'true')
    expect(mocks.telemetryTrack!.mock.calls).toEqual([['settings_change', { setting: 'telemetry', value: true }]])
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(mocks.telemetryTrack).toHaveBeenCalledTimes(1)
    expect(alerts()).toEqual([])
  })

  it('says when the choice about statistics was not saved, or only for now', async () => {
    mocks.setTelemetryEnabled = vi.fn(async () => { throw new Error('disk full') })
    await open('Privacy')
    const it = await screen.findByRole('switch', { name: 'Anonymous usage statistics' })
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(alerts()).toEqual(['Not saved. The old value is back.disk full'])
    mocks.setTelemetryEnabled = vi.fn(async () => ({ installId: 'x', country: null, enabled: true, defaultEnabled: true, onboarded: true, persisted: false }))
    await user.click(it)
    expect(alerts()).toEqual(['This could not be saved. It lasts until CodeBurn closes.'])
    expect(mocks.telemetryTrack).toHaveBeenCalledTimes(1)
    cleanup()
    // Asked for, and still off: the switch shows what is, and nothing is told.
    mocks.telemetryStatus = mocks.setTelemetryEnabled = vi.fn(async () => ({ installId: 'x', country: null, enabled: false, defaultEnabled: true, onboarded: true, persisted: true }))
    await open('Privacy')
    await user.click(await screen.findByRole('switch', { name: 'Anonymous usage statistics' }))
    expect(screen.getByRole('switch', { name: 'Anonymous usage statistics' })).toHaveAttribute('aria-checked', 'false')
    expect(mocks.telemetryTrack).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'What is sent' }))
    expect(mocks.openExternal).toHaveBeenCalledWith('https://www.codeburn.app/telemetry')
  })

  it('clears the saved pages and nothing else', async () => {
    stored.set('codeburn.theme', 'dark')
    const plans = renderHook(() => usePolled(async () => STATUS, [], { memoKey: 'plans', intervalMs: null }))
    const saved = () => [...stored.keys()].filter(key => key.startsWith('codeburn.reportSnapshot.v1.'))
    await waitFor(() => expect(saved()).toHaveLength(1))
    plans.unmount()
    await open('Privacy')
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(row('Saved pages')).toHaveTextContent('Cleared. Pages are read afresh')
    expect(saved()).toEqual([])
    expect(stored.get('codeburn.theme')).toBe('dark')
  })
})

describe('Menu bar', () => {
  beforeEach(() => {
    mocks.platform = 'win32'
    mocks.companionStatus = vi.fn(async () => ({ supported: true, menuBar: true, sidebar: true, store: false }))
    let prefs = TRAY
    mocks.setTrayAppPref = vi.fn(async patch => prefs = { ...prefs, app: { ...prefs.app, ...patch } })
    mocks.setTrayDockPref = vi.fn(async patch => prefs = { ...prefs, dock: { ...prefs.dock, ...patch } })
    mocks.setLaunchAtLogin = vi.fn(async on => prefs = { ...prefs, launchAtLogin: on })
  })

  it('writes each setting under the name its app reads', async () => {
    let prefs: TrayPrefs = { ...TRAY, dock: { ...TRAY.dock, providers: ['claude', 'codex'] } }
    mocks.trayPrefs = vi.fn(async () => prefs)
    mocks.setTrayDockPref = vi.fn(async patch => prefs = { ...prefs, dock: { ...prefs.dock, ...patch } })
    await open('Menu bar')
    await screen.findByRole('combobox', { name: 'Show' })
    const change = async (label: string, value: string, call: Name, patch: unknown) => { pick(label, value); await waitFor(() => expect(mocks[call]).toHaveBeenLastCalledWith(patch)); await waitFor(() => expect(screen.getByRole('combobox', { name: label })).toBeEnabled()) }
    await change('Show', 'tokens', 'setTrayAppPref', { metric: 'tokens' })
    await change('For', 'week', 'setTrayAppPref', { menubarPeriod: 'week' })
    await change('Color', 'blue', 'setTrayAppPref', { accent: 'blue' })
    await change('Usage', '300', 'setTrayAppPref', { usageRefreshSeconds: 300 })
    await change('Plan limits', '300', 'setTrayAppPref', { quotaCadenceSeconds: 300 })
    await change('Terminal', 'powershell', 'setTrayAppPref', { terminal: 'powershell' })
    await change('Surface', 'glass', 'setTrayDockPref', { theme: 'glass' })
    await change('Ring', 'squircle', 'setTrayDockPref', { gaugeShape: 'squircle' })
    await change('At rest', 'codex', 'setTrayDockPref', { preferred: 'codex' })
    await user.click(screen.getByRole('switch', { name: 'Show the number' }))
    expect(mocks.setTrayAppPref).toHaveBeenLastCalledWith({ trayBadge: true })
    await user.click(screen.getByRole('switch', { name: 'Open at sign-in' }))
    expect(mocks.setLaunchAtLogin).toHaveBeenLastCalledWith(true)
    await user.click(screen.getByRole('switch', { name: 'Show the Capacity Dock' }))
    expect(mocks.setTrayDockPref).toHaveBeenLastCalledWith({ enabled: false })
  })

  it('shows a choice at once and goes back when it was not saved', async () => {
    let refuse = () => {}
    mocks.setTrayAppPref = vi.fn(() => new Promise((_, reject) => { refuse = () => reject(new Error('the file is open elsewhere')) }))
    await open('Menu bar')
    const it = await screen.findByRole('switch', { name: 'Show the number' })
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'true')
    await act(async () => refuse())
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(alerts()).toEqual(['Not saved. The old value is back.the file is open elsewhere'])
  })

  it('is not saved when no answer comes back', async () => {
    mocks.setLaunchAtLogin = vi.fn(async () => null)
    await open('Menu bar')
    const it = await screen.findByRole('switch', { name: 'Open at sign-in' })
    await user.click(it)
    expect(it).toHaveAttribute('aria-checked', 'false')
    expect(alerts()).toEqual(['Not saved. The old value is back.'])
  })

  it('sends of a drag only the newest size', async () => {
    const answers: Array<() => void> = []
    mocks.setTrayDockPref = vi.fn(patch => new Promise(resolve => { answers.push(() => resolve({ ...TRAY, dock: { ...TRAY.dock, ...patch } })) }))
    await open('Menu bar')
    const size = await screen.findByRole('slider')
    for (const value of ['0.7', '0.8', '0.9']) fireEvent.change(size, { target: { value } })
    expect(mocks.setTrayDockPref!.mock.calls).toEqual([[{ scale: 0.7 }]])
    expect(size).toHaveAttribute('aria-valuetext', '90%')
    await act(async () => answers[0]!())
    expect(mocks.setTrayDockPref!.mock.calls.at(-1)).toEqual([{ scale: 0.9 }])
    expect(mocks.setTrayDockPref).toHaveBeenCalledTimes(2)
    await act(async () => answers[1]!())
    expect(size).toHaveValue('0.9')
  })

  it('keeps the last connected plan on the dock, and lets a lost one go', async () => {
    mocks.trayPrefs = vi.fn(async () => ({ ...TRAY, dock: { ...TRAY.dock, providers: ['claude', 'copilot'] } }))
    mocks.getQuota = vi.fn(async () => [quota('claude', 'connected'), quota('codex', 'disconnected')])
    await open('Menu bar')
    const claude = await screen.findByRole('switch', { name: 'Claude on the Capacity Dock' })
    await waitFor(() => expect(claude).toBeDisabled())
    expect(row('The dock needs at least one connected plan')).toHaveTextContent('Claude')
    expect(screen.queryByRole('switch', { name: 'Codex on the Capacity Dock' })).toBeNull()
    expect(row('Not connected')).toHaveTextContent('Copilot')
    await user.click(screen.getByRole('switch', { name: 'Copilot on the Capacity Dock' }))
    expect(mocks.setTrayDockPref).toHaveBeenLastCalledWith({ providers: ['claude'] })
  })

  it('leaves the start at sign-in to Windows where Windows decides', async () => {
    mocks.trayPrefs = vi.fn(async () => ({ ...TRAY, launchAtLoginManaged: true }))
    await open('Menu bar')
    await user.click(await screen.findByRole('button', { name: 'Open Startup Apps' }))
    expect(mocks.openExternal).toHaveBeenCalledWith('ms-settings:startupapps')
    expect(screen.queryByRole('switch', { name: 'Open at sign-in' })).toBeNull()
  })

  it('says when its settings could not be read', async () => {
    mocks.trayPrefs = vi.fn(async () => { throw new Error('no such file') })
    await open('Menu bar')
    expect(await screen.findByRole('alert')).toHaveTextContent('no such file')
    mocks.trayPrefs = vi.fn(async () => TRAY)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('switch', { name: 'Show the number' })).toBeInTheDocument()
  })
})

describe('About', () => {
  const update = (extra: object) => { mocks.getUpdateStatus = vi.fn(async () => ({ currentVersion: '0.9.29', latestVersion: '0.9.30', updateAvailable: true, tag: 'v0.9.30', ...extra })) }

  it('calls it the newest only when that was looked up', async () => {
    await open('About')
    expect(await screen.findByText('Version 0.9.29')).toBeInTheDocument()
    await waitFor(() => expect(line('Updates')).toContain("You're on the latest version"))
    cleanup()
    update({ latestVersion: null, updateAvailable: false })
    await open('About')
    await waitFor(() => expect(line('Updates')).toContain('Not checked yet'))
  })

  it('offers the step that comes next', async () => {
    update({ install: 'available' })
    await open('About')
    await user.click(await screen.findByRole('button', { name: 'Update' }))
    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1)
    cleanup()
    update({ install: 'ready', installFailed: true })
    await open('About')
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(mocks.installUpdate).toHaveBeenCalledTimes(1)
    cleanup()
    update({})
    await open('About')
    await user.click(await screen.findByRole('button', { name: 'Download' }))
    expect(mocks.openExternal!.mock.calls[0]![0]).toContain('v0.9.30')
    cleanup()
    update({ storeManaged: true })
    await open('About')
    expect(await screen.findByText('The Microsoft Store keeps this app up to date')).toBeInTheDocument()
    expect(document.querySelectorAll('.cb-settings-cards button')).toHaveLength(0)
  })

  it('names the keys of this system', async () => {
    await open('About')
    expect(card('Keyboard')).toHaveTextContent('⌘1 to ⌘9')
    cleanup()
    mocks.platform = 'win32'
    await open('About')
    expect(card('Keyboard')).toHaveTextContent('Ctrl+1 to Ctrl+9')
    expect(card('Keyboard')).toHaveTextContent('Alt+←')
  })
})

describe('Plans', () => {
  it('never asks a service that is off, and looks into the keychain only for a person', async () => {
    mocks.getQuota = vi.fn(async () => [quota('claude', 'keychainUnchecked'), quota('codex', 'connected', { planLabel: 'Plus' })])
    const view = await open('Plans')
    expect(await screen.findByRole('button', { name: 'Check now' })).toBeInTheDocument()
    expect(mocks.getQuota).toHaveBeenLastCalledWith(false, [])
    await user.click(screen.getByRole('switch', { name: 'Codex live quota' }))
    await waitFor(() => expect(mocks.getQuota).toHaveBeenLastCalledWith(false, ['codex']))
    expect(row('Codex')).toHaveTextContent('Off. Never asked')
    expect(readDisabledProviders()).toEqual(['codex'])
    // Of a service the tool said nothing about, nothing is said.
    expect(screen.queryByText('Gemini')).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(mocks.getQuota).toHaveBeenLastCalledWith(true, ['codex']))
    view.rerender(<SettingsPage period="month" refreshToken={1} />)
    await waitFor(() => expect(mocks.getQuota).toHaveBeenLastCalledWith(false, ['codex']))
    view.rerender(<SettingsPage period="month" refreshToken={2} userRefreshToken={1} />)
    await waitFor(() => expect(mocks.getQuota).toHaveBeenLastCalledWith(true, ['codex']))
  })

  it('calls a plan connected only when it was read, and shows how to connect the others', async () => {
    mocks.getQuota = vi.fn(async () => [quota('claude', 'transientFailure'), quota('codex', 'disconnected'), quota('gemini', 'connected')])
    await open('Plans')
    expect(await screen.findByText('Waiting for the command line tool')).toBeInTheDocument()
    expect(line('Gemini')).toContain('Connected')
    expect(line('Claude')).not.toContain('Connected')
    await user.click(screen.getByText('How to connect'))
    expect(screen.getByText('codex login')).toBeInTheDocument()
  })

  it('adds and removes a plan set by hand, and asks before it goes', async () => {
    await open('Plans')
    expect(await screen.findByText('$20.00 a month, 25% used')).toBeInTheDocument()
    expect(row('$200.00 a month, 24% used')).toHaveTextContent('Your login is used instead of this one')
    expect(row('$20.00 a month, 25% used')).not.toHaveTextContent('Your login')
    const options = within(screen.getByRole('combobox', { name: 'Add a plan' })).getAllByRole('option').map(el => el.textContent)
    expect(options.join()).not.toMatch(/Claude|Codex|ChatGPT/)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(mocks.setPlan).toHaveBeenCalledWith('cursor-pro', 'cursor')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Cursor Pro' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Remove Cursor Pro' }))
    expect(mocks.resetPlan).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(mocks.resetPlan).toHaveBeenCalledWith('cursor')
    await user.click(screen.getByRole('button', { name: 'Open Plans' }))
    expect(onNavigate).toHaveBeenCalledWith('plans')
  })
})

describe('the same numbers as before', () => {
  const amounts = (el: Element) => {
    const texts: string[] = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    while (walk.nextNode()) texts.push(walk.currentNode.textContent!)
    return (texts.join(' ').match(/\$[\d,.]*\d/g) ?? []).sort()
  }

  it('shows the amounts the old panes showed', async () => {
    const both = async (old: SettingsPane, part: string, ready: () => Promise<unknown>) => {
      render(<OldSettings period="month" initialPane={old} />)
      await ready()
      const was = amounts(document.body)
      cleanup()
      clearPolledMemo()
      await open(part)
      await ready()
      const now = amounts(document.querySelector('.cb-settings-cards')!)
      cleanup()
      clearPolledMemo()
      return { was, now }
    }
    const projects = await both('projects', 'Projects', () => screen.findAllByRole('switch'))
    expect(projects.now).toEqual(projects.was)
    expect(projects.now.length).toBe(2)
    const computers = await both('devices', 'Computers', () => screen.findByText(/41\.20/))
    expect(computers.now).toEqual(['$161.30', '$41.20'])
    // It named only how many there are, and called a computer it could not reach $0.00.
    expect(computers.was).toEqual(['$0.00', '$41.20'])
  })
})
