import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { AppSettings } from '../lib/appSettings'
import { formatCurrency, formatTokens, type CurrencyState } from '../lib/currency'
import { t } from '../lib/i18n'
import { tightLines } from '../lib/limits'
import { Currency } from '../lib/money'
import type { MenubarPayload } from '../lib/payload'
import { selectionCaption, selectionName, type Period } from '../lib/period'
import { quotaSummaries, tabSummaries, type QuotaState } from '../lib/quota'
import type { ReadAmount } from '../lib/reading'
import {
  SECTIONS, SECTION_LABELS, hasContent, loadLayout, markSeen, openSections, saveLayout, visitedAfter, type Layout, type Section,
} from '../lib/sections'
import { ALL_TOOLS, isActive, toolsOf } from '../lib/tools'
import { WATCHED_TOOLS } from '../lib/watched'
import { ArrangeSections } from './ArrangeSections'
import { Activities, Models, PullRequests, Tooling } from './Breakdown'
import { Footer, StarBanner, type ExportFormat } from './Footer'
import { Header, type HeaderActions } from './Header'
import { Hero, type ScopeChoice } from './Hero'
import { CalendarMap, ForecastView, Trend } from './History'
import { Limits } from './Limits'
import { Notices } from './Notices'
import { PeriodRow } from './PeriodRow'
import { Savings } from './Savings'
import { SectionIcons } from './SectionIcons'
import { SetupState, type CliStatus } from './SetupState'
import { Pulse, Stats } from './Stats'
import { TelemetryNotice } from './TelemetryNotice'
import { ToolTabs } from './ToolTabs'
import { Button, EmptyState, QuietNote, glide } from './parts'

export type PopoverActions = Omit<HeaderActions, 'onArrange'> & {
  onTool: (id: string) => void
  onPeriod: (period: Period) => void
  onDays: (days: string[]) => void
  onRefresh: () => void
  onRetry: () => void
  onExport: (format: ExportFormat) => void
  onTerminal: (args: string[]) => void
  onConnectClaude: () => Promise<unknown>
  onCheckCli: () => void
  onDismissFailure: () => void
  onClose: () => void
}

/// Below the icons: an open section, or what stands there instead of figures.
type Part = Section | 'unused' | 'failure' | 'reading'
const isSection = (part: Part): part is Section => (SECTIONS as readonly string[]).includes(part)

