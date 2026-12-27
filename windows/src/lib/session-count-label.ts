/// How a count of sessions is worded. Keep in step with `src/session-count-label.ts`.

import { formatCount } from './currency'
import { t } from './i18n'

export type SessionCountBasis = 'identity' | 'partial'

/// Only a count of known sessions is exact; anything else is the least there were.
export const isExactCount = (basis: SessionCountBasis | undefined): boolean => basis === 'identity'

export function sessionCount(sessions: number, basis: SessionCountBasis | undefined): string {
  if (isExactCount(basis)) return sessions === 1 ? t('1 session') : t('%@ sessions', formatCount(sessions))
  if (sessions <= 0) return t('Session count unavailable')
  return sessions === 1 ? t('At least 1 session') : t('At least %@ sessions', formatCount(sessions))
}

export function shortSessionCount(sessions: number, basis: SessionCountBasis | undefined): string {
  if (isExactCount(basis)) return t('%@ sess', formatCount(sessions))
  return sessions <= 0 ? t('Unavailable') : t('≥%@ sess', formatCount(sessions))
}
