import { EmptyNote } from './EmptyState'
import type { YieldOnRequest } from '../hooks/useYieldOnRequest'
import { t } from '../i18n'

/** Yield with no answer to show: what it will do and a button, its progress and Stop, or why it failed. */
export function YieldAsk({ state, unavailable }: { state: YieldOnRequest; unavailable: string }) {
  return (
    <div className="yield-ask">
      <EmptyNote>{state.running ? t('common.yield.working') : state.error ? unavailable : t('common.yield.ask')}</EmptyNote>
      {state.running
        ? <button type="button" className="btnp" onClick={state.stop}>{t('common.yield.stop')}</button>
        : <button type="button" className="btnp" onClick={state.request}>{t('common.yield.run')}</button>}
    </div>
  )
}

export function YieldAgain({ state }: { state: YieldOnRequest }) {
  return <button type="button" className="ov-coach-cta yield-again" onClick={state.request}>{t('common.yield.again')}</button>
}