/// The window under the tray icon. Port of mac/.../Views/MenuBarContent.swift.
export function Popover({ payload, periodAll, isPeriodKnown, error, readAt, isLoading, firstReading, hasToday, tool, period, days, choice, quota, settings, currency, budget, version, setup, failure, actions }: {
  /// The chosen tool, period and scope. Null while it is read.
  payload: MenubarPayload | null
  /// All tools of the same period on this PC, or of the one before while it is read.
  periodAll: MenubarPayload | null
  isPeriodKnown: boolean
  /// Why the last read failed.
  error: string | null
  readAt: Date | null
  isLoading: boolean
  /// How far the first reading of the session files is, while there is nothing else to show.
  firstReading: ReadAmount | null
  hasToday: boolean
  tool: string
  period: Period
  days: string[]
  choice: ScopeChoice
  quota: QuotaState
  settings: AppSettings
  currency: CurrencyState
  /// Of one day, in dollars or tokens as the display metric counts. Null when it is off.
  budget: number | null
  version: string
  /// Set when the CLI is missing or too old.
  setup: { status: CliStatus; isChecking: boolean } | null
  failure: string | null
  actions: PopoverActions
}) {
  const [layout, setLayout] = useState(loadLayout)
  const [visited, setVisited] = useState<Section | null>(null)
  const [isArranging, setArranging] = useState(false)
  const [showsNumbers, setShowsNumbers] = useState(false)
  const [jump, setJump] = useState<Part | 'icons' | null>(null)
  const [marked, setMarked] = useState<Part | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  /// What was there when the figures were last complete, and how high it was.
  const settled = useRef<{ open: Section[]; parts: Part[] }>({ open: [], parts: [] })
  const heights = useRef(new Map<Part, number>())

  const tools = useMemo(() => toolsOf(periodAll, tool, quota), [periodAll, tool, quota])
  const toolName = tools.find(other => other.id === tool)?.name ?? tool
  const isToday = days.length === 0 && period === 'today'
  const isAll = tool === ALL_TOOLS
  const name = selectionName(period, days)

  const isUnused = payload !== null && isEmpty(payload, choice.scope === 'combined')
    && !(isAll ? payload : periodAll)?.current.providerDetails?.some(other => isActive(other) && (isAll || other.id === tool))
  const quotas = quotaSummaries(quota)
  const hasNoTool = isUnused && tools.length === 0 && error === null && payload.history.daily.length === 0
    && quotas.every(summary => summary.connection === 'disconnected')

  const open = openSections(layout, visited)
  const parts = ((): Part[] => {
    let sections = open
    let showsNote = false
    if (payload) {
      showsNote = isUnused
      if (isUnused) sections = open.filter(section => hasContent(section, payload))
    } else if (firstReading) {
      return ['reading', ...open.filter(section => section === 'limits')]
    } else if (error === null) {
      // While a period loads, what was there before.
      showsNote = settled.current.parts.includes('unused')
      sections = open.filter(section => !settled.current.open.includes(section) || settled.current.parts.includes(section))
    } else {
      return ['failure', ...open.filter(section => section === 'limits')]
    }
    return [...sections, ...(showsNote && open.join() !== 'limits' ? ['unused' as const] : [])]
  })()
  const isStacked = parts.filter(isSection).length > 1
  useEffect(() => { if (payload) settled.current = { open, parts } })

  const changeLayout = (next: Layout) => {
    setLayout(next)
    saveLayout(next)
    if (visited && (next.pinned.includes(visited) || !next.shown.includes(visited))) setVisited(null)
  }

  /// A pinned section is open anyway, so its icon shows where it is.
  const choose = (section: Section) => {
    setVisited(visitedAfter(layout, section, visited))
    if (layout.pinned.includes(section)) {
      const part = parts.includes(section) ? section : parts.find(other => !isSection(other)) ?? null
      setJump(part)
      setMarked(part)
    } else {
      setJump('icons')
    }
    changeLayout(markSeen(layout, section))
  }

  useLayoutEffect(() => {
    if (!jump) return
    scroller.current?.querySelector(`[data-part="${jump}"]`)?.scrollIntoView({ block: 'nearest', behavior: glide() })
    setJump(null)
  }, [jump])
  useEffect(() => {
    if (!marked) return
    const timer = window.setTimeout(() => setMarked(null), 400)
    return () => window.clearTimeout(timer)
  }, [marked])

  const arrange = () => {
    setShowsNumbers(false)
    setArranging(true)
  }

  // Number keys open the icons in order, 1 to 9 and then 0 for the tenth; Alt shows the numbers.
  // An open menu keeps its keys to itself.
  const onKey = useRef<(event: KeyboardEvent) => void>(() => {})
  onKey.current = event => {
    const isAlone = !event.ctrlKey && !event.shiftKey && !event.metaKey
    setShowsNumbers(event.altKey && isAlone && !isArranging)
    // Alt alone would move the focus to a window menu that is not there.
    if (event.key === 'Alt') event.preventDefault()
    if (event.type !== 'keydown') return
    if (event.key === 'Escape') {
      if (isArranging) setArranging(false)
      else actions.onClose()
      return
    }
    const digit = /^Digit(\d)$/.exec(event.code)
    if (!digit || !isAlone || isArranging || event.target instanceof HTMLInputElement) return
    const section = layout.shown[(Number(digit[1]) + 9) % 10]
    if (!section) return
    event.preventDefault()
    choose(section)
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey.current(event)
    const blur = () => setShowsNumbers(false)
    window.addEventListener('keydown', listener)
    window.addEventListener('keyup', listener)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', listener)
      window.removeEventListener('keyup', listener)
      window.removeEventListener('blur', blur)
    }
  }, [])

  const measure = useCallback((part: Part, height: number) => { heights.current.set(part, height) }, [])

  const section = (id: Section): ReactNode => {
    if (id === 'limits') {
      return <Limits tool={{ id: tool, name: toolName }} quota={quota} onConnectClaude={actions.onConnectClaude} onSettings={() => actions.onSettings('general')} />
    }
    if (!payload) return <Placeholder height={heights.current.get(id)} />
    if (!hasContent(id, payload)) {
      const countsOneSource = !isAll || choice.accountId !== null
      return <QuietNote>{id === 'pulls' && countsOneSource ? t('Pull requests are counted for all tools together.') : t('Nothing to show for %@', name)}</QuietNote>
    }
    const { current, history } = payload
    switch (id) {
      case 'trend': return <Trend days={history.daily} period={period} chosenDays={days} />
      case 'forecast': return <ForecastView days={history.daily} />
      case 'calendar': return <CalendarMap days={history.daily} />
      case 'activity': return <Activities current={current} />
      case 'models': return <Models current={current} />
      case 'savings': return <Savings payload={payload} onAllFindings={() => actions.onTerminal(['optimize'])} />
      case 'pulls': return <PullRequests current={current} />
      case 'stats': return <Stats payload={payload} />
      case 'pulse': return <Pulse current={current} />
      case 'tooling': return <Tooling current={current} />
    }
  }

  const unusedNote = (
    <EmptyState
      title={!isAll ? t('No %1$@ data for %2$@', toolName, name) : isToday ? t('Nothing used yet today') : t('No data for %@', name)}
      actions={(isToday || days.length > 0) && <Button onClick={() => actions.onPeriod('week')}>{t('Show the last 7 days')}</Button>}
    >
      {isToday && <p>{t('Details appear with the first call.')}</p>}
    </EmptyState>
  )

  const news = () => {
    const isTokens = settings.metric === 'tokens' || settings.metric === 'totalTokens'
    const isOver = isToday && choice.scope === 'local' && budget !== null && payload !== null && total(payload, isTokens) >= budget
    // The open limits show these themselves.
    const besides = !open.includes('limits') ? quotas
      : isAll ? [] : quotas.filter(summary => !tabSummaries(quota, tool).some(other => other.id === summary.id))
    const known = periodAll?.current.providerDetails?.find(other => other.id === tool)
    return {
      tightLimits: tightLines(besides, quota.fetchedAt),
      onLimits: layout.shown.includes('limits') && !open.includes('limits') ? () => choose('limits') : null,
      exceededBudget: isOver ? (isTokens ? t('%@ tokens', formatTokens(budget)) : formatCurrency(budget, currency)) : null,
      oldFigures: error !== null && payload && readAt ? { readAt, reason: error } : null,
      onRetry: actions.onRetry,
      mayBeIncomplete: !isAll && isPeriodKnown && choice.scope === 'local' && choice.accountId === null
        && payload !== null && payload.current.cost <= 0 && payload.current.calls === 0 && known !== undefined && (known.cost > 0 || (known.calls ?? 0) > 0),
      cursorSync: tool === 'grok' ? payload?.cursorSync : undefined,
      lacksDevices: choice.scope === 'combined' && payload !== null && !payload.combined,
    }
  }

  const header = <Header settings={settings} currency={currency.code} version={version} canArrange={!setup} actions={{ ...actions, onArrange: arrange }} />
  const card = (children: ReactNode) => (
    <Currency value={currency}>
      <main className={`popover ${isStacked && !isArranging ? 'is-stacked' : ''}`}>{children}</main>
    </Currency>
  )

  if (setup) {
    return card(
      <>
        {header}
        <Notices news={null} failure={failure} onDismissFailure={actions.onDismissFailure} />
        <div className="scroller"><div className="scroller-content"><SetupState {...setup} onCheckAgain={actions.onCheckCli} /></div></div>
        <TelemetryNotice />
      </>,
    )
  }
  if (isArranging) {
    return card(<ArrangeSections layout={layout} payload={payload} onLayout={changeLayout} onDone={() => setArranging(false)} />)
  }
  return card(
    <>
      {header}
      <Notices news={news()} failure={failure} onDismissFailure={actions.onDismissFailure} />
      {tools.length > 0 && <ToolTabs tools={tools} selected={tool} isCostKnown={isPeriodKnown} quota={quota} onSelect={actions.onTool} />}
      <div className="scroller" ref={scroller}>
        <div className="scroller-content">
          <Hero
            caption={selectionCaption(period, days)}
            payload={payload}
            missing={error !== null ? t('Not available') : firstReading ? t('Reading…') : null}
            metric={settings.metric}
            showsAccounts={tool === 'claude'}
            choice={choice}
          />
          <PeriodRow period={period} days={days} onPeriod={actions.onPeriod} onDays={actions.onDays} />
          {hasNoTool ? (
            <EmptyState title={t('No tool found on this PC yet')} actions={<Button onClick={actions.onRefresh}>{t('Look again')}</Button>}>
              <p>{t('CodeBurn reads what your AI tools save on this PC. Use one of them once and it appears here.')}</p>
              <details>
                <summary>{t('Where CodeBurn looks')}</summary>
                {WATCHED_TOOLS.map(watched => <p key={watched.name}>{watched.name} <code>{watched.path}</code></p>)}
              </details>
            </EmptyState>
          ) : (
            <>
              <div className="icons-part" data-part="icons">
                <SectionIcons layout={layout} open={open} showsNumbers={showsNumbers} onChoose={choose} onLayout={changeLayout} onArrange={arrange} />
              </div>
              {layout.shown.length === 0 && <div className="all-hidden"><QuietNote>{t('Every section is hidden.')}</QuietNote></div>}
              {parts.map(part => (
                <section key={part} data-part={part} className={`part ${isSection(part) ? 'is-section' : ''} ${marked === part ? 'is-marked' : ''}`}>
                  {isStacked && isSection(part) && <h2>{t(SECTION_LABELS[part])}</h2>}
                  {part === 'failure' ? (
                    <EmptyState title={t("Couldn't load %@", name)} actions={<Button onClick={actions.onRetry}>{t('Retry')}</Button>}>
                      <p className="failure-reason">{shortened(error ?? '')}</p>
                    </EmptyState>
                  ) : part === 'reading' ? (
                    <EmptyState title={hasToday ? t('Reading older days') : t('Reading your sessions')}>
                      <ReadingBar {...firstReading!} />
                      <p>{hasToday ? t('Today works meanwhile.') : t('This happens only once. Next time CodeBurn opens in seconds.')}</p>
                    </EmptyState>
                  ) : (
                    <Measured part={part} isComplete={payload !== null} onHeight={measure}>
                      {part !== 'unused' ? section(part) : payload ? unusedNote : <Placeholder height={heights.current.get(part)} />}
                    </Measured>
                  )}
                </section>
              ))}
            </>
          )}
        </div>
      </div>
      <Footer isLoading={isLoading} readAt={readAt} onReport={() => actions.onTerminal(['report'])} onRefresh={actions.onRefresh} onExport={actions.onExport} />
      <TelemetryNotice />
      <StarBanner />
    </>,
  )
}

