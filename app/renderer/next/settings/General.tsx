import { useEffect, useState } from 'react'

import { usePolled } from '../../hooks/usePolled'
import { t, useLocale, type LocaleChoice } from '../../i18n'
import { readDailyBudget, type DailyBudget } from '../../lib/budget'
import { codeburn } from '../../lib/ipc'
import { isIdeHost, isWebHost, shortcutLabel } from '../../lib/platform'
import { REFRESH_OPTIONS, useRefreshCadence } from '../../lib/refreshCadence'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { trackEvent } from '../../lib/track'
import type { ActionResult, ClaudeConfigSelector, Period, Scope, StatusJson } from '../../lib/types'
import { CURRENCIES } from '../../sections/Settings'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { Failure, keep, kept, Reading, Row, Select, Unread, useChange } from './parts'

const LANGUAGES: Array<{ value: LocaleChoice; label?: string }> = [
  { value: 'system' }, { value: 'en', label: 'English' }, { value: 'fr', label: 'Français' }, { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' }, { value: 'zh-CN', label: '简体中文' }, { value: 'zh-TW', label: '繁體中文' },
]

const STARTS = ['today', 'week', '30days', 'month', 'all'] as const
type Start = typeof STARTS[number]

const PERIOD_KEY = 'codeburn.defaultPeriod'
const BUDGET_KEY = 'codeburn.dailyBudget'

export function GeneralPart({ period, refreshToken, claudeConfigs, claudeConfigSource, onConfigMutated, scope, onScopeChange, projectFiltered }: {
  period: Period
  refreshToken: number
  claudeConfigs?: ClaudeConfigSelector
  claudeConfigSource: string | null
  onConfigMutated?: () => void
  scope: Scope
  onScopeChange?: (scope: string) => void
  projectFiltered: boolean
}) {
  const inEditor = isIdeHost()
  const { choice, setChoice } = useLocale()
  const cadence = useRefreshCadence()
  const [start, setStart] = useState<Start>(() => STARTS.find(name => name === kept(PERIOD_KEY)) ?? 'today')
  const [unkept, setUnkept] = useState(false)

  return (
    <>
      <Card className="half" title={t('next.settings.language.title')}>
        {inEditor
          ? <EditorRow name={t('ide.settings.followsEditor')} />
          : (
            <Row name={t('settings.language.label')} hint={t('next.settings.language.hint')}>
              <Select label={t('settings.language.label')} value={choice} options={LANGUAGES.map(({ value, label }) => ({ value, label: label ?? t('next.settings.language.system') }))} onChange={value => { setChoice(value); trackEvent('settings_change', { setting: 'language', value }) }} />
            </Row>
          )}
        <Currency period={period} refreshToken={refreshToken} onConfigMutated={onConfigMutated} />
      </Card>
      <Card className="half tall" title={t('next.settings.view.title')} hint={t('next.settings.view.hint')}>
        {!inEditor && (
          <Row name={t('next.settings.start')} hint={t('next.settings.start.hint')}>
            <Select label={t('next.settings.start')} value={start} options={STARTS.map(value => ({ value, label: t(`next.period.${value}`) }))} onChange={value => { setStart(value); setUnkept(!keep(PERIOD_KEY, value)); trackEvent('settings_change', { setting: 'defaultPeriod', value }) }} />
          </Row>
        )}
        {unkept && <Failure failed={{ what: t('next.settings.unkept'), reason: '' }} />}
        <ScopeRow scope={scope} onScopeChange={onScopeChange} projectFiltered={projectFiltered} />
        {claudeConfigs && claudeConfigs.options.length > 0 && (
          <Row name={t('next.filter.account')} hint={t('next.settings.account.hint')}>
            <span className="cb-settings-value cb-cut">{claudeConfigSource ? claudeConfigs.options.find(option => option.id === claudeConfigSource)?.label ?? claudeConfigSource : t('next.filter.allAccounts')}</span>
          </Row>
        )}
        {!inEditor && (
          <Row name={t('next.settings.refresh')} hint={t('next.settings.refresh.hint', { key: isWebHost() ? t('shell.action.refresh') : shortcutLabel('R') })}>
            <Select label={t('next.settings.refresh')} value={cadence.value} options={REFRESH_OPTIONS.map(({ value, label }) => ({ value, label }))} onChange={cadence.setValue} />
          </Row>
        )}
      </Card>
      <Budget />
    </>
  )
}

/** What an editor decides, and the way to its settings. */
function EditorRow({ name }: { name: string }) {
  return (
    <Row name={name} hint={t('ide.settings.followsEditorHint')}>
      <button type="button" className="cb-button plain" onClick={() => { void codeburn.openIdeSettings?.() }}>{t('ide.settings.open')}</button>
    </Row>
  )
}

export function ScopeRow({ scope, onScopeChange, projectFiltered }: { scope: Scope; onScopeChange?: (scope: string) => void; projectFiltered: boolean }) {
  const locked = projectFiltered ? t('next.filter.computersLocked') : undefined
  return (
    <Row name={t('next.filter.computers')} hint={locked ?? t('next.settings.scope.hint')}>
      <Segments
        label={t('next.filter.computers')}
        options={[{ value: 'local' as Scope, label: t('next.filter.thisComputer') }, { value: 'combined' as Scope, label: t('next.filter.allComputers'), off: locked }]}
        value={scope}
        onChange={value => onScopeChange?.(value)}
      />
    </Row>
  )
}

function Currency({ period, refreshToken, onConfigMutated }: { period: Period; refreshToken: number; onConfigMutated?: () => void }) {
  const [nonce, setNonce] = useState(0)
  // The chosen one shows while it is being saved and until the tool answers with it.
  const [chosen, setChosen] = useState<{ code: string; from?: string } | null>(null)
  const plans = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken, nonce], { memoKey: reportMemoKey('plans', period) })
  const change = useChange()
  const saved = plans.data?.currency
  const now = chosen?.code ?? saved
  useEffect(() => setChosen(was => was?.from === saved ? was : null), [saved])

  const save = async (code: string, write: () => Promise<ActionResult>) => {
    trackEvent('settings_change', { setting: 'currency', value: code })
    setChosen({ code, from: saved })
    if (await change.run(t('next.settings.notSaved'), write)) { setNonce(value => value + 1); onConfigMutated?.() } else setChosen(null)
  }

  return (
    <>
      <Row name={t('settings.currency.label')} hint={t('next.settings.currency.hint')}>
        {now && now !== 'USD' && <button type="button" className="cb-link" disabled={change.busy} onClick={() => void save('USD', () => codeburn.resetCurrency())}>{t('next.settings.currency.usd')}</button>}
        {now && <Select label={t('settings.currency.label')} value={now} disabled={change.busy} options={[...CURRENCIES, ...(CURRENCIES.includes(now) ? [] : [now])].map(value => ({ value, label: value }))} onChange={value => void save(value, () => codeburn.setCurrency(value))} />}
      </Row>
      {!now && (plans.error ? <Unread error={plans.error} onRetry={plans.refresh} /> : <Reading />)}
      <Failure failed={change.failed} />
    </>
  )
}

