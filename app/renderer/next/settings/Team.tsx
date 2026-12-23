import { useCallback, useEffect, useRef, useState } from 'react'

import { t } from '../../i18n'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import type { ActionResult, CliError } from '../../lib/types'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { clockText, plainDay } from '../text'
import { Ask, Failure, Reading, Row, Switch, Unread, useChange } from './parts'
import { readableTerms, readSync, type Cadence, type SyncState } from './sync'

const RESULTS = ['pushed', 'killed', 'not-accepted', 'acceptance-required', 'error']

function when(at: string): string {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? t('next.settings.unknown') : t('next.settings.team.when', { day: plainDay(localDateKey(date)), time: clockText(date) })
}

export function TeamPart() {
  const [state, setState] = useState<SyncState | null>(null)
  const [error, setError] = useState<CliError | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [asked, setAsked] = useState(false)
  const change = useChange()

  const read = useCallback(async () => {
    setError(null)
    try { setState(await readSync()) } catch (reason) { setError(normalizeCliError(reason)) }
  }, [])
  useEffect(() => { void read() }, [read])

  const stop = async () => {
    setAsked(false)
    if (await change.run(t('settings.sharing.disableFailed'), () => codeburn.syncAutoDisable())) await read()
  }

  if (!state) return <Card title={t('next.settings.at.team')} hint={t('next.settings.team.hint')}>{error ? <Unread error={error} onRetry={() => void read()} /> : <Reading />}</Card>
  if (drafting) return <Draft from={state} onCancel={() => setDrafting(false)} onDone={async () => { await read(); setDrafting(false) }} />

  return (
    <>
      {state.on && state.matches === false && (
        <Card title={t('next.settings.team.changed')} hint={t('next.settings.team.changed.hint')} action={<button type="button" className="cb-button" onClick={() => setDrafting(true)}>{t('next.settings.team.review')}</button>} />
      )}
      <Card
        title={t(state.on ? 'next.settings.team.on' : 'next.settings.team.off')}
        hint={t(state.on ? 'next.settings.team.on.hint' : 'next.settings.team.hint')}
        action={!state.on && <button type="button" className="cb-button" onClick={() => setDrafting(true)}>{t('next.settings.team.setup')}</button>}
      >
        {error && <Unread error={error} onRetry={() => void read()} />}
        {state.on && (
          <>
            <Row name={t('next.settings.team.send')}><span className="cb-settings-value">{t(`next.settings.team.${state.cadence}`)}</span></Row>
            <Row name={t('next.settings.team.work')} hint={t('next.settings.team.work.hint')}><span className="cb-settings-value">{t(state.attribution ? 'next.settings.on' : 'next.settings.off')}</span></Row>
            <Row name={t('next.settings.team.accepted')} hint={state.matches === undefined ? t('next.settings.team.unmatched') : undefined}><span className="cb-settings-value">{when(state.acceptedAt)}</span></Row>
            {state.fingerprint && <Row name={t('next.settings.fingerprint')} hint={t('next.settings.team.print')}><code>{`${state.fingerprint.slice(0, 12)}…`}</code></Row>}
            {asked
              ? <Ask text={t('next.settings.team.ask')} yes={t('next.settings.team.stop')} busy={change.busy} onNo={() => setAsked(false)} onYes={() => void stop()} />
              : <div className="cb-ask"><button type="button" className="cb-button plain" disabled={change.busy} onClick={() => setAsked(true)}>{t('next.settings.team.stop')}</button></div>}
          </>
        )}
        <Failure failed={change.failed} />
      </Card>
      {state.receipts.length > 0 && (
        <Card title={t('next.settings.team.past')} hint={t('next.settings.team.past.hint')}>
          {state.receipts.slice(0, 5).map((receipt, i) => (
            <Row key={`${receipt.at}-${i}`} name={when(receipt.at)}>
              <span className={receipt.result === 'pushed' ? 'cb-settings-value' : 'cb-settings-value cb-alert'}>{RESULTS.includes(receipt.result) ? t(`next.settings.team.result.${receipt.result}`) : receipt.result || t('next.settings.unknown')}</span>
            </Row>
          ))}
        </Card>
      )}
    </>
  )
}

/** Shows exactly what would be sent, as the tool words it, and can only be accepted once that stands here. */
function Draft({ from, onCancel, onDone }: { from: SyncState; onCancel: () => void; onDone: () => Promise<void> }) {
  const [cadence, setCadence] = useState<Cadence>(from.cadence)
  const [attribution, setAttribution] = useState(from.attribution)
  const [terms, setTerms] = useState<string | null>(null)
  const [failed, setFailed] = useState('')
  const change = useChange()
  const asked = useRef(0)

  useEffect(() => {
    const turn = ++asked.current
    setTerms(null)
    setFailed('')
    codeburn.syncAutoEnable(cadence, attribution, false).then(answer => {
      if (turn !== asked.current) return
      const { ok, disclosure, stderr } = (answer ?? {}) as { ok?: boolean; disclosure?: string; stderr?: string }
      if (ok && disclosure) setTerms(readableTerms(disclosure))
      else setFailed(stderr?.trim() || t('next.settings.unknown'))
    }).catch(reason => { if (turn === asked.current) setFailed(normalizeCliError(reason).message) })
  }, [cadence, attribution])

  const accept = async () => {
    if (await change.run(t('next.settings.team.unstarted'), () => codeburn.syncAutoEnable(cadence, attribution, true) as Promise<ActionResult>)) await onDone()
  }

  return (
    <Card title={t('next.settings.team.draft')} hint={t('next.settings.team.setup.hint')}>
      <Row name={t('next.settings.team.send')}>
        <Segments label={t('next.settings.team.send')} options={(['daily', 'hourly'] as const).map(value => ({ value, label: t(`next.settings.team.${value}`) }))} value={cadence} onChange={setCadence} />
      </Row>
      <Row name={t('next.settings.team.work')} hint={t('next.settings.team.work.hint')}>
        <Switch label={t('next.settings.team.work')} on={attribution} disabled={change.busy} onChange={setAttribution} />
      </Row>
      <div className="cb-settings-terms">
        <h3 className="cb-h">{t('next.settings.team.terms')}</h3>
        <p className="cb-hint">{t('next.settings.team.terms.hint')}</p>
        {failed ? <Failure failed={{ what: t('next.settings.team.unready'), reason: failed }} /> : terms === null ? <Reading /> : <pre tabIndex={0}>{terms}</pre>}
      </div>
      <Failure failed={change.failed} />
      <div className="cb-ask">
        <p>{t(cadence === 'daily' ? 'next.settings.team.accept.daily' : 'next.settings.team.accept.hourly')}</p>
        <div className="cb-acts">
          <button type="button" className="cb-button plain" onClick={onCancel}>{t('next.settings.cancel')}</button>
          <button type="button" className="cb-button" disabled={terms === null || change.busy} onClick={() => void accept()}>{t('next.settings.team.accept')}</button>
        </div>
      </div>
    </Card>
  )
}
