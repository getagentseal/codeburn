import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { useEscape } from '../hooks/useEscape'
import { t } from '../i18n'
import { codeburn } from '../lib/ipc'
import { mayChange } from '../lib/platform'
import { useRefreshedLabel, type Refreshed } from '../lib/refreshed'
import { ICONS, mainPage, pageName } from '../next/frame/Sidebar'
import { Icon } from '../next/icons'
import { useAlone } from '../next/notices/useAlone'
import { asOfText } from '../next/text'
import type { Section } from '../pages'

const FIRST: Section[] = ['today', 'overview', 'sessions', 'plans']
const REST: Section[] = ['spend', 'pullRequests', 'optimize', 'compare', 'results', 'plugins', 'settings']

type Props = { active: Section; onNavigate: (section: Section) => void; refreshed: Refreshed; onRefresh: () => void }

/** The pages on a phone: four under the thumb, the others one tap away. */
export function PhoneBar({ active, onNavigate, refreshed, onRefresh }: Props) {
  const [open, setOpen] = useState(false), close = () => setOpen(false)
  const here = mainPage(active), rest = REST.filter(id => id !== 'plugins' || mayChange())
  return (
    <nav className="cb cb-tabs" aria-label={t('next.sidebar.pages')}>
      {FIRST.map(id => <button key={id} type="button" aria-current={id === here ? 'page' : undefined} onClick={() => onNavigate(id)}><Icon name={ICONS[id]!} /><span className="cb-cut">{pageName(id)}</span></button>)}
      <button type="button" aria-expanded={open} aria-haspopup="dialog" aria-current={rest.includes(here) ? 'page' : undefined} onClick={() => setOpen(true)}><Icon name="more" /><span className="cb-cut">{t('web.more')}</span></button>
      {open && <Sheet pages={rest} {...{ here, refreshed }} onClose={close} onNavigate={id => { close(); onNavigate(id) }} onRefresh={() => { close(); onRefresh() }} />}
    </nav>
  )
}

function Sheet({ pages, here, refreshed, onClose, onNavigate, onRefresh }: { pages: Section[]; here: Section; refreshed: Refreshed; onClose: () => void; onNavigate: (section: Section) => void; onRefresh: () => void }) {
  const box = useRef<HTMLDivElement>(null), label = useRefreshedLabel(refreshed, asOfText)
  useAlone(box)
  useEscape(true, onClose)
  useEffect(() => box.current?.querySelector('button')?.focus({ preventScroll: true }), [])
  return createPortal(
    <div className="cb cb-sheet-cover" onClick={onClose}>
      <div ref={box} className="cb-sheet" role="dialog" aria-modal="true" aria-label={t('web.more.pages')} tabIndex={-1} onClick={event => event.stopPropagation()}>
        {pages.map(id => <button key={id} type="button" className="cb-page" aria-current={id === here ? 'page' : undefined} onClick={() => onNavigate(id)}><Icon name={ICONS[id]!} /><span className="cb-cut">{pageName(id)}</span></button>)}
        <button type="button" className="cb-page quiet" aria-label={`${t('shell.action.refresh')}, ${label}`} onClick={onRefresh}><Icon name="refresh" /><span className="cb-cut">{label}</span></button>
        <Limits full />
      </div>
    </div>,
    document.body,
  )
}

/** At the foot of the sidebar: which projects the command left in, and that nothing can be changed here. */
export function Limits({ full }: { full?: boolean }) {
  const { project = [], exclude = [] } = codeburn.web?.scope ?? {}
  const lines = [
    ...(project.length ? [{ icon: 'project' as const, text: t('web.only', { names: project.join(', ') }), hint: '' }] : []),
    ...(exclude.length ? [{ icon: 'project' as const, text: t('web.without', { names: exclude.join(', ') }), hint: '' }] : []),
    ...(mayChange() ? [] : [{ icon: 'lock' as const, text: t('web.read'), hint: t('web.read.hint') }]),
  ]
  return lines.map(({ icon, text, hint }) => (
    <span key={text} className="cb-page quiet cb-limit" title={hint ? `${text}. ${hint}` : text}>
      <Icon name={icon} /><span className={full ? undefined : 'cb-cut'}>{text}{full && hint && <small className="cb-hint">{hint}</small>}</span>
    </span>
  ))
}
