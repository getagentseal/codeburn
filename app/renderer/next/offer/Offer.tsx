import { useEffect, useRef, useState } from 'react'

import { launchCount } from '../../components/StarNudge'
import type { MenubarPayload } from '../../lib/types'
import { Icon } from '../icons'
import { finishRecapOffer, isRecapOfferDue, RecapCard } from '../recap/RecapCard'
import { OfferCard } from './OfferCard'
import type { Message } from './useNews'

/** What the centre of the window has to show once: the recap, or else a message with a picture.
 *  One of them per start, and none at the very first, which has enough to say. */
export function Offer({ payload, scope, news }: { payload: MenubarPayload | null; scope?: 'combined'; news: Message | null }) {
  const [over, setOver] = useState(() => launchCount() < 2)
  const [recapDue] = useState(isRecapOfferDue)
  const isUp = useRef(false)
  const finish = (keep: () => void) => () => { keep(); setOver(true) }

  // Today asks only about this computer, whatever is chosen.
  const recap = recapDue ? payload?.combined?.recap ?? payload?.recap : undefined
  // The recap goes first, so a message waits until the history has said whether there is one.
  const mayTell = !recapDue || (payload !== null && payload.hydration?.complete !== false)
  if (over || !(recap || (mayTell && news?.image))) {
    isUp.current = false
    return null
  }
  // Something else may be open, such as About. The next numbers bring it up then.
  if (!isUp.current && document.querySelector('[aria-modal=true]')) return null
  isUp.current = true

  if (recap) return <RecapCard year={recap.year} scope={scope} onDone={finish(finishRecapOffer)} />
  return <MessageCard message={news!} onOpen={finish(news!.open)} onClose={finish(news!.close)} />
}

function MessageCard({ message: { title, text, button, image, shown }, onOpen, onClose }: { message: Message; onOpen: () => void; onClose: () => void }) {
  useEffect(shown, [])
  return (
    <OfferCard
      media={<img src={image} alt="" draggable={false} />}
      title={title}
      note={text && <p className="cb-sub">{text}</p>}
      button={<button type="button" className="cb-button" onClick={onOpen}>{button}<Icon name="outside" /></button>}
      onClose={onClose}
    />
  )
}
