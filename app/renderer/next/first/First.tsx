import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import flame from '../../assets/onboarding-flame.png'
import { EMPTY, reduceProgress, type Progress } from '../../components/Splash'
import { localeTag, t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { providerLabel } from '../../lib/providers'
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

function Reading({ progress, slow, onRetry }: { progress: Progress; slow: boolean; onRetry: () => void }) {
  const { order, status, claudeDone, claudeTotal, cold } = progress
  // Only a first reading says how far it is. Later ones look at a few changed files, and are over before it could be read.
  const active = cold ? order.find(tool => status[tool] === 'active') : undefined
  const files = active === 'claude' && claudeTotal > 0
  const count = (n: number) => n.toLocaleString(localeTag())
  const box = useRef<HTMLDivElement>(null)
  useAlone(box, true)
  return (
    <div ref={box} className="cb cb-first-cover reading" tabIndex={-1}>
      <p className="sr-only" role="status">{t(slow ? 'next.first.read.slow' : 'next.first.read.any')}</p>
      <div className="cb-first">
        <img src={flame} alt="" draggable={false} />
        <h2 aria-hidden="true">{active ? t('next.first.read.tool', { tool: providerLabel(active) }) : t('next.first.read.any')}</h2>
        {cold && (
          <>
            <span className={files ? 'cb-meter' : 'cb-meter none'} role="progressbar" aria-label={t('next.first.read.any')} aria-valuenow={files ? Math.floor(claudeDone / claudeTotal * 100) : undefined}><i style={{ '--v': files ? `${claudeDone / claudeTotal * 100}%` : '0%' }} /></span>
            <p className="far">
              {order.length > 1 && <span>{t('next.first.read.tools', { done: count(order.filter(tool => status[tool] === 'done').length), total: count(order.length) })}</span>}
              {files && <span>{t('next.first.read.files', { done: count(claudeDone), total: count(claudeTotal) })}</span>}
            </p>
          </>
        )}
        {slow
          ? <><p className="cb-hint">{t('next.first.read.slow')}</p><button type="button" className="cb-button plain" onClick={onRetry}>{t('next.first.read.look')}</button></>
          : cold && <p className="cb-hint">{t('next.first.read.once')}</p>}
      </div>
    </div>
  )
}
