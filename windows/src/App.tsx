import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import './popover.css'
import { Popover } from './components/Popover'
import type { ExportFormat } from './components/Footer'
import type { CliStatus } from './components/SetupState'
import { applyAccent, type Accent } from './lib/accent'
import {
  DEFAULT_SETTINGS, MENUBAR_PERIODS, MENUBAR_SUFFIX, subscribeSettings, writeSettings, type AppSettings, type ThemeChoice,
} from './lib/appSettings'
import { PayloadCache, sameSelection, selectionKey, type Selection } from './lib/cache'
import { USD, formatCurrency, formatTokens, isEstimatedCost, trayBadgeText, type CurrencyState } from './lib/currency'
import { todayKey } from './lib/dates'
import { t, useI18nRevision } from './lib/i18n'
import type { MenubarPayload } from './lib/payload'
import type { Period, Scope } from './lib/period'
import { TRAY_BADGE_SUPPORTED } from './lib/platform'
import { EMPTY_QUOTA, refreshQuota, refreshQuotaIfDue, subscribeQuota, worstSeverity, type QuotaState } from './lib/quota'
import { NO_READING, amountRead, hear, isAlive } from './lib/reading'
import { usageRefreshPlan } from './lib/refresh'
import { applyTheme } from './lib/settings'
import { track } from './lib/telemetry'
import { ALL_TOOLS } from './lib/tools'

const payloadCache = new PayloadCache<MenubarPayload>()

/// Every tool on this PC. The tray flame reads today's, whatever the popover is showing.
const TODAY_ALL: Selection = {
  period: 'today',
  provider: ALL_TOOLS,
  days: [],
  scope: 'local',
  claudeConfigSourceId: null,
}

/// What the tray figure is measured over, from the settings window's Period and Scope. The
/// mac keeps a second payload key for exactly this, since the popover and the tray can be
/// looking at different spans.
function menubarSelection(settings: AppSettings): Selection {
  return { ...TODAY_ALL, period: settings.menubarPeriod, scope: settings.menubarScope }
}

/// What a background tick does, mirroring mac/Sources/CodeBurnMenubar/RefreshCadence.swift:
/// every fetch is a full Node process, so the popover being closed has to cost less than it
/// being open. Visible, a tick refreshes today/all plus the selected period/provider with
/// optimize findings; hidden, a slower tick refreshes only the tray key and skips optimize,
/// since the badge and the tooltip are the only things anyone can see. How long the loop
/// waits between ticks comes from Rust, since it follows the power state. Entries younger
/// than STALE_MS are left alone when the popover is re-opened.
const STALE_MS = 60_000

/// Stuck-load recovery, from the mac's recoverFromStuckLoading: while the popover has
/// nothing to show, retry the fetch on a doubling delay and then give up with a message
/// rather than spinning forever. The first delay is longer than a healthy CLI run.
const RECOVERY_FIRST_MS = 8_000
const RECOVERY_MAX_MS = 60_000
const RECOVERY_ATTEMPTS = 6
/// A fetch this old is an orphan, not a slow run: its in-flight mark can be cleared. Rust
/// stops a child that has gone quiet for 45 s, so anything still running past two minutes is
/// either a genuinely large first parse, which will answer, or a promise lost across sleep,
/// which will not. A younger mark is left alone so recovery never races a fetch that is
/// still going to answer.
const FLIGHT_WATCHDOG_MS = 120_000

/// How long a failed export or terminal is mentioned.
const FAILURE_SHOWN_MS = 8_000
/// Dragging in the color field changes the color many times a second; the file gets the last one.
const ACCENT_WRITE_MS = 250

