import { t } from '../i18n'
import type { Section } from '../pages'

/** What a filter of the bar doesn't change on this page. It stands under the figures. */
export function Covers({ page, account, limited }: {
  page: Section
  /** One Claude account is chosen, and whether this tool can limit the reports of the page to it. */
  account: boolean
  limited: boolean
}) {
  const accounts = page === 'optimize' ? limited ? 'next.covers.rest' : 'next.optimize.allAccounts'
    : !limited && (page === 'sessions' || page === 'compare' || page === 'periods') ? 'next.covers.accounts' : null
  return account && accounts && <p className="cb-hint">{t(accounts)}</p>
}
