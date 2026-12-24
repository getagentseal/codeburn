import { useState } from 'react'

import { usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { formatCount, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { isWebHost } from '../../lib/platform'
import type { CombinedUsage, DeviceScanResult, Identity, Period, Scope, ShareStatus } from '../../lib/types'
import { Nearby, SharingRows } from '../../web/Sharing'
import { Card } from '../overview/Card'
import { Copy } from '../Copy'
import { costText } from '../text'
import { ScopeRow } from './General'
import { Ask, Failure, Reading, Row, Unread, useChange } from './parts'

/** Somebody at the other computer waits for the answer, for a minute. */
const ASKS_EVERY_MS = 3000

export function ComputersPart({ period, refreshToken, scope, onScopeChange, projectFiltered }: { period: Period; refreshToken: number; scope: Scope; onScopeChange?: (scope: string) => void; projectFiltered: boolean }) {
  const [nonce, setNonce] = useState(0)
  const identity = usePolled<Identity>(() => codeburn.getIdentity(), [refreshToken])
  const web = isWebHost()
  const sharing = usePolled<ShareStatus>(() => codeburn.getShareStatus(), [refreshToken], web ? { intervalMs: ASKS_EVERY_MS } : {})
  const scan = usePolled<DeviceScanResult>(() => codeburn.getDevicesScan(), [refreshToken, nonce])
  const devices = usePolled<CombinedUsage>(() => codeburn.getDevices(period), [period, refreshToken, nonce])
  const change = useChange()
  const [asked, setAsked] = useState<string | null>(null)
  const paired = devices.data?.perDevice.filter(device => !device.local) ?? []
  const found = scan.data?.found.filter(device => !device.paired) ?? []
  const again = () => setNonce(value => value + 1)
  const remove = async (name: string) => {
    setAsked(null)
    if (await change.run(t('settings.devices.removeFailed'), () => codeburn.removeDevice(name))) again()
  }

  return (
    <>
      <Card className="half" title={t('next.filter.thisComputer')} hint={t('next.settings.computer.hint')}>
        {identity.data ? (
          <>
            <Row name={<span className="cb-cut">{identity.data.name}</span>} hint={t('next.settings.computer.name')} />
            <Row name={t('next.settings.fingerprint')} hint={<>{t('next.settings.fingerprint.hint')}<code>{identity.data.fingerprint}</code></>} />
          </>
        ) : identity.error ? <Unread error={identity.error} onRetry={identity.refresh} /> : <Reading />}
        {web ? <SharingRows sharing={sharing} /> : <Row name={t('next.settings.share')} hint={sharing.data && t(sharing.data.sharing ? 'next.settings.share.on' : 'next.settings.share.off')}>
          <span className="cb-settings-value">{sharing.data && t(sharing.data.sharing ? 'next.settings.on' : 'next.settings.off')}</span>
        </Row>}
        {!sharing.data && sharing.error && <Unread error={sharing.error} onRetry={sharing.refresh} />}
        {!web && (sharing.data ? !sharing.data.sharing : sharing.error) && <><p className="cb-hint cb-below">{t('next.settings.share.start')}</p><Command text="codeburn share" /></>}
      </Card>
      <Card
        className="half"
        title={t('next.settings.nearby')}
        hint={t('next.settings.nearby.hint')}
        action={<button type="button" className="cb-link" disabled={scan.loading} onClick={again}>{t(scan.loading ? 'next.settings.nearby.looking' : 'next.settings.nearby.again')}</button>}
      >
        {!scan.data && scan.error ? <Unread error={scan.error} /> : !scan.data ? <p className="cb-hint" role="status">{t('next.settings.nearby.looking')}</p> : found.length === 0 && <p className="cb-hint">{t('next.settings.nearby.none')}</p>}
        {web ? <Nearby found={found} onPaired={again} /> : <>
        {found.map(device => <Row key={`${device.host}:${device.port}:${device.fingerprint}`} name={<span className="cb-cut">{device.name}</span>} hint={t('next.settings.nearby.print', { fingerprint: shortPrint(device.fingerprint) })} />)}
        <p className="cb-hint cb-below">{t('next.settings.pair.hint')}</p>
        <Command text="codeburn devices add" />
        </>}
      </Card>
      <Card
        title={devices.data && paired.length > 0 ? t(paired.length === 1 ? 'next.settings.paired.one' : 'next.settings.paired.other', { count: paired.length }) : t('next.settings.paired')}
        hint={t('next.settings.paired.hint', { period: t(`next.period.${period}`) })}
      >
        {!devices.data && devices.error ? <Unread error={devices.error} onRetry={devices.refresh} /> : !devices.data ? <Reading /> : paired.length === 0 && <p className="cb-hint">{t('next.settings.paired.none')}</p>}
        {paired.map(device => (
          <div key={device.id} className="cb-item">
            <Row
              name={<span className="cb-cut">{device.name}</span>}
              hint={device.error ? <><span className="cb-alert">{t('next.settings.paired.unread')}</span><span>{device.error}</span></> : undefined}
            >
              {!device.error && <span className="cb-settings-amount">{costText(device.cost, isEstimatedCost(device.cost, device.estimatedCostUSD))}<small>{formatCount(device.listedSessions ?? device.sessions, 'session')}</small></span>}
              {asked !== device.id && <button type="button" className="cb-link" aria-label={t('next.filter.remove', { name: device.name })} disabled={change.busy} onClick={() => setAsked(device.id)}>{t('next.settings.remove')}</button>}
            </Row>
            {asked === device.id && <Ask text={t('next.settings.paired.ask', { name: device.name })} yes={t('next.settings.remove')} busy={change.busy} onNo={() => setAsked(null)} onYes={() => void remove(device.name)} />}
          </div>
        ))}
        <Failure failed={change.failed} />
        {(paired.length > 0 || scope === 'combined') && <ScopeRow scope={scope} onScopeChange={onScopeChange} projectFiltered={projectFiltered} />}
        {devices.data && devices.data.combined.reachableCount > 1 && <p className="cb-hint cb-below">{t('next.settings.paired.sum', { devices: formatCount(devices.data.combined.reachableCount, 'device'), cost: costText(devices.data.combined.cost, isEstimatedCost(devices.data.combined.cost, devices.data.perDevice.reduce((sum, device) => sum + (device.estimatedCostUSD ?? 0), 0))) })}</p>}
      </Card>
    </>
  )
}

function Command({ text }: { text: string }) {
  return <div className="cb-code"><pre>{text}</pre><Copy look="button" label={t('next.sess.copy.short')} text={() => text} /></div>
}

/** Enough of it to tell two computers apart. */
function shortPrint(fingerprint: string): string {
  const parts = fingerprint.split(':').filter(Boolean)
  return parts.length < 3 ? fingerprint : `${parts[0]}:${parts[1]}:…:${parts.at(-1)}`
}
