import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { launchCount } from '../../components/StarNudge'
import { readDismissed, writeDismissed } from '../../components/UpdateBanner'
import { useEscape } from '../../hooks/useEscape'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { reducedMotion } from '../../lib/motion'
import { trackEvent } from '../../lib/track'
import type { MenubarPayload } from '../../lib/types'
import { Copy } from '../Copy'
import { Icon } from '../icons'
import { useAlone } from '../notices/useAlone'
import '../notices/notices.css'
import './recap.css'

/** How far the offer got: `shown`, then `done`. */
const OFFER_KEY = 'codeburn.recapOffer'
/** As the recap calls them (recap/src/film). */
const STYLES = ['posters', 'blocks', 'sparks', 'line', 'city', 'arcade', 'sentences'] as const
type Style = typeof STYLES[number]

/** A scene and the end card of each film, of an invented person, and a small picture of that card. */
const files = import.meta.glob<string>('./films/*', { eager: true, query: '?url', import: 'default' })
const film = (style: Style) => files[`./films/${style}.mp4`]
const picture = (style: Style) => files[`./films/${style}.jpg`]

/** Offers the recap once. Not on the very first start, which has enough to say. */
export function RecapOffer({ recap }: { recap: MenubarPayload['recap'] }) {
  const [over, setOver] = useState(() => !codeburn.startRecap || launchCount() < 2 || readDismissed(OFFER_KEY) === 'done')
  // The history may be read while something else is open, such as About. The next numbers bring it up then.
  const isUp = useRef(false)
  if (over || !recap || (!isUp.current && document.querySelector('[aria-modal=true]'))) return null
  isUp.current = true
  return <RecapCard year={recap.year} onDone={() => { writeDismissed(OFFER_KEY, 'done'); setOver(true) }} />
}

function RecapCard({ year, onDone }: { year: number | null; onDone: () => void }) {
  const [style, setStyle] = useState<Style>('posters')
  const [state, setState] = useState<'offered' | 'opening' | 'failed'>('offered')
  const box = useRef<HTMLDivElement>(null)
  const isStill = reducedMotion()
  useAlone(box)
  useEffect(() => {
    if (readDismissed(OFFER_KEY)) return
    writeDismissed(OFFER_KEY, 'shown')
    trackEvent('recap', { step: 'shown' })
  }, [])

  const close = () => {
    if (state !== 'opening') trackEvent('recap', { step: 'closed' })
    onDone()
  }
  useEscape(true, close)

  const play = async () => {
    trackEvent('recap', { step: 'clicked' })
    setState('opening')
    try {
      await codeburn.openExternal(`${await codeburn.startRecap!()}/?style=${style}`)
      onDone()
    } catch {
      setState('failed')
    }
  }

  return createPortal(
    <div className="cb cb-notice-cover">
      <div ref={box} className="cb-menu cb-recap" role="dialog" aria-modal="true" aria-labelledby="cb-recap-title" tabIndex={-1}>
        <div className="film">
          <video key={style} src={isStill ? `${film(style)}#t=8` : film(style)} poster={picture(style)} autoPlay={!isStill} muted playsInline aria-hidden="true" />
        </div>
        <button type="button" className="cb-square" aria-label={t('shell.action.dismiss')} title={t('shell.action.dismiss')} onClick={close}><Icon name="close" /></button>
        <div className="offer">
          <div>
            <h2 id="cb-recap-title">{year === null ? t('next.recap.title.month') : t('next.recap.title.year', { year })}</h2>
            {state === 'failed'
              ? <p role="alert">{t('next.recap.failed')} <code>npx codeburn recap</code> <Copy label={t('next.sess.copy.short')} text={() => 'npx codeburn recap'} look="link" /></p>
              : <p className="cb-sub">{t('next.recap.hint')}</p>}
          </div>
          <button type="button" className="cb-button" disabled={state === 'opening'} onClick={play}>
            <Icon name="play" />{t(state === 'opening' ? 'next.recap.opening' : 'next.recap.play')}
          </button>
        </div>
        <div className="styles" role="group" aria-label={t('next.recap.styles')}>
          {STYLES.map(name => (
            <button key={name} type="button" aria-pressed={name === style} aria-label={t(`next.recap.style.${name}`)} title={t(`next.recap.style.${name}`)} disabled={state === 'opening'} onClick={() => setStyle(name)}>
              <img src={picture(name)} alt="" draggable={false} />
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  )
}
