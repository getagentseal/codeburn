import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { isEstimatedCost } from '../lib/currency'
import { t } from '../lib/i18n'
import { isTight, levelOf, limitsNote, missingReason, periodName, showsWindows, worstWindow } from '../lib/limits'
import { useMoney } from '../lib/money'
import { tabSummary, type QuotaState, type QuotaSummary } from '../lib/quota'
import { ALL_TOOLS, type Tool } from '../lib/tools'
import { ProviderGlyph } from '../providerIcons'
import { ChevronLeft, ChevronRight, RetryIcon, WarningIcon } from './Icons'
import { LimitWindowRows } from './Limits'
import { FillBar, QuietNote, glide, placeNextTo } from './parts'

const SHOW_AFTER_MS = 250
const HIDE_AFTER_MS = 150
/// A tool counts as out of sight when less than this much of it is left.
const PEEK = 20
const ARROW_WIDTH = 18

/// Port of mac/.../Views/AgentTabStrip.swift.
export function ToolTabs({ tools, selected, isCostKnown, quota, onSelect }: {
  tools: Tool[]
  selected: string
  /// False while this period is still being read: the amounts keep their place, so the tools
  /// do not move.
  isCostKnown: boolean
  quota: QuotaState
  onSelect: (id: string) => void
}) {
  const strip = useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = useState<{ before: string[]; after: string[] }>({ before: [], after: [] })
  const [isOverflowing, setOverflowing] = useState(false)
  const [card, setCard] = useState<{ quota: QuotaSummary; tab: HTMLElement } | null>(null)
  const timer = useRef(0)
  const ids = tools.map(tool => tool.id).join()

  const measure = () => {
    const box = strip.current
    if (!box) return
    const { left, right } = box.getBoundingClientRect()
    const tabs = [...box.querySelectorAll<HTMLElement>('[data-tool]')].map(tab => ({ id: tab.dataset.tool!, at: tab.getBoundingClientRect() }))
    setHidden({
      before: tabs.filter(({ at }) => at.right < left + PEEK).map(tab => tab.id),
      after: tabs.filter(({ at }) => at.left > right - PEEK).map(tab => tab.id),
    })
    setOverflowing(box.scrollWidth > box.clientWidth + (isOverflowing ? 2 * ARROW_WIDTH : 0))
  }
  const center = (id: string) => strip.current?.querySelector(`[data-tool="${CSS.escape(id)}"]`)?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: glide() })

  useLayoutEffect(measure, [tools, isOverflowing])
  useEffect(() => { center(selected) }, [selected, ids])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  // A mouse wheel only turns one way, so over the tools it moves them sideways.
  useEffect(() => {
    const box = strip.current
    const turn = (event: WheelEvent) => {
      if (event.deltaX !== 0 || box!.scrollWidth <= box!.clientWidth) return
      event.preventDefault()
      box!.scrollLeft += event.deltaY
    }
    box?.addEventListener('wheel', turn, { passive: false })
    return () => box?.removeEventListener('wheel', turn)
  }, [])

  const summaryOf = (tool: Tool) => (tool.id === ALL_TOOLS ? null : tabSummary(quota, tool.id))
  const later = (delay: number, act: () => void) => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(act, delay)
  }
  const page = (step: 1 | -1) => {
    const inSight = tools.filter(tool => !hidden.before.includes(tool.id) && !hidden.after.includes(tool.id))
    const next = tools[tools.indexOf(step < 0 ? inSight[0] : inSight[inSight.length - 1]) + step]
    if (next) center(next.id)
  }
  const arrow = (step: 1 | -1, out: string[]) => (
    <button
      type="button"
      className={`tool-arrow ${tools.some(tool => out.includes(tool.id) && isNearLimit(summaryOf(tool), quota)) ? 'is-tight' : ''}`}
      title={step < 0 ? t('Show previous tools') : t('Show next tools')}
      aria-label={step < 0 ? t('Show previous tools') : t('Show next tools')}
      disabled={out.length === 0}
      onClick={() => page(step)}
    >
      {step < 0 ? <ChevronLeft size={11} strokeWidth={2.2} /> : <ChevronRight size={11} strokeWidth={2.2} />}
    </button>
  )

  return (
    <nav className="tools" aria-label={t('Tools')}>
      {isOverflowing && arrow(-1, hidden.before)}
      <div className="tool-strip" ref={strip} onScroll={measure}>
        {tools.map(tool => {
          const summary = summaryOf(tool)
          return (
            <ToolTab
              key={tool.id}
              tool={tool}
              quota={summary}
              readAt={quota.fetchedAt}
              isActive={tool.id === selected}
              isCostKnown={isCostKnown}
              onSelect={() => {
                window.clearTimeout(timer.current)
                setCard(null)
                onSelect(tool.id)
              }}
              onEnter={tab => { if (summary) later(SHOW_AFTER_MS, () => setCard({ quota: summary, tab })) }}
              onLeave={() => later(HIDE_AFTER_MS, () => setCard(null))}
            />
          )
        })}
      </div>
      {isOverflowing && arrow(1, hidden.after)}
      {card && <QuotaCard quota={card.quota} tab={card.tab} state={quota} />}
    </nav>
  )
}

