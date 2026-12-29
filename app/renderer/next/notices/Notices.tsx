import { useEffect, useRef, useState, type ReactNode } from 'react'

import { t } from '../../i18n'
import { Popover } from '../frame/Popover'
import { Icon } from '../icons'
import { Copy } from '../Copy'
import { useNotices, type Act, type Notice, type NoticesProps } from './list'
import './notices.css'

/** One line under the bar with the most important notice. The others wait behind a button. */
export function Notices(props: NoticesProps) {
  const { list, whole } = useNotices(props)
  const over = useOver(list[0], `${props.section} ${props.overview.dataKey}`, whole)
  const said = useSaid(over ? [over] : list)
  const [open, setOpen] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  const top = list[0] ?? over
  const rest = list.slice(1)
  if (open && rest.length === 0) setOpen(false)

  // A notice takes the button that was pressed with it: the next one gets the focus, or the bar above.
  const pressed = useRef(false)
  useEffect(() => {
    const lost = pressed.current && document.activeElement === document.body
    pressed.current = false
    if (lost) (document.querySelector<HTMLElement>('.cb-notice-rest button') ?? document.querySelector<HTMLElement>('.cb-notices button') ?? [...document.querySelectorAll<HTMLElement>('.cb-bar button')].at(-1))?.focus()
  }, [list.length, over])

  return (
    <div className="cb cb-notices" onClickCapture={() => { pressed.current = true }}>
      <div className="sr-only" role="status" aria-atomic="false">{said.map(({ id, text }) => <p key={id}>{text}</p>)}</div>
      {top && (
        <Line notice={top}>
          {rest.length > 0 && <button ref={more} type="button" className="cb-link" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>{moreText(rest.length)}</button>}
        </Line>
      )}
      {open && rest.length > 0 && (
        <Popover anchor={more} label={moreText(rest.length)} onClose={() => setOpen(false)}>
          <div className="cb-notice-rest">{rest.map(notice => <Line key={notice.id} notice={notice} />)}</div>
        </Popover>
      )}
    </div>
  )
}

const moreText = (count: number) => t(count === 1 ? 'next.notice.more.one' : 'next.notice.more.other', { count })

function Line({ notice, children }: { notice: Notice; children?: ReactNode }) {
  const { text, alert, meter, command, acts, close } = notice
  useEffect(() => notice.shown?.(), [notice.id])
  return (
    <div className={alert ? 'cb-notice alert' : 'cb-notice'}>
      <p>
        {text.map(sentence => <span key={sentence}>{sentence}</span>)}
        {command && <code>{command}</code>}
        {meter !== undefined && <span className="cb-meter" aria-hidden="true"><i style={{ '--v': `${meter * 100}%` }} /></span>}
      </p>
      {(command || acts || children) && (
        <div className="cb-notice-acts">
          {command && <Copy label={t('next.sess.copy.short')} text={() => command} look="link" />}
          {acts?.map(act => <ActLink key={act.label} act={act} />)}
          {children}
        </div>
      )}
      {close && <button type="button" className="cb-square" aria-label={t('shell.action.dismiss')} title={t('shell.action.dismiss')} onClick={close}><Icon name="close" /></button>}
    </div>
  )
}

export function ActLink({ act }: { act: Act }) {
  return <button type="button" className="cb-link" onClick={act.run}>{act.label}{act.outside && <Icon name="outside" />}</button>
}

/** What is said in place of a notice that ended by itself, until it is closed,
 *  other numbers are on screen, or nobody is looking. */
function useOver(top: Notice | undefined, place: string, whole: boolean): Notice | null {
  const [text, setText] = useState<string | null>(null)
  const id = top?.id
  const [was, setWas] = useState({ id, place, over: top?.over })
  if (was.id !== id || was.place !== place) {
    setWas({ id, place, over: top?.over })
    setText(!top && whole && was.place === place && was.over ? was.over : null)
  }
  useEffect(() => {
    if (text === null) return
    const hide = () => { if (document.hidden) setText(null) }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [text])
  return text === null || top ? null : { id: 'over-now', text: [text], close: () => setText(null) }
}

/** What a screen reader hears: each notice once, when it comes. New ones are
 *  added at the end and none changes, so nothing is read again. */
function useSaid(list: Notice[]): Array<{ id: string; text: string }> {
  const [said, setSaid] = useState<Array<{ id: string; text: string }>>([])
  const ids = list.map(notice => notice.id)
  useEffect(() => {
    setSaid(before => [
      ...before.filter(old => ids.includes(old.id)),
      ...list.filter(notice => !before.some(old => old.id === notice.id)).map(({ id, text }) => ({ id, text: text.join(' ') })),
    ])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids.join()])
  return said
}
