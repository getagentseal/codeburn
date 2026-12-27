import { useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useEscape } from '../../hooks/useEscape'
import { t } from '../../i18n'
import { Icon } from '../icons'
import { useAlone } from '../notices/useAlone'
import '../notices/notices.css'
import './offer.css'

type Props = {
  /** A film or a picture, 16:9. */
  media: ReactNode
  title: string
  note?: ReactNode
  button: ReactNode
  onClose: () => void
  children?: ReactNode
}

/** One thing in the centre of the window: how it looks, what it is, and one button. */
export function OfferCard({ media, title, note, button, onClose, children }: Props) {
  const box = useRef<HTMLDivElement>(null), id = useId()
  useAlone(box)
  useEscape(true, onClose)

  return createPortal(
    <div className="cb cb-notice-cover">
      <div ref={box} className="cb-menu cb-offer" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
        <div className="media">{media}</div>
        <button type="button" className="cb-square" aria-label={t('shell.action.dismiss')} title={t('shell.action.dismiss')} onClick={onClose}><Icon name="close" /></button>
        <div className="about">
          <div>
            <h2 id={id}>{title}</h2>
            {note}
          </div>
          {button}
        </div>
        {children}
      </div>
    </div>,
    document.body,
  )
}