function total(payload: MenubarPayload, inTokens: boolean): number {
  const { cost, inputTokens, outputTokens } = payload.current
  return inTokens ? inputTokens + outputTokens : cost
}

function isEmpty({ current, combined }: MenubarPayload, isCombined: boolean): boolean {
  const totals = (isCombined && combined?.combined) || current
  return totals.cost <= 0 && totals.calls === 0 && totals.sessions === 0 && totals.inputTokens + totals.outputTokens === 0
}

const LONGEST_REASON = 240
const shortened = (reason: string) => (reason.trim().length > LONGEST_REASON ? `${reason.trim().slice(0, LONGEST_REASON)}…` : reason.trim())

/// Remembers how high a section was with figures in it.
function Measured({ part, isComplete, onHeight, children }: { part: Part; isComplete: boolean; onHeight: (part: Part, height: number) => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = ref.current
    if (!box || !isComplete) return
    const watcher = new ResizeObserver(() => onHeight(part, box.offsetHeight))
    watcher.observe(box)
    return () => watcher.disconnect()
  }, [part, isComplete, onHeight])
  return <div ref={ref}>{children}</div>
}

/// The first reading of a large history takes a while, so it says how far it is.
function ReadingBar({ done, total }: ReadAmount) {
  const size = (bytes: number) => (total >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`)
  return (
    <>
      <span className="reading-bar" aria-hidden="true"><span style={{ width: `${Math.min(done / total, 1) * 100}%` }} /></span>
      <p className="reading-amount">{t('%1$@ of %2$@', size(done), size(total))}</p>
    </>
  )
}

const LINE = 32

/// As high as what was there before, so the window does not shrink and grow.
function Placeholder({ height = 190 }: { height?: number }) {
  return (
    <div className="placeholder" style={{ height }} aria-hidden="true">
      {Array.from({ length: Math.max(0, Math.floor((height + 2) / LINE)) }, (_, line) => <i key={line} />)}
    </div>
  )
}