const isNearLimit = (summary: QuotaSummary | null, quota: QuotaState) => summary !== null && isTight(summary, quota.fetchedAt)

function ToolTab({ tool, quota, readAt, isActive, isCostKnown, onSelect, onEnter, onLeave }: {
  tool: Tool
  quota: QuotaSummary | null
  readAt: number | null
  isActive: boolean
  isCostKnown: boolean
  onSelect: () => void
  onEnter: (tab: HTMLElement) => void
  onLeave: () => void
}) {
  const { short } = useMoney()
  const worst = quota && worstWindow(quota, readAt)
  const cost = short(tool.cost)
  return (
    <button
      type="button"
      className="tool-tab"
      data-tool={tool.id}
      aria-pressed={isActive}
      aria-description={worst ? `${periodName(worst)} ${Math.round(worst.usedPct)}%` : undefined}
      onClick={onSelect}
      onPointerEnter={event => onEnter(event.currentTarget)}
      onPointerLeave={onLeave}
    >
      <span className="tool-name">
        {tool.id !== ALL_TOOLS && <ProviderGlyph id={tool.id} size={13} />}
        {tool.name}
        {quota?.connection === 'terminalFailure' ? <RetryIcon size={11} className="is-warning" />
          : worst && levelOf(worst.usedPct) !== 'calm' && <WarningIcon size={11} className="is-warning" />}
      </span>
      <span className="tool-cost" style={isCostKnown ? undefined : { visibility: 'hidden' }}>
        {isEstimatedCost(tool.cost, tool.estimatedCost, cost) ? '~' : ''}{cost}
      </span>
      {quota && <FillBar percent={worst?.usedPct ?? null} isThin />}
    </button>
  )
}

/// The limits of the tool under the pointer. It only shows; it never takes the pointer.
function QuotaCard({ quota, tab, state }: { quota: QuotaSummary; tab: HTMLElement; state: QuotaState }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (ref.current) placeNextTo(ref.current, tab, 'start') }, [tab, quota])
  const isKnown = showsWindows(quota)
  return (
    <div ref={ref} className="overlay quota-card" role="tooltip">
      <div className="quota-card-head">
        <b>{quota.name}</b>
        <span>{limitsNote(quota, state.fetchedAt)}</span>
        {isKnown && quota.planLabel && <span>{quota.planLabel}</span>}
      </div>
      {isKnown ? <LimitWindowRows quota={quota} readAt={state.fetchedAt} /> : <QuietNote>{missingReason(quota)}</QuietNote>}
      {isKnown && quota.footerLines.map(line => <QuietNote key={line}>{line}</QuietNote>)}
    </div>
  )
}
