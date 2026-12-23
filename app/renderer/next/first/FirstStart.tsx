import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'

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
const STEPS = 4
const ASK = STEPS - 1
const TOOLS = 5
/** The button that agrees stands where "Next" was: a double click is not an answer. */
const READ_MS = 600

/** Two steps that show what CodeBurn does, one on what stays here, and one that asks about the statistics.
 *  Nothing goes past the last one, so the choice is always made. */
export function FirstStart({ preset, tools, looking, onDone }: {
  preset: boolean
  tools: string[]
  /** More of them can still turn up. */
  looking: boolean
  onDone: (share: boolean) => void
}) {
  const [step, setStep] = useState(0)
  const [share, setShare] = useState(preset)
  const box = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  useAlone(box)
  const since = useRef(0)
  useEffect(() => { since.current = performance.now(); title.current?.focus() }, [step])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The app's own shortcuts would turn the page behind this.
      event.stopImmediatePropagation()
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'Escape') setStep(ASK)
      else if (event.key === 'ArrowLeft') setStep(at => Math.max(at - 1, 0))
      // On the last step only its own controls answer: no key agrees by the way.
      else if (event.key === 'ArrowRight' || (event.key === 'Enter' && !(event.target as Element).closest?.('button'))) setStep(at => Math.min(at + 1, ASK))
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const words = (name: string) => ({ title: t(`next.first.${name}.title`), hint: t(`next.first.${name}.hint`) })
  const facts = (name: string, rows: string[]) => rows.map(row => <Fact key={row} name={t(`next.first.${name}.${row}`)} hint={t(`next.first.${name}.${row}.hint`)} />)
  const [head, body, note] = [
    () => [words('tools'), <Fragment key="tools"><DayExample /><Tools ids={tools} looking={looking} /></Fragment>, t('next.first.tools.note')] as const,
    () => [words('change'), <ChangeExample key="change" />, null] as const,
    () => [words('here'), facts('here', ['account', 'keys', 'upload']), t('next.first.here.note')] as const,
    () => [
      { title: t('onboarding.consent.title'), hint: t('onboarding.consent.body') },
      <Fact key="stats" name={t('onboarding.consent.label')} hint={t('next.first.stats.later')}>
        <button type="button" role="switch" className="cb-switch" aria-checked={share} aria-label={t('onboarding.consent.label')} onClick={() => setShare(on => !on)}><i /></button>
      </Fact>,
      <><button type="button" className="cb-link" onClick={() => { void codeburn.openExternal(SENT_URL) }}>{t('onboarding.consent.dataLink')}<Icon name="outside" /></button>{isMacPlatform() && <span>{t('next.first.stats.access')}</span>}</>,
    ] as const,
  ][step]!()

  return (
    <div ref={box} className="cb cb-first-cover" role="dialog" aria-modal="true" aria-label={t('onboarding.dialog.ariaLabel')} tabIndex={-1}>
      <div className="cb-first wide">
        <p className="cb-first-brand"><img src={flame} alt="" draggable={false} /><b>CodeBurn</b></p>
        <h2 ref={title} tabIndex={-1}>{head.title}</h2>
        <p className="cb-sub">{head.hint}</p>
        <div>{body}</div>
        {note && <p className="cb-hint note">{note}</p>}
        <div className="cb-next">
          <span>{t('next.first.step', { n: step + 1, count: STEPS })}</span>
          {step > 0 && <button type="button" className="cb-button plain" onClick={() => setStep(step - 1)}>{t('onboarding.button.back')}</button>}
          {step < ASK && <button type="button" className="cb-button plain" onClick={() => setStep(ASK)}>{t('onboarding.button.skip')}</button>}
          {step < ASK
            ? <button type="button" className="cb-button" onClick={() => setStep(step + 1)}>{t('onboarding.button.next')}</button>
            : <button type="button" className="cb-button" onClick={() => { if (performance.now() - since.current > READ_MS) onDone(share) }}>{t('onboarding.button.getStarted')}</button>}
        </div>
      </div>
    </div>
  )
}

function Fact({ name, hint, children }: { name: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="cb-setting">
      <div><b>{name}</b>{hint && <small>{hint}</small>}</div>
      {children}
    </div>
  )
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
