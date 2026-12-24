import { cliErrorDisplay } from '../components/CliErrorPanel'
import { t } from '../i18n'
import { mayChange } from '../lib/platform'
import type { Check } from './check'
import { asOfText } from './text'

/** Starts the check, starts it again, or stops it. */
export function CheckButton({ check, look = 'cb-link' }: { check: Pick<Check, 'request' | 'stop'> & { running: unknown; error: unknown; report: unknown }; look?: 'cb-link' | 'cb-button plain' }) {
  if (!mayChange()) return null
  return <button type="button" className={look} onClick={check.running ? check.stop : check.request}>{t(check.running ? 'next.over.result.stop' : check.error || check.report ? 'next.over.result.again' : 'next.over.result.check')}</button>
}

/** What it does while there is no answer, or why there is none. */
export const checkText = (check: Check) => check.error && !check.running ? t('next.optimize.ship.failed', { reason: cliErrorDisplay(check.error).message }) : t(check.running ? 'next.over.result.running' : check.report && !check.old ? 'next.over.result.none' : 'next.over.result.why')

/** Git is asked only when somebody wants to know, because it can take minutes. */
export function Offer({ check }: { check: Check }) {
  if (!mayChange()) return null
  return (
    <div className="cb-ask" role="status">
      <p><b>{t('next.over.result.ask')}</b> <span className="cb-sub">{checkText(check)}</span></p>
      <CheckButton check={check} look="cb-button plain" />
    </div>
  )
}

/** When git was asked, and the way to a new answer: the end of a legend. */
export function Since({ check }: { check: Check }) {
  const { running, error, at } = check
  return <>
    <li className="cb-sub">{asOfText(at)}</li>
    {(running || error) && <li className="cb-sub"><span role="status">{t(running ? 'next.over.result.running' : 'next.over.result.failed')}</span></li>}
    <li><CheckButton check={check} /></li>
  </>
}
