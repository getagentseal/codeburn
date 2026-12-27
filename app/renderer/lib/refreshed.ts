import { useEffect, useState } from 'react'

import { t } from '../i18n'
import { asOfLabel } from './format'

export type Refreshed = { lastSuccessAt: number | null; savedAt: number | null; refreshing: boolean }

export function refreshedLabel(lastSuccessAt: number | null, loading: boolean, now: number): string {
  if (loading && lastSuccessAt === null) return t('shell.refreshedAt.refreshing')
  if (lastSuccessAt === null) return t('shell.refreshedAt.notYet')
  const seconds = Math.max(0, Math.floor((now - lastSuccessAt) / 1000))
  if (seconds < 1) return t('shell.refreshedAt.justNow')
  if (seconds < 60) return t('shell.refreshedAt.seconds', { count: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('shell.refreshedAt.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('shell.refreshedAt.hours', { count: hours })
  return t('shell.refreshedAt.days', { count: Math.floor(hours / 24) })
}

/** "refreshed Ns ago". It renders once a second, so only a leaf may call it: in
 *  AppMain it would reconcile the whole tree 60 times a minute for one label. */
export function useRefreshedLabel({ lastSuccessAt, savedAt, refreshing }: Refreshed, asOf = asOfLabel): string {
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setTick(tick => tick + 1), 1000)
    return () => window.clearInterval(id)
  }, [])
  return asOf(savedAt) || refreshedLabel(lastSuccessAt, refreshing, Date.now())
}
