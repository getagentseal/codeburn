/// Every Claude account the dock's Claude card lists, as `codeburn claude-accounts` stores
/// them: the config folders in their order, then the accounts read before that no folder is
/// signed in to now. Port of mac/.../Data/ClaudeAccounts.swift.
///
/// Reading an account asks its provider, so all of them are read in one CLI run, at most every
/// ten minutes, and left alone longer after a refusal.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import type { DockPrefs } from './dockPrefs'
import type { QuotaState, QuotaWindow } from './quota'

export type AccountReading = { plan: string | null; windows: QuotaWindow[]; at: number; isLive: boolean }

export type ClaudeAccount = {
  id: string
  name: string
  /// Null for a remembered account.
  folder: string | null
  /// The login this row stands for: a reading of any other one is never shown in it.
  accountId: string | null
  reading: AccountReading | null
  isSignedOut: boolean
  /// Where a remembered account was last read.
  lastFolderId?: string
}

type Row = {
  id: string
  label?: string
  path?: string
  available?: boolean
  plan?: string
  windows?: QuotaWindow[]
  state?: string
  lastReading?: { at: string; plan?: string; windows: QuotaWindow[]; folder?: string }
  account?: { id: string; label: string; named?: boolean }
}

/// The part of the CLI's JSON that `claude-accounts list` and `quota` share.
export type AccountsReport = { providers?: Row[]; claudeProfiles?: Row[]; claudeAccounts?: Row[] }

const MINUTE = 60_000
const PAUSE_MS = { betweenReads: 10 * MINUTE, refused: 60 * MINUTE }
/// Past the read interval with room for a slow read, so a reading that is due again any
/// moment does not flicker between current and old.
const CURRENT_MS = 15 * MINUTE

export function isCurrent(reading: AccountReading, now = Date.now()): boolean {
  return reading.isLive && now - reading.at <= CURRENT_MS
}

function storedReading(stored: Row['lastReading']): AccountReading | null {
  const at = stored ? Date.parse(stored.at) : NaN
  return stored && !Number.isNaN(at) ? { plan: stored.plan ?? null, windows: stored.windows, at, isLive: false } : null
}

const notLive = (reading: AccountReading | null) => reading && { ...reading, isLive: false }

/// The accounts of a `claude-accounts list` answer, each with the reading already held for it.
export function listedAccounts(report: AccountsReport, previous: ClaudeAccount[]): ClaudeAccount[] {
  const folders = (report.claudeProfiles ?? []).flatMap((row): ClaudeAccount[] => {
    if (row.label === undefined || row.path === undefined) return []
    const accountId = row.account?.id ?? null
    const held = previous.find(account => account.id === row.id && account.accountId === accountId)
    const sameLogin = previous.find(account => account.accountId !== null && account.accountId === accountId && account.reading)
    return [{
      id: row.id,
      name: row.account?.named ? row.account.label : row.label,
      folder: row.path,
      accountId,
      reading: held?.reading ?? sameLogin?.reading ?? null,
      isSignedOut: held?.isSignedOut ?? false,
    }]
  })
  const remembered = (report.claudeAccounts ?? []).flatMap((row): ClaudeAccount[] => row.label === undefined ? [] : [{
    id: row.id, name: row.label, folder: null, accountId: row.id,
    reading: storedReading(row.lastReading), isSignedOut: false, lastFolderId: row.lastReading?.folder,
  }])
  return [...folders, ...remembered]
}

const claudeRow = (report: AccountsReport) => report.providers?.find(row => row.id === 'claude')

/// The accounts with what a `quota --claude-profiles` answer says about them. With one folder
/// on disk the CLI lists no profiles, and its Claude row is the first folder's.
export function withReadings(accounts: ClaudeAccount[], report: AccountsReport, now: number): ClaudeAccount[] {
  return accounts.map((account, index) => {
    if (account.folder === null) return account
    const row = report.claudeProfiles?.find(({ id }) => id === account.id) ?? (index === 0 ? claudeRow(report) : undefined)
    if (!row?.windows) return { ...account, reading: notLive(account.reading) }
    // Another login since the list: the next list gives the row its name.
    if ((row.account?.id ?? null) !== account.accountId) return { ...account, reading: null }
    const isSignedOut = row.state === 'noLogin'
    const reading = row.available
      ? { plan: row.plan ?? null, windows: row.windows, at: now, isLive: true }
      : isSignedOut ? null : storedReading(row.lastReading) ?? notLive(account.reading)
    return { ...account, isSignedOut, reading }
  })
}

/// How long to leave the accounts alone after this answer.
export function pauseAfter(report: AccountsReport): number {
  const first = claudeRow(report)
  const isRefused = (report.claudeProfiles ?? (first ? [first] : []))
    .some(({ available, state }) => !available && state !== 'noLogin' && state !== 'loginExpired')
  return isRefused ? PAUSE_MS.refused : PAUSE_MS.betweenReads
}

/// The rows of the Claude card, or none while fewer than two accounts are known. The quota
/// store reads the first folder far more often, so the row of that login and the ring agree.
export function cardAccounts(accounts: ClaudeAccount[], quota: QuotaState): ClaudeAccount[] {
  const shown: ClaudeAccount[] = []
  for (const listed of accounts) {
    // A folder read without a known login may be showing the account last read there.
    if (listed.folder === null && shown.some(row => row.id === listed.lastFolderId && row.accountId === null && row.reading?.isLive)) continue
    const account = withOwnReading(listed, quota)
    const twin = account.accountId === null ? -1 : shown.findIndex(({ accountId }) => accountId === account.accountId)
    if (twin === -1) shown.push(account)
    else if ((account.reading?.at ?? 0) > (shown[twin].reading?.at ?? 0)) shown[twin] = account
  }
  return shown.length > 1 ? shown : []
}

