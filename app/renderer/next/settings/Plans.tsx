import { useRef, useState, type ReactNode } from 'react'

import { LOGIN } from '../../components/ConnectAffordance'
import { ProviderLogo } from '../../components/ProviderLogo'
import type { Section } from '../../components/Sidebar'
import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { formatConverted } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { isIdeHost } from '../../lib/platform'
import { PROVIDER_NAMES, QUOTA_PROVIDERS, readDisabledProviders, writeDisabledProviders } from '../../lib/providers'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { trackEvent } from '../../lib/track'
import type { ActionResult, Period, ProviderName, QuotaProvider, StatusJson } from '../../lib/types'
import { rateLimitedNote } from '../../sections/Plans'
import { MANUAL_PLAN_PRESETS, PLAN_PRESETS, planSummaries } from '../../sections/Settings'
import { Card } from '../overview/Card'
import { Copy } from '../sessions/Copy'
import { percentText } from '../text'
import { EditorRow } from './General'
import { Ask, Failure, Reading, Row, Select, Switch, Unread, useChange } from './parts'

/** Stands here until the Plans page has these. Nothing else in this folder uses this
 *  file: it goes with its line in Settings.tsx and the texts under `next.settings.plans`. */
export function PlansPart({ period, refreshToken, userRefreshToken, onNavigate, onConfigMutated }: { period: Period; refreshToken: number; userRefreshToken: number; onNavigate?: (section: Section) => void; onConfigMutated?: () => void }) {
  return (
    <>
      <Checked refreshToken={refreshToken} userRefreshToken={userRefreshToken} onOpenPlans={() => onNavigate?.('plans')} />
      <Own period={period} refreshToken={refreshToken} onConfigMutated={onConfigMutated} />
    </>
  )
}

function Checked({ refreshToken, userRefreshToken, onOpenPlans }: { refreshToken: number; userRefreshToken: number; onOpenPlans: () => void }) {
  const [asked, setAsked] = useState(0)
  const [off, setOff] = useState<ProviderName[]>(readDisabledProviders)
  // Only a person asking may look into the keychain, never the timer.
  const lastAsked = useRef(`${userRefreshToken}:${asked}`)
  const quota = usePolled<QuotaProvider[]>(() => {
    const now = `${userRefreshToken}:${asked}`
    const force = now !== lastAsked.current
    lastAsked.current = now
    return codeburn.getQuota(force, off)
  }, [refreshToken, userRefreshToken, asked, off])
  // Off means its servers are never asked.
  const turn = (provider: ProviderName, on: boolean) => {
    const next = on ? off.filter(item => item !== provider) : [...off, provider]
    writeDisabledProviders(next)
    setOff(next)
  }
  const again = () => setAsked(value => value + 1)

  return (
    <Card title={t('next.settings.plans.checked')} hint={t('next.settings.plans.checked.hint')} action={<button type="button" className="cb-link" onClick={onOpenPlans}>{t('next.settings.plans.open')}</button>}>
      {isIdeHost() ? <EditorRow name={t('ide.settings.quotaProviders')} />
        : quota.error && !quota.data ? <Unread error={quota.error} onRetry={quota.refresh} />
        : !quota.data ? <Reading />
        : QUOTA_PROVIDERS.map(provider => {
          const row = quota.data!.find(item => item.provider === provider)
          const on = !off.includes(provider)
          if (!row && on) return null
          return (
            <div key={provider} className="cb-settings-item">
              <Row off={!on} mark={<span className="cb-mark"><ProviderLogo provider={provider} /></span>} name={PROVIDER_NAMES[provider]} hint={on && row ? stateText(row) : t('next.settings.plans.off')}>
                {on && row?.connection === 'keychainUnchecked' && <button type="button" className="cb-button plain" onClick={again}>{t('plans.quota.notChecked.action')}</button>}
                <Switch label={t('settings.plans.liveQuotaAriaLabel', { provider: PROVIDER_NAMES[provider] })} on={on} onChange={next => turn(provider, next)} />
              </Row>
              {on && (row?.connection === 'disconnected' || row?.connection === 'accessDenied') && <Connect quota={row} onRetry={again} />}
            </div>
          )
        })}
    </Card>
  )
}

