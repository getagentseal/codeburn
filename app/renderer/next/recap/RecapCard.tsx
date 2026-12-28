import { useEffect, useState } from 'react'

import { readDismissed, writeDismissed } from '../../components/UpdateBanner'
import { t } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { reducedMotion } from '../../lib/motion'
import { trackEvent } from '../../lib/track'
import { Copy } from '../Copy'
import { Icon } from '../icons'
import { OfferCard } from '../offer/OfferCard'

/** How far the offer got: `shown`, then `done`. */
const OFFER_KEY = 'codeburn.recapOffer'
/** As the recap calls them (recap/src/film). */
const STYLES = ['posters', 'blocks', 'sparks', 'line', 'city', 'arcade', 'sentences'] as const
type Style = typeof STYLES[number]

/** A scene and the end card of each film, of an invented person, and a small picture of that card. */
const files = import.meta.glob<string>('./films/*', { eager: true, query: '?url', import: 'default' })
const film = (style: Style) => files[`./films/${style}.mp4`]
const picture = (style: Style) => files[`./films/${style}.jpg`]

export const isRecapOfferDue = (): boolean => !!codeburn.startRecap && readDismissed(OFFER_KEY) !== 'done'
export const finishRecapOffer = (): void => writeDismissed(OFFER_KEY, 'done')

// Dismissing the launch offer must not make the recap inaccessible.
export function ReplayRecap({ year, combined }: { year: number | null; combined: boolean }) {
  const [open, setOpen] = useState(false)
  if (!codeburn.startRecap) return null
  return <>
    <button type="button" className="cb-button" onClick={() => setOpen(true)}>{t('next.recap.play')}</button>
    {open && <RecapCard year={year} combined={combined} onDone={() => setOpen(false)} />}
  </>
}

/** A film of the year, in seven styles to choose from. */
export function RecapCard({ year, onDone, combined }: { combined?: boolean; year: number | null; onDone: () => void }) {
  const [style, setStyle] = useState<Style>('posters')
  const [state, setState] = useState<'offered' | 'opening' | 'failed'>('offered')
  const isStill = reducedMotion()
  useEffect(() => {
    if (readDismissed(OFFER_KEY)) return
    writeDismissed(OFFER_KEY, 'shown')
    trackEvent('recap', { step: 'shown' })
  }, [])

  const close = () => {
    if (state !== 'opening') trackEvent('recap', { step: 'closed' })
    onDone()
  }

  const command = combined ? 'npx codeburn recap --scope combined' : 'npx codeburn recap'
  const play = async () => {
    trackEvent('recap', { step: 'clicked' })
    setState('opening')
    try {
      await codeburn.openExternal(`${await codeburn.startRecap!(combined ? 'combined' : 'local')}/?style=${style}`)
      onDone()
    } catch {
      setState('failed')
    }
  }

  return (
    <OfferCard
      media={<video key={style} src={isStill ? `${film(style)}#t=8` : film(style)} poster={picture(style)} autoPlay={!isStill} muted playsInline aria-hidden="true" />}
      title={year === null ? t('next.recap.title.month') : t('next.recap.title.year', { year })}
      note={state === 'failed'
        ? <p role="alert">{t('next.recap.failed')} <code>{command}</code> <Copy label={t('next.sess.copy.short')} text={() => command} look="link" /></p>
        : <p className="cb-sub">{t('next.recap.hint')}</p>}
      button={(
        <button type="button" className="cb-button" disabled={state === 'opening'} onClick={play}>
          <Icon name="play" />{t(state === 'opening' ? 'next.recap.opening' : 'next.recap.play')}
        </button>
      )}
      onClose={close}
    >
      <div className="styles" role="group" aria-label={t('next.recap.styles')}>
        {STYLES.map(name => (
          <button key={name} type="button" aria-pressed={name === style} aria-label={t(`next.recap.style.${name}`)} title={t(`next.recap.style.${name}`)} disabled={state === 'opening'} onClick={() => setStyle(name)}>
            <img src={picture(name)} alt="" draggable={false} />
          </button>
        ))}
      </div>
    </OfferCard>
  )
}