type Limit = 'off' | DailyBudget['kind']

function Budget() {
  const [kind, setKind] = useState<Limit>(() => readDailyBudget()?.kind ?? 'off')
  const [typed, setTyped] = useState(() => String(readDailyBudget()?.value ?? ''))
  const [unkept, setUnkept] = useState(false)
  const amount = Number(typed.trim())
  const blank = typed.trim() === ''
  // Said when the field is left: "0" is on the way to "0.5".
  const [left, setLeft] = useState(false)
  const wrong = left && kind !== 'off' && !blank && !(Number.isFinite(amount) && amount > 0)

  const save = (nextKind: Limit, text: string) => {
    setKind(nextKind)
    setTyped(text)
    const value = Number(text.trim())
    if (nextKind === 'off' || text.trim() === '') setUnkept(!keep(BUDGET_KEY, ''))
    else if (Number.isFinite(value) && value > 0) setUnkept(!keep(BUDGET_KEY, JSON.stringify({ kind: nextKind, value })))
  }

  return (
    <Card className="half" title={t('settings.budget.label')} hint={t('next.settings.budget.hint')}>
      <Row name={t('next.settings.budget.limit')}>
        <Segments label={t('settings.budget.label')} options={(['off', 'usd', 'tokens'] as const).map(value => ({ value, label: t(`next.settings.budget.${value}`) }))} value={kind} onChange={value => save(value, typed)} />
      </Row>
      {kind !== 'off' && (
        <Row name={t('next.settings.budget.amount')} hint={wrong ? undefined : t(blank ? 'next.settings.budget.blank' : `next.settings.budget.${kind}.hint`)}>
          <input className="cb-field cb-settings-number" type="text" inputMode="decimal" aria-label={t('settings.budget.amountAriaLabel')} aria-invalid={wrong} value={typed} onChange={event => { setLeft(false); save(kind, event.target.value) }} onBlur={() => setLeft(true)} />
        </Row>
      )}
      {wrong && <p className="cb-hint cb-alert" role="alert">{t('next.settings.budget.wrong')}</p>}
      {unkept && <Failure failed={{ what: t('next.settings.unkept'), reason: '' }} />}
    </Card>
  )
}
