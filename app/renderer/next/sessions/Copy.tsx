import { useEffect, useRef, useState } from 'react'

import { t } from '../../i18n'

/** Copies a text and says so for a moment. */
export function Copy({ label, text, look }: { label: string; text: () => string; look: 'button' | 'link' }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = async () => {
    try { await navigator.clipboard.writeText(text()) } catch { return }
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1500)
  }
  return <button type="button" className={look === 'button' ? 'cb-button plain' : 'cb-link'} onClick={() => void copy()}>{copied ? t('next.sess.copied') : label}</button>
}