function withOwnReading(account: ClaudeAccount, quota: QuotaState): ClaudeAccount {
  const own = quota.providers.find(({ id }) => id === 'claude')
  if (account.folder === null || account.accountId === null || own?.account?.id !== account.accountId) return account
  if (quota.fetchedAt === null || quota.fetchedAt <= (account.reading?.at ?? 0)) return account
  const reading = own.available
    ? { plan: own.plan ?? null, windows: own.windows, at: quota.fetchedAt, isLive: true }
    : notLive(account.reading)
  return { ...account, reading }
}

/// A share read before the window reset says nothing about the window running now, and an old
/// one without a reset time may be from any window.
function applies(window: QuotaWindow, reading: AccountReading, now: number): boolean {
  return window.resetsAt === undefined ? isCurrent(reading, now) : Date.parse(window.resetsAt) > now
}

export function accountWindow(account: ClaudeAccount, label: string, now = Date.now()): QuotaWindow | null {
  const { reading } = account
  return reading?.windows.find(row => row.label === label && applies(row, reading, now)) ?? null
}

/// Limits beside the 5 hours and the week, such as one model's week, fullest first.
export function otherLimits(account: ClaudeAccount, now = Date.now()): QuotaWindow[] {
  const { reading } = account
  return (reading?.windows ?? [])
    .filter(row => row.label !== '5-hour' && row.label !== 'Weekly' && applies(row, reading!, now))
    .sort((a, b) => b.usedPct - a.usedPct)
}

export function ageLabel(at: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.floor((now - at) / MINUTE))
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

/// Separate rings already read every folder on the quota cadence, and a dock without a working
/// Claude has no card to fill.
function mayReadAccounts(quota: QuotaState, prefs: DockPrefs): boolean {
  const claude = quota.providers.find(({ id }) => id === 'claude') as Row | undefined
  const separate = prefs.claudeProfiles === 'separate' && quota.claudeProfiles.length > 1
  const isAnswering = claude?.available || claude?.state === 'loginExpired' || claude?.state === 'rejected'
  return prefs.enabled && !separate && !quota.retrying && isAnswering === true
    && (prefs.providers.length === 0 || prefs.providers.includes('claude'))
}

/// The CLI's own words from the error the Rust layer wraps them in.
export function cliMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const message = (/^codeburn CLI exited [^:]+: [^:]+: ([\s\S]*)$/.exec(raw)?.[1] ?? raw).trim()
  return /unknown (option|command)/.test(message) ? 'Update the CodeBurn CLI to add and name accounts.' : message
}

type Listener = (accounts: ClaudeAccount[]) => void

let accounts: ClaudeAccount[] = []
let listeners: Listener[] = []
let newestLoad = 0
let readInFlight = false
let nextReadAt = 0
let listedPoll: number | null = null
const loginsSeen = new Set<string>()

function publish(next: ClaudeAccount[]) {
  accounts = next
  for (const listener of listeners) listener(accounts)
}

/// Lists the accounts without reading a login. A folder or a login never listed before is read at
/// the next chance, whatever the wait.
export async function loadClaudeAccounts(): Promise<void> {
  const load = ++newestLoad
  const report = await invoke<AccountsReport>('claude_accounts')
  if (load !== newestLoad) return
  const next = listedAccounts(report, accounts)
  const known = loginsSeen.size
  for (const { id, folder, accountId } of next) if (folder !== null) loginsSeen.add(`${id} ${accountId}`)
  if (loginsSeen.size > known) nextReadAt = 0
  publish(next)
}

export async function addClaudeAccount(folder: string): Promise<void> {
  await invoke('add_claude_account', { folder })
  await loadClaudeAccounts()
}

export async function renameClaudeAccount(account: ClaudeAccount, name: string): Promise<void> {
  await invoke('rename_claude_account', { account: account.accountId ?? account.folder, name })
  await loadClaudeAccounts()
}

/// Lists several accounts again at every quota poll, so another login gets its own row, and reads
/// them all in one CLI run, seldom.
export async function refreshClaudeAccounts(quota: QuotaState, prefs: DockPrefs, now = Date.now()): Promise<void> {
  if (!mayReadAccounts(quota, prefs) || readInFlight) return
  if (now < nextReadAt && (accounts.length < 2 || quota.fetchedAt === listedPoll)) return
  readInFlight = true
  listedPoll = quota.fetchedAt
  try {
    const isListed = await loadClaudeAccounts().then(() => true, () => false)
    if (now < nextReadAt) return
    const usualWait = now + PAUSE_MS.betweenReads
    nextReadAt = usualWait
    if (!isListed || cardAccounts(accounts, quota).length === 0) return
    const report = await invoke<AccountsReport>('read_claude_accounts').catch(() => null)
    // An account added during the run was not in it, and is due at once.
    if (nextReadAt === usualWait) nextReadAt = now + (report ? pauseAfter(report) : PAUSE_MS.refused)
    publish(report
      ? withReadings(accounts, report, Date.now())
      : accounts.map(account => ({ ...account, reading: notLive(account.reading) })))
  } finally {
    readInFlight = false
  }
}

/// The settings window and the dock each hold a copy of this store, so a folder added or a
/// name changed in one reaches the other through Rust.
export function subscribeClaudeAccounts(listener: Listener): () => void {
  listeners.push(listener)
  listener(accounts)
  let cancelled = false
  let stop: (() => void) | null = null
  void listen('codeburn://claude-configs-changed', () => {
    void loadClaudeAccounts().catch(() => {})
  }).then(fn => {
    if (cancelled) fn()
    else stop = fn
  })
  return () => {
    cancelled = true
    stop?.()
    listeners = listeners.filter(l => l !== listener)
  }
}
