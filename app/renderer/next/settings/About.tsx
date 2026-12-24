import { version as toolVersion } from '../../../package.json'
import { updateDownloadUrl, useUpdateStatus } from '../../hooks/useUpdateStatus'
import { t } from '../../i18n'
import { BUILD_STAMP } from '../../lib/build'
import { codeburn } from '../../lib/ipc'
import { displayVersion, isIdeHost, isMacPlatform, isWebHost, shortcutLabel } from '../../lib/platform'
import type { UpdateStatus } from '../../lib/types'
import { pageName } from '../frame/Sidebar'
import { Icon } from '../icons'
import { Card } from '../overview/Card'
import { Failure, Row, useChange } from './parts'

export function AboutPart() {
  const update = useUpdateStatus()
  const inEditor = isIdeHost(), web = isWebHost()
  return (
    <>
      <Card className="half" title="CodeBurn" hint={t('shared.aboutModal.tagline')}>
        <Row name={t('settings.about.version', { version: update?.currentVersion || displayVersion() })} hint={inEditor ? t('ide.settings.cliVersion', { version: toolVersion }) : BUILD_STAMP} />
        {web ? <WebUpdate /> : !inEditor && <Updates update={update} />}
      </Card>
      {!inEditor && !web && (
        <Card className="half" title={t('next.settings.keys')} hint={t('next.settings.keys.hint')}>
          <dl className="cb-terms">
            {[
              [t('next.settings.keys.range', { from: shortcutLabel('1'), to: shortcutLabel('9') }), t('next.settings.keys.pages')],
              [shortcutLabel('.'), pageName('plugins')],
              [shortcutLabel(','), pageName('settings')],
              [shortcutLabel('R'), t('shell.action.refresh')],
              [isMacPlatform() ? '⌘[' : 'Alt+←', t('shell.action.back')],
              [isMacPlatform() ? '⌘]' : 'Alt+→', t('shell.action.forward')],
            ].map(([key, does]) => <div key={key}><dt>{key}</dt><dd>{does}</dd></div>)}
          </dl>
        </Card>
      )}
    </>
  )
}

/** These pages come with the command line tool, and only its own command can replace it. */
export const WebUpdate = () => <Row name={t('shared.aboutModal.updatesTitle')} hint={t('web.update')}><code>codeburn update</code></Row>

/** Whether there is a newer version, and the way to it. */
export function Updates({ update: status }: { update: UpdateStatus | null }) {
  const change = useChange()
  if (status?.storeManaged) return <Row name={t('shared.aboutModal.updatesTitle')} hint={t('next.settings.update.store')} />

  const newer = status?.updateAvailable && status.latestVersion
  const hint = status?.install === 'downloading' ? t('shared.update.downloading')
    : status?.install === 'ready' ? t(status.installFailed ? 'shared.update.installFailed' : 'shared.update.restarting')
    : newer ? t('settings.update.available', { version: status.latestVersion! })
    : t(status?.latestVersion ? 'shared.aboutModal.upToDate' : 'next.settings.update.unknown')
  const act = (what: () => Promise<unknown> | undefined) => void change.run(t('shared.update.installFailed'), async () => { await what() })
  const button = !status || status.install === 'downloading' ? null
    : status.install === 'ready' ? status.installFailed && { label: t('shared.update.retry'), press: () => act(() => codeburn.installUpdate?.()) }
    : status.install === 'available' && codeburn.downloadUpdate ? { label: t('shared.update.install'), press: () => act(() => codeburn.downloadUpdate?.()) }
    : status.updateAvailable && status.tag ? { label: t('settings.about.download'), press: () => { void codeburn.openExternal(updateDownloadUrl(status.tag!)) }, outside: true } : null

  return (
    <>
      <Row name={t('shared.aboutModal.updatesTitle')} hint={<span role="status">{hint}</span>}>
        {button && <button type="button" className="cb-button plain" disabled={change.busy} onClick={button.press}>{'outside' in button && <Icon name="outside" />}{button.label}</button>}
      </Row>
      <Failure failed={change.failed} />
    </>
  )
}
