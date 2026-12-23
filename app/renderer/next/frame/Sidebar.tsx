import { useState } from 'react'

import { AboutModal } from '../../components/AboutModal'
import { chord, useSidebarCollapsed } from '../../components/Sidebar'
import { t } from '../../i18n'
import { displayVersion } from '../../lib/platform'
import { useRefreshedLabel, type Refreshed } from '../../lib/refreshed'
import { isShown, PAGES, pageOf, type Section } from '../../pages'
import { Icon, type IconName } from '../icons'
import { ResultsIcon } from '../results/ResultsIcon'

/** What happened, what to do about it, the app itself. */
const GROUPS: Section[][] = [
  ['overview', 'spend', 'sessions'],
  ['pullRequests', 'optimize', 'compare', 'results', 'plans'],
  ['plugins', 'settings'],
]

const ICONS: Partial<Record<Section, IconName>> = {
  overview: 'overview', sessions: 'sessions', spend: 'breakdown', pullRequests: 'pulls', optimize: 'optimize',
  compare: 'compare', plans: 'plans', plugins: 'plugins', settings: 'settings',
}

/** The page a view belongs to, and what it is called in the sidebar and above it. */
const mainPage = (id: Section) => pageOf(id).partOf ?? id
export const pageName = (id: Section) => t(id === 'results' ? 'next.results.name' : mainPage(id) === 'spend' ? 'next.nav.breakdown' : `shell.nav.${mainPage(id)}`)

const KEYS = new Map(PAGES.map(page => [page.id, page.key]))

export function Sidebar({ active, onNavigate, refreshed, onRefresh }: {
  active: Section
  onNavigate: (section: Section) => void
  refreshed: Refreshed
  onRefresh: () => void
}) {
  const [narrow, setNarrow] = useSidebarCollapsed()
  const [aboutOpens, setAboutOpens] = useState(0)
  const fold = narrow ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')
  return (
    <>
      <nav className={narrow ? 'cb cb-sidebar next-sidebar narrow' : 'cb cb-sidebar next-sidebar'} aria-label={t('next.sidebar.pages')}>
        <div className="next-fold">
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
            {id === 'results' ? <ResultsIcon /> : <Icon name={ICONS[id]!} />}
            <span className="cb-cut">{pageName(id)}</span>
          </button>
        )))}
        <button type="button" className="cb-page quiet" aria-label={t('shell.sidebar.about')} title={t('shell.sidebar.about')} onClick={() => setAboutOpens(opens => opens + 1)}>
          <Icon name="info" />
          <span className="cb-cut">{t('shell.sidebar.about')} {displayVersion()}</span>
        </button>
        <RefreshButton refreshed={refreshed} onRefresh={onRefresh} />
      </nav>
      {aboutOpens > 0 ? <AboutModal openKey={String(aboutOpens)} onClose={() => setAboutOpens(0)} /> : null}
    </>
  )
}

function RefreshButton({ refreshed, onRefresh }: { refreshed: Refreshed; onRefresh: () => void }) {
  const label = useRefreshedLabel(refreshed)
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
