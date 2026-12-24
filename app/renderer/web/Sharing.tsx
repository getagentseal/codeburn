import { useState } from 'react'

import type { Polled } from '../hooks/usePolled'
import { t } from '../i18n'
import { codeburn } from '../lib/ipc'
import type { DeviceScanResult, ScannedDevice, ShareStatus } from '../lib/types'
import { Failure, Row, Switch, useChange } from '../next/settings/parts'

/** Turns sharing on and off, and answers the computers that want to be paired. Only `codeburn web` can: the
 *  computer shares for as long as the command runs. */
export function SharingRows({ sharing }: { sharing: Polled<ShareStatus> }) {
  const change = useChange(), web = codeburn.web!, now = sharing.data
  if (!now) return null
  const set = (what: () => Promise<ShareStatus & { error?: string }>) => void change.run(t('web.share.failed'), async () => {
    const { error } = await what()
    sharing.refresh()
    return error ? { ok: false, stderr: error } : { ok: true }
  })
  return (
    <>
      <Row name={t('next.settings.share')} hint={t(now.sharing ? 'next.settings.share.on' : 'next.settings.share.off')}>
        <Switch label={t('next.settings.share')} on={now.sharing} disabled={change.busy} onChange={on => set(() => on ? web.shareStart(false) : web.shareStop())} />
      </Row>
      {now.sharing && (
        <Row name={t('web.share.keep')} hint={t(now.always ? 'web.share.keep.on' : 'web.share.keep.off')}>
          <Switch label={t('web.share.keep')} on={now.always} disabled={change.busy} onChange={on => set(() => web.shareStart(on))} />
        </Row>
      )}
      <Failure failed={change.failed} />
      {now.pending.map(({ id, name, code }) => (
        <div key={id} className="cb-item" role="alert">
          <Row name={<span className="cb-cut">{t('web.share.asks', { name })}</span>} hint={<Code text={t('web.share.code', { code: MARK })} code={code} />}>
            <button type="button" className="cb-link" disabled={change.busy} onClick={() => set(() => web.shareAnswer(id, false))}>{t('web.share.refuse')}</button>
            <button type="button" className="cb-button" disabled={change.busy} onClick={() => set(() => web.shareAnswer(id, true))}>{t('web.share.allow')}</button>
          </Row>
        </div>
      ))}
    </>
  )
}

/** The computers found, each with the way to pair it. */
export function Nearby({ found, onPaired }: { found: DeviceScanResult['found']; onPaired: () => void }) {
  const change = useChange(), [asked, setAsked] = useState<ScannedDevice | null>(null), [done, setDone] = useState('')
  const pair = async (device: ScannedDevice) => {
    setAsked(device)
    setDone('')
    if (await change.run(t('web.pair.failed', { name: device.name }), () => codeburn.web!.pair(device))) { setDone(device.name); onPaired() }
    setAsked(null)
  }
  return (
    <>
      {found.map(device => (
        <div key={`${device.host}:${device.port}:${device.fingerprint}`} className="cb-item">
          <Row name={<span className="cb-cut">{device.name}</span>} hint={asked === device ? <span role="status"><Code text={t('web.pair.code', { name: device.name, code: MARK })} code={device.code} /></span> : `${device.host}:${device.port}`}>
            <button type="button" className="cb-button plain" disabled={change.busy} onClick={() => void pair(device)}>{t(asked === device ? 'web.pair.waiting' : 'web.pair')}</button>
          </Row>
        </div>
      ))}
      <Failure failed={change.failed} />
      {done && <p className="cb-hint cb-below" role="status">{t('web.pair.done', { name: done })}</p>}
    </>
  )
}

const MARK = '\0'

function Code({ text, code }: { text: string; code: string }) {
  const [before, after] = text.split(MARK)
  return <>{before}<code className="cb-check-code">{code}</code>{after}</>
}
