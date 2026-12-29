import { useState } from 'react'

import flame from '../../assets/onboarding-flame.png'
import { chord, useSidebarCollapsed } from '../../components/Sidebar'
import { t } from '../../i18n'
import { displayVersion } from '../../lib/platform'
import { useRefreshedLabel, type Refreshed } from '../../lib/refreshed'
import { isShown, PAGES, pageOf, type Section } from '../../pages'
import { Icon, type IconName } from '../icons'
import { About } from '../notices/About'
import { finishRecapOffer, RecapCard } from '../recap/RecapCard'
import { asOfText } from '../text'

/** What happened, what to do about it, the app itself. */
const GROUPS: Section[][] = [
  ['today', 'overview', 'spend', 'sessions'],
  ['pullRequests', 'optimize', 'compare', 'results', 'plans'],
  ['plugins', 'settings'],
]

const ICONS: Partial<Record<Section, IconName>> = {
  today: 'calendar', overview: 'overview', sessions: 'sessions', spend: 'breakdown', pullRequests: 'pulls', optimize: 'optimize',
  compare: 'compare', results: 'results', plans: 'plans', plugins: 'plugins', settings: 'settings',
}

/** The page a view belongs to, and what it is called in the sidebar and above it. */
const mainPage = (id: Section) => pageOf(id).partOf ?? id
export const pageName = (id: Section) => t(id === 'today' ? 'next.period.today' : id === 'results' ? 'next.results.name' : mainPage(id) === 'spend' ? 'next.nav.breakdown' : `shell.nav.${mainPage(id)}`)

const KEYS = new Map(PAGES.map(page => [page.id, page.key]))

export function Sidebar({ active, onNavigate, recap, refreshed, onRefresh }: {
  active: Section
  onNavigate: (section: Section) => void
  /** Not there while there is too little to look back on. */
  recap?: { year: number | null; scope?: 'combined' }
  refreshed: Refreshed
  onRefresh: () => void
}) {
  const [narrow, setNarrow] = useSidebarCollapsed()
  const [about, setAbout] = useState(false)
  const [film, setFilm] = useState(false)
  const fold = narrow ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')
  return (
    <>
      <nav className={narrow ? 'cb cb-sidebar next-sidebar narrow' : 'cb cb-sidebar next-sidebar'} aria-label={t('next.sidebar.pages')}>
        <div className="next-fold">
          <span className="cb-brand"><img src={flame} alt="" draggable={false} /><b>CodeBurn</b></span>
          <button type="button" className="cb-square" aria-label={fold} aria-expanded={!narrow} title={`${fold}${chord('B')}`} onClick={() => setNarrow(value => !value)}><Icon name="sidebar" /></button>
        </div>
        {GROUPS.map((group, at) => group.filter(id => isShown(id, true)).map((id, i) => (
          <button
            key={id}
            type="button"
            className={at > 0 && i === 0 ? 'cb-page gap' : 'cb-page'}
            aria-current={id === mainPage(active) ? 'page' : undefined}
            aria-label={pageName(id)}
            title={`${pageName(id)}${chord(KEYS.get(id)!.toUpperCase())}`}
            onClick={() => onNavigate(id)}
          >
            <Icon name={ICONS[id]!} />
            <span className="cb-cut">{pageName(id)}</span>
          </button>
        )))}
        {recap && (
          <button type="button" className="cb-page quiet" aria-label={t('next.recap.play')} title={t('next.recap.play')} onClick={() => setFilm(true)}>
            <Icon name="play" />
            <span className="cb-cut">{t('next.recap.play')}</span>
          </button>
        )}
        <button type="button" className="cb-page quiet" aria-label={t('shell.sidebar.about')} title={t('shell.sidebar.about')} onClick={() => setAbout(true)}>
          <Icon name="info" />
          <span className="cb-cut">{t('shell.sidebar.about')} {displayVersion()}</span>
        </button>
        <RefreshButton refreshed={refreshed} onRefresh={onRefresh} />
      </nav>
      {about && <About onClose={() => setAbout(false)} />}
      {recap && film && <RecapCard {...recap} onDone={() => { finishRecapOffer(); setFilm(false) }} />}
    </>
  )
}

function RefreshButton({ refreshed, onRefresh }: { refreshed: Refreshed; onRefresh: () => void }) {
  const label = useRefreshedLabel(refreshed, asOfText)
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{refreshed.refreshing ? t('shell.status.refreshing') : ''}</span>
      <button type="button" className="cb-page quiet next-refresh" aria-label={`${t('shell.action.refresh')}, ${label}`} title={`${t('shell.action.refresh')}${chord('R')}`} onClick={onRefresh}>
        <Icon name="refresh" className={refreshed.refreshing ? 'cb-spin' : undefined} />
        <span className="cb-cut">{label}</span>
      </button>
    </>
  )
}
