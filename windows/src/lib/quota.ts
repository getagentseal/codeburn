/// The one live-quota source the page has. Everything that shows a provider's remaining
/// capacity -- the tab strip capsules and their hover popover, the warning row above the
/// strip, the Plan insight, the settings window -- reads this store, so one CLI spawn per
/// cadence feeds them all instead of each surface polling on its own. The cadence is the
/// settings window's Quota Refresh setting, two minutes by default.
///
/// Port of the macOS quota path (Data/QuotaSummary.swift for the presentation types,
/// SubscriptionRefreshBackoff in CodeBurnApp.swift for the retry schedule). The CLI's
/// `quota --format json` is flatter than the mac's per-provider adapters: it collapses the
/// connection state into `available` plus an optional `error`, so the six-way Connection
/// enum is reconstructed from those two fields plus what the store itself knows about the
/// refresh in flight.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { subscribeSettings } from './appSettings'
import { MS_PER_DAY, clockLabel } from './dates'

export type Severity = 'normal' | 'warning' | 'critical' | 'danger'

/// Four tiers, from QuotaSummary.severity: below 50% is headroom, then yellow, orange, red.
export function severity(percent: number): Severity {
  if (percent >= 90) return 'danger'
  if (percent >= 75) return 'critical'
  if (percent >= 50) return 'warning'
  return 'normal'
}

/// `runsOutAt` and `lastsUntilReset` are the recent-pace forecast Rust writes into the windows
/// it watches (quota_crossing.rs); a window it does not watch, or cannot date yet, has neither.
export type QuotaWindow = { label: string; usedPct: number; resetsAt?: string; runsOutAt?: string; lastsUntilReset?: boolean }

/// The glance value: every provider on the same billing horizon, weekly if there is one, else
/// monthly, else the window nearest exhaustion. Empty stays null rather than posing as 0%.
export function headlineWindow(windows: QuotaWindow[]): QuotaWindow | null {
  const find = (needle: string) => windows.find((row) => row.label.toLowerCase().includes(needle))
  return (
    find('week') ??
    find('month') ??
    windows.reduce<QuotaWindow | null>((worst, row) => (worst && worst.usedPct >= row.usedPct ? worst : row), null)
  )
}

/// What one ring draws, from CapacityDockGauge on the mac. A full limit's `until` is null when
/// its reset time is not known.
export type Gauge =
  | { kind: 'window'; window: QuotaWindow }
  | { kind: 'full'; window: QuotaWindow; until: number | null }
  | { kind: 'unknown' }

// The CLI names Codex's allowance "Monthly usage limit · 1 / 2 credits · limit reached".
const PERIOD =
  /week|month|hour|daily|minute|rate limit|-(day|min)$|^[\d.,]+ \/ [\d.,]+ credits$|^limit reached$/i
/// Pools that pay for work past a full "Monthly".
const POOLS = ['Auto', 'API', 'On-demand', 'Team pool', 'Team on-demand']

/// The model, model group or pool a window covers: "Opus" for "Weekly · Opus", empty for "Weekly".
function scopeOf(window: QuotaWindow): string {
  return window.label.split(' · ').filter((part) => !PERIOD.test(part)).join(' · ')
}

/// The full windows that stop work. Several groups are alternatives: work resumes with the first
/// of them.
function usedUpGroups(windows: QuotaWindow[], shown: QuotaWindow): QuotaWindow[][] {
  const full = windows.filter((row) => row.usedPct >= 100)
  const group = (scope: string) => full.filter((row) => scopeOf(row) === scope)
  const wholeTool = group('')
  if (wholeTool.length > 0) {
    return windows.some((row) => POOLS.includes(row.label) && row.usedPct < 100) ? [] : [wholeTool]
  }
  const scopes = [...new Set(windows.map(scopeOf))]
  if (scopes.includes('')) return []
  const groups = scopes.every((scope) => group(scope).length > 0) ? scopes.map(group) : [group(scopeOf(shown))]
  return groups.filter((rows) => rows.length > 0)
}

