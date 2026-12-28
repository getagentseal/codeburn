import { SyncExport } from '../sync/SyncExport'
import { say } from '../sync/labels'
import { useState } from 'react'

import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { detectedProviders } from '../../lib/providers'
import { trackEvent } from '../../lib/track'
import type { MenubarPayload, Period } from '../../lib/types'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { Failure, Row, Select, useChange } from './parts'

type Format = 'csv' | 'json'

export function ExportPart({ period, refreshToken }: { period: Period; refreshToken: number }) {
  const overview = usePolled<MenubarPayload>(() => codeburn.getOverview(period, 'all'), [period, refreshToken])
  const tools = detectedProviders(overview.data?.current)
  const [format, setFormat] = useState<Format>('csv')
  const [tool, setTool] = useState('all')
  const [folder, setFolder] = useState<string | null>(null)
  const [savedTo, setSavedTo] = useState<string | null>(null)
  const choice = useChange()
  const change = useChange()

  const choose = () => choice.run(t('next.settings.export.unchosen'), async () => {
    const chosen = await codeburn.chooseDirectory()
    if (chosen) { setFolder(chosen); setSavedTo(null) }
  })
  const save = async () => {
    if (!folder) return
    setSavedTo(null)
    // Never the folder: it is a real path on this computer.
    trackEvent('export', { format, provider: tool })
    await change.run(t('settings.export.failed'), async () => {
      const result = await codeburn.exportData(format, tool, folder)
      if (result.ok) setSavedTo(result.savedPath ?? folder)
      return result
    })
  }

  return (
    <>
    <Card title={t('next.settings.export.title')} hint={t('next.settings.export.hint')}>
      {codeburn.deviceSync && <p className="cb-hint">{say('This export uses local data.', 'Cet export utilise les données locales.')}</p>}
      <Row name={t('settings.export.formatLabel')} hint={t(`next.settings.export.${format}`)}>
        <Segments label={t('settings.export.formatLabel')} options={[{ value: 'csv' as Format, label: 'CSV' }, { value: 'json' as Format, label: 'JSON' }]} value={format} onChange={setFormat} />
      </Row>
      <Row name={t('next.filter.tool')}>
        <Select label={t('next.filter.tool')} value={tool} options={[{ value: 'all', label: t('next.filter.allTools') }, ...tools.map(({ id, label }) => ({ value: id, label }))]} onChange={setTool} />
      </Row>
      <Row name={t('next.settings.export.days')} hint={t('next.settings.export.days.hint')} />
      <Row name={t('next.settings.export.folder')} hint={folder ? <span className="cb-cut">{folder}</span> : t('next.settings.export.nowhere')}>
        <button type="button" className="cb-button plain" disabled={choice.busy} onClick={() => void choose()}>{t('next.settings.export.choose')}</button>
      </Row>
      <Failure failed={choice.failed} />
      <div className="cb-ask">
        <p role="status">{change.busy ? t('settings.export.exporting') : savedTo ? t('next.settings.export.done', { path: savedTo }) : null}</p>
        <button type="button" className="cb-button" disabled={!folder || change.busy} onClick={() => void save()}>{t('settings.export.exportButton')}</button>
      </div>
      <Failure failed={change.failed} />
    </Card>
    {codeburn.deviceSync && <SyncExport period={period} refreshToken={refreshToken} />}
    </>
  )
}
