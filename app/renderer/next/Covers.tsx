import type { ReactNode } from 'react'

import { t } from '../i18n'
import type { Section } from '../pages'

/** What a filter of the bar doesn't change on this page, to stand under its figures. */
export function coversOf(page: Section, { computers, account, limited }: {
  /** All computers are chosen, and this page only knows this one. */
  computers: boolean
  /** One Claude account is chosen, and whether this tool can limit the reports of the page to it. */
  account: boolean
  limited: boolean
}): ReactNode {
  // An account belongs to this computer, so the two are never chosen together.
  const text = computers ? 'next.pulls.here'
    : !account ? null
      : page === 'optimize' ? limited ? 'next.covers.rest' : 'next.optimize.allAccounts'
        : !limited && (page === 'sessions' || page === 'compare' || page === 'periods') ? 'next.covers.accounts' : null
  return text && <p className="cb-hint">{t(text)}</p>
}