function stateText(quota: QuotaProvider): ReactNode {
  const name = PROVIDER_NAMES[quota.provider]
  if (quota.connection === 'keychainUnchecked') return <><span>{t('plans.quota.notChecked.line', { name })}</span><span>{t('plans.quota.notChecked.keychainNote')}</span></>
  if (quota.connection === 'disconnected') return t('shell.connect.notConnected', { name })
  if (quota.connection === 'accessDenied') return quota.footerLines[0] ?? t('shell.connect.accessDenied')
  if (quota.rateLimited) return rateLimitedNote(quota.provider)
  if (quota.connection === 'terminalFailure') return quota.footerLines[0] ?? t('next.settings.plans.unread')
  if (quota.connection !== 'connected' && !quota.primary) return t('next.settings.plans.waiting')
  return quota.planLabel ?? t('settings.plans.connected')
}

function Connect({ quota, onRetry }: { quota: QuotaProvider; onRetry: () => void }) {
  const login = LOGIN[quota.provider]
  return (
    <details className="cb-more">
      <summary>{t('shell.action.howToConnect')}</summary>
      {login.command
        ? <><p className="cb-hint">{t('shell.connect.terminalPrompt')}</p><div className="cb-code"><pre>{login.command}</pre><Copy look="button" label={t('next.sess.copy.short')} text={() => login.command!} /></div>{login.hintKey && <p className="cb-hint">{t(login.hintKey)}</p>}</>
        : login.noteKey && <p className="cb-hint">{t(login.noteKey)}</p>}
      {quota.connection === 'accessDenied' && <p className="cb-hint">{t('shell.connect.allowKeychain')}</p>}
      <button type="button" className="cb-link" onClick={onRetry}>{t('plans.quota.notChecked.action')}</button>
    </details>
  )
}

/** Plans with no login to read, set by hand. */
function Own({ period, refreshToken, onConfigMutated }: { period: Period; refreshToken: number; onConfigMutated?: () => void }) {
  const [nonce, setNonce] = useState(0)
  const plans = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken, nonce], { memoKey: reportMemoKey('plans', period) })
  const [preset, setPreset] = useState(MANUAL_PLAN_PRESETS[0]!.id)
  const [asked, setAsked] = useState<string | null>(null)
  const change = useChange()
  const set = plans.data ? planSummaries(plans.data) : []

  const save = async (write: () => Promise<ActionResult>) => {
    if (await change.run(t('settings.plans.actionFailed'), write)) { setNonce(value => value + 1); onConfigMutated?.() }
  }
  const add = () => {
    const { id, provider } = MANUAL_PLAN_PRESETS.find(item => item.id === preset)!
    trackEvent('plan_set', { provider, plan: id })
    void save(() => codeburn.setPlan(id, provider))
  }

  return (
    <Card title={t('next.settings.plans.own')} hint={t('next.settings.plans.own.hint')}>
      {plans.error && !plans.data ? <Unread error={plans.error} onRetry={plans.refresh} /> : !plans.data && <Reading />}
      {set.map(plan => {
        const name = PLAN_PRESETS.find(item => item.id === plan.id)?.label ?? plan.id
        const overruled = plan.provider === 'claude' || plan.provider === 'codex'
        return (
          <div key={plan.provider} className="cb-settings-item">
            <Row name={name} hint={<><span>{t('next.settings.plans.used', { budget: formatConverted(plan.budget), percent: percentText(plan.percentUsed / 100) })}</span>{overruled && <span>{t('next.settings.plans.overruled')}</span>}</>}>
              {asked !== plan.provider && <button type="button" className="cb-link" aria-label={t('next.filter.remove', { name })} disabled={change.busy} onClick={() => setAsked(plan.provider)}>{t('next.settings.remove')}</button>}
            </Row>
            {asked === plan.provider && <Ask text={t('next.settings.plans.ask', { name })} yes={t('next.settings.remove')} busy={change.busy} onNo={() => setAsked(null)} onYes={() => { setAsked(null); void save(() => codeburn.resetPlan(plan.provider)) }} />}
          </div>
        )
      })}
      <Row name={t('settings.plans.addLabel')} hint={plans.data && set.length === 0 ? t('next.settings.plans.own.none') : t('next.settings.plans.own.one')}>
        <Select label={t('settings.plans.addLabel')} value={preset} options={MANUAL_PLAN_PRESETS.map(({ id, label }) => ({ value: id, label }))} onChange={setPreset} />
        <button type="button" className="cb-button" disabled={change.busy} onClick={add}>{t('next.settings.add')}</button>
      </Row>
      <Failure failed={change.failed} />
    </Card>
  )
}
