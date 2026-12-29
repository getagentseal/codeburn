import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { FlameGlow } from '../../components/FlameGlow'
import { EMPTY, reduceProgress, type Progress } from '../../components/Splash'
import { localeTag, t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
import type { HistoryState } from '../../lib/types'
import { readingOf, useRead } from '../history'
import { useAlone } from '../notices/useAlone'
import { FirstStart } from './FirstStart'
import './first.css'

export type FirstProps = {
  /** There is something to show, or a reason why there isn't. */
  ready: boolean
  /** The reading has outlasted the wait for it. */
  slow: boolean
  tools: string[]
  onRetry: () => void
  /** It was there before and is gone for good. */
  over: boolean
  onOver: () => void
}

/** What covers the window before there is anything to show: on the very first
 *  start a few words, and the reading of the history. */
export function First({ ready, slow, tools, onRetry, over, onOver }: FirstProps) {
  const [first, setFirst] = useState<{ shares: boolean } | null>(null)
  const [progress, setProgress] = useState<Progress>(EMPTY)
  const [late, setLate] = useState(slow)
  if (slow && !late) setLate(true)

  useEffect(() => codeburn.onProgress?.(event => setProgress(before => reduceProgress(before, event))), [])
  // The statistics know whether this is the first start, so without them (in an editor) there is none.
  useEffect(() => {
    codeburn.telemetryStatus?.()
      .then(status => { if (status && !status.onboarded && typeof codeburn.completeOnboarding === 'function') setFirst({ shares: status.enabled }) })
      .catch(() => {})
  }, [])
  useEffect(() => { if (ready) onOver() }, [ready, onOver])

  // Nobody is asked about the statistics, but they start only now, and never where somebody turned them off.
  const onDone = useCallback(() => {
    if (!first) return
    setFirst(null)
    void codeburn.completeOnboarding(first.shares).catch(() => {})
  }, [first])

  if (first) {
    return createPortal(
      <FirstStart
        tools={[...new Set([...progress.order, ...tools])]}
        looking={!ready}
        shares={first.shares}
        onDone={onDone}
      />,
      document.body,
    )
  }
  if (ready || over) return null
  return createPortal(<Reading progress={progress} slow={late} onRetry={onRetry} />, document.body)
}

type FirstReading = { title: string; share: number | null; said: string[]; hint?: string }

/** How far the first reading is. Later ones look at a few changed files, and are over before it could be read. */
function firstReading(history: HistoryState | null, progress: Progress): FirstReading | null {
  if (!history) return progress.cold ? byTool(progress) : null
  if (!history.isFirstTime) return null
  // The older days are read next, and say nothing about the ones this waits for.
  if (history.from !== null) return { title: t('next.first.read.any'), share: 1, said: [] }
  const { isElsewhere, tool } = history.reading ?? {}, reading = readingOf(history)
  return {
    title: t(isElsewhere ? 'next.first.read.elsewhere' : 'next.first.read.any'),
    share: reading?.share ?? 0,
    said: reading ? [t('next.first.read.size', { done: reading.done, total: reading.total })] : [],
    ...(history.isStuck && { hint: tool ? t('next.first.read.still', { tool: providerLabel(tool) }) : t('next.first.read.long') }),
  }
}

/** What a tool says that can't tell how much there is to read. */
function byTool({ order, status, claudeDone, claudeTotal }: Progress): FirstReading {
  const active = order.find(tool => status[tool] === 'active'), files = active === 'claude' && claudeTotal > 0
  const count = (n: number) => n.toLocaleString(localeTag())
  return {
    title: active ? t('next.first.read.tool', { tool: providerLabel(active) }) : t('next.first.read.any'),
    share: files ? claudeDone / claudeTotal : null,
    said: [
      ...(order.length > 1 ? [t('next.first.read.tools', { done: count(order.filter(tool => status[tool] === 'done').length), total: count(order.length) })] : []),
      ...(files ? [t('next.first.read.files', { done: count(claudeDone), total: count(claudeTotal) })] : []),
    ],
  }
}

/** The smallest at which its dots are drawn on a screen of any density, with some room. */
const FLAME = 156

const isDark = (): boolean =>
  (document.documentElement.getAttribute('data-theme') ?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark'

function Reading({ progress, slow, onRetry }: { progress: Progress; slow: boolean; onRetry: () => void }) {
  const first = firstReading(useRead(), progress), share = first?.share ?? null
  const box = useRef<HTMLDivElement>(null)
  useAlone(box, true)
  return (
    <div ref={box} className="cb cb-first-cover reading" tabIndex={-1}>
      <p className="sr-only" role="status">{slow ? t('next.first.read.slow') : first?.hint ?? t('next.first.read.any')}</p>
      <div className="cb-first">
        <FlameGlow size={FLAME} ground={isDark() ? 'dark' : 'light'} className="cb-first-flame" />
        <h2 aria-hidden="true">{first?.title ?? t('next.first.read.any')}</h2>
        {first && (
          <>
            <span className={share === null ? 'cb-meter none' : 'cb-meter'} role="progressbar" aria-label={t('next.first.read.any')} aria-valuenow={share === null ? undefined : Math.floor(share * 100)}><i style={{ '--v': `${(share ?? 0) * 100}%` }} /></span>
            <p className="far">{first.said.map(text => <span key={text}>{text}</span>)}</p>
          </>
        )}
        {slow
          ? <><p className="cb-hint">{t('next.first.read.slow')}</p><button type="button" className="cb-button plain" onClick={onRetry}>{t('next.first.read.look')}</button></>
          : first && <p className="cb-hint">{first.hint ?? t('next.first.read.once')}</p>}
      </div>
    </div>
  )
}