/// Within one group, work resumes with the last full window to reset.
function waitFor(group: QuotaWindow[], fetchedAt: number | null, now: number): Exclude<Gauge, { kind: 'window' }> {
  const dated = group.map((window) => ({ window, until: Date.parse(window.resetsAt ?? '') }))
  // A reading older than the reset says nothing about the new cycle yet.
  const waiting = dated.filter(({ until }) => !(until <= now && (fetchedAt ?? 0) < until))
  if (waiting.length === 0) return { kind: 'unknown' }
  const undated = waiting.find(({ until }) => !(until > now))
  if (undated) return { kind: 'full', window: undated.window, until: null }
  return { kind: 'full', ...waiting.reduce((last, row) => (row.until > last.until ? row : last)) }
}

/// A used-up limit wins over the headline: a week at 42% must not hide 5 hours that are full.
export function gaugeFor(windows: QuotaWindow[], fetchedAt: number | null, now = Date.now()): Gauge {
  const shown = headlineWindow(windows)
  if (!shown) return { kind: 'unknown' }
  const waits = usedUpGroups(windows, shown).map((group) => waitFor(group, fetchedAt, now))
  if (waits.length === 0) {
    const hasReset = shown.usedPct >= 100 && waitFor([shown], fetchedAt, now).kind === 'unknown'
    return hasReset ? { kind: 'unknown' } : { kind: 'window', window: shown }
  }
  const until = (gauge: Gauge) => (gauge.kind === 'full' ? gauge.until ?? Infinity : -Infinity)
  return waits.reduce((first, wait) => (until(wait) < until(first) ? wait : first))
}

export function gaugeLabel(gauge: Gauge, now = Date.now()): string {
  if (gauge.kind === 'unknown') return '--'
  if (gauge.kind === 'window') return `${pct(gauge.window.usedPct)}%`
  return gauge.until === null ? 'Full' : waitLabel(gauge.until - now)
}

/// The time until the reset, or when the recent pace runs out before it. A full limit already
/// shows its wait as the number.
export function resetLine(gauge: Gauge, now = Date.now()): { text: string; runsOut: boolean } | null {
  if (gauge.kind !== 'window') return null
  const resetsAt = Date.parse(gauge.window.resetsAt ?? '')
  if (!(resetsAt > now)) return null
  const runsOutAt = Date.parse(gauge.window.runsOutAt ?? '')
  // Beyond six days a weekday could be read as the one this week.
  if (runsOutAt < Math.min(resetsAt, now + 6 * MS_PER_DAY)) {
    // Overdue since the last reading: neither the old warning nor a calm wait is true.
    if (runsOutAt <= now) return null
    // "15:40" today, "Tue" otherwise: a weekday and a clock do not fit the rail.
    return { text: `out ${clockLabel(new Date(runsOutAt), new Date(now)).split(' ')[0]}`, runsOut: true }
  }
  return { text: resetsIn(gauge.window.resetsAt, now), runsOut: false }
}

