import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import flame from '../../assets/onboarding-flame.png'
import { SOCIALS } from '../../components/AboutModal'
import { useEscape } from '../../hooks/useEscape'
import { useUpdateStatus } from '../../hooks/useUpdateStatus'
import { t } from '../../i18n'
import { BUILD_STAMP } from '../../lib/build'
import { codeburn } from '../../lib/ipc'
import { displayVersion } from '../../lib/platform'
import { Icon } from '../icons'
import { updateNotice } from './list'
import { ActLink } from './Notices'
import { useAlone } from './useAlone'
import './notices.css'

export function About({ onClose }: { onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const status = useUpdateStatus()
  const [checked, setChecked] = useState(false)
  useAlone(box)
  useEscape(true, onClose)
  const newer = status?.updateAvailable && status.tag ? updateNotice(status) : null

  return createPortal(
    <div className="cb cb-notice-cover" onClick={onClose}>
      <div ref={box} className="cb-menu cb-notice-about" role="dialog" aria-modal="true" aria-label={t('shell.sidebar.about')} tabIndex={-1} onClick={event => event.stopPropagation()}>
        <button type="button" className="cb-square" aria-label={t('shared.aboutModal.closeAria')} title={t('shared.aboutModal.closeAria')} onClick={onClose}><Icon name="close" /></button>
        <div className="who">
          <img src={flame} alt="" draggable={false} />
          <div>
            <h2>CodeBurn {displayVersion()}</h2>
            <p className="cb-hint">{BUILD_STAMP}</p>
          </div>
        </div>
        <p>{t('shared.aboutModal.tagline')}</p>
        <ul aria-label={t('shared.aboutModal.linksTitle')}>
          {SOCIALS.map(({ label, url }) => <li key={label}><ActLink act={{ label, run: () => { void codeburn.openExternal(url) }, outside: true }} /></li>)}
        </ul>
        {!status?.storeManaged && (
          <div className="updates">
            <button type="button" className="cb-button plain" onClick={() => setChecked(true)}>{t('shared.aboutModal.checkForUpdates')}</button>
            <div role="status">
              {checked && (newer
                ? <p>{newer.text.join(' ')} {newer.acts?.map(act => <ActLink key={act.label} act={act} />)}</p>
                : <p>{t(status?.latestVersion ? 'shared.aboutModal.upToDate' : 'shared.aboutModal.unableToCheck')}</p>)}
            </div>
          </div>
        )}
        <p className="cb-hint">{t('shared.aboutModal.developedBy')}</p>
      </div>
    </div>,
    document.body,
  )
}
