import { useEffect, useState } from 'react'

import { clearPolledMemo, usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { clearOverviewHeadlines } from '../../lib/overviewSnapshot'
import { trackEvent } from '../../lib/track'
import type { ShareStatus, TelemetryStatus } from '../../lib/types'
import { Card } from '../overview/Card'
import { Failure, Row, Switch, useChange } from './parts'
import type { Part } from './Settings'
import { readSync, type SyncState } from './sync'

const SENT_URL = 'https://www.codeburn.app/telemetry'

export function PrivacyPart({ onOpen }: { onOpen: (part: Part) => void }) {
  const sharing = usePolled<ShareStatus>(() => codeburn.getShareStatus(), [])
  const [sync, setSync] = useState<SyncState | 'unknown' | null>(null)
  const [cleared, setCleared] = useState(false)
  useEffect(() => {
    let live = true
    readSync().then(next => { if (live) setSync(next) }).catch(() => { if (live) setSync('unknown') })
    return () => { live = false }
  }, [])

  return (
    <>
      <Card className="half" title={t('next.settings.leaves.title')} hint={t('next.settings.leaves.hint')}>
        <Statistics />
        <Row name={t('next.settings.paired')} hint={sharing.data ? t(sharing.data.sharing ? 'next.settings.share.on' : 'next.settings.share.off') : sharing.error ? t('next.settings.unknown') : t('next.settings.reading')}>
          <Manage name={t('next.settings.paired')} onClick={() => onOpen('computers')} />
        </Row>
        <Row name={t('next.settings.at.team')} hint={t(sync === null ? 'next.settings.reading' : sync === 'unknown' ? 'next.settings.unknown' : sync.on ? 'next.settings.leaves.team.on' : 'next.settings.leaves.team.off')}>
          <Manage name={t('next.settings.at.team')} onClick={() => onOpen('team')} />
        </Row>
      </Card>
      <Card className="half" title={t('next.settings.kept.title')} hint={t('next.settings.kept.hint')}>
        <Row name={t('next.settings.reports')} hint={t(cleared ? 'next.settings.reports.cleared' : 'next.settings.reports.hint')}>
          <button type="button" className="cb-button plain" onClick={() => { clearPolledMemo(); clearOverviewHeadlines(); setCleared(true) }}>{t('next.settings.reports.clear')}</button>
        </Row>
        <Row name={t('next.settings.yours')} hint={t('next.settings.yours.hint')}>
          <button type="button" className="cb-button plain" onClick={() => onOpen('export')}>{t('settings.export.exportButton')}</button>
        </Row>
      </Card>
    </>
  )
}

function Manage({ name, onClick }: { name: string; onClick: () => void }) {
  return <button type="button" className="cb-link" aria-label={`${t('settings.privacy.sharing.manage')}: ${name}`} onClick={onClick}>{t('settings.privacy.sharing.manage')}</button>
}

function Statistics() {
  const [status, setStatus] = useState<TelemetryStatus | null>(null)
  const change = useChange()
  useEffect(() => { codeburn.telemetryStatus?.().then(setStatus).catch(() => {}) }, [])
  if (!status) return null

  const save = (on: boolean) => change.run(t('next.settings.notSaved'), async () => {
    const next = await codeburn.setTelemetryEnabled(on)
    setStatus(next)
    // Told only after it is on: before that it would be dropped, and turning it off is never told.
    if (on && next?.enabled) trackEvent('settings_change', { setting: 'telemetry', value: true })
  })

  return (
    <>
      <Row
        name={t('settings.privacy.telemetry.title')}
        hint={<><span>{t('next.settings.leaves.stats')}</span><button type="button" className="cb-link" onClick={() => { void codeburn.openExternal?.(SENT_URL) }}>{t('settings.privacy.telemetry.learnMore')}</button></>}
      >
        <Switch label={t('settings.privacy.telemetry.title')} on={status.enabled} disabled={change.busy} onChange={on => void save(on)} />
      </Row>
      {status.persisted === false && <Failure failed={{ what: t('next.settings.unkept'), reason: '' }} />}
      <Failure failed={change.failed} />
    </>
  )
}
