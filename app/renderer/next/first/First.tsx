import { useEffect, useRef, useState } from 'react'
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
 *  start a few words and one question, and the reading of the history. */
export function First({ ready, slow, tools, onRetry, over, onOver }: FirstProps) {
  const [ask, setAsk] = useState<{ preset: boolean } | null>(null)
  const [progress, setProgress] = useState<Progress>(EMPTY)
  const [late, setLate] = useState(slow)
  if (slow && !late) setLate(true)

  useEffect(() => codeburn.onProgress?.(event => setProgress(before => reduceProgress(before, event))), [])
  // Without an answer nothing is asked, and nothing is sent either: an editor has no statistics.
  useEffect(() => {
    codeburn.telemetryStatus?.()
      .then(status => { if (status && !status.onboarded && typeof codeburn.completeOnboarding === 'function') setAsk({ preset: status.defaultEnabled }) })
      .catch(() => {})
  }, [])
  useEffect(() => { if (ready) onOver() }, [ready, onOver])

  if (ask) {
    return createPortal(
      <FirstStart
        preset={ask.preset}
        tools={[...new Set([...progress.order, ...tools])]}
        looking={!ready}
        onDone={share => { setAsk(null); void codeburn.completeOnboarding(share).catch(() => {}) }}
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
