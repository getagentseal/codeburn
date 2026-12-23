import { Fragment, useEffect, useRef, useState } from 'react'

import flame from '../../assets/onboarding-flame.png'
import { ProviderLogo } from '../../components/ProviderLogo'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { isMacPlatform } from '../../lib/platform'
import { providerLabel } from '../../lib/providers'
import { Icon } from '../icons'
import { useAlone } from '../notices/useAlone'
import { ChangeExample, DayExample } from './Example'

const SENT_URL = 'https://www.codeburn.app/telemetry'
const LAST = 2
const TOOLS = 5

/** What CodeBurn shows, what it can change, and what stays here. */
export function FirstStart({ tools, looking, shares, onDone }: {
  tools: string[]
  /** More of them can still turn up. */
  looking: boolean
  /** Anonymous statistics will be sent once this is over. */
  shares: boolean
  onDone: () => void
}) {
  const [step, setStep] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  useAlone(box)
  useEffect(() => title.current?.focus(), [step])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The app's own shortcuts would turn the page behind this.
      event.stopImmediatePropagation()
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
      if (event.key === 'Escape') onDone()
      else if (event.key === 'ArrowLeft') setStep(Math.max(step - 1, 0))
      else if (event.key === 'ArrowRight') setStep(Math.min(step + 1, LAST))
      else if (event.key === 'Enter' && !(event.target as Element).closest?.('button')) { if (step < LAST) setStep(step + 1); else onDone() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [step, onDone])

  const words = (name: string) => ({ title: t(`next.first.${name}.title`), hint: t(`next.first.${name}.hint`) })
  const facts = (name: string, rows: string[]) => rows.map(row => <Fact key={row} name={t(`next.first.${name}.${row}`)} hint={t(`next.first.${name}.${row}.hint`)} />)
  const [head, body, note] = [
    () => [words('tools'), <Fragment key="tools"><DayExample /><Tools ids={tools} looking={looking} /></Fragment>, t('next.first.tools.note')] as const,
    () => [words('change'), <ChangeExample key="change" />, null] as const,
    () => [
      words('here'), facts('here', ['account', 'keys', 'upload']),
      <>
        {shares && <p>{t('next.first.here.stats')} <button type="button" className="cb-link" onClick={() => { void codeburn.openExternal(SENT_URL) }}>{t('onboarding.consent.dataLink')}<Icon name="outside" /></button></p>}
        {isMacPlatform() && <p>{t('next.first.here.access')}</p>}
      </>,
    ] as const,
  ][step]!()

  return (
    <div ref={box} className="cb cb-first-cover" role="dialog" aria-modal="true" aria-label={t('onboarding.dialog.ariaLabel')} tabIndex={-1}>
      <div className="cb-first wide">
        <p className="cb-first-brand"><img src={flame} alt="" draggable={false} /><b>CodeBurn</b></p>
        <h2 ref={title} tabIndex={-1}>{head.title}</h2>
        <p className="cb-sub">{head.hint}</p>
        <div>{body}</div>
        {note && <div className="cb-hint note">{note}</div>}
        <div className="cb-next">
          <span>{t('next.first.step', { n: step + 1, count: LAST + 1 })}</span>
          {step > 0 && <button type="button" className="cb-button plain" onClick={() => setStep(step - 1)}>{t('onboarding.button.back')}</button>}
          {step < LAST && <button type="button" className="cb-button plain" onClick={onDone}>{t('onboarding.button.skip')}</button>}
          <button type="button" className="cb-button" onClick={() => { if (step < LAST) setStep(step + 1); else onDone() }}>{t(step < LAST ? 'onboarding.button.next' : 'onboarding.button.getStarted')}</button>
        </div>
      </div>
    </div>
  )
}

function Fact({ name, hint }: { name: string; hint?: string }) {
  return <div className="cb-setting"><div><b>{name}</b>{hint && <small>{hint}</small>}</div></div>
}

function Tools({ ids, looking }: { ids: string[]; looking: boolean }) {
  if (ids.length === 0) return looking ? <Fact name={t('next.first.tools.looking')} /> : <Fact name={t('next.first.tools.none')} hint={t('next.first.tools.none.hint')} />
  // Never "and 1 more": there is room to name that one.
  const shown = ids.length === TOOLS + 1 ? ids : ids.slice(0, TOOLS)
  const more = ids.length - shown.length
  return (
    <div className="cb-first-tools">
      <b id="cb-first-tools">{t('next.first.tools.found')}</b>
      <ul aria-labelledby="cb-first-tools">
        {shown.map(id => <li key={id}><span className="cb-mark"><ProviderLogo provider={id} /></span>{providerLabel(id)}</li>)}
        {more > 0 && <li className="cb-sub">{t('next.first.tools.more', { count: more })}</li>}
      </ul>
    </div>
  )
}