/// "48m", "3h" or "2d": one unit fits the smallest rail. Minutes match the hover card; hours and
/// days round up, so the wait is never shown shorter than it is.
function waitLabel(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.ceil(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.ceil(hours / 24)}d`
}

export function pct(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)))
}

export function resetsIn(iso: string | undefined, now = Date.now()): string {
  if (!iso) return ''
  const seconds = (new Date(iso).getTime() - now) / 1000
  if (Number.isNaN(seconds)) return ''
  if (seconds < 60) return 'now'
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d ${hours % 24}h`
  if (hours > 0) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

/// The providers whose quota adapter takes a key from the environment, from `src/quota/*.ts`.
/// Rust refuses a key for anything else, so this list is the UI half of the same rule.
export const ACCEPTS_KEY = ['zai', 'clinepass']

/// CapacityDockQuotaPresentation.visibleFooterLines: a footer line that only repeats the
/// reason already shown above it is noise, so it is dropped rather than printed twice.
export function visibleFooterLines(lines: string[], reason: string | null): string[] {
  const needle = reason?.trim().toLowerCase()
  if (!needle) return lines
  return lines.filter((line) => line.trim().toLowerCase() !== needle)
}

export function displayLabel(label: string): string {
  return label
    .replace(/Claude and GPT models/i, 'Claude + GPT')
    .replace(/Gemini Models/i, 'Gemini')
    .replace(/Five-hour/i, '5-hour')
}

export type QuotaProvider = {
  id: string
  name: string
  available: boolean
  plan?: string
  windows: QuotaWindow[]
  error?: string
  /// The Claude login these limits belong to, when several folders or accounts are known.
  account?: { id: string }
}

/// One Claude config directory's own answer, from the quota payload's claudeProfiles: the
/// same window shape as a provider row, plus the directory's identity and (in separate mode)
/// its own today totals, which the bubble renders instead of the all-provider glance today.
export type ClaudeProfile = {
  id: string
  label: string
  path?: string
  available: boolean
  plan?: string
  windows: QuotaWindow[]
  error?: string
  today?: ProfileToday
}

export type ProfileToday = {
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export type DockQuota =
  | { state: 'ready'; providers: QuotaProvider[]; claudeProfiles?: ClaudeProfile[] }
  | { state: 'cliOutdated' }
  | { state: 'unavailable'; message: string }

/// QuotaSummary.Connection, rebuilt from what the CLI reports plus the store's own view of
/// the refresh cycle.
export type Connection =
  | 'connected'
  | 'disconnected'
  | 'loading'
  | 'stale'
  | 'transientFailure'
  | 'terminalFailure'

export type QuotaSummary = {
  id: string
  name: string
  connection: Connection
  planLabel: string | null
  windows: QuotaWindow[]
  /// The one window that speaks for the provider, on the mac's shared billing horizon.
  headline: QuotaWindow | null
  /// The worst window, which is what a warning has to be loud about.
  worst: QuotaWindow | null
  reason: string | null
  footerLines: string[]
}

export type QuotaState = {
  /// The last answer that parsed, kept across a failed refresh so the bars do not blink out.
  providers: QuotaProvider[]
  /// The CLI's per-config-directory Claude answers; empty when there is only one directory.
  claudeProfiles: ClaudeProfile[]
  loading: boolean
  /// Set once a refresh has failed and the last good answer is what is on screen.
  retrying: boolean
  cliOutdated: boolean
  error: string | null
  fetchedAt: number | null
}

export const EMPTY_QUOTA: QuotaState = {
  providers: [],
  claudeProfiles: [],
  loading: false,
  retrying: false,
  cliOutdated: false,
  error: null,
  fetchedAt: null,
}

/// The cadence and the retry schedule, from SubscriptionRefreshBackoff. A failure pulls the
/// next attempt in and each further failure doubles it back out to the cadence, so a provider
/// that has just come back is picked up quickly without hammering one that is down.
const DEFAULT_CADENCE_MS = 120_000
const INITIAL_BACKOFF_MS = 30_000
const MAX_JITTER_MS = 5_000
const MAX_BACKOFF_DOUBLINGS = 10
/// Data older than this is described as stale, matching the mac's "as of" caption.
const STALE_MS = 10 * 60_000
/// interactiveQuotaRefreshFloorSeconds. The popover opening asks for a fresh answer whatever
/// the cadence says, but never more often than this: otherwise a 30 s usage loop would drag
/// the quota poll along behind it and the cadence setting would mean nothing.
const INTERACTIVE_FLOOR_MS = 30_000

export function backoffDelay(failureCount: number, cadenceMs: number, jitterUnit: number): number {
  if (cadenceMs <= 0) return 0
  const exponent = Math.min(Math.max(failureCount, 1) - 1, MAX_BACKOFF_DOUBLINGS)
  const exponential = Math.min(cadenceMs, INITIAL_BACKOFF_MS * 2 ** exponent)
  const jitter = Math.min(Math.max(jitterUnit, 0), 1) * Math.min(MAX_JITTER_MS, cadenceMs)
  return Math.min(cadenceMs, exponential + jitter)
}

type Listener = (state: QuotaState) => void

let state: QuotaState = EMPTY_QUOTA
let listeners: Listener[] = []
let timer: number | undefined
let inFlight: Promise<void> | null = null
let failures = 0
let cadenceMs = DEFAULT_CADENCE_MS
/// Set while the session is locked or the displays are off, from session.rs. A poll then only
/// re-arms: nobody could see the answer, and it is a whole CLI run.
let unattended = false
let stopWatching: Array<() => void> = []

/// The settings window's Quota Refresh picker, from SubscriptionRefreshCadence. Zero is
/// Manual: the store then only answers Retry and the popover opening, and never polls. The
/// store reads the setting itself rather than being told, because three windows run their own
/// copy of it and a window that forgot to wire the cadence would poll at the default forever.
function setCadence(seconds: number): void {
  const next = Math.max(0, seconds) * 1000
  if (next === cadenceMs) return
  cadenceMs = next
  if (listeners.length === 0) return
  if (cadenceMs === 0) {
    window.clearTimeout(timer)
    return
  }
  // Measured from the last answer, so shortening the cadence takes effect at once and
  // lengthening it does not fire a run the old timer had already earned.
  schedule(Math.max(0, cadenceMs - (Date.now() - (state.fetchedAt ?? 0))))
}

function publish(next: Partial<QuotaState>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener(state)
}

function schedule(delay: number) {
  window.clearTimeout(timer)
  if (cadenceMs === 0) return
  timer = window.setTimeout(() => {
    // The timer survives an unattended machine so the first cadence after the screens come
    // back finds a fresh answer, but the spawn does not happen while nobody is there.
    if (unattended) return schedule(cadenceMs)
    void run()
  }, delay)
}

/// Retry, Refresh Now, a key just pasted: the reader asked, so the cadence does not apply.
export function refreshQuota(): Promise<void> {
  return run()
}

/// A background usage tick or the popover opening. `interactive` is the popover: it gets an
/// answer the cadence would not have earned yet, down to the interactive floor, which is what
/// the mac's refreshLiveQuotaProgressForPopoverOpen does. A background tick only rides along
/// with a poll the cadence has already earned, and never in Manual.
export function refreshQuotaIfDue(interactive: boolean): Promise<void> {
  const age = state.fetchedAt === null ? Infinity : Date.now() - state.fetchedAt
  if (interactive) {
    return age >= INTERACTIVE_FLOOR_MS ? run() : Promise.resolve()
  }
  if (cadenceMs === 0 || unattended) return Promise.resolve()
  return age >= cadenceMs ? run() : Promise.resolve()
}

/// Single-flight: the strip, the warning row and the Plan insight all mount at once, and a
/// CLI spawn each would be three Node processes for one answer.
async function run(): Promise<void> {
  if (inFlight) return inFlight
  publish({ loading: true })
  inFlight = (async () => {
    try {
      const answer = await invoke<DockQuota>('dock_quota')
      if (answer.state === 'ready') {
        failures = 0
        publish({
          providers: answer.providers,
          claudeProfiles: answer.claudeProfiles ?? [],
          loading: false,
          retrying: false,
          cliOutdated: false,
          error: null,
          fetchedAt: Date.now(),
        })
        schedule(cadenceMs)
        return
      }
      failures += 1
      publish({
        loading: false,
        retrying: state.providers.length > 0,
        cliOutdated: answer.state === 'cliOutdated',
        error: answer.state === 'unavailable' ? answer.message : null,
      })
    } catch (err) {
      failures += 1
      publish({
        loading: false,
        retrying: state.providers.length > 0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    schedule(backoffDelay(failures, cadenceMs, Math.random()))
  })().finally(() => { inFlight = null })
  return inFlight
}

/// Subscribing starts the poll and unsubscribing the last listener stops it, so a hidden
/// popover costs nothing. The cadence and the machine's own state are watched for the same
/// span, since neither matters while nobody is reading the store.
export function subscribeQuota(listener: Listener): () => void {
  listeners.push(listener)
  listener(state)
  if (listeners.length === 1) {
    stopWatching.push(subscribeSettings(next => setCadence(next.quotaCadenceSeconds)))
    void listen<{ locked: boolean; displayOff: boolean }>('codeburn://system-state', event => {
      unattended = event.payload.locked || event.payload.displayOff
    }).then(fn => stopWatching.push(fn))
    // The reading is as old as the sleep was long, so waking asks for a fresh one on the
    // cadence rather than waiting out the rest of it.
    void listen('codeburn://wake', () => {
      unattended = false
      void refreshQuotaIfDue(false)
    }).then(fn => stopWatching.push(fn))
    if (state.fetchedAt === null) void run()
    else schedule(Math.max(0, cadenceMs - (Date.now() - state.fetchedAt)))
  }
  return () => {
    listeners = listeners.filter(l => l !== listener)
    if (listeners.length > 0) return
    window.clearTimeout(timer)
    for (const stop of stopWatching) stop()
    stopWatching = []
  }
}

/// The six-way connection state for one provider. Exported because the Capacity Dock's
/// glance bubble tells the same six apart and must not rebuild the mapping for itself.
export function connectionFor(provider: QuotaProvider, quota: QuotaState): Connection {
  // The CLI reports a provider it could not read as unavailable with the reason attached;
  // unavailable and silent means there were no credentials to read in the first place.
  if (!provider.available) return provider.error ? 'terminalFailure' : 'disconnected'
  if (quota.retrying) return 'transientFailure'
  if (quota.fetchedAt !== null && Date.now() - quota.fetchedAt > STALE_MS) return 'stale'
  return 'connected'
}

/// The quota for one provider id, or null when the CLI does not read that provider at all --
/// which is what keeps the capsule slot empty rather than drawing an empty bar.
export function summaryFor(quota: QuotaState, id: string): QuotaSummary | null {
  const provider = quota.providers.find(p => p.id === id)
  if (!provider) return null
  const windows = provider.windows
  const worst = windows.reduce<QuotaWindow | null>(
    (acc, row) => (acc && acc.usedPct >= row.usedPct ? acc : row),
    null,
  )
  const footerLines = quota.retrying && quota.error ? [`Refresh failed: ${quota.error}`] : []
  return {
    id: provider.id,
    name: provider.name,
    connection: connectionFor(provider, quota),
    planLabel: provider.plan ?? null,
    windows,
    headline: headlineWindow(windows),
    worst,
    reason: provider.error ?? null,
    footerLines,
  }
}

/// The limits one tab stands for, only the signed-in ones when there are any. Grok Build is one
/// tab with two logins: its app's, read as `cursor`, and its command line's, read as `grok`.
export function tabSummaries(quota: QuotaState, tab: string): QuotaSummary[] {
  const all = (tab === 'grok' ? ['cursor', 'grok'] : [tab])
    .map(id => summaryFor(quota, id))
    .filter((s): s is QuotaSummary => s !== null)
  const signedIn = all.filter(s => s.connection !== 'disconnected')
  return signedIn.length > 0 ? signedIn : all.slice(0, 1)
}

/// The one of a tab's limits closest to running out, for its capsule and hover card.
export function tabSummary(quota: QuotaState, tab: string): QuotaSummary | null {
  const used = (s: QuotaSummary) => s.worst?.usedPct ?? -1
  return tabSummaries(quota, tab).reduce<QuotaSummary | null>((a, b) => (a && used(a) >= used(b) ? a : b), null)
}

export function quotaSummaries(quota: QuotaState): QuotaSummary[] {
  return quota.providers
    .map(p => summaryFor(quota, p.id))
    .filter((s): s is QuotaSummary => s !== null)
}

/// Every connected provider at or over the warning threshold, worst window first. The mac
/// composes the same list for the header row and the menubar flame tint.
export function quotaWarnings(quota: QuotaState, thresholdPct = 70): Array<{ name: string; percent: number }> {
  return quotaSummaries(quota)
    .filter(s => s.connection !== 'disconnected' && s.connection !== 'terminalFailure')
    .map(s => ({ name: s.name, percent: s.worst?.usedPct ?? 0 }))
    .filter(row => row.percent >= thresholdPct)
    .sort((a, b) => b.percent - a.percent)
}

/// The worst severity across every connected provider, which is what tints the tray flame.
export function worstSeverity(quota: QuotaState): Severity {
  const worst = quotaSummaries(quota)
    .filter(s => s.connection !== 'disconnected' && s.connection !== 'terminalFailure')
    .reduce((max, s) => Math.max(max, s.worst?.usedPct ?? 0), 0)
  return severity(worst)
}
