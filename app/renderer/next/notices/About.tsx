import { useRef } from 'react'
import { createPortal } from 'react-dom'

import flame from '../../assets/onboarding-flame.png'
import { SOCIALS } from '../../components/AboutModal'
import { useEscape } from '../../hooks/useEscape'
import { useUpdateStatus } from '../../hooks/useUpdateStatus'
import { t } from '../../i18n'
import { BUILD_STAMP } from '../../lib/build'
import { displayVersion, isWebHost } from '../../lib/platform'
import { Icon } from '../icons'
import { Outside } from '../Outside'
import { Updates, WebUpdate } from '../settings/About'
import { useAlone } from './useAlone'
import './notices.css'

export function About({ onClose }: { onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null), update = useUpdateStatus()
  useAlone(box)
  useEscape(true, onClose)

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
          {SOCIALS.map(({ label, url }) => <li key={label}><Outside url={url}>{label}</Outside></li>)}
        </ul>
        <div>{isWebHost() ? <WebUpdate /> : <Updates update={update} />}</div>
        <p className="cb-hint">{t('shared.aboutModal.developedBy')}</p>
      </div>
    </div>,
    document.body,
  )
}
