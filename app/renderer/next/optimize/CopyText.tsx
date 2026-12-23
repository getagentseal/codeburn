import { useEffect, useRef, useState } from 'react'

import { t } from '../../i18n'
import { tipOn, type TipText } from '../charts/Tip'

/** Copies a text, and says so for a moment or says why it could not. */
export function CopyText({ label, text, look, tip, onCopied }: { label: string; text: string; look: 'button' | 'link'; tip?: () => TipText; onCopied?: () => void }) {
  const [said, setSaid] = useState<{ failed?: string } | null>(null)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = async () => {
    window.clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(text)
    } catch (error) {
      setSaid({ failed: error instanceof Error ? error.message : String(error) })
      return
    }
    onCopied?.()
    setSaid({})
    timer.current = window.setTimeout(() => setSaid(null), 1500)
  }
  return (
    <span className="cb-optimize-copy">
      <button type="button" className={look === 'button' ? 'cb-button plain' : 'cb-link'} onClick={() => void copy()} {...(tip ? tipOn(tip) : {})}>{said && !said.failed ? t('next.sess.copied') : label}</button>
      {said?.failed && <small role="alert">{t('next.optimize.copy.failed', { reason: said.failed })}</small>}
    </span>
  )
}