type FetchOptions = {
  includeOptimize: boolean
  /// Somebody waits for this one, so the refresh button rests meanwhile.
  isAwaited: boolean
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/// The two daily alert thresholds from the CLI config. Only the one the display metric is
/// measured in is ever shown, as on the mac; `null` means that alert is off. `cost` arrives in
/// dollars, since that is what the payload is measured in; the settings window edits the
/// display-currency figure that the CLI's `budget.daily` actually holds.
type Budgets = { cost: number | null; tokens: number | null }

export function App() {
  const [period, setPeriod] = useState<Period>('today')
  // Days picked in the calendar. Non-empty overrides the period, as isDayMode does on
  // the mac; the period stays put so clearing the picker returns to it.
  const [days, setDays] = useState<string[]>([])
  const [scope, setScope] = useState<Scope>('local')
  const [claudeConfigSourceId, setClaudeConfigSourceId] = useState<string | null>(null)
  const [provider, setProvider] = useState(ALL_TOOLS)
  // The payloads live in the cache; this only says that it has a new one.
  const [, setRevision] = useState(0)
  const [currency, setCurrency] = useState<CurrencyState>(USD)
  const [isAwaiting, setAwaiting] = useState(false)
  /// Why the selection on screen could not be read.
  const [error, setError] = useState<string | null>(null)
  const [reading, setReading] = useState(NO_READING)
  const readingRef = useRef(reading)
  readingRef.current = reading
  /// Why something the reader asked for did not work.
  const [failure, setFailure] = useState<string | null>(null)
  const [cliStatus, setCliStatus] = useState<CliStatus | null>(null)
  const [cliChecking, setCliChecking] = useState(false)
  const [version, setVersion] = useState('')
  const [quota, setQuota] = useState<QuotaState>(EMPTY_QUOTA)
  // The window starts hidden and is shown by a tray click, which emits `codeburn://shown`.
  const [popoverVisible, setPopoverVisible] = useState(false)
  /// The taskbar is at the top, so the popover hangs down from it.
  const [isFromTop, setFromTop] = useState(false)
  const [budgets, setBudgets] = useState<Budgets>({ cost: null, tokens: null })
  // Every preference the settings window owns arrives here through one store, so a change
  // made in that window reaches this one without a reload.
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS)
  const i18nRevision = useI18nRevision()
  const trayBadge = TRAY_BADGE_SUPPORTED && settings.trayBadge

  // The CLI refuses combined scope alongside a multi-day pick, since paired devices
  // report a range rather than a set of days. The mac falls back to local there too.
  const effectiveScope: Scope = days.length > 1 ? 'local' : scope
  const current: Selection = {
    period,
    provider,
    days,
    scope: effectiveScope,
    claudeConfigSourceId,
  }
  const selection = useRef(current)
  selection.current = current

  // The wake listener is armed once and must still see the cadence as it stands then.
  const cadence = useRef(settings.usageRefreshSeconds)
  cadence.current = settings.usageRefreshSeconds

  /// All tools over the same span and of the same account: what the tool tabs show.
  const periodKey: Selection = { ...TODAY_ALL, period, days, claudeConfigSourceId }
  const periodRef = useRef(periodKey)
  periodRef.current = periodKey

  const menubarKey = menubarSelection(settings)
  const menubarRef = useRef(menubarKey)
  menubarRef.current = menubarKey

  const fetchKey = useCallback(async (key: Selection, opts: FetchOptions) => {
    if (payloadCache.isInFlight(key)) return
    const flight = payloadCache.begin(key)
    const isSelected = () => sameSelection(selection.current, key)
    if (opts.isAwaited && isSelected()) setAwaiting(true)
    try {
      const json = await invoke<MenubarPayload>('fetch_payload', {
        period: key.period,
        provider: key.provider,
        days: key.days,
        scope: key.scope,
        claudeConfigSource: key.claudeConfigSourceId,
        includeOptimize: opts.includeOptimize,
      })
      // The day is over, or another read was started meanwhile: this answer is an old one.
      if (!payloadCache.isLatest(key, flight) || flight.day !== todayKey()) return
      // A quiet (no-optimize) refresh must not wipe findings a previous full fetch had.
      if (!opts.includeOptimize) {
        const previous = payloadCache.get(key)
        if (previous) json.optimize = previous.optimize
      }
      payloadCache.set(key, json)
      setRevision(revision => revision + 1)
      if (isSelected()) setError(null)
    } catch (err) {
      if (!payloadCache.isLatest(key, flight)) return
      const message = reasonOf(err)
      if (message.includes('CLI not found')) {
        const status = await invoke<CliStatus>('cli_status').catch(() => null)
        if (status) setCliStatus(status)
      } else if (isSelected()) {
        setError(message)
      }
    } finally {
      if (payloadCache.isLatest(key, flight)) {
        payloadCache.clearInFlight(key)
        if (isSelected()) {
          setAwaiting(false)
          setReading(NO_READING)
        }
      }
    }
  }, [])

  const refreshAll = useCallback(async (opts: FetchOptions) => {
    const key = selection.current
    // Four keys can be in play at once: what the popover shows, all tools over the same span
    // for the tabs, today for the flame, and whatever span and scope the tray figure was set
    // to. Usually they collapse into one, and each extra key is a whole CLI run, so only
    // genuine differences are fetched.
    const quiet = { includeOptimize: false, isAwaited: false }
    const extras = [periodRef.current, TODAY_ALL, menubarRef.current].filter(
      (extra, index, all) =>
        !sameSelection(extra, key) && all.findIndex(other => sameSelection(other, extra)) === index,
    )
    for (const extra of extras) fetchKey(extra, quiet)
    // A usage tick may ride along with a quota poll the cadence has already earned, but it
    // must not set the pace: one Refresh Now is a reader asking, a loop is not.
    void refreshQuotaIfDue(false)
    await fetchKey(key, opts)
  }, [fetchKey])

  /// Refresh Now, from the footer, the tray or an empty state. A reader asking is the one
  /// thing that outranks the quota cadence, as the mac's force path does.
  const userRefresh = useCallback(() => {
    void refreshQuota()
    refreshAll({ includeOptimize: true, isAwaited: true })
  }, [refreshAll])

  /// The single source of truth for the CLI gate. Nothing else writes a "compatible"
  /// verdict: a payload that happens to parse does not prove the CLI is new enough, and a
  /// probe from the settings panel must not be able to invent one either.
  const checkCli = useCallback(async () => {
    setCliChecking(true)
    try {
      const status = await invoke<CliStatus>('cli_status')
      setCliStatus(status)
      if (status.found && status.compatible) {
        refreshAll({ includeOptimize: true, isAwaited: true })
      }
    } catch (err) {
      setError(reasonOf(err))
    } finally {
      setCliChecking(false)
    }
  }, [refreshAll])

  const cliReady = cliStatus !== null && cliStatus.found && cliStatus.compatible

  // Probe the gate before the first fetch: an old CLI emits a payload missing fields the
  // popover reads, which used to blank the whole window instead of showing the setup screen.
  useEffect(() => {
    invoke<string>('app_version').then(setVersion).catch(() => {})
    checkCli()
    // Startup only; checkCli is re-run from the setup screen and settings on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The background loop. Rust is asked on every tick how long to wait for the next one,
  // because the answer follows the machine: Auto is 30 s with the popover open, 120 s hidden,
  // and backs off on battery and further in battery saver, all of which can change under a
  // timer that has already been armed. The same answer says whether this tick is worth
  // spawning at all: a locked session or sleeping displays get the timer back and no CLI
  // run. Manual answers null and the loop stops; usage then refreshes only when the popover
  // opens, on wake, or when Refresh is pressed.
  useEffect(() => {
    if (!cliReady) return
    let stopped = false
    let timer = 0
    const step = async (refresh: boolean) => {
      let plan
      try {
        plan = await usageRefreshPlan(settings.usageRefreshSeconds, popoverVisible)
      } catch {
        return
      }
      if (stopped) return
      if (refresh && !plan.skip) {
        if (popoverVisible) refreshAll({ includeOptimize: true, isAwaited: false })
        // Hidden, the tray figure is the only thing anyone can see, so only its key is
        // refreshed and the optimize pass is skipped.
        else fetchKey(menubarRef.current, { includeOptimize: false, isAwaited: false })
      }
      if (plan.intervalMs === null) return
      timer = window.setTimeout(() => { void step(true) }, plan.intervalMs)
    }
    void step(false)
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [cliReady, popoverVisible, refreshAll, fetchKey, settings.usageRefreshSeconds])

  const selectionKeyValue = selectionKey(current)
  useEffect(() => {
    const key = selection.current
    // Both describe the selection before.
    setError(null)
    setAwaiting(false)
    if (!cliReady) return
    if (payloadCache.age(key) > STALE_MS) fetchKey(key, { includeOptimize: true, isAwaited: payloadCache.get(key) === null })
    if (payloadCache.age(periodRef.current) > STALE_MS) fetchKey(periodRef.current, { includeOptimize: false, isAwaited: false })
    // The selection is a fresh object each render, so the key string is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKeyValue, cliReady, fetchKey])

  // The settings window can give the tray figure another span, which nobody has read yet.
  const menubarKeyValue = selectionKey(menubarKey)
  useEffect(() => {
    if (cliReady && payloadCache.get(menubarRef.current) === null) fetchKey(menubarRef.current, { includeOptimize: false, isAwaited: false })
  }, [menubarKeyValue, cliReady, fetchKey])

  useEffect(() => {
    const unlistenRefresh = listen('codeburn://refresh', () => userRefresh())
    const unlistenShown = listen<{ fromTop: boolean }>('codeburn://shown', event => {
      setFromTop(event.payload.fromTop)
      setPopoverVisible(true)
      // The popover is hidden rather than closed, so it mounts once a launch: an open is
      // this event, not this component appearing.
      track('popover_open')
      readDailyBudget()
      // The reader is looking at the bars now, so the quota gets an answer the cadence had
      // not earned yet, down to the interactive floor.
      void refreshQuotaIfDue(true)
      if (payloadCache.age(selection.current) > STALE_MS) {
        refreshAll({ includeOptimize: true, isAwaited: false })
      }
    })
    const unlistenHidden = listen('codeburn://hidden', () => setPopoverVisible(false))
    // Waking, unlocking or the screens coming back: whatever is on the tray is as old as the
    // sleep was long. Manual is the one mode that stays silent, as it is on the mac, where
    // the wake path passes forcePayload only outside Manual.
    const unlistenWake = listen('codeburn://wake', () => {
      if (cadence.current === 0) return
      refreshAll({ includeOptimize: false, isAwaited: false })
    })
    const unlistenReading = listen<string>('codeburn://reading', event => setReading(reading => hear(reading, event.payload)))
    const unlistenBudget = listen<Budgets>('codeburn://budget-changed', event => {
      if (event.payload) setBudgets(event.payload)
    })
    // The spend limit is stored in the display currency, so what it is worth in the dollars
    // the payload reports changes with the currency, not only with the limit.
    const unlistenCurrency = listen<CurrencyState>('codeburn://currency-changed', event => {
      if (event.payload) setCurrency(event.payload)
      invoke<Budgets>('daily_budgets').then(setBudgets).catch(() => {})
    })
    return () => {
      unlistenRefresh.then(fn => fn())
      unlistenShown.then(fn => fn())
      unlistenHidden.then(fn => fn())
      unlistenWake.then(fn => fn())
      unlistenReading.then(fn => fn())
      unlistenBudget.then(fn => fn())
      unlistenCurrency.then(fn => fn())
    }
  }, [refreshAll, userRefresh])

  // The one place the popover learns what the settings window changed. The theme and the
  // accent are applied here rather than only stored, so a change made over there lands on
  // this surface without a reload.
  useEffect(() => subscribeSettings(next => {
    setSettings(next)
    applyAccent(next)
    applyTheme(next.theme === 'system' ? null : next.theme)
  }), [])

  useEffect(() => {
    invoke<CurrencyState>('currency').then(setCurrency).catch(() => {})
  }, [])

  // The limit lives in the CLI config, so it is re-read whenever the popover comes back
  // rather than cached for the session.
  const readDailyBudget = () => {
    invoke<Budgets>('daily_budgets').then(setBudgets).catch(() => {})
  }
  useEffect(readDailyBudget, [])

  // Nothing on screen and nothing coming: retry on a doubling delay, then say so. A
  // fetch torn down across sleep can leave its in-flight mark behind, which would make
  // every retry bail on the guard, so a mark older than the watchdog is cleared first.
  const payload = payloadCache.get(current)
  const coldLoading = payload === null && error === null
  useEffect(() => {
    if (!coldLoading || !cliReady) return
    let attempt = 0
    let delay = RECOVERY_FIRST_MS
    let timer = 0
    const tick = () => {
      if (isAlive(readingRef.current)) {
        timer = window.setTimeout(tick, delay)
        return
      }
      attempt += 1
      const key = selection.current
      if (payloadCache.flightAge(key) > FLIGHT_WATCHDOG_MS) payloadCache.clearInFlight(key)
      fetchKey(key, { includeOptimize: false, isAwaited: true })
      if (attempt >= RECOVERY_ATTEMPTS) {
        setError(t('Check that the codeburn CLI is installed and working.'))
        return
      }
      delay = Math.min(delay * 2, RECOVERY_MAX_MS)
      timer = window.setTimeout(tick, delay)
    }
    timer = window.setTimeout(tick, delay)
    return () => window.clearTimeout(timer)
  }, [coldLoading, cliReady, selectionKeyValue, fetchKey])

  // The quota store polls only while something is watching it, so it starts here and stops
  // with the page. A manual Refresh asks it for a fresh answer too.
  useEffect(() => subscribeQuota(setQuota), [])

  useEffect(() => {
    if (failure === null) return
    const timer = window.setTimeout(() => setFailure(null), FAILURE_SHOWN_MS)
    return () => window.clearTimeout(timer)
  }, [failure])

  const todayPayload = payloadCache.get(TODAY_ALL)
  const menubarPayload = payloadCache.get(menubarKey)
  const todayCost = todayPayload?.current?.cost ?? null
  const trayCurrent = menubarPayload?.current ?? null
  // The tray figure is measured over the settings window's period, which is not always
  // today, so the suffix says which. Combined scope prefers the cross-device total, as the
  // mac's badge does, and falls back to local when pulling the peers did not work.
  const trayCombined = settings.menubarScope === 'combined' ? menubarPayload?.combined?.combined ?? null : null
  const trayCost = trayCombined?.cost ?? trayCurrent?.cost ?? null
  const trayTokens = trayCurrent
    ? (trayCombined?.inputTokens ?? trayCurrent.inputTokens) + (trayCombined?.outputTokens ?? trayCurrent.outputTokens)
    : null
  const traySuffix = MENUBAR_SUFFIX[settings.menubarPeriod]
  const isTokenMetric = settings.metric === 'tokens' || settings.metric === 'totalTokens'
  // The 16 px badge bitmap has room for about four glyphs, so the mac's up/down token pair
  // cannot fit; both token metrics show the total there and the hero carries the split.
  const trayEstimated = trayCombined === null && trayCost !== null
    && isEstimatedCost(trayCost, (trayCurrent?.providerDetails ?? []).reduce((sum, d) => sum + (d.estimatedCostUSD ?? 0), 0), formatCurrency(trayCost, currency))
  const trayFigure = isTokenMetric
    ? (trayTokens === null ? null : `${formatTokens(trayTokens)} tok`)
    : (trayCost === null ? null : `${trayEstimated ? '~' : ''}${formatCurrency(trayCost, currency)}`)
  // Combined scope with a paired device that did not report this cycle: the figure is short
  // of what these machines actually spent, and the mac says so beside its title with a dimmed
  // "reachable/total". A 16 px bitmap has no room for that, so the badge is drawn dimmed and
  // the counts go where there is room for words.
  const trayShortfall = trayCombined !== null && trayCombined.reachableCount < trayCombined.deviceCount
    ? { reachable: trayCombined.reachableCount, total: trayCombined.deviceCount }
    : null

  useEffect(() => {
    if (trayFigure === null) return
    const figure = `${trayFigure}${traySuffix}`
    const text = trayShortfall
      ? t('CodeBurn %1$@ · %2$lld of %3$lld devices reporting', figure, trayShortfall.reachable, trayShortfall.total)
      : `CodeBurn · ${figure}`
    // When this fails the previous tooltip stays until the next figure arrives.
    invoke('set_tray_tooltip', { text }).catch(() => {})
    // Only the counts matter here, not the object identity a render makes fresh every time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trayFigure, traySuffix, trayShortfall?.reachable, trayShortfall?.total, i18nRevision])

  useEffect(() => {
    if (!TRAY_BADGE_SUPPORTED) return
    const showBadge = trayBadge && settings.metric !== 'iconOnly'
    // Before the first payload there is nothing to say, and the badge restored from the last
    // session is already on screen: clearing it here would blank the tray on every launch.
    if (showBadge && trayCost === null && trayTokens === null) return
    const text = !showBadge
      ? null
      : isTokenMetric
        ? (trayTokens === null ? null : formatTokens(trayTokens))
        : (trayCost === null ? null : trayBadgeText(trayCost, currency))
    invoke('set_tray_badge', { text, muted: trayShortfall !== null }).catch(err => setFailure(`Tray badge: ${String(err)}`))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trayCost, trayTokens, currency, trayBadge, settings.metric, isTokenMetric, trayShortfall?.reachable, trayShortfall?.total])

  // The flame carries the worst connected provider's quota severity. Rust decides whether
  // today's spend is over the daily budget, since the limit lives in the CLI's config.
  const todayTokens = todayPayload?.current
    ? todayPayload.current.inputTokens + todayPayload.current.outputTokens
    : null
  // `budgets` is in the list although Rust reads the limits from the config itself: without
  // it, arming an alert would not mark the flame until the next refresh moved a figure.
  useEffect(() => {
    invoke('set_tray_severity', { severity: worstSeverity(quota), todayCost, todayTokens }).catch(() => {})
  }, [quota, todayCost, todayTokens, budgets])

  useEffect(() => {
    const isToday = settings.menubarPeriod === 'today'
    const periodLabel = t(MENUBAR_PERIODS.find(choice => choice.id === settings.menubarPeriod)?.label ?? 'Today')
    let text = isToday ? t('Today · no usage yet') : t('%@ · no usage yet', periodLabel)
    if (trayCurrent) {
      const count = trayCombined?.calls ?? trayCurrent.calls
      const calls = count === 1 ? t('1 call') : t('%lld calls', count)
      text = isToday ? t('Today · %1$@ · %2$@', `${trayFigure}`, calls) : `${periodLabel} · ${trayFigure} · ${calls}`
      if (trayShortfall) text += ` · ${t('%1$lld of %2$lld devices', trayShortfall.reachable, trayShortfall.total)}`
    }
    // When this fails the row already on the menu stays.
    invoke('set_tray_usage', { text }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trayCurrent, trayCombined, trayFigure, settings.menubarPeriod, trayShortfall?.reachable, trayShortfall?.total, i18nRevision])

  const accentWrite = useRef(0)
  const chooseAccent = ({ accent, accentOwn }: Accent) => {
    const choice = { accent, accentOwn }
    applyAccent(choice)
    setSettings(previous => ({ ...previous, ...choice }))
    window.clearTimeout(accentWrite.current)
    accentWrite.current = window.setTimeout(() => { void writeSettings(choice) }, ACCENT_WRITE_MS)
  }

  const chooseTheme = (theme: ThemeChoice) => {
    applyTheme(theme === 'system' ? null : theme)
    void writeSettings({ theme })
  }

  const applyCurrency = (code: string) => {
    invoke<CurrencyState>('set_currency', { code }).then(setCurrency).catch(err => setFailure(reasonOf(err)))
  }

  const run = (command: string, args?: Record<string, unknown>) =>
    invoke(command, args).catch(err => setFailure(reasonOf(err)))

  /// The mac's runExport: into the Downloads folder as codeburn-<stamp>, then revealed in
  /// the file manager with the result selected. The stamp is the mac's local-time
  /// `yyyy-MM-dd-HHmmss`, which is why it is formatted here rather than in Rust.
  const runExport = (format: ExportFormat) => {
    const now = new Date()
    const two = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
      + `-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
    void run('export_usage', { format, stamp })
  }

  const openSettingsWindow = (section = 'general') => {
    // The pane name only; a deep link's anchor is dropped, since it names a row rather than
    // a section anyone is choosing between.
    track('settings_open', { pane: section.split('#')[0] || 'general' })
    void run('open_settings_window', { section })
  }

  // Combined pulls unfiltered totals from every paired device, so a provider filter or a
  // Claude config would be a contradiction; the CLI rejects both. Picking a config is the
  // mirror image: it scopes Claude on this machine, so it forces All and local.
  const chooseScope = (next: Scope) => {
    setScope(next)
    if (next === 'combined') {
      setProvider(ALL_TOOLS)
      setClaudeConfigSourceId(null)
    }
  }

  const chooseClaudeConfig = (id: string | null) => {
    setClaudeConfigSourceId(id)
    if (id !== null) {
      setProvider(ALL_TOOLS)
      setScope('local')
    }
  }

  const chooseProvider = (next: string) => {
    setProvider(next)
    if (next !== ALL_TOOLS) setScope('local')
    if (next !== ALL_TOOLS && next !== 'claude') setClaudeConfigSourceId(null)
  }

  const hide = () => { invoke('hide_popover').catch(() => {}) }

  // While a period is read, the tools of the one before stay in place.
  const periodPayload = payloadCache.get(periodKey)
  const lastPeriodPayload = useRef(periodPayload)
  if (periodPayload) lastPeriodPayload.current = periodPayload

  // The CLI names the Claude folders only when there are several, which is when there is
  // something to choose.
  const accounts = (payload ?? todayPayload)?.claudeConfigs?.options ?? []

  const isBlocked = cliStatus !== null && !cliReady
  return (
    <div
      className={`stage ${isFromTop ? 'is-from-top' : ''}`}
      onPointerDown={event => { if (event.target === event.currentTarget) hide() }}
    >
      <Popover
        payload={payload}
        periodAll={periodPayload ?? lastPeriodPayload.current}
        isPeriodKnown={periodPayload !== null}
        error={error}
        readAt={payload && new Date(Date.now() - payloadCache.age(current))}
        isLoading={isAwaiting}
        firstReading={coldLoading ? amountRead(reading) : null}
        hasToday={todayPayload !== null}
        tool={provider}
        period={period}
        days={days}
        choice={{
          scope: effectiveScope,
          canCombine: days.length <= 1,
          accounts,
          accountId: claudeConfigSourceId,
          onScope: chooseScope,
          onAccount: chooseClaudeConfig,
        }}
        quota={quota}
        settings={settings}
        currency={currency}
        budget={isTokenMetric ? budgets.tokens : budgets.cost}
        version={version}
        setup={isBlocked ? { status: cliStatus, isChecking: cliChecking } : null}
        failure={failure}
        actions={{
          onTool: chooseProvider,
          onPeriod: next => { setDays([]); setPeriod(next) },
          onDays: setDays,
          onRefresh: userRefresh,
          onRetry: () => { void refreshAll({ includeOptimize: false, isAwaited: true }) },
          onExport: runExport,
          onTerminal: args => { void run('open_terminal_command', { args }) },
          onConnectClaude: () => run('open_claude_login'),
          onCheckCli: checkCli,
          onDismissFailure: () => setFailure(null),
          onClose: hide,
          onAccent: chooseAccent,
          onTheme: chooseTheme,
          onCurrency: applyCurrency,
          onTrayBadge: isOn => { void writeSettings({ trayBadge: isOn }) },
          onSettings: openSettingsWindow,
          onQuit: () => { void run('quit_app') },
        }}
      />
    </div>
  )
}
